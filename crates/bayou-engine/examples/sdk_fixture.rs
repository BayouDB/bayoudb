//! Ephemeral, loopback-only ingestion target for the SDK test and benchmark runner.
#[path = "../tests/support/mod.rs"]
mod support;

#[tokio::main]
async fn main() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;
    println!("{} {}", engine.endpoint(), support::TEST_API_KEY);
    // The runner owns stdin. EOF tears down the temporary database.
    tokio::task::spawn_blocking(|| std::io::stdin().read_line(&mut String::new()))
        .await
        .unwrap()
        .unwrap();
}
