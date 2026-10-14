use anyhow::Result;
use serde_json::{Value, json};
use std::path::Path;

pub fn percentile(values: &[u64], q: f64) -> Option<u64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    Some(
        sorted[((sorted.len() as f64 * q).ceil() as usize)
            .saturating_sub(1)
            .min(sorted.len() - 1)],
    )
}
fn summary(samples: &Value) -> Value {
    let values: Vec<_> = samples["latencies_us"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_u64().unwrap())
        .collect();
    json!({"samples":values.len(),"failures":samples["failures"],"p50_ms":percentile(&values,0.5).map(|v|v as f64/1000.0),"p95_ms":percentile(&values,0.95).map(|v|v as f64/1000.0),"p99_ms":percentile(&values,0.99).map(|v|v as f64/1000.0)})
}
pub fn write(directory: &Path, raw: &Value) -> Result<()> {
    let mut output = raw.clone();
    let calibration = raw["calibration"]["events_per_second"].as_f64().unwrap();
    let mut csv = String::from(
        "metrics,repeat,valid,events_per_second,rows_per_second,ingest_p50_ms,ingest_p95_ms,ingest_p99_ms,query_p50_ms,query_p95_ms,query_p99_ms,query_samples,ingest_failures,query_failures,query_skipped,drain_seconds,generator_cpu_seconds\n",
    );
    for run in output["runs"].as_array_mut().unwrap() {
        let ingest = summary(&run["measurement"]["ingest"]);
        let query = summary(&run["measurement"]["query"]);
        let eps = run["measurement"]["events_per_second"].as_f64().unwrap();
        let rows = eps * run["metrics"].as_u64().unwrap() as f64;
        run["summary"] = json!({"ingest":ingest,"query":query,"rows_per_second":rows,"calibration_fraction":eps/calibration,"generator_headroom_warning":eps/calibration > 0.7});
        let values = [
            run["metrics"].clone(),
            run["repeat"].clone(),
            run["valid"].clone(),
            json!(eps),
            json!(rows),
            ingest["p50_ms"].clone(),
            ingest["p95_ms"].clone(),
            ingest["p99_ms"].clone(),
            query["p50_ms"].clone(),
            query["p95_ms"].clone(),
            query["p99_ms"].clone(),
            query["samples"].clone(),
            ingest["failures"].clone(),
            query["failures"].clone(),
            run["measurement"]["query_skipped"].clone(),
            run["measurement"]["drain_seconds"].clone(),
            run["measurement"]["generator_cpu_seconds"].clone(),
        ];
        csv.push_str(
            &values
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join(","),
        );
        csv.push('\n');
    }
    // Raw per-request samples remain in JSON. Embed safely in an offline report.
    let embedded = serde_json::to_string(&output)?
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026");
    let html = include_str!("report.html").replace("__DATA__", &embedded);
    for (name, bytes) in [
        ("results.json", serde_json::to_vec_pretty(&output)?),
        ("summary.csv", csv.into_bytes()),
        ("index.html", html.into_bytes()),
    ] {
        let temporary = directory.join(format!("{name}.tmp"));
        std::fs::write(&temporary, bytes)?;
        std::fs::rename(temporary, directory.join(name))?;
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nearest_rank_and_empty_samples() {
        assert_eq!(percentile(&[], 0.95), None);
        assert_eq!(percentile(&[10], 0.99), Some(10));
        assert_eq!(percentile(&[4, 1, 3, 2], 0.5), Some(2));
        assert_eq!(percentile(&(1..=100).collect::<Vec<_>>(), 0.95), Some(95));
    }
}
