//! The ephemeral-database naming scheme from `docs/testing.md`.
//!
//! ```text
//! bayou_test_<run_id>_<seq>
//! ```
//!
//! Two levels of collision avoidance, because there are two ways tests collide:
//!
//! * `run_id` is computed **once per process** and keeps two simultaneous
//!   `cargo test` invocations apart — your terminal and your editor, or two CI
//!   jobs on one runner.
//! * `seq` comes from a process-global counter and keeps tests *within* one
//!   process apart, which matters because `cargo test` runs test functions on
//!   parallel threads. The isolation is real, so the parallelism is free and
//!   `--test-threads=1` is never the fix for a flake here.
//!
//! The character set is `[a-z0-9_]`, a legal unquoted identifier in both
//! ClickHouse and Postgres — which is why this module is shared rather than
//! living inside the ClickHouse half.

use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};

/// CI sets this to `ci<run_id>_<attempt>` so concurrent jobs on a self-hosted
/// runner cannot collide.
const ENV_RUN_ID: &str = "BAYOU_TEST_RUN_ID";

const PREFIX: &str = "bayou_test_";

static SEQUENCE: AtomicU64 = AtomicU64::new(0);
static RUN_ID: OnceLock<String> = OnceLock::new();

/// The longest `run_id` this accepts.
///
/// Postgres truncates identifiers at 63 bytes and does it *silently*, which
/// would turn two long run ids into one name and undo the isolation the run id
/// exists to provide. The full name is `bayou_test_` (11) + `run_id` + `_` (1)
/// plus six digits, so 45 would be the true ceiling; 32 is well inside it and
/// matches the doc's "short token".
const MAX_RUN_ID_LEN: usize = 32;

/// The next unique database name for this process.
///
/// # Panics
///
/// If `BAYOU_TEST_RUN_ID` is set to something outside `[a-z0-9_]+`, or longer
/// than [`MAX_RUN_ID_LEN`]. Mangling it silently would produce a name that no
/// longer identifies the run it came from; passing it through would produce a
/// ClickHouse syntax error far from its cause.
#[must_use]
pub fn next_database_name() -> String {
    let run_id = RUN_ID.get_or_init(|| resolve_run_id(std::env::var(ENV_RUN_ID).ok()));
    compose(run_id, SEQUENCE.fetch_add(1, Ordering::SeqCst))
}

/// The run id for this process, given whatever the environment held.
///
/// Split out from [`next_database_name`] so the rules can be tested without
/// mutating a process-global environment — which is `unsafe` in edition 2024
/// and would race every other test in the binary besides.
fn resolve_run_id(from_env: Option<String>) -> String {
    // An empty value is treated as unset, not as an empty run id.
    // `BAYOU_TEST_RUN_ID=` in a sourced `.env` is a common way to "unset" a
    // variable, and honouring it literally would produce `bayou_test__000000`
    // — a legal name that silently collides across every process on the host.
    let Some(id) = from_env.filter(|id| !id.is_empty()) else {
        return generated_run_id();
    };

    assert!(
        is_legal_identifier_part(&id),
        "{ENV_RUN_ID} is `{id}`, which is not a legal unquoted SQL identifier \
         fragment. Use only [a-z0-9_]."
    );
    assert!(
        id.len() <= MAX_RUN_ID_LEN,
        "{ENV_RUN_ID} is {} characters; the limit is {MAX_RUN_ID_LEN}. Postgres \
         truncates identifiers past 63 bytes silently, which would merge two \
         runs onto one database name.",
        id.len()
    );
    id
}

/// `bayou_test_<run_id>_<seq>`, with `seq` zero-padded to six digits.
fn compose(run_id: &str, seq: u64) -> String {
    format!("{PREFIX}{run_id}_{seq:06}")
}

/// Eight lowercase hex characters, derived from the process start time in
/// nanoseconds mixed with the PID.
///
/// Neither input alone is enough: two processes started in the same nanosecond
/// share a timestamp, and a PID is reused within minutes on a busy machine.
fn generated_run_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos()) as u64;
    let pid = u64::from(std::process::id());
    // Multiply the PID by an odd constant so its low bits reach the high half,
    // then fold both halves together — otherwise a low-entropy PID would be
    // truncated away by the cast.
    let mixed = nanos.rotate_left(17) ^ pid.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    format!("{:08x}", ((mixed >> 32) ^ mixed) as u32)
}

fn is_legal_identifier_part(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_follows_the_scheme_docs_testing_md_fixes() {
        assert_eq!(compose("a3f91c02", 4), "bayou_test_a3f91c02_000004");
    }

    #[test]
    fn the_sequence_is_zero_padded_to_six_digits_and_does_not_truncate() {
        assert_eq!(compose("x", 0), "bayou_test_x_000000");
        assert_eq!(compose("x", 999_999), "bayou_test_x_999999");
        // Padding is a minimum width, not a cap: the millionth database in one
        // process must still get a distinct name rather than wrap onto an
        // earlier one.
        assert_eq!(compose("x", 1_000_000), "bayou_test_x_1000000");
    }

    #[test]
    fn a_generated_run_id_is_eight_lowercase_hex_characters() {
        let id = generated_run_id();
        assert_eq!(id.len(), 8, "{id}");
        assert!(
            id.chars()
                .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)),
            "{id}"
        );
    }

    #[test]
    fn every_composed_name_is_a_legal_unquoted_identifier_in_both_servers() {
        let name = compose(&generated_run_id(), 12);
        assert!(name.starts_with(PREFIX), "{name}");
        assert!(is_legal_identifier_part(&name), "{name}");
        assert!(
            name.chars().next().is_some_and(|c| c.is_ascii_alphabetic()),
            "an identifier may not start with a digit: {name}"
        );
    }

    #[test]
    fn the_run_id_is_stable_within_a_process_but_the_sequence_is_not() {
        // Two databases from one process must share a run id — that is what
        // makes `bayou_test_<run_id>_*` a usable filter for "this run's
        // leftovers" — and must differ in sequence.
        let first = next_database_name();
        let second = next_database_name();
        assert_ne!(first, second);

        let run_of = |name: &str| {
            name.strip_prefix(PREFIX)
                .and_then(|rest| rest.rsplit_once('_'))
                .map(|(run, _)| run.to_owned())
                .expect("a composed name")
        };
        assert_eq!(run_of(&first), run_of(&second));
    }

    #[test]
    fn an_illegal_run_id_is_rejected_rather_than_mangled() {
        // The characters a CI run id might plausibly carry, and a
        // SQL-injection-shaped one for good measure.
        for bad in ["ci-1234", "CI1234", "run id", "a;DROP DATABASE bayoudb", ""] {
            assert!(!is_legal_identifier_part(bad), "{bad} must be rejected");
        }
        // And the shape CI actually sets is accepted.
        assert!(is_legal_identifier_part("ci1234567890_2"));
    }

    #[test]
    fn the_shape_ci_sets_is_taken_verbatim() {
        assert_eq!(
            resolve_run_id(Some("ci1234567890_2".to_owned())),
            "ci1234567890_2"
        );
    }

    #[test]
    fn an_unset_or_empty_run_id_falls_back_to_a_generated_one() {
        // Unset and empty must behave identically. `BAYOU_TEST_RUN_ID=` in a
        // sourced `.env` is how people "unset" a variable, and taking it
        // literally would yield `bayou_test__000000` on every host at once.
        for absent in [None, Some(String::new())] {
            let id = resolve_run_id(absent);
            assert_eq!(id.len(), 8, "{id}");
            assert!(is_legal_identifier_part(&id), "{id}");
        }
        assert!(!compose(&resolve_run_id(Some(String::new())), 0).contains("__"));
    }

    #[test]
    #[should_panic(expected = "not a legal unquoted SQL identifier")]
    fn an_injection_shaped_run_id_panics_before_any_sql_is_built() {
        let _ = resolve_run_id(Some("x; CREATE DATABASE probe; --".to_owned()));
    }

    #[test]
    #[should_panic(expected = "the limit is 32")]
    fn an_over_long_run_id_panics_rather_than_being_truncated_by_postgres() {
        let _ = resolve_run_id(Some("a".repeat(MAX_RUN_ID_LEN + 1)));
    }

    #[test]
    fn a_run_id_at_the_limit_still_leaves_the_name_inside_postgres_63_bytes() {
        let id = "a".repeat(MAX_RUN_ID_LEN);
        assert_eq!(resolve_run_id(Some(id.clone())), id);
        assert!(
            compose(&id, 999_999).len() <= 63,
            "the longest legal name must survive Postgres' NAMEDATALEN"
        );
    }
}
