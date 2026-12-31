mod support;
use bayou_engine::grpc::v1::{
    Delivery, PublishRequest, ingest_service_client::IngestServiceClient,
};
use tonic::{Code, Request, codec::CompressionEncoding};

fn request(json: impl Into<prost::bytes::Bytes>) -> Request<PublishRequest> {
    let mut r = Request::new(PublishRequest {
        json: json.into(),
        ack: 0,
    });
    r.metadata_mut().insert(
        "authorization",
        format!("Bearer {}", support::TEST_API_KEY).parse().unwrap(),
    );
    r
}

#[tokio::test]
#[ignore = "requires ClickHouse"]
async fn grpc_ingestion() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;
    let mut client = IngestServiceClient::connect(engine.endpoint())
        .await
        .unwrap()
        .send_compressed(CompressionEncoding::Gzip);
    let error = client.publish(PublishRequest::default()).await.unwrap_err();
    assert_eq!(error.code(), Code::Unauthenticated);
    let error = client.publish(request("invalid")).await.unwrap_err();
    assert_eq!(error.code(), Code::InvalidArgument);
    let body = r#"[{"other":42.5},false,{}]"#;
    let report = client.publish(request(body)).await.unwrap().into_inner();
    let (status, http) = engine.ingest(body).await;
    assert_eq!(status, 200);
    assert_eq!(report.delivery(), Delivery::NothingToWrite);
    assert_eq!(report.accepted, 2);
    assert_eq!(http["accepted"], report.accepted);
    assert_eq!(report.rejected[0].index, 1);
    assert_eq!(http["rejected"][0]["code"], report.rejected[0].code);
    let over = format!("[{}]", vec!["{}"; 10001].join(","));
    assert_eq!(
        client.publish(request(over)).await.unwrap_err().code(),
        Code::ResourceExhausted
    );
}

#[tokio::test]
#[ignore = "requires ClickHouse"]
async fn grpc_write() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;
    let mut client = IngestServiceClient::connect(engine.endpoint())
        .await
        .unwrap();
    let result = client
        .publish(request(r#"[{"value":42.5},null]"#))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(result.delivery(), Delivery::Committed);
    assert_eq!(result.groups[0].event_indices, [0]);
    assert_eq!(result.rejected[0].index, 1);
    support::Aggregates::read(&db)
        .await
        .assert_is(1, 42.5, 42.5, 42.5, 42.5);
}

#[tokio::test]
#[ignore = "requires ClickHouse"]
async fn limit_and_ack_errors_are_stable() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;
    let mut client = IngestServiceClient::connect(engine.endpoint())
        .await
        .unwrap();
    let mut invalid = request("{}");
    invalid.get_mut().ack = 17;
    assert_eq!(
        client.publish(invalid).await.unwrap_err().message(),
        "invalid_ack"
    );
    let max = bayou_engine::MAX_BODY_BYTES;
    let exact = format!("{{}}{}", " ".repeat(max - 2));
    assert_eq!(
        client
            .publish(request(exact))
            .await
            .unwrap()
            .get_ref()
            .accepted,
        1
    );
    for gzip in [false, true] {
        let mut sender = if gzip {
            client.clone().send_compressed(CompressionEncoding::Gzip)
        } else {
            client.clone()
        };
        for size in [max + 1, max + 128 * 1024] {
            let payload = prost::bytes::Bytes::from(vec![b' '; size]);
            if size == max + 128 * 1024 {
                // Exceeds tonic's frame limit (inflated limit with gzip).
                let anonymous = request(payload.clone()).into_inner();
                assert_eq!(
                    sender.publish(anonymous).await.unwrap_err().code(),
                    Code::Unauthenticated
                );
            }
            let err = sender.publish(request(payload)).await.unwrap_err();
            assert_eq!(err.code(), Code::ResourceExhausted);
            assert_eq!(err.message(), "body_too_large");
        }
    }
}

#[test]
fn delivery_report_preserves_failure_details() {
    use bayou_engine::{
        GroupReport, IngestReport, RetryAdvice, UnwritableRow, grpc::v1::PublishResponse,
    };
    let group = |id: &str, retryable: Option<bool>| GroupReport {
        group: id.to_owned(),
        partition: "202612".into(),
        event_indices: vec![1, 3],
        committed: retryable.is_none(),
        buffered: false,
        retryable,
        error_kind: retryable.map(|_| "server"),
    };
    let mut report = IngestReport {
        accepted: 4,
        rejected: vec![],
        rows: 7,
        groups: vec![
            group("g0", None),
            group("g1", Some(true)),
            group("g2", Some(false)),
        ],
        unwritable_rows: vec![UnwritableRow {
            event_index: 2,
            code: "too_large",
            message: "row is too large".into(),
        }],
        retry: Some(RetryAdvice {
            event_indices: vec![1, 3],
            note: "duplicates possible",
        }),
        diagnostics: None,
    };
    let wire = PublishResponse::from(report.clone());
    assert_eq!(wire.delivery(), Delivery::Partial);
    assert_eq!(wire.groups[0].retryable, None);
    assert_eq!(wire.groups[1].retryable, Some(true));
    assert_eq!(wire.groups[2].retryable, Some(false));
    assert_eq!(wire.groups[2].error_kind.as_deref(), Some("server"));
    assert_eq!(wire.groups[1].event_indices, [1, 3]);
    assert_eq!(wire.unwritable_rows[0].event_index, 2);
    assert_eq!(wire.unwritable_rows[0].code, "too_large");
    let retry = wire.retry.unwrap();
    assert_eq!(retry.event_indices, [1, 3]);
    assert_eq!(retry.note, "duplicates possible");
    report.groups.remove(0);
    assert_eq!(
        PublishResponse::from(report.clone()).delivery(),
        Delivery::NothingSubmitted
    );
    report.groups.clear();
    report.retry = None;
    assert_eq!(
        PublishResponse::from(report).delivery(),
        Delivery::AllRowsUnwritable
    );
}
