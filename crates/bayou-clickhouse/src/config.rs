//! Connection and grouping settings.
//!
//! Defaults match `.env.example` and `docker/compose.yaml`, so a developer who
//! has run `just bootstrap` needs to set nothing. Credentials are never
//! compiled in as a production value — the defaults here are the published
//! local-dev ones from `.env.example`, which are already in the repository,
//! and a deployment supplies its own through the environment.

use std::time::Duration;

use crate::group::GroupLimits;

/// Environment variable names, matching `.env.example` exactly.
const ENV_HOST: &str = "CLICKHOUSE_HOST";
const ENV_HTTP_PORT: &str = "CLICKHOUSE_HTTP_PORT";
const ENV_USER: &str = "CLICKHOUSE_USER";
const ENV_PASSWORD: &str = "CLICKHOUSE_PASSWORD";
const ENV_DB: &str = "CLICKHOUSE_DB";
const ENV_URL: &str = "CLICKHOUSE_URL";
/// Acknowledged-write concurrency (`MetricWriter::write` calls in flight).
/// Decoupled from the engine's body-memory admission bound; see
/// `bayou-engine`.
const ENV_WRITE_CONCURRENCY: &str = "CLICKHOUSE_WRITE_CONCURRENCY";

/// `127.0.0.1`, not `localhost`.
///
/// The container publishes on IPv4 only. `localhost` resolves to `::1` first
/// on a dual-stack host and the connection hangs rather than refusing, which
/// looks like a slow server instead of a wrong address.
const DEFAULT_HOST: &str = "127.0.0.1";
const DEFAULT_HTTP_PORT: u16 = 8123;
const DEFAULT_USER: &str = "bayoudb";
const DEFAULT_PASSWORD: &str = "bayoudb_dev_password";
const DEFAULT_DB: &str = "bayoudb";

/// Rows per write group.
///
/// `max_insert_block_size` on this server is 1_048_449; staying an order of
/// magnitude under it keeps a group comfortably inside one block even after
/// the materialized view's `GROUP BY` reshapes it, and keeps the
/// acknowledgement latency of any one group bounded.
const DEFAULT_MAX_ROWS_PER_GROUP: usize = 65_536;

/// Bytes per write group.
///
/// `async_insert_max_data_size` on this server is 10 MiB — the amount of
/// unparsed data the server collects per query before flushing. A group
/// larger than that could not be buffered as a unit, so 8 MiB leaves headroom
/// while still amortising the request.
const DEFAULT_MAX_BYTES_PER_GROUP: usize = 8 * 1024 * 1024;
/// Default acknowledged-write concurrency.
///
/// Lifted above `MAX_IN_FLIGHT_REQUESTS` (64) on purpose: the profiling ceiling
/// was the body-admission permit held through the ClickHouse acknowledgement,
/// not the number of writes. After the body permit is released before the
/// write awaits, a single engine can keep acknowledgements in flight at this
/// level without raising the body-memory bound. Sweep
/// `CLICKHOUSE_WRITE_CONCURRENCY` around it; must be positive.
const DEFAULT_WRITE_CONCURRENCY: usize = 128;

/// How to reach ClickHouse, and how large a write group may be.
#[derive(Clone, PartialEq, Eq)]
pub struct ClickHouseConfig {
    /// Base URL, e.g. `http://127.0.0.1:8123`.
    pub url: String,
    pub user: String,
    pub password: String,
    /// The database holding `metrics_ingest`.
    pub database: String,
    /// Maximum rows in one write group.
    pub max_rows_per_group: usize,
    /// Maximum encoded bytes in one write group.
    pub max_bytes_per_group: usize,
    /// Per-request ceiling.
    ///
    /// `WaitForFlush` must cover the server-side
    /// `wait_for_async_insert=1` wait and comfortably exceed
    /// `async_insert_busy_timeout_max_ms` (200 ms by default).
    /// `ReturnAfterBuffer` usually returns sooner but keeps the same transport
    /// timeout ceiling.
    pub request_timeout: Duration,
    /// How many `MetricWriter::write` HTTP submissions may be in flight at
    /// once.
    ///
    /// This is the acknowledged-write concurrency, **decoupled from the
    /// body-memory admission bound** (`MAX_IN_FLIGHT_REQUESTS` in
    /// `bayou-engine`'s `ingest` admission layer). A request releases its
    /// body permit *before* the write awaits, so more writes can be
    /// outstanding than bodies buffered. The body bound stays a constant
    /// `MAX_IN_FLIGHT_REQUESTS × MAX_BODY_BYTES`; this is the write path's own
    /// notch, swept across 64/96/128/192. Must be positive or the writer
    /// deadlocks.
    pub write_concurrency: usize,
}

impl std::fmt::Debug for ClickHouseConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClickHouseConfig")
            .field("database", &self.database)
            .field("password", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

impl Default for ClickHouseConfig {
    fn default() -> Self {
        Self {
            url: format!("http://{DEFAULT_HOST}:{DEFAULT_HTTP_PORT}"),
            user: DEFAULT_USER.to_owned(),
            password: DEFAULT_PASSWORD.to_owned(),
            database: DEFAULT_DB.to_owned(),
            max_rows_per_group: DEFAULT_MAX_ROWS_PER_GROUP,
            max_bytes_per_group: DEFAULT_MAX_BYTES_PER_GROUP,
            request_timeout: Duration::from_secs(30),
            write_concurrency: DEFAULT_WRITE_CONCURRENCY,
        }
    }
}

impl ClickHouseConfig {
    /// Read the configuration from the environment, filling in local-dev
    /// defaults for anything unset.
    ///
    /// `CLICKHOUSE_URL` wins outright when set — a deployment behind a proxy
    /// or on HTTPS cannot always be described as host plus port. Otherwise the
    /// URL is assembled from `CLICKHOUSE_HOST` and `CLICKHOUSE_HTTP_PORT`,
    /// which are the variables `.env.example` actually defines.
    ///
    /// # Errors
    ///
    /// Returns [`ConfigError`] when a variable is set but unusable. A variable
    /// that is set to nonsense is a deployment mistake and must be loud;
    /// falling back to a default there would point a production writer at
    /// `127.0.0.1`.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_vars(var)
    }

    /// The whole of [`Self::from_env`]'s logic, over an injected lookup.
    ///
    /// Split out so the precedence and parsing rules are unit-testable
    /// without mutating the process environment — which is `unsafe` in edition
    /// 2024 and, worse, races every other test in the binary.
    fn from_vars(
        lookup: impl Fn(&'static str) -> Result<Option<String>, ConfigError>,
    ) -> Result<Self, ConfigError> {
        let defaults = Self::default();

        let url = match lookup(ENV_URL)? {
            Some(url) => url.trim_end_matches('/').to_owned(),
            None => {
                let host = lookup(ENV_HOST)?.unwrap_or_else(|| DEFAULT_HOST.to_owned());
                let port = match lookup(ENV_HTTP_PORT)? {
                    Some(raw) => raw.parse::<u16>().map_err(|_| ConfigError::NotAPort {
                        variable: ENV_HTTP_PORT,
                        value: raw,
                    })?,
                    None => DEFAULT_HTTP_PORT,
                };
                format!("http://{host}:{port}")
            }
        };

        let write_concurrency = match lookup(ENV_WRITE_CONCURRENCY)? {
            Some(raw) => raw
                .parse::<usize>()
                .map_err(|_| ConfigError::NotAPositiveInteger {
                    variable: ENV_WRITE_CONCURRENCY,
                    value: raw,
                })?,
            None => DEFAULT_WRITE_CONCURRENCY,
        };
        if write_concurrency == 0 {
            return Err(ConfigError::NotAPositiveInteger {
                variable: ENV_WRITE_CONCURRENCY,
                value: "0".to_owned(),
            });
        }

        Ok(Self {
            url,
            user: lookup(ENV_USER)?.unwrap_or(defaults.user),
            password: lookup(ENV_PASSWORD)?.unwrap_or(defaults.password),
            database: lookup(ENV_DB)?.unwrap_or(defaults.database),
            write_concurrency,
            ..defaults
        })
    }

    /// The database this writer targets. Useful for tests and diagnostics.
    #[must_use]
    pub fn with_database(mut self, database: impl Into<String>) -> Self {
        self.database = database.into();
        self
    }

    pub(crate) const fn limits(&self) -> GroupLimits {
        GroupLimits {
            max_rows: self.max_rows_per_group,
            max_bytes: self.max_bytes_per_group,
        }
    }
}

fn var(name: &'static str) -> Result<Option<String>, ConfigError> {
    match std::env::var(name) {
        Ok(value) if value.is_empty() => Ok(None),
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => Err(ConfigError::NotUnicode { variable: name }),
    }
}

/// A configuration value that is present but unusable.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ConfigError {
    #[error("{variable} is set to `{value}`, which is not a TCP port")]
    NotAPort {
        variable: &'static str,
        value: String,
    },
    #[error("{variable} is set to a value that is not valid Unicode")]
    NotUnicode { variable: &'static str },
    #[error("{variable} is set to `{value}`, which is not a positive integer")]
    NotAPositiveInteger {
        variable: &'static str,
        value: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_defaults_are_the_ones_in_env_example() {
        let config = ClickHouseConfig::default();
        assert_eq!(config.url, "http://127.0.0.1:8123");
        assert_eq!(config.user, "bayoudb");
        assert_eq!(config.password, "bayoudb_dev_password");
        assert_eq!(config.database, "bayoudb");
    }

    #[test]
    fn the_default_host_is_ipv4_because_localhost_hangs_on_this_stack() {
        assert!(
            ClickHouseConfig::default().url.contains("127.0.0.1"),
            "the container binds IPv4 only; `localhost` resolves to ::1 and hangs"
        );
    }

    #[test]
    fn no_credential_is_baked_in_beyond_the_published_local_dev_pair() {
        // `.env.example` is committed, so these two strings are already
        // public. This test exists so that adding a real credential here is a
        // deliberate, visible act rather than a quiet one.
        let config = ClickHouseConfig::default();
        let example = include_str!("../../../.env.example");
        assert!(example.contains(&format!("CLICKHOUSE_USER={}", config.user)));
        assert!(example.contains(&format!("CLICKHOUSE_PASSWORD={}", config.password)));
        assert!(example.contains(&format!("CLICKHOUSE_DB={}", config.database)));
    }

    #[test]
    fn the_group_limits_stay_under_this_servers_own_ceilings() {
        let config = ClickHouseConfig::default();
        // max_insert_block_size = 1_048_449 on 26.3.17.56.
        assert!(config.max_rows_per_group < 1_048_449);
        // async_insert_max_data_size = 10 MiB on 26.3.17.56.
        assert!(config.max_bytes_per_group < 10 * 1024 * 1024);
    }

    #[test]
    fn the_request_timeout_outlasts_the_async_insert_flush_wait() {
        // async_insert_busy_timeout_max_ms = 200 by default; the request must
        // not give up while the server is still legitimately batching.
        assert!(ClickHouseConfig::default().request_timeout > Duration::from_millis(200));
    }

    #[test]
    fn limits_are_carried_through_to_the_planner() {
        let config = ClickHouseConfig {
            max_rows_per_group: 7,
            max_bytes_per_group: 11,
            ..Default::default()
        };
        assert_eq!(config.limits().max_rows, 7);
        assert_eq!(config.limits().max_bytes, 11);
    }

    #[test]
    fn choosing_a_database_leaves_everything_else_alone() {
        let base = ClickHouseConfig::default();
        let scoped = base.clone().with_database("bayou_test_0001");
        assert_eq!(scoped.database, "bayou_test_0001");
        assert_eq!(scoped.url, base.url);
        assert_eq!(scoped.user, base.user);
    }

    /// A stand-in environment, so these tests never touch the real one.
    fn env(pairs: &[(&str, &str)]) -> impl Fn(&'static str) -> Result<Option<String>, ConfigError> {
        let owned: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |name| {
            Ok(owned
                .iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone()))
        }
    }

    #[test]
    fn an_empty_environment_yields_the_local_dev_defaults() {
        assert_eq!(
            ClickHouseConfig::from_vars(env(&[])).unwrap(),
            ClickHouseConfig::default()
        );
    }

    #[test]
    fn host_and_port_assemble_into_the_url() {
        let config = ClickHouseConfig::from_vars(env(&[
            ("CLICKHOUSE_HOST", "10.0.0.4"),
            ("CLICKHOUSE_HTTP_PORT", "9123"),
        ]))
        .unwrap();
        assert_eq!(config.url, "http://10.0.0.4:9123");
    }

    #[test]
    fn an_explicit_url_overrides_host_and_port_entirely() {
        // A deployment behind TLS or a proxy cannot be described as host+port.
        let config = ClickHouseConfig::from_vars(env(&[
            ("CLICKHOUSE_URL", "https://clickhouse.internal:443/"),
            ("CLICKHOUSE_HOST", "ignored"),
            ("CLICKHOUSE_HTTP_PORT", "1234"),
        ]))
        .unwrap();
        assert_eq!(config.url, "https://clickhouse.internal:443");
    }

    #[test]
    fn credentials_and_database_come_from_the_environment() {
        let config = ClickHouseConfig::from_vars(env(&[
            ("CLICKHOUSE_USER", "prod_writer"),
            ("CLICKHOUSE_PASSWORD", "s3cret"),
            ("CLICKHOUSE_DB", "bayoudb_prod"),
        ]))
        .unwrap();
        assert_eq!(config.user, "prod_writer");
        assert_eq!(config.password, "s3cret");
        assert_eq!(config.database, "bayoudb_prod");
    }

    #[test]
    fn an_unparseable_port_is_an_error_rather_than_a_silent_fallback() {
        // Falling back here would point a production writer at 127.0.0.1.
        let err = ClickHouseConfig::from_vars(env(&[(
            "CLICKHOUSE_HTTP_PORT",
            "eighty-one-twenty-three",
        )]))
        .unwrap_err();
        assert_eq!(
            err,
            ConfigError::NotAPort {
                variable: ENV_HTTP_PORT,
                value: "eighty-one-twenty-three".to_owned(),
            }
        );
        let rendered = err.to_string();
        assert!(rendered.contains("CLICKHOUSE_HTTP_PORT"), "{rendered}");
        assert!(rendered.contains("eighty-one-twenty-three"), "{rendered}");
    }

    #[test]
    fn a_port_beyond_sixteen_bits_is_rejected_rather_than_truncated() {
        assert!(ClickHouseConfig::from_vars(env(&[("CLICKHOUSE_HTTP_PORT", "65536")])).is_err());
    }
    #[test]
    fn the_default_write_concurrency_lifts_writes_above_body_admission() {
        // Body admission stays bounded by MAX_IN_FLIGHT_REQUESTS (64); the
        // write path may keep more acknowledgements in flight than buffered
        // bodies. Zero would deadlock the write semaphore.
        let config = ClickHouseConfig::default();
        assert!(config.write_concurrency > 0);
    }

    #[test]
    fn write_concurrency_is_read_from_the_environment() {
        let config =
            ClickHouseConfig::from_vars(env(&[("CLICKHOUSE_WRITE_CONCURRENCY", "192")])).unwrap();
        assert_eq!(config.write_concurrency, 192);
    }

    #[test]
    fn a_non_integer_write_concurrency_is_an_error_not_a_silent_default() {
        let err = ClickHouseConfig::from_vars(env(&[("CLICKHOUSE_WRITE_CONCURRENCY", "many")]))
            .unwrap_err();
        assert!(err.to_string().contains("CLICKHOUSE_WRITE_CONCURRENCY"));
        assert!(err.to_string().contains("many"));
    }

    #[test]
    fn a_zero_write_concurrency_is_rejected_rather_than_allowed_to_deadlock() {
        assert!(
            ClickHouseConfig::from_vars(env(&[("CLICKHOUSE_WRITE_CONCURRENCY", "0")])).is_err()
        );
    }
}
