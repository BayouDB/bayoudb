mod support;

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn engine_records_pre_extraction_traffic_and_candidate_statistics() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;
    let (status, _) = engine
        .ingest(r#"[{"other":1},false,{"value":12},{"value":"missing"}]"#)
        .await;
    assert_eq!(status, 200);
    // Telemetry dispatch is deliberately independent of the metric acknowledgement.
    let sql = "SELECT sum(received), sum(accepted), sum(rejected), sum(unmatched), sum(evaluated), sum(emitted) FROM ingest_summary WHERE tenant_id = 'default'";
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let row = db.scalar(sql).await;
        if row == "4\t3\t1\t1\t2\t1" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "counter result: {row}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(db.scalar(&format!("SELECT sum(evaluated), sum(emitted) FROM ingest_summary WHERE tenant_id = 'default' AND metric_id = '{}'", bayou_engine::METRIC_ID)).await, "2\t1");
}
