use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::get;
use bayou_clickhouse::{ClickHouseConfig, MetricWriter};
use bayou_core::DescriptorId;
use bayou_engine::batch::Batch;
use bayou_engine::snapshot::SnapshotState;
use bayou_engine::{EngineState, PollOutcome, SnapshotClient, SyncConfig, evaluate_batch, router};
use reqwest::Url;

#[derive(Clone)]
struct MockState {
    response: Arc<Mutex<(StatusCode, String, String)>>,
    headers: Arc<Mutex<Vec<HeaderMap>>>,
}

async fn snapshot(State(state): State<MockState>, headers: HeaderMap) -> Response {
    state.headers.lock().unwrap().push(headers);
    let (status, etag, body) = state.response.lock().unwrap().clone();
    (status, [("etag", etag)], body).into_response()
}

async fn mock_server() -> (Url, MockState, tokio::task::JoinHandle<()>) {
    let state = MockState {
        response: Arc::new(Mutex::new((
            StatusCode::OK,
            "\"bayou-snapshot-1\"".to_owned(),
            valid_snapshot(1),
        ))),
        headers: Arc::new(Mutex::new(Vec::new())),
    };
    let app = Router::new()
        .route("/api/engine/snapshot", get(snapshot))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (
        Url::parse(&format!("http://{addr}/api/engine/snapshot")).unwrap(),
        state,
        task,
    )
}

fn valid_snapshot(version: u64) -> String {
    v5_snapshot(version, r#"{"path":"eventName"}"#, "")
}

fn valid_snapshot_with_hash(version: u64, sha256: &str) -> String {
    v5_snapshot(version, r#"{"path":"eventName"}"#, "").replace(
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        sha256,
    )
}

fn valid_indexed_snapshot(version: u64) -> String {
    v5_snapshot(
        version,
        r#"{"path":"kind","expected":{"type":"string","value":"checkout"}}"#,
        "",
    )
}

fn valid_array_snapshot(version: u64) -> String {
    v5_snapshot(version, r#"{"path":"eventName"}"#, "")
        .replace(
            r#""valueExpression":"payload.value""#,
            r#""valueExpression":"item.value""#,
        )
        .replace(
            r#""rowSource":{"kind":"event"}"#,
            r#""rowSource":{"kind":"array","expression":"payload.data"}"#,
        )
        .replace(
            r#""labels":[{"name":"region","path":"payload.region","source":"event"}]"#,
            r#""labels":[{"name":"appName","path":"appName","source":"event"},{"name":"region","path":"region","source":"item"}]"#,
        )
}

/// `selectors_json` is the descriptor's selector list; `association_suffix` is
/// spliced inside the definition's single association object, so `""` is the
/// unbound association ("every value on that index") and `,"keyBinding":[…]`
/// is a bound one.
fn v5_snapshot(version: u64, selectors_json: &str, association_suffix: &str) -> String {
    format!(
        r#"{{"schemaVersion":6, "storage": null,"snapshotVersion":"{version}","tenants":[{{"tenantId":"default","descriptors":[{{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","selectors":[{selectors_json}]}}],"definitions":[{{"definitionId":"11111111-1111-1111-1111-111111111111","metricId":"22222222-2222-2222-2222-222222222222","version":1,"valueExpression":"payload.value","filterExpression":null,"valueType":"numeric","granularitySeconds":30,"rowSource":{{"kind":"event"}},"descriptors":[{{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"{association_suffix}}}],"labels":[{{"name":"region","path":"payload.region","source":"event"}}],"timestampSource":{{"kind":"field","path":"payload.timestamp","encoding":"epochMillis","onFailure":"rejectOutput"}}}}],"ingestionApiKeys":[{{"id":"33333333-3333-3333-3333-333333333333","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}]}}]}}"#
    )
}

fn sha256(value: &str) -> String {
    use sha2::{Digest as _, Sha256};
    Sha256::digest(value.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[tokio::test]
async fn sends_service_auth_and_etag_then_swaps_a_fully_built_snapshot() {
    let (url, mock, task) = mock_server().await;
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "deployment-secret".to_owned(),
    });
    let state = SnapshotState::empty();

    let outcome = client.poll_once(&state).await.unwrap();

    assert_eq!(outcome, PollOutcome::Swapped { version: 1 });
    let loaded = state.load();
    assert_eq!(loaded.version.get(), 1);
    assert_eq!(loaded.tenants["default"].schedule.definition_count(), 1);
    assert_eq!(loaded.tenants["default"].ingestion_api_keys.len(), 1);
    let headers = mock.headers.lock().unwrap();
    assert_eq!(headers[0]["authorization"], "Bearer deployment-secret");
    assert_eq!(headers[0]["if-none-match"], "\"bayou-snapshot-0\"");
    task.abort();
}

#[tokio::test]
async fn schema_v5_builds_the_descriptor_index_from_the_control_plane_wire_shape() {
    let (url, mock, task) = mock_server().await;
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-7\"".to_owned(),
        valid_indexed_snapshot(7),
    );
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let state = SnapshotState::empty();

    assert_eq!(
        client.poll_once(&state).await.unwrap(),
        PollOutcome::Swapped { version: 7 }
    );
    let loaded = state.load();
    assert_eq!(loaded.tenants["default"].schedule.definition_count(), 1);
    assert!(matches!(
        loaded.tenants["default"].schedule.as_ref(),
        bayou_engine::snapshot::RuntimeSchedule::Indexed { .. }
    ));
    task.abort();
}

#[tokio::test]
async fn schema_v5_array_row_source_evaluates_indexed_rows_after_poll() {
    let (url, mock, task) = mock_server().await;
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-8\"".to_owned(),
        valid_array_snapshot(8),
    );
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let state = SnapshotState::empty();

    assert_eq!(
        client.poll_once(&state).await.unwrap(),
        PollOutcome::Swapped { version: 8 }
    );
    let loaded = state.load();
    let batch = Batch::parse(
        br#"[{"eventName":"checkout","appName":"foo","payload":{"data":[{"value":5,"region":"A"},{"value":12,"region":"B"}],"timestamp":1000}}]"#,
    )
    .unwrap();
    let extracted =
        evaluate_batch(&loaded.tenants["default"].schedule, batch.events(), 99).unwrap();
    assert_eq!(extracted.rows.len(), 2);
    assert_eq!(extracted.row_events, vec![0, 0]);
    assert_eq!(
        extracted.rows[0].value(),
        &bayou_core::MetricValue::Numeric(5.0)
    );
    assert_eq!(
        extracted.rows[1].value(),
        &bayou_core::MetricValue::Numeric(12.0)
    );
    assert_eq!(extracted.rows[0].labels().get("appName"), Some("foo"));
    assert_eq!(extracted.rows[0].labels().get("region"), Some("A"));
    assert_eq!(extracted.rows[1].labels().get("region"), Some("B"));
    task.abort();
}

#[tokio::test]
async fn a_malformed_v5_refresh_preserves_the_complete_last_known_good_index() {
    let (url, mock, task) = mock_server().await;
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-1\"".to_owned(),
        valid_indexed_snapshot(1),
    );
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let state = SnapshotState::empty();
    client.poll_once(&state).await.unwrap();
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-2\"".to_owned(),
        valid_indexed_snapshot(2).replace(
            r#""selectors":[{"path":"kind","expected":{"type":"string","value":"checkout"}}]"#,
            r#""selectors":[]"#,
        ),
    );

    assert!(client.poll_once(&state).await.is_err());
    let retained = state.load();
    assert_eq!(retained.version.get(), 1);
    assert_eq!(retained.tenants["default"].schedule.definition_count(), 1);
    assert!(matches!(
        retained.tenants["default"].schedule.as_ref(),
        bayou_engine::snapshot::RuntimeSchedule::Indexed { .. }
    ));
    task.abort();
}

#[tokio::test]
async fn a_key_add_and_revoke_become_local_auth_changes_after_atomic_polls() {
    let old_key = "byu_old_key";
    let new_key = "byu_new_key";
    let (url, mock, task) = mock_server().await;
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-1\"".to_owned(),
        valid_snapshot_with_hash(1, &sha256(old_key)),
    );
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let writer = MetricWriter::new(ClickHouseConfig {
        url: "http://127.0.0.1:1".to_owned(),
        ..ClickHouseConfig::default()
    })
    .unwrap();
    let engine = EngineState::new(writer);
    let runtime_state = engine.snapshot_state();
    client.poll_once(&runtime_state).await.unwrap();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let engine_task = tokio::spawn(async move {
        let _ = axum::serve(listener, router(engine)).await;
    });
    let http = reqwest::Client::new();
    let post = |key: &'static str| {
        let http = http.clone();
        async move {
            http.post(format!("http://{addr}/ingest"))
                .bearer_auth(key)
                .body("not json")
                .send()
                .await
                .unwrap()
                .status()
        }
    };

    assert_eq!(post(old_key).await, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(post(new_key).await, StatusCode::UNAUTHORIZED);

    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-2\"".to_owned(),
        valid_snapshot_with_hash(2, &sha256(new_key)),
    );
    client.poll_once(&runtime_state).await.unwrap();

    assert_eq!(post(old_key).await, StatusCode::UNAUTHORIZED);
    assert_eq!(post(new_key).await, StatusCode::SERVICE_UNAVAILABLE);
    engine_task.abort();
    task.abort();
}

#[tokio::test]
async fn a_304_retains_the_current_snapshot() {
    let (url, mock, task) = mock_server().await;
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let state = SnapshotState::empty();
    client.poll_once(&state).await.unwrap();
    *mock.response.lock().unwrap() = (
        StatusCode::NOT_MODIFIED,
        "\"bayou-snapshot-1\"".to_owned(),
        String::new(),
    );

    assert_eq!(
        client.poll_once(&state).await.unwrap(),
        PollOutcome::NotModified
    );
    assert_eq!(state.load().version.get(), 1);
    task.abort();
}

#[tokio::test]
async fn a_held_request_snapshot_stays_whole_across_a_concurrent_swap() {
    let (url, mock, task) = mock_server().await;
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let state = SnapshotState::empty();
    client.poll_once(&state).await.unwrap();
    let held_by_request = state.load();
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-2\"".to_owned(),
        valid_snapshot(2),
    );

    client.poll_once(&state).await.unwrap();

    assert_eq!(held_by_request.version.get(), 1);
    assert_eq!(
        held_by_request.tenants["default"]
            .schedule
            .definition_count(),
        1
    );
    assert_eq!(state.load().version.get(), 2);
    assert_eq!(
        state.load().tenants["default"].schedule.definition_count(),
        1
    );
    task.abort();
}

#[tokio::test]
async fn an_unbuildable_refresh_preserves_last_known_good() {
    let (url, mock, task) = mock_server().await;
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let state = SnapshotState::empty();
    client.poll_once(&state).await.unwrap();
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-2\"".to_owned(),
        valid_snapshot(2).replace("\"granularitySeconds\":30", "\"granularitySeconds\":0"),
    );

    assert!(client.poll_once(&state).await.is_err());
    let retained = state.load();
    assert_eq!(retained.version.get(), 1);
    assert_eq!(retained.tenants["default"].schedule.definition_count(), 1);
    task.abort();
}

#[tokio::test]
async fn an_expression_that_does_not_compile_preserves_last_known_good() {
    let (url, mock, task) = mock_server().await;
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let state = SnapshotState::empty();
    client.poll_once(&state).await.unwrap();
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-2\"".to_owned(),
        valid_snapshot(2).replace("\"payload.value\"", "\"payload +\""),
    );

    assert!(client.poll_once(&state).await.is_err());
    assert_eq!(state.load().version.get(), 1);
    task.abort();
}

#[tokio::test]
async fn oversized_snapshots_are_rejected_before_deserialization() {
    let (url, mock, task) = mock_server().await;
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-2\"".to_owned(),
        "x".repeat(bayou_engine::poller::MAX_SNAPSHOT_BYTES + 1),
    );
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let error = client.poll_once(&SnapshotState::empty()).await.unwrap_err();
    assert!(matches!(
        error,
        bayou_engine::SnapshotPollError::ResponseTooLarge
    ));
    task.abort();
}

#[tokio::test]
async fn redirects_are_not_followed_with_the_service_credential() {
    let target_hits = Arc::new(AtomicUsize::new(0));
    let hits = target_hits.clone();
    let app = Router::new()
        .route(
            "/api/engine/snapshot",
            get(|| async { Redirect::temporary("/credential-target") }),
        )
        .route(
            "/credential-target",
            get(move || {
                let hits = hits.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    StatusCode::OK
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: Url::parse(&format!("http://{addr}/api/engine/snapshot")).unwrap(),
        token: "must-not-be-forwarded".to_owned(),
    });

    let error = client.poll_once(&SnapshotState::empty()).await.unwrap_err();
    assert!(matches!(
        error,
        bayou_engine::SnapshotPollError::HttpStatus(StatusCode::TEMPORARY_REDIRECT)
    ));
    assert_eq!(target_hits.load(Ordering::SeqCst), 0);
    task.abort();
}

#[tokio::test]
async fn a_control_plane_outage_preserves_last_known_good() {
    let (url, _mock, task) = mock_server().await;
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let state = SnapshotState::empty();
    client.poll_once(&state).await.unwrap();
    task.abort();
    task.await.ok();

    assert!(client.poll_once(&state).await.is_err());
    assert_eq!(state.load().version.get(), 1);
    assert_eq!(
        state.load().tenants["default"].schedule.definition_count(),
        1
    );
}

#[tokio::test]
async fn a_definition_index_binding_installs_from_the_control_plane_wire_shape() {
    let (url, mock, task) = mock_server().await;
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-9\"".to_owned(),
        v5_snapshot(
            9,
            r#"{"path":"kind"}"#,
            r#","keyBinding":[{"path":"kind","values":[{"type":"string","value":"checkout"},{"type":"string","value":"refund"}]}]"#,
        ),
    );
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let state = SnapshotState::empty();

    assert_eq!(
        client.poll_once(&state).await.unwrap(),
        PollOutcome::Swapped { version: 9 }
    );
    let loaded = state.load();
    assert_eq!(loaded.tenants["default"].schedule.definition_count(), 1);
    let bayou_engine::snapshot::RuntimeSchedule::Indexed { index, .. } =
        loaded.tenants["default"].schedule.as_ref();
    // A binding that failed to survive the wire seam would degrade to "every
    // value on this index" — `(1, 0)` — which is silent and exactly the bug
    // index bindings exist to prevent.
    assert_eq!(
        index.descriptor_fan_out(DescriptorId::from_u128(u128::from_be_bytes([0xaa; 16]))),
        (0, 1),
        "the association must install as a bound group"
    );
    task.abort();
}

#[tokio::test]
async fn a_binding_on_a_match_selector_preserves_last_known_good() {
    let (url, mock, task) = mock_server().await;
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-1\"".to_owned(),
        valid_indexed_snapshot(1),
    );
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let state = SnapshotState::empty();
    client.poll_once(&state).await.unwrap();
    // `kind` is a match selector here, so the definition's value for it is
    // already pinned. A binding on it could only agree redundantly or
    // contradict and silently schedule nothing, so the refresh must be refused
    // outright rather than installed as a definition that never fires.
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-2\"".to_owned(),
        v5_snapshot(
            2,
            r#"{"path":"kind","expected":{"type":"string","value":"checkout"}}"#,
            r#","keyBinding":[{"path":"kind","values":[{"type":"string","value":"checkout"}]}]"#,
        ),
    );

    assert!(client.poll_once(&state).await.is_err());
    let retained = state.load();
    assert_eq!(retained.version.get(), 1);
    assert_eq!(retained.tenants["default"].schedule.definition_count(), 1);
    assert!(matches!(
        retained.tenants["default"].schedule.as_ref(),
        bayou_engine::snapshot::RuntimeSchedule::Indexed { .. }
    ));
    task.abort();
}

#[tokio::test]
async fn storage_readiness_recovers_on_304_and_does_not_block_key_revocation() {
    use axum::body::Bytes;
    use axum::{http::Uri, routing::any};
    use std::sync::atomic::AtomicBool;
    let available = Arc::new(AtomicBool::new(false));
    let backend = Router::new().route(
        "/",
        any({
            let available = available.clone();
            move |uri: Uri, body: Bytes| {
                let available = available.clone();
                async move {
                    if !available.load(Ordering::Relaxed) {
                        return (StatusCode::SERVICE_UNAVAILABLE, "offline").into_response();
                    }
                    let url = reqwest::Url::parse(&format!("http://localhost{uri}")).unwrap();
                    let sql = format!(
                        "{} {}",
                        String::from_utf8_lossy(&body),
                        url.query_pairs()
                            .find(|(name, _)| name == "query")
                            .map(|(_, query)| query.into_owned())
                            .unwrap_or_default()
                    );
                    let text = if sql.contains("create_table_query") {
                        "quantilesDDState(0.01, 0.5)(value)"
                    } else if sql.contains("count()") {
                        "11"
                    } else {
                        "1"
                    };
                    (StatusCode::OK, text).into_response()
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let destination = format!("http://{}", listener.local_addr().unwrap());
    let backend_task = tokio::spawn(async move {
        axum::serve(listener, backend).await.unwrap();
    });
    let (url, mock, task) = mock_server().await;
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".to_owned(),
    });
    let state = SnapshotState::empty();
    let mut body: serde_json::Value = serde_json::from_str(&valid_snapshot(1)).unwrap();
    body["storage"] = serde_json::json!({ "connectionId": "11111111-2222-4333-8444-555555555555", "revision": 1, "schemaVersion": 4, "url": destination, "database": "bayou", "username": "user", "password": "never-log-this" });
    mock.response.lock().unwrap().2 = body.to_string();
    client.poll_once(&state).await.unwrap();
    let old = state.load();
    let storage = old.storage.as_ref().unwrap();
    assert!(!storage.is_ready());
    assert!(!format!("{old:?}").contains("never-log-this"));
    body["snapshotVersion"] = "2".into();
    body["ingestionApiKeys"] = serde_json::json!([]);
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-2\"".into(),
        body.to_string(),
    );
    client.poll_once(&state).await.unwrap();
    assert!(state.load().ingestion_api_keys.is_empty());
    assert!(!old.tenants["default"].ingestion_api_keys.is_empty());
    assert!(Arc::ptr_eq(storage, state.load().storage.as_ref().unwrap()));
    *mock.response.lock().unwrap() = (
        StatusCode::NOT_MODIFIED,
        "\"bayou-snapshot-2\"".into(),
        String::new(),
    );
    available.store(true, Ordering::Relaxed);
    client.poll_once(&state).await.unwrap();
    assert!(storage.is_ready());
    body["snapshotVersion"] = "3".into();
    body["storage"]["revision"] = 2.into();
    body["storage"]["password"] = "rotated-secret".into();
    *mock.response.lock().unwrap() = (
        StatusCode::OK,
        "\"bayou-snapshot-3\"".into(),
        body.to_string(),
    );
    client.poll_once(&state).await.unwrap();
    let next = state.load();
    assert!(!Arc::ptr_eq(storage, next.storage.as_ref().unwrap()));
    assert_eq!(storage.connection.revision, 1);
    assert_eq!(next.storage.as_ref().unwrap().connection.revision, 2);
    assert!(next.storage.as_ref().unwrap().is_ready());
    backend_task.abort();
    task.abort();
}

#[tokio::test]
async fn snapshot_v5_requires_an_explicit_storage_field() {
    let (url, mock, task) = mock_server().await;
    mock.response.lock().unwrap().2 = valid_snapshot(1).replace("\"storage\": null,", "");
    let client = SnapshotClient::new(SyncConfig {
        snapshot_url: url,
        token: "secret".into(),
    });
    assert!(client.poll_once(&SnapshotState::empty()).await.is_err());
    task.abort();
}
