-- 0010_drop_event_samples.sql
--
-- Remove `event_samples`, superseded by `event_key_samples` (0009).
--
-- The old table stored a time series of samples per scope; the catalog stores
-- one payload per event identity. Nothing reads `event_samples` any more, and
-- its rows are not migrated: they carry no `key_hash`, so there is no honest
-- way to place them in the catalog, and the catalog refills itself from live
-- traffic within one sampling interval per combination.
--
-- Separate from 0009 because the ClickHouse HTTP interface takes exactly one
-- statement per query (`Code: 62 ... Multi-statements are not allowed`), and
-- `bayou-testkit` applies these files the same way to build every integration
-- test database. Ordered after 0009 so the replacement exists before the thing
-- it replaces goes away.
--
-- Forward only, per README.md: reversing this means writing 0011.

DROP TABLE IF EXISTS event_samples;
