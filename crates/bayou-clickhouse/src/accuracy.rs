//! The sketch's relative accuracy, and the type that keeps it the only one.
//!
//! # The failure this guards against
//!
//! `metrics.num_quantiles` stores a DDSketch. A DDSketch's relative accuracy
//! fixes its bucket mapping, and ClickHouse **does not validate it**: a state
//! built at `0.2` is accepted into an `AggregateFunction(quantilesDD(0.01,
//! 0.5), Float64)` column with no error, no warning, and no type mismatch. On
//! merge the coarser mapping governs — measured on this schema, a population
//! whose true p50 is `4999.5` reads `4965.3` from a correct `0.01` state,
//! `5985.5` from a `0.2` state, and `5985.5` from the two merged. The bad
//! state wins permanently, the original values are unrecoverable, and nothing
//! server-side can tell you it happened.
//!
//! # How this crate makes that structurally hard, in two layers
//!
//! **Layer one — the client cannot express an accuracy at all.** The
//! `-State` combinators live in `mv_metrics_ingest`
//! (`migrations/clickhouse/0016_recreate_mv_metrics_ingest.sql`, which
//! replaced 0003), not in client
//! SQL. The write path sends raw `f64` observations. There is no code path
//! from a caller-supplied number to a `quantilesDDState` parameter, because
//! the crate never emits that call site. That is the strongest guard
//! available: not "the wrong value is rejected", but "the wrong value has
//! nowhere to be written".
//!
//! **Layer two — the one remaining hole is checked at runtime.** Layer one
//! moves the literal into deployed DDL, so the surviving way to get a wrong
//! accuracy into production is a hand-edited or hand-replaced view. That is
//! what [`QuantileAccuracy`] is for: it is the only type in the crate that
//! carries an accuracy, [`QuantileAccuracy::try_from_f64`] is the only way to
//! obtain one from a number, and it accepts exactly one value.
//! [`crate::MetricWriter::verify_sketch_accuracy`] reads the deployed view's
//! DDL back out of `system.tables` and runs it through this type, so a drifted
//! deployment fails loudly instead of quietly poisoning every series it
//! touches.

use bayou_core::QUANTILE_RELATIVE_ACCURACY;

/// A relative accuracy that has been proven equal to the one pinned value.
///
/// Deliberately a zero-sized newtype over `()` rather than over `f64`: there
/// is no inner number to construct, so no `QuantileAccuracy` can exist that
/// disagrees with [`QUANTILE_RELATIVE_ACCURACY`]. The value is recovered by
/// [`Self::as_f64`], which returns the constant itself.
///
/// The only ways to obtain one are [`Self::PINNED`] and
/// [`Self::try_from_f64`], and the latter rejects every input but the pinned
/// value. There is no `From<f64>`, no `new(f64)`, and no public field.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct QuantileAccuracy(());

impl QuantileAccuracy {
    /// The relative accuracy every BayouDB sketch is built at.
    ///
    /// Sourced from [`QUANTILE_RELATIVE_ACCURACY`] — the literal is not
    /// retyped here, so there is exactly one `0.01` in the Rust workspace and
    /// exactly one in the deployed SQL, and a test asserts they agree.
    pub const PINNED: Self = Self(());

    /// The pinned accuracy as a number.
    #[must_use]
    pub const fn as_f64(self) -> f64 {
        QUANTILE_RELATIVE_ACCURACY
    }

    /// The sole numeric entry point, and it admits exactly one number.
    ///
    /// This is what makes "no other accuracy can reach the write path" a
    /// property of the type rather than a claim in a comment: a caller holding
    /// an arbitrary `f64` has no way to turn it into a `QuantileAccuracy`
    /// unless it *is* the pinned value.
    ///
    /// Comparison is on the parsed value, not on the text, so `0.010` and
    /// `1e-2` are accepted and `0.1` is not — which is the right semantics for
    /// checking a value read back out of DDL.
    ///
    /// # Errors
    ///
    /// Returns [`AccuracyDrift`] naming the offending value.
    pub fn try_from_f64(candidate: f64) -> Result<Self, AccuracyDrift> {
        if candidate == QUANTILE_RELATIVE_ACCURACY {
            Ok(Self::PINNED)
        } else {
            Err(AccuracyDrift::WrongValue {
                found: candidate,
                expected: QUANTILE_RELATIVE_ACCURACY,
            })
        }
    }

    /// Check every `quantilesDD*` call in a chunk of SQL against the pin.
    ///
    /// Used against `system.tables.create_table_query` for the deployed
    /// materialized view, and against the migration file in a unit test — the
    /// same check on both sides, so the SQL on disk and the SQL the server is
    /// actually running are held to one standard.
    ///
    /// A chunk of SQL containing no `quantilesDD` call at all is an error
    /// rather than a pass. "I looked and found nothing" is how a check like
    /// this rots into a no-op after a refactor renames something.
    ///
    /// # Errors
    ///
    /// Returns [`AccuracyDrift`] if any call uses a different accuracy, if a
    /// call's first parameter cannot be parsed as a number, or if the SQL
    /// contains no `quantilesDD` call at all.
    pub fn verify_sql(sql: &str) -> Result<Self, AccuracyDrift> {
        let mut found_any = false;

        for call in sql.match_indices("quantilesDD") {
            let rest = &sql[call.0 + "quantilesDD".len()..];
            // Skip the combinator suffix (`State`, `Merge`, ...) up to the
            // opening parenthesis of the parameter list.
            let Some(open) = rest.find('(') else {
                continue;
            };
            if !rest[..open].chars().all(char::is_alphanumeric) {
                // Not a call — an identifier that merely starts with the name.
                continue;
            }
            let Some(close_rel) = rest[open..].find(')') else {
                return Err(AccuracyDrift::Unparseable {
                    snippet: snippet(rest),
                });
            };
            let params = &rest[open + 1..open + close_rel];
            let first = params.split(',').next().unwrap_or("").trim();

            found_any = true;
            let parsed = first
                .parse::<f64>()
                .map_err(|_| AccuracyDrift::Unparseable {
                    snippet: snippet(rest),
                })?;
            Self::try_from_f64(parsed)?;
        }

        if found_any {
            Ok(Self::PINNED)
        } else {
            Err(AccuracyDrift::NoSketchCall)
        }
    }
}

fn snippet(rest: &str) -> String {
    let end = rest
        .char_indices()
        .map(|(i, c)| i + c.len_utf8())
        .take_while(|&i| i <= 48)
        .last()
        .unwrap_or(0);
    format!("quantilesDD{}", &rest[..end])
}

/// The deployed sketch accuracy is not the one BayouDB pins.
///
/// Its own error type rather than a variant of the write error: this is a
/// deployment/schema fault discovered before or independently of any write,
/// and conflating it with "the insert failed" would misroute an operator to
/// look at the wrong thing entirely.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum AccuracyDrift {
    #[error(
        "quantilesDD relative accuracy is {found}, but BayouDB pins {expected}; \
         a sketch built at {found} silently governs every merge it takes part in \
         and its values cannot be recovered"
    )]
    WrongValue { found: f64, expected: f64 },

    #[error("could not read a relative accuracy out of `{snippet}`")]
    Unparseable { snippet: String },

    #[error(
        "no quantilesDD call found; the sketch accuracy check has nothing to \
         check, which means it is no longer checking anything"
    )]
    NoSketchCall,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pinned_accuracy_is_the_one_bayou_core_declares() {
        assert_eq!(QuantileAccuracy::PINNED.as_f64(), 0.01);
        assert_eq!(
            QuantileAccuracy::PINNED.as_f64(),
            bayou_core::QUANTILE_RELATIVE_ACCURACY
        );
    }

    #[test]
    fn the_only_number_that_becomes_a_quantile_accuracy_is_the_pinned_one() {
        assert_eq!(
            QuantileAccuracy::try_from_f64(0.01),
            Ok(QuantileAccuracy::PINNED)
        );

        // Every one of these is silently accepted by ClickHouse and is
        // therefore exactly the input this type exists to stop.
        for wrong in [
            0.2,
            0.1,
            0.001,
            0.02,
            0.0,
            1.0,
            -0.01,
            f64::NAN,
            f64::INFINITY,
        ] {
            assert!(
                QuantileAccuracy::try_from_f64(wrong).is_err(),
                "accuracy {wrong} must not be constructible"
            );
        }
    }

    #[test]
    fn a_rejected_accuracy_names_both_the_wrong_value_and_the_pin() {
        let err = QuantileAccuracy::try_from_f64(0.2).unwrap_err();
        assert_eq!(
            err,
            AccuracyDrift::WrongValue {
                found: 0.2,
                expected: 0.01
            }
        );
        let rendered = err.to_string();
        assert!(rendered.contains("0.2"), "{rendered}");
        assert!(rendered.contains("0.01"), "{rendered}");
    }

    #[test]
    fn sql_writing_the_pinned_accuracy_passes() {
        assert_eq!(
            QuantileAccuracy::verify_sql("SELECT quantilesDDState(0.01, 0.5)(value)"),
            Ok(QuantileAccuracy::PINNED)
        );
    }

    #[test]
    fn sql_writing_a_coarser_accuracy_is_rejected() {
        let err =
            QuantileAccuracy::verify_sql("SELECT quantilesDDState(0.2, 0.5)(value)").unwrap_err();
        assert_eq!(
            err,
            AccuracyDrift::WrongValue {
                found: 0.2,
                expected: 0.01
            }
        );
    }

    #[test]
    fn every_sketch_call_in_the_sql_is_checked_not_just_the_first() {
        let sql = "SELECT quantilesDDState(0.01, 0.5)(a), quantilesDDState(0.2, 0.5)(b)";
        assert!(matches!(
            QuantileAccuracy::verify_sql(sql),
            Err(AccuracyDrift::WrongValue { .. })
        ));
    }

    #[test]
    fn a_merge_side_call_is_checked_too() {
        assert!(
            QuantileAccuracy::verify_sql("quantilesDDMerge(0.2, 0.5, 0.99)(num_quantiles)")
                .is_err()
        );
        assert!(
            QuantileAccuracy::verify_sql("quantilesDDMerge(0.01, 0.5, 0.99)(num_quantiles)")
                .is_ok()
        );
    }

    #[test]
    fn equivalent_spellings_of_the_pinned_value_are_accepted() {
        // The check is on the number, not the text: DDL round-tripped through
        // the server may come back formatted differently.
        assert!(QuantileAccuracy::verify_sql("quantilesDDState(0.010, 0.5)(v)").is_ok());
        assert!(QuantileAccuracy::verify_sql("quantilesDDState(1e-2, 0.5)(v)").is_ok());
    }

    #[test]
    fn sql_with_no_sketch_call_fails_rather_than_vacuously_passing() {
        assert_eq!(
            QuantileAccuracy::verify_sql("SELECT sumState(value)"),
            Err(AccuracyDrift::NoSketchCall)
        );
    }

    #[test]
    fn an_unreadable_accuracy_parameter_is_an_error_not_a_pass() {
        assert!(matches!(
            QuantileAccuracy::verify_sql("quantilesDDState(accuracy_setting, 0.5)(v)"),
            Err(AccuracyDrift::Unparseable { .. })
        ));
    }

    /// The migration is the deployed writer. This is the check that the SQL on
    /// disk agrees with the constant in Rust.
    ///
    /// 0016, not 0003: 0013 dropped 0003's view and 0016 recreated it, so
    /// 0003's `quantilesDDState(0.01, 0.5)` no longer describes any deployed
    /// object. Guarding it would keep passing while the live view's accuracy
    /// went unchecked — the dangerous kind of green.
    #[test]
    fn the_shipped_migration_builds_states_at_the_pinned_accuracy() {
        let sql =
            include_str!("../../../migrations/clickhouse/0016_recreate_mv_metrics_ingest.sql");
        assert_eq!(
            QuantileAccuracy::verify_sql(sql),
            Ok(QuantileAccuracy::PINNED)
        );
    }

    /// No Rust source in this crate may emit a `quantilesDD` call site. If one
    /// ever appears, layer one of the guard has been breached and the accuracy
    /// is expressible from client code again.
    ///
    /// The source list is **read from the filesystem, not hardcoded**, so a
    /// module added later is covered the day it is added rather than the day
    /// someone remembers to extend a list here. Any `quantilesDD` spelling
    /// counts, not just `quantilesDDState` — `quantilesDDMerge` in client code
    /// would mean a read path had started naming the accuracy too.
    ///
    /// `accuracy.rs` is excluded on purpose and is the only exclusion: it is
    /// the guard's own home, its occurrences are the test fixtures directly
    /// above, and none of them is reachable from the write path.
    #[test]
    fn no_rust_source_in_this_crate_emits_a_sketch_call() {
        let src_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut scanned = 0;

        let entries = std::fs::read_dir(&src_dir)
            .unwrap_or_else(|e| panic!("read {}: {e}", src_dir.display()));

        for entry in entries {
            let path = entry.expect("read dir entry").path();
            if path.extension().is_none_or(|e| e != "rs") {
                continue;
            }
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .expect("source file name")
                .to_owned();
            if name == "accuracy.rs" {
                continue;
            }

            let src = std::fs::read_to_string(&path).expect("read source");
            scanned += 1;

            for line in src.lines() {
                let is_code = !line.trim_start().starts_with("//");
                assert!(
                    !(is_code && line.contains("quantilesDD")),
                    "{name} emits a quantilesDD call site: `{}`. The -State \
                     combinators belong in mv_metrics_ingest, not in client code.",
                    line.trim()
                );
            }
        }

        // A scan that silently found nothing to scan is not a passing test.
        assert!(
            scanned >= 7,
            "expected to scan the crate's modules, scanned only {scanned}"
        );
    }
}
