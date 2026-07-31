//! Write errors, typed for the decision the engine actually has to make.
//!
//! docs/architecture/engine.md § *Delivery Semantics* makes the response depend on two questions:
//! did anything commit, and is what failed worth retrying. A stringly-typed
//! error answers neither, so the engine would have to grep a message to build
//! its `207` — which is the failure mode this shape exists to prevent.

/// A write group failed to commit.
///
/// Never returned for a group that committed: a `WriteError` present in a
/// [`crate::GroupResult`] means those rows are **not** in ClickHouse.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum WriteError {
    /// The request never got an answer: connection refused, DNS, TLS, reset.
    ///
    /// Always retryable — nothing is known to have been written, and the
    /// condition is by nature transient or environmental.
    #[error("could not reach ClickHouse at {url}: {message}")]
    Transport { url: String, message: String },

    /// The request outlived [`crate::ClickHouseConfig::request_timeout`].
    ///
    /// Retryable, but note what it does *not* mean: with
    /// `wait_for_async_insert=1` a timeout is a timeout on the
    /// acknowledgement, not proof of rejection. The server may yet commit the
    /// group. Retrying can therefore duplicate — which is exactly the
    /// at-least-once contract docs/architecture/engine.md commits to, and why v1 does not promise
    /// idempotent retries.
    #[error("ClickHouse did not acknowledge the write group within {timeout_ms}ms")]
    Timeout { timeout_ms: u64 },

    /// ClickHouse answered, and the answer was a refusal.
    ///
    /// Carries the server's own numeric error code where one could be parsed
    /// out of the response, because that is the only durable way to tell a
    /// permanent fault (the data cannot be parsed) from a transient one (too
    /// many parts, memory limit) — the wording of the message is not a stable
    /// interface, and the HTTP status is `400` for both.
    #[error("ClickHouse rejected the write group (HTTP {status}{}): {message}",
        .code.map(|c| format!(", code {c}")).unwrap_or_default())]
    Server {
        status: u16,
        code: Option<i32>,
        message: String,
    },
}

/// ClickHouse error codes that mean "this request will never succeed".
///
/// Deliberately an explicit, short allow-list of *permanent* faults rather
/// than a list of retryable ones. Everything unrecognised is treated as
/// retryable, because under at-least-once the cost of a needless retry is a
/// duplicate — an accepted outcome — while the cost of wrongly giving up is
/// silent data loss, which is not.
///
/// All of these describe the bytes we sent or the schema we sent them to.
/// Resending identical bytes reproduces them exactly.
///
/// `VIOLATED_CONSTRAINT` (469) is knowingly **absent**, so it classifies as
/// retryable under the unknown-is-retryable default even though a constraint
/// violation is in fact permanent. That is harmless today because no migration
/// ships a `CHECK` constraint — the only way to see a 469 is the fault
/// injection in `tests/write_path.rs`. Add it here if a constraint ever ships.
const PERMANENT_CODES: &[i32] = &[
    6,   // CANNOT_PARSE_TEXT
    26,  // CANNOT_PARSE_QUOTED_STRING
    27,  // CANNOT_PARSE_INPUT_ASSERTION_FAILED
    32,  // ATTEMPT_TO_READ_AFTER_EOF — truncated/misencoded RowBinary
    33,  // CANNOT_READ_ALL_DATA
    38,  // CANNOT_PARSE_DATE
    41,  // CANNOT_PARSE_DATETIME
    47,  // UNKNOWN_IDENTIFIER
    53,  // TYPE_MISMATCH
    60,  // UNKNOWN_TABLE
    62,  // SYNTAX_ERROR
    81,  // UNKNOWN_DATABASE
    117, // INCORRECT_DATA
    516, // AUTHENTICATION_FAILED
];

impl WriteError {
    /// Whether resending this group could plausibly succeed.
    ///
    /// The engine uses this to decide what to report as retryable in its
    /// `207`; it does **not** retry inside this crate. Surfacing the failure
    /// *is* the design — retries are how events survive an outage under
    /// at-least-once, and they belong to whoever owns the source events.
    #[must_use]
    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Transport { .. } | Self::Timeout { .. } => true,
            Self::Server { status, code, .. } => match code {
                Some(code) => !PERMANENT_CODES.contains(code),
                // No code parsed. A 5xx is the server's own trouble and is
                // worth retrying; a 4xx with no code is most likely our
                // request and is not.
                None => *status >= 500,
            },
        }
    }

    /// A stable, low-cardinality name for observability counters.
    #[must_use]
    pub const fn kind(&self) -> &'static str {
        match self {
            Self::Transport { .. } => "transport",
            Self::Timeout { .. } => "timeout",
            Self::Server { .. } => "server",
        }
    }
}

/// Parse ClickHouse's `Code: NN. DB::Exception: ...` response prefix.
///
/// ClickHouse writes this shape on both the HTTP body and the
/// `X-ClickHouse-Exception-Code` header; the body is used because it survives
/// a proxy that strips unknown headers.
pub(crate) fn parse_error_code(body: &str) -> Option<i32> {
    let rest = body.strip_prefix("Code: ")?;
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_transport_failure_is_retryable() {
        let err = WriteError::Transport {
            url: "http://127.0.0.1:8123".to_owned(),
            message: "connection refused".to_owned(),
        };
        assert!(err.is_retryable());
        assert_eq!(err.kind(), "transport");
        assert!(err.to_string().contains("127.0.0.1:8123"));
    }

    #[test]
    fn a_timeout_is_retryable_and_says_how_long_it_waited() {
        let err = WriteError::Timeout { timeout_ms: 30_000 };
        assert!(err.is_retryable());
        assert!(err.to_string().contains("30000"));
    }

    #[test]
    fn a_parse_error_from_the_server_is_not_retryable() {
        // Code 27 is what the server actually returned for a malformed row in
        // the probe that shaped this design. Resending it cannot help.
        let err = WriteError::Server {
            status: 400,
            code: Some(27),
            message: "Cannot parse input".to_owned(),
        };
        assert!(!err.is_retryable());
    }

    #[test]
    fn a_schema_fault_is_not_retryable() {
        for code in [53, 60, 62, 81, 516] {
            let err = WriteError::Server {
                status: 400,
                code: Some(code),
                message: String::new(),
            };
            assert!(!err.is_retryable(), "code {code} must not be retryable");
        }
    }

    #[test]
    fn a_transient_server_fault_is_retryable_even_at_http_400() {
        // TOO_MANY_PARTS (252) and MEMORY_LIMIT_EXCEEDED (241) both arrive as
        // HTTP 400. Classifying on status alone would abandon recoverable data.
        for code in [241, 252, 202, 999] {
            let err = WriteError::Server {
                status: 400,
                code: Some(code),
                message: String::new(),
            };
            assert!(err.is_retryable(), "code {code} must be retryable");
        }
    }

    #[test]
    fn an_uncoded_server_error_is_retryable_only_when_it_is_a_5xx() {
        let five = WriteError::Server {
            status: 502,
            code: None,
            message: "bad gateway".to_owned(),
        };
        assert!(five.is_retryable());

        let four = WriteError::Server {
            status: 400,
            code: None,
            message: "nope".to_owned(),
        };
        assert!(!four.is_retryable());
    }

    #[test]
    fn a_server_error_renders_its_code_when_it_has_one() {
        let with = WriteError::Server {
            status: 400,
            code: Some(27),
            message: "Cannot parse input".to_owned(),
        };
        let rendered = with.to_string();
        assert!(rendered.contains("code 27"), "{rendered}");
        assert!(rendered.contains("Cannot parse input"), "{rendered}");

        let without = WriteError::Server {
            status: 500,
            code: None,
            message: "boom".to_owned(),
        };
        assert!(!without.to_string().contains("code"), "{without}");
    }

    #[test]
    fn the_servers_error_code_is_read_out_of_its_response_body() {
        // Verbatim from the live server on a malformed JSONEachRow row.
        let body = "Code: 27. DB::Exception: Cannot parse input: expected '\"' \
                    before: 'NOT_A_NUMBER'";
        assert_eq!(parse_error_code(body), Some(27));
    }

    #[test]
    fn error_code_parsing_handles_multi_digit_and_missing_codes() {
        assert_eq!(
            parse_error_code("Code: 516. DB::Exception: auth"),
            Some(516)
        );
        assert_eq!(parse_error_code("Code: 1. DB::Exception: x"), Some(1));
        assert_eq!(parse_error_code("502 Bad Gateway"), None);
        assert_eq!(parse_error_code(""), None);
        assert_eq!(parse_error_code("Code: not-a-number."), None);
    }
}
