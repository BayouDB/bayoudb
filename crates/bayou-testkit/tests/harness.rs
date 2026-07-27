//! The harness's own contract, checked against a real server.
//!
//! `bayou-testkit` is the thing every other integration test trusts, so the
//! claims it makes for itself are the ones nothing else can check. If
//! `Drop` quietly stopped dropping, or migrations quietly stopped being
//! applied, every suite in the workspace would keep passing for a while and
//! then start failing somewhere far away from the cause.
//!
//! The fail-loudly rule is tested in `src/clickhouse.rs` instead, without a
//! stack, so it is covered by the plain `cargo test` CI job too.

use std::time::Duration;

use bayou_core::{Granularity, LabelSet, MetricRow};

/// Ask the server directly, outside any handle, whether a database exists.
///
/// Deliberately not a method on `TestDatabase`: the question that matters is
/// asked *after* the handle is gone.
async fn database_exists(settings: &bayou_testkit::ClickHouseSettings, name: &str) -> bool {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .expect("build a client");
    let response = client
        .post(&settings.url)
        .basic_auth(&settings.user, Some(&settings.password))
        .body(format!(
            "SELECT count() FROM system.databases WHERE name = '{name}' FORMAT TabSeparatedRaw"
        ))
        .send()
        .await
        .unwrap_or_else(|e| panic!("could not reach ClickHouse at {}: {e}", settings.url));
    assert!(response.status().is_success());
    let body = response.text().await.unwrap_or_default();
    match body.trim() {
        "0" => false,
        "1" => true,
        other => panic!("unexpected count for database {name}: {other}"),
    }
}

#[tokio::test]
#[ignore = "requires the local stack: make up"]
async fn a_handle_arrives_named_migrated_and_empty() {
    let db = bayou_testkit::clickhouse().await;

    assert!(db.name().starts_with("bayou_test_"), "{}", db.name());
    assert_ne!(
        db.name(),
        "bayoudb",
        "tests must never target the development database"
    );
    assert!(db.http_url().starts_with("http"), "{}", db.http_url());
    assert_eq!(db.config().database, db.name());

    // Rule one, observed on the server: every shipped migration applied, in an
    // order where 0003's view can name 0002's table.
    let tables = db
        .scalar(
            "SELECT groupArray(name) FROM (
                 SELECT name FROM system.tables
                 WHERE database = currentDatabase() ORDER BY name)",
        )
        .await;
    assert_eq!(tables, "['metrics','metrics_ingest','mv_metrics_ingest']");

    // And it is genuinely fresh — `bayoudb.metrics` holds rows from earlier
    // manual work, and nothing here may see them.
    assert_eq!(db.scalar("SELECT count() FROM metrics").await, "0");
}

/// The rows a handle writes are invisible to a second handle.
#[tokio::test]
#[ignore = "requires the local stack: make up"]
async fn two_handles_in_one_process_do_not_see_each_other() {
    let first = bayou_testkit::clickhouse().await;
    let second = bayou_testkit::clickhouse().await;
    assert_ne!(first.name(), second.name());

    let row = MetricRow::new(
        "isolation",
        1_768_435_200,
        Granularity::BAYOU,
        LabelSet::new(),
        1.0,
    );
    assert!(first.client().write(&[row]).await.is_complete_success());

    assert_eq!(
        first
            .scalar("SELECT countMerge(num_count) FROM metrics")
            .await,
        "1"
    );
    assert_eq!(
        second.scalar("SELECT count() FROM metrics").await,
        "0",
        "a sibling database saw another test's write"
    );
}

/// Rule two, observed from outside: after the handle falls, the database is
/// gone from `system.databases`.
///
/// This is the evidence for "ephemeral" — without it, "the tests clean up
/// after themselves" is a claim about code nobody checked.
#[tokio::test]
#[ignore = "requires the local stack: make up"]
async fn drop_really_removes_the_database_from_the_server() {
    let settings = bayou_testkit::ClickHouseSettings::from_env();

    let name = {
        let db = bayou_testkit::clickhouse().await;
        let name = db.name().to_owned();
        assert!(
            database_exists(&settings, &name).await,
            "{name} should exist while its handle is alive"
        );
        // Write something, so this is not merely dropping an empty database.
        let row = MetricRow::new(
            "teardown",
            1_768_435_200,
            Granularity::BAYOU,
            LabelSet::new(),
            1.0,
        );
        assert!(db.client().write(&[row]).await.is_complete_success());
        name
    };

    assert!(
        !database_exists(&settings, &name).await,
        "{name} outlived its handle — every run would leak one"
    );
}

/// Teardown survives the test failing, which is the case RAII exists for.
#[tokio::test]
#[ignore = "requires the local stack: make up"]
async fn drop_removes_the_database_even_when_the_test_panics() {
    let settings = bayou_testkit::ClickHouseSettings::from_env();
    let (sender, receiver) = std::sync::mpsc::channel();

    let joined = tokio::spawn(async move {
        let db = bayou_testkit::clickhouse().await;
        sender.send(db.name().to_owned()).expect("report the name");
        panic!("a test failing with a live handle");
    })
    .await;

    assert!(joined.unwrap_err().is_panic());
    let name = receiver.recv().expect("the name of the created database");
    assert!(
        !database_exists(&settings, &name).await,
        "{name} leaked because the test panicked — a failing suite would fill \
         the server with debris"
    );
}
