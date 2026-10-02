use bayou_clickhouse::{SummaryRow, SummaryWriter};

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn rollups_merge_both_lanes_and_isolate_tenants() {
    let db = bayou_testkit::clickhouse().await;
    db.client().verify_storage_access().await.unwrap();
    let id = "00000000-0000-0000-0000-000000000001";
    for tenant in ["one", "one", "two"] {
        db.query(&format!("INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES ('{tenant}', '{id}', '2020-01-01', '2020-01-01', 30, 340282366920938463463374607431768211455, map(), 42.5)")).await;
        db.query(&format!("INSERT INTO metrics_ingest_strings (tenant_id, metric_id, bucket_ts, granularity_s, label_hash, labels, value) VALUES ('{tenant}', '{id}', '2020-01-01', 30, 1, map(), 'ok')")).await;
    }
    let read = format!(
        "SELECT countMerge(observations), uniqCombined64Merge(14)(series), max(last_seen) > now() - INTERVAL 1 MINUTE FROM metric_summary WHERE tenant_id = 'one' AND metric_id = '{id}' AND minute >= now() - INTERVAL 1 DAY"
    );
    assert_eq!(db.scalar(&read).await, "4\t2\t1");
    db.query("OPTIMIZE TABLE metric_summary FINAL").await;
    assert_eq!(db.scalar(&read).await, "4\t2\t1");
    let writer = SummaryWriter::new(db.config()).unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let row = SummaryRow {
        tenant_id: "one".into(),
        metric_id: uuid::Uuid::nil().to_string(),
        minute: now / 60 * 60,
        received: 3,
        accepted: 2,
        rejected: 1,
        ..Default::default()
    };
    writer.write(std::slice::from_ref(&row)).await.unwrap();
    writer.write(&[row]).await.unwrap();
    assert_eq!(db.scalar("SELECT sum(received), sum(accepted), sum(rejected) FROM ingest_summary WHERE tenant_id = 'one' AND metric_id = '00000000-0000-0000-0000-000000000000'").await, "6\t4\t2");
    assert_eq!(
        db.scalar("SELECT sum(received) FROM ingest_summary WHERE tenant_id = 'two'")
            .await,
        "0"
    );
}
