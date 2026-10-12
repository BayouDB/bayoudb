use bayou_clickhouse::{ArchiveRow, ArchiveStore};
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn archive_preserves_payload_and_deduplicates_only_descriptor_overlap() {
    let db = bayou_testkit::clickhouse().await;
    let store = ArchiveStore::new(db.config()).unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    let event = Uuid::new_v4();
    let original = r#"{ "value": 42.500, "id": 9007199254740993 }"#;
    let row = ArchiveRow {
        tenant_id: "tenant-a".into(),
        descriptor_id: a,
        event_id: event,
        received_at_ms: now - 1000,
        expires_at_ms: now + 3_600_000,
        payload: original.into(),
    };
    store
        .write(&[
            row.clone(),
            ArchiveRow {
                descriptor_id: b,
                ..row.clone()
            },
            ArchiveRow {
                tenant_id: "tenant-b".into(),
                event_id: Uuid::new_v4(),
                ..row.clone()
            },
            ArchiveRow {
                event_id: Uuid::new_v4(),
                expires_at_ms: now - 500,
                ..row.clone()
            },
            ArchiveRow {
                event_id: Uuid::new_v4(),
                received_at_ms: now,
                ..row.clone()
            },
        ])
        .await
        .unwrap();
    let page = store
        .page(
            "tenant-a",
            &[a, b],
            now - 2000,
            now,
            (now - 2001, Uuid::nil()),
        )
        .await
        .unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].payload, original);
    assert_eq!(page[0].event_id, event);
    assert!(
        store
            .page(
                "tenant-a",
                &[a, b],
                now - 2000,
                now,
                (page[0].received_at_ms, page[0].event_id)
            )
            .await
            .unwrap()
            .is_empty()
    );
    let ddl = db.scalar("SHOW CREATE TABLE event_archive").await;
    assert!(ddl.contains("TTL"));
}
