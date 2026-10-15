# Production chart sampling — 2026-10-15

The shipped sampler connects Grafana Max data points to final-result LTTB,
preserves gaps, and allocates both per-series and total display budgets. This
costs more database work than the [prototype](lttb-2026-10-15.md): cardinality
discovery evaluates the finalized input twice. The main demonstrated savings
are result transfer, application normalization, and browser preparation.

## Measurements

Synthetic dense sum series over seven days at five-second resolution, selecting
1,500 points per series. Three warm-cache measurements per successful case;
times are medians, memory is the maximum measured query-log peak. Environment:
ClickHouse 26.9.19.9, Node 26.7.0, Chromium 151, Intel i7-8700K, 12 logical CPUs,
31.3 GiB host RAM. Raw measurements and failures:
[production.json](lttb-2026-10-15/production.json).

| Measurement | One series full | One series sampled | Ten series full | Ten series sampled |
| --- | ---: | ---: | ---: | ---: |
| ClickHouse memory ceiling | 256 MiB | 256 MiB | 512 MiB diagnostic | 512 MiB diagnostic |
| Fetch + normalize + serialize | 544 ms | 187 ms | 4,590 ms | 479 ms |
| ClickHouse query duration | 148 ms | 181 ms | 702 ms | 451 ms |
| ClickHouse CPU, summed threads | 191 ms | 203 ms | 2,892 ms | 3,458 ms |
| ClickHouse peak memory | 61.0 MiB | 26.6 MiB | 384.7 MiB | 228.1 MiB |
| Bayou normalization | 340 ms | 2.58 ms | 3,385 ms | 21.0 ms |
| Returned numeric points | 120,960 | 1,500 | 1,209,600 | 15,000 |
| Response JSON | 7.46 MiB | 0.093 MiB | 74.37 MiB | 0.925 MiB |
| Response gzip | 1.46 MiB | 0.021 MiB | 14.48 MiB | 0.208 MiB |
| Browser parse + array preparation | 53.9 ms | 0.60 ms | 528 ms | 5.20 ms |
| ClickHouse rows read | 122,880 | 245,760 | 1,259,072 | 2,518,144 |

At the unchanged **256 MiB production ceiling**, ten-series sampled sum
succeeded in all three measurements: **1,095 ms**, 213.5 MiB peak memory,
15,000 points. Full resolution failed in ClickHouse output formatting with
`MEMORY_LIMIT_EXCEEDED`. Full and sampled ten-series p99 both failed the memory
ceiling during reading/aggregation. Sampling does not solve expensive sketch
merges. The 512 MiB diagnostic also raises spill thresholds for both variants;
its 479 ms must not be substituted for the 1,095 ms production-budget result.

For one series the production sampler reduces measured fetch/application time
by 2.9× and response JSON by 80×, while database CPU increases slightly and
rows scanned double. Ten-series success at 256 MiB is a capacity improvement,
but does not establish lower database CPU or a general latency guarantee.

## Boundaries and reproduction

The harness uses the production SQL builder and response normalization. It
bypasses unsampled point/response-byte ceilings to measure the full baseline;
those baseline responses would be rejected by the public API. Memory and
10-second execution bounds remain in effect, with the separately labelled
512 MiB diagnostic. These are sequential, warm-cache, single-node measurements,
not authenticated HTTP timings, concurrent capacity tests, or Grafana painting
measurements. Browser heap readings were constant and are not useful evidence.

Authenticated live tests separately verify large results under actual response
limits, gaps/endpoints, small-result passthrough, percentile identities, offsets,
unfinished-bucket exclusion, saved equations, and ad-hoc arithmetic. This dense
benchmark does not measure fragmented-series or equation performance.

```sh
cd apps/web
LTTB_IMPLEMENTATION=production LTTB_SAMPLES=3 \
  LTTB_OUTPUT=/tmp/bayou-sampling-production \
  node --expose-gc --conditions react-server --import tsx scripts/lttb-benchmark.ts
```

The harness creates and removes its own canonical-schema ClickHouse database.
It needs the local database stack and Playwright Chromium; test ClickHouse
connection overrides follow the existing benchmark environment variables.
