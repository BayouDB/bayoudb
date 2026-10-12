//! Connection revisions belong to snapshots; readiness never blocks key distribution.
use bayou_clickhouse::{ClickHouseConfig, MetricWriter, SampleWriter, SummaryWriter};
use serde::Deserialize;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tokio::sync::Semaphore;
use uuid::Uuid;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StorageConnection {
    pub connection_id: Uuid,
    pub revision: u32,
    pub schema_version: u32,
    pub url: String,
    pub database: String,
    pub username: String,
    pub password: String,
}
impl std::fmt::Debug for StorageConnection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StorageConnection")
            .field("id", &self.connection_id)
            .field("revision", &self.revision)
            .finish_non_exhaustive()
    }
}
pub struct RuntimeStorage {
    pub connection: StorageConnection,
    pub writer: MetricWriter,
    pub archive: bayou_clickhouse::ArchiveStore,
    pub sample_writer: SampleWriter,
    pub summary_writer: SummaryWriter,
    ready: AtomicBool,
}
impl std::fmt::Debug for RuntimeStorage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RuntimeStorage")
            .field("connection", &self.connection)
            .field("ready", &self.is_ready())
            .finish_non_exhaustive()
    }
}
impl RuntimeStorage {
    pub fn build(
        connection: StorageConnection,
        admission: Arc<Semaphore>,
    ) -> Result<Self, &'static str> {
        let url = reqwest::Url::parse(&connection.url).map_err(|_| "invalid storage URL")?;
        if !matches!(url.scheme(), "http" | "https")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || url.path() != "/"
            || connection.schema_version != 4
            || connection.revision == 0
            || connection.database.is_empty()
        {
            return Err("invalid storage configuration");
        }
        let config = ClickHouseConfig {
            url: connection.url.clone(),
            database: connection.database.clone(),
            user: connection.username.clone(),
            password: connection.password.clone(),
            ..ClickHouseConfig::default()
        };
        let writer = MetricWriter::new_with_admission(config.clone(), admission)
            .map_err(|_| "could not build storage writer")?;
        let sample_writer =
            SampleWriter::new(config.clone()).map_err(|_| "could not build sample writer")?;
        Ok(Self {
            archive: bayou_clickhouse::ArchiveStore::new(config.clone())
                .map_err(|_| "could not build archive store")?,
            connection,
            writer,
            sample_writer,
            summary_writer: SummaryWriter::new(config)
                .map_err(|_| "could not build summary writer")?,
            ready: AtomicBool::new(false),
        })
    }
    /// Explicitly injected writers are used by in-process test/benchmark harnesses.
    pub fn from_writer(writer: MetricWriter) -> Self {
        let c = writer.config();
        let connection = StorageConnection {
            connection_id: Uuid::new_v4(),
            revision: 1,
            schema_version: 4,
            url: c.url.clone(),
            database: c.database.clone(),
            username: c.user.clone(),
            password: c.password.clone(),
        };
        Self {
            archive: bayou_clickhouse::ArchiveStore::new(c.clone())
                .expect("valid writer configuration"),
            sample_writer: SampleWriter::new(c.clone()).expect("valid writer configuration"),
            summary_writer: SummaryWriter::new(c.clone()).expect("valid writer configuration"),
            connection,
            writer,
            ready: AtomicBool::new(true),
        }
    }
    pub fn is_ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }
    pub async fn verify(&self) {
        if self.is_ready() {
            return;
        }
        if matches!(
            tokio::time::timeout(
                std::time::Duration::from_secs(5),
                self.writer.verify_storage_access()
            )
            .await,
            Ok(Ok(()))
        ) {
            self.ready.store(true, Ordering::Release);
            tracing::info!(connection_id = %self.connection.connection_id, revision = self.connection.revision, "storage connection verified");
        } else {
            tracing::warn!(connection_id = %self.connection.connection_id, revision = self.connection.revision, "storage verification failed; ingestion unavailable until verification succeeds");
        }
    }
}
