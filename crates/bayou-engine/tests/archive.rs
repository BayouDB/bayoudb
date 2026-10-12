mod support;

use bayou_core::{
    CompiledDefinition, CompiledDescriptor, DefinitionRegistration, DescriptorAssociation,
    DescriptorId, DescriptorResolver, DescriptorSelector, Granularity, RowSource, RuntimeIndex,
    ValueType,
};
use bayou_engine::{IngestionApiKeyHash, METRIC_ID, snapshot::RuntimeSnapshot};
use uuid::Uuid;

fn snapshot(archive: bool) -> RuntimeSnapshot {
    let id = DescriptorId::from_u128(1);
    let descriptor =
        CompiledDescriptor::compile(id, vec![DescriptorSelector::key("$.value").unwrap()]).unwrap();
    let definition = CompiledDefinition::compile(
        Uuid::from_u128(2),
        METRIC_ID,
        1,
        "value",
        None,
        ValueType::Numeric,
        Granularity::BAYOU,
        RowSource::Event,
    )
    .unwrap();
    let mut snapshot = RuntimeSnapshot::new_indexed(
        1,
        DescriptorResolver::compile(&[descriptor]).unwrap(),
        RuntimeIndex::build(
            [id],
            vec![DefinitionRegistration {
                definition,
                associations: vec![DescriptorAssociation::every(id)],
            }],
        )
        .unwrap(),
        vec![IngestionApiKeyHash::hash(support::TEST_API_KEY)],
    );
    if archive {
        snapshot.archive_retention.insert(id, 1);
    }
    snapshot
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn archive_failure_prevents_metric_writes_but_disabled_archiving_needs_no_archive() {
    let db = bayou_testkit::clickhouse().await;
    db.query("DROP TABLE event_archive SYNC").await;
    let engine =
        support::TestEngine::start_with_runtime_snapshot(db.config(), snapshot(true)).await;
    let (status, body) = engine.ingest(r#"{"value":42.5}"#).await;
    assert_eq!(status, 503, "{body}");
    assert_eq!(body["error"]["code"], "archive_write_failed");
    assert_eq!(
        db.scalar("SELECT countMerge(num_count) FROM metrics").await,
        "0"
    );
    drop(engine);

    let engine =
        support::TestEngine::start_with_runtime_snapshot(db.config(), snapshot(false)).await;
    let (status, body) = engine.ingest(r#"{"value":42.5}"#).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        db.scalar("SELECT sumMerge(num_sum) FROM metrics").await,
        "42.5"
    );
}
