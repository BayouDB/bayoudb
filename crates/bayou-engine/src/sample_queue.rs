//! Bounded, best-effort sample dispatch kept off the producer acknowledgement path.

use std::sync::mpsc::{SyncSender, TrySendError, sync_channel};

use bayou_clickhouse::{SampleRow, SampleWriter};

use crate::sampling::{Reservation, SamplingLimiter};
use crate::telemetry;

/// Bounds retained raw payloads waiting for ClickHouse independently of request concurrency.
pub const SAMPLE_QUEUE_CAPACITY: usize = 64;

type PlannedSample = (SampleRow, Reservation);

#[derive(Clone)]
pub struct SampleQueue {
    sender: SyncSender<(SampleWriter, Vec<PlannedSample>, bool)>,
    limiter: SamplingLimiter,
}

impl SampleQueue {
    pub fn new(limiter: SamplingLimiter) -> Self {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build sample writer runtime");
        Self::with_writer(limiter, move |writer, rows| {
            runtime
                .block_on(writer.write(rows))
                .map_err(|error| error.to_string())
        })
    }

    fn with_writer<F>(limiter: SamplingLimiter, write: F) -> Self
    where
        F: Fn(&SampleWriter, &[SampleRow]) -> Result<(), String> + Send + 'static,
    {
        let (sender, receiver) =
            sync_channel::<(SampleWriter, Vec<PlannedSample>, bool)>(SAMPLE_QUEUE_CAPACITY);
        let worker_limiter = limiter.clone();
        #[cfg(test)]
        let dispatch = tracing::dispatcher::get_default(Clone::clone);
        std::thread::Builder::new()
            .name("bayou-sample-writer".to_owned())
            .spawn(move || {
                #[cfg(test)]
                let _guard = tracing::dispatcher::set_default(&dispatch);
                while let Ok((writer, samples, emit)) = receiver.recv() {
                    let rows: Vec<_> = samples.iter().map(|(row, _)| row.clone()).collect();
                    match write(&writer, &rows) {
                        Ok(()) => {
                            if emit {
                                telemetry::record_samples_written(rows.len());
                            }
                        }
                        Err(error) => {
                            for (_, reservation) in samples {
                                worker_limiter.release(reservation);
                            }
                            if emit {
                                telemetry::record_sample_write_failure(rows.len());
                            }
                            tracing::warn!(
                                samples = rows.len(),
                                error,
                                "best-effort sample write failed"
                            );
                        }
                    }
                }
            })
            .expect("spawn bounded sample writer worker");
        Self { sender, limiter }
    }

    /// Transfers ownership to the worker without waiting for ClickHouse.
    pub fn enqueue(&self, writer: SampleWriter, samples: Vec<PlannedSample>, emit: bool) {
        if samples.is_empty() {
            return;
        }
        if let Err(error) = self.sender.try_send((writer, samples, emit)) {
            let samples = match error {
                TrySendError::Full((_, samples, _))
                | TrySendError::Disconnected((_, samples, _)) => samples,
            };
            let count = samples.len();
            for (_, reservation) in samples {
                self.limiter.release(reservation);
            }
            if emit {
                telemetry::record_sample_write_failure(count);
            }
            tracing::warn!(
                samples = count,
                "best-effort sample queue unavailable; reservations released"
            );
        }
    }
}

#[cfg(test)]
impl SampleQueue {
    pub(crate) fn blocking_for_test(
        limiter: SamplingLimiter,
        started: std::sync::mpsc::SyncSender<()>,
        release: std::sync::mpsc::Receiver<()>,
    ) -> Self {
        let release = std::sync::Mutex::new(release);
        Self::with_writer(limiter, move |_, _| {
            let _ = started.send(());
            let _ = release.lock().unwrap().recv();
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sampling::QuotaRoot;

    fn sample() -> SampleRow {
        SampleRow {
            tenant_id: "default".to_owned(),
            scope_kind: bayou_clickhouse::SampleScopeKind::Unmatched,
            scope_id: uuid::Uuid::from_u128(1),
            key_hash: 7,
            key_values: std::collections::BTreeMap::new(),
            sampled_at_millis: 1,
            sample_id: uuid::Uuid::from_u128(2),
            payload: "{}".to_owned(),
            expires_at_millis: 2,
        }
    }

    #[tokio::test]
    async fn queued_batches_keep_the_credentials_selected_when_enqueued() {
        use axum::{Router, http::HeaderMap, routing::post};
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let backend = Router::new().route(
            "/",
            post(move |headers: HeaderMap| {
                let sent = sent.clone();
                async move {
                    sent.send(
                        headers
                            .get("authorization")
                            .unwrap()
                            .to_str()
                            .unwrap()
                            .to_owned(),
                    )
                    .unwrap();
                    ""
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            axum::serve(listener, backend).await.unwrap();
        });
        let limiter = SamplingLimiter::default();
        let queue = SampleQueue::new(limiter.clone());
        for (index, user) in ["old", "new"].into_iter().enumerate() {
            let writer = SampleWriter::new(bayou_clickhouse::ClickHouseConfig {
                url: url.clone(),
                user: user.into(),
                password: "secret".into(),
                ..Default::default()
            })
            .unwrap();
            let scope = QuotaRoot::Unmatched(uuid::Uuid::from_u128(index as u128 + 1));
            queue.enqueue(
                writer,
                vec![(sample(), limiter.reserve_at(scope, 7, 1).unwrap())],
                true,
            );
        }
        for expected in ["Basic b2xkOnNlY3JldA==", "Basic bmV3OnNlY3JldA=="] {
            assert_eq!(
                tokio::time::timeout(std::time::Duration::from_secs(2), received.recv())
                    .await
                    .unwrap()
                    .unwrap(),
                expected
            );
        }
        task.abort();
    }

    #[test]
    fn a_full_queue_releases_the_rejected_batch_immediately() {
        let limiter = SamplingLimiter::default();
        let (started_tx, started_rx) = std::sync::mpsc::sync_channel(1);
        let (release_tx, release_rx) = std::sync::mpsc::sync_channel(1);
        let queue = SampleQueue::blocking_for_test(limiter.clone(), started_tx, release_rx);

        let first_scope = QuotaRoot::Unmatched(uuid::Uuid::from_u128(10));
        queue.enqueue(
            SampleWriter::new(bayou_clickhouse::ClickHouseConfig::default()).unwrap(),
            vec![(sample(), limiter.reserve_at(first_scope, 7, 1).unwrap())],
            true,
        );
        started_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .unwrap();
        for id in 0..SAMPLE_QUEUE_CAPACITY as u128 {
            let scope = QuotaRoot::Unmatched(uuid::Uuid::from_u128(id + 100));
            queue.enqueue(
                SampleWriter::new(bayou_clickhouse::ClickHouseConfig::default()).unwrap(),
                vec![(sample(), limiter.reserve_at(scope, 7, 1).unwrap())],
                true,
            );
        }

        let overflow_scope = QuotaRoot::Unmatched(uuid::Uuid::from_u128(999));
        queue.enqueue(
            SampleWriter::new(bayou_clickhouse::ClickHouseConfig::default()).unwrap(),
            vec![(sample(), limiter.reserve_at(overflow_scope, 7, 1).unwrap())],
            true,
        );
        assert!(
            limiter.reserve_at(overflow_scope, 7, 2).is_ok(),
            "queue-full path retained a reservation it did not accept"
        );
        release_tx.send(()).unwrap();
    }

    #[test]
    fn internal_samples_are_written_and_failed_reservations_released_without_metrics() {
        use crate::telemetry::capture::{SAMPLE_WRITE_FAILURES, SAMPLES_WRITTEN, capture_with};
        use std::sync::mpsc::RecvTimeoutError;
        use std::time::Duration;
        for emit in [false, true] {
            let limiter = SamplingLimiter::default();
            let scope = QuotaRoot::Unmatched(uuid::Uuid::from_u128(1));
            let (recorded, ()) = capture_with(
                tracing_subscriber::EnvFilter::new("bayou::metrics=info"),
                || {
                    let (tx, rx) = sync_channel(2);
                    let queue = SampleQueue::with_writer(limiter.clone(), move |_, rows| {
                        tx.send(rows[0].key_hash).unwrap();
                        if rows[0].key_hash == 7 {
                            Ok(())
                        } else {
                            Err("injected failure".into())
                        }
                    });
                    for key_hash in [7, 8] {
                        queue.enqueue(
                            SampleWriter::new(Default::default()).unwrap(),
                            vec![(
                                SampleRow {
                                    key_hash,
                                    ..sample()
                                },
                                limiter.reserve_at(scope, key_hash, 1).unwrap(),
                            )],
                            emit,
                        );
                    }
                    drop(queue);
                    let timeout = Duration::from_secs(2);
                    assert_eq!(rx.recv_timeout(timeout), Ok(7));
                    assert_eq!(rx.recv_timeout(timeout), Ok(8));
                    // The worker drops its writer after recording both outcomes.
                    assert_eq!(
                        rx.recv_timeout(timeout),
                        Err(RecvTimeoutError::Disconnected)
                    );
                },
            );
            assert!(limiter.reserve_at(scope, 7, 2).is_err());
            assert!(limiter.reserve_at(scope, 8, 2).is_ok());
            assert_eq!(recorded.u64(SAMPLES_WRITTEN), emit.then_some(1));
            assert_eq!(recorded.u64(SAMPLE_WRITE_FAILURES), emit.then_some(1));
        }
    }

    #[test]
    fn failed_product_write_releases_its_actual_reservation() {
        let limiter = SamplingLimiter::default();
        let scope = QuotaRoot::Unmatched(uuid::Uuid::from_u128(1));
        let reservation = limiter.reserve_at(scope, 7, 1).unwrap();
        let (failed_tx, failed_rx) = std::sync::mpsc::sync_channel(1);
        let queue = SampleQueue::with_writer(limiter.clone(), move |_, _| {
            let _ = failed_tx.send(());
            Err("injected sample failure".to_owned())
        });
        queue.enqueue(
            SampleWriter::new(bayou_clickhouse::ClickHouseConfig::default()).unwrap(),
            vec![(sample(), reservation)],
            true,
        );
        failed_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .unwrap();
        for _ in 0..100 {
            if limiter.reserve_at(scope, 7, 2).is_ok() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        panic!("failed worker did not release the reservation");
    }
}
