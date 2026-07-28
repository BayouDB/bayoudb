use bayou_clickhouse::{SampleRow, SampleScopeKind};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn raw_sample_scope_and_expiry_round_trip_and_schema_has_row_ttl() {
    let database = bayou_testkit::clickhouse().await;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let scope_id = Uuid::from_u128(1);
    let sample_id = Uuid::from_u128(2);
    let payload = r#"{ "amount": 49.500, "escaped": "a\\nb" }"#;
    database
        .sample_client()
        .write(&[SampleRow {
            scope_kind: SampleScopeKind::Descriptor,
            scope_id,
            sampled_at_millis: now,
            sample_id,
            payload: payload.to_owned(),
            expires_at_millis: now + 168 * 3_600_000,
        }])
        .await
        .unwrap();

    let stored = database.query(&format!(
        "SELECT sample_scope_kind, toString(sample_scope_id) AS sample_scope_id, toString(sample_id) AS sample_id, payload, dateDiff('hour', sampled_at, expires_at) AS ttl_hours FROM event_samples WHERE sample_id = '{sample_id}' FORMAT JSONEachRow"
    )).await;
    let row: serde_json::Value = serde_json::from_str(&stored).unwrap();
    assert_eq!(row["sample_scope_kind"], "descriptor");
    assert_eq!(row["sample_scope_id"], scope_id.to_string());
    assert_eq!(row["payload"], payload);
    assert_eq!(row["ttl_hours"], 168);

    let ddl = database.scalar("SHOW CREATE TABLE event_samples").await;
    assert!(ddl.contains("TTL expires_at"), "{ddl}");
    assert!(ddl.contains("PARTITION BY toYYYYMM(sampled_at)"), "{ddl}");
}
