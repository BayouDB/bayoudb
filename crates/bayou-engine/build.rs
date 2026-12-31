fn main() -> Result<(), Box<dyn std::error::Error>> {
    let proto = "../../proto/bayou/ingest/v1/ingest.proto";
    println!("cargo:rerun-if-changed={proto}");
    let mut config = tonic_prost_build::Config::new();
    config.protoc_executable(protoc_bin_vendored::protoc_bin_path()?);
    config.bytes([".bayou.ingest.v1.PublishRequest.json"]);
    tonic_prost_build::configure().compile_with_config(config, &[proto], &["../../proto"])?;
    Ok(())
}
