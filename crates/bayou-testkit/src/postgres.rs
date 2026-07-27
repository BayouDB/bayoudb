//! Per-test ephemeral Postgres databases.

use std::path::PathBuf;
use std::str::FromStr as _;

use tokio_postgres::{Client, Config, NoTls};

use crate::name::next_database_name;

const ENV_URL: &str = "BAYOU_TEST_POSTGRES_URL";
const DEFAULT_URL: &str = "postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres";

pub struct PostgresTestDatabase {
    name: String,
    maintenance: Config,
    client: Option<Client>,
    connection_task: tokio::task::JoinHandle<()>,
}

/// Create an isolated Postgres database and apply every shipped migration.
///
/// # Panics
///
/// If the shared Postgres fixture is unavailable or a migration fails.
pub async fn postgres() -> PostgresTestDatabase {
    let url = std::env::var(ENV_URL)
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_URL.to_owned());
    postgres_with_url(&url).await
}

async fn postgres_with_url(url: &str) -> PostgresTestDatabase {
    let maintenance = Config::from_str(url)
        .unwrap_or_else(|error| panic!("{ENV_URL} is not a valid Postgres URL: {error}"));
    let (admin, admin_connection) = maintenance.connect(NoTls).await.unwrap_or_else(|error| {
        panic!("Postgres test fixture at {url} is unavailable; run `make up`: {error}")
    });
    let admin_task = tokio::spawn(async move {
        let _ = admin_connection.await;
    });
    let name = next_database_name();
    admin
        .batch_execute(&format!("CREATE DATABASE \"{name}\""))
        .await
        .unwrap_or_else(|error| panic!("create Postgres test database {name}: {error}"));
    drop(admin);
    admin_task.abort();

    let mut database_config = maintenance.clone();
    database_config.dbname(&name);
    let (client, connection) = database_config
        .connect(NoTls)
        .await
        .unwrap_or_else(|error| panic!("connect to Postgres test database {name}: {error}"));
    let connection_task = tokio::spawn(async move {
        if let Err(error) = connection.await {
            eprintln!("Postgres test database connection failed: {error}");
        }
    });

    let db = PostgresTestDatabase {
        name,
        maintenance,
        client: Some(client),
        connection_task,
    };
    db.apply_migrations().await;
    db
}

impl PostgresTestDatabase {
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    #[must_use]
    pub fn client(&self) -> &Client {
        self.client
            .as_ref()
            .expect("Postgres test database is active")
    }

    async fn apply_migrations(&self) {
        let directory = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("migrations/postgres");
        let mut files: Vec<_> = std::fs::read_dir(&directory)
            .unwrap_or_else(|error| panic!("read {}: {error}", directory.display()))
            .map(|entry| entry.expect("read Postgres migration entry").path())
            .filter(|path| path.extension().is_some_and(|extension| extension == "sql"))
            .collect();
        files.sort();
        for path in files {
            let sql = std::fs::read_to_string(&path)
                .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
            self.client()
                .batch_execute(&sql)
                .await
                .unwrap_or_else(|error| panic!("apply {}: {error}", path.display()));
        }
    }
}

impl Drop for PostgresTestDatabase {
    fn drop(&mut self) {
        drop(self.client.take());
        self.connection_task.abort();
        let maintenance = self.maintenance.clone();
        let name = self.name.clone();
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("build Postgres cleanup runtime");
            runtime.block_on(async move {
                if let Ok((client, connection)) = maintenance.connect(NoTls).await {
                    let task = tokio::spawn(async move {
                        let _ = connection.await;
                    });
                    let _ = client
                        .batch_execute(&format!("DROP DATABASE IF EXISTS \"{name}\" WITH (FORCE)"))
                        .await;
                    drop(client);
                    task.abort();
                }
            });
        })
        .join()
        .expect("Postgres cleanup thread panicked");
    }
}
