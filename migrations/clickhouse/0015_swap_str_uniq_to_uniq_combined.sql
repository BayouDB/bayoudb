-- 0015_swap_str_uniq_to_uniq_combined.sql
--
-- `str_uniq` moves from `AggregateFunction(uniq, String)` to
-- `AggregateFunction(uniqCombined(14), String)`, bounding the least bounded
-- column in the table.
--
-- WHY DROP AND ADD RATHER THAN MODIFY. `ALTER TABLE ... MODIFY COLUMN` between
-- these two types is REFUSED by the server (verified on 26.3.17.56:
-- `Code: 70 CANNOT_CONVERT_TYPE`), so there is no silent-reinterpretation
-- hazard — but there is also no in-place path. Dropping the column discards the
-- history it held; the accompanying TRUNCATE (run before this file, see 0014)
-- has already discarded the rest.
--
-- DROP + ADD in ONE `ALTER TABLE` is legal and is one statement, which is what
-- this directory's one-statement-per-file rule requires. Unlike 0011 this DOES
-- enqueue a mutation: every part is rewritten to remove the old column data.
-- Truncating first leaves that mutation nothing to do.
--
-- WHY PRECISION 14. `P` sets where the state stops growing: `uniqCombined` runs
-- an exact small set, then a hash set at 8 bytes per value, then a fixed HLL of
-- `2^P * 6` bits. The crossover against `uniq` is around 3,000 distinct values
-- per series — below it `uniq` is 2–3x smaller, above it `uniqCombined(14)` is
-- capped at 12,499 bytes while `uniq` runs to ~249,708 and keeps growing.
-- `P = 12` caps lower (3,291 bytes) but its 2.1–2.7% error exceeds the ~1%
-- accuracy posture `quantilesDD`'s 0.01 already set for this system; `P = 14`
-- measured <=0.7% error across 10^3–10^6 distinct, which is `uniq`'s own
-- accuracy class. Measured state bytes: 2 distinct -> 18; 5,000 distinct ->
-- 12,499 (already the ceiling) against 20,003 for `uniq`. This is a genuine
-- trade — bytes in the cheap regime for a bound in the expensive one — and it
-- is the right side for a system that does not enforce cardinality.
--
-- UNLIKE THE SKETCH ACCURACY, THIS PRECISION NEEDS NO GUARD TYPE. It is
-- structural and server-enforced: reading a `uniqCombined(14)` state with
-- `uniqCombinedMerge(12)` or `(17)` fails with `Code: 43
-- ILLEGAL_TYPE_OF_ARGUMENT`. A writer cannot silently drift it the way
-- `quantilesDDState(0.2, ...)` silently poisons a sketch. Two places name `14`
-- — this file and `apps/web/lib/query/sql.ts` — and a mismatch is a loud query
-- failure, so a test asserting the two agree is sufficient. (The diagnostic
-- renders as "uniqCombined instead of uniqCombined": the server omits the
-- parameter, so it says the types differ without saying how.)

ALTER TABLE metrics
    DROP COLUMN str_uniq,
    ADD COLUMN str_uniq AggregateFunction(uniqCombined(14), String)
        COMMENT 'Approximate distinct count for string-valued metrics. Precision 14: <=0.7% error, state capped at 12,499 bytes (uniq was unbounded, ~249,708 at 10^6). Read with uniqCombinedMerge(14) — a mismatched precision is an ILLEGAL_TYPE_OF_ARGUMENT error, never silent.';
