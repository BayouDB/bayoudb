"""Run both language suites against one temporary Rust engine and database."""

import os
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory

import grpc


@contextmanager
def tls_proxy(env):
    """Terminate TLS locally and forward protobuf bytes to the Rust fixture."""
    sys.path.insert(0, str(Path(__file__).resolve().parent / "python"))
    with (
        TemporaryDirectory() as directory,
        ThreadPoolExecutor(2) as pool,
        grpc.insecure_channel(env["BAYOU_TEST_ENDPOINT"]) as upstream,
    ):
        path = Path(directory)

        def openssl(*args):
            subprocess.run(
                ["openssl", *args], cwd=path, check=True, stderr=subprocess.PIPE
            )

        opts = ["-new", "-newkey", "rsa:2048", "-nodes"]
        openssl(
            "req",
            *opts,
            "-x509",
            "-days",
            "1",
            "-subj",
            "/CN=SDK test CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-keyout",
            "ca.key",
            "-out",
            "ca.pem",
        )
        openssl(
            "req",
            *opts,
            "-subj",
            "/CN=localhost",
            "-keyout",
            "server.key",
            "-out",
            "server.csr",
        )
        (path / "extensions").write_text(
            "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n"
        )
        openssl(
            "x509",
            "-req",
            "-in",
            "server.csr",
            "-CA",
            "ca.pem",
            "-CAkey",
            "ca.key",
            "-CAcreateserial",
            "-days",
            "1",
            "-extfile",
            "extensions",
            "-out",
            "server.pem",
        )
        service = "bayou.ingest.v1.IngestService"
        publish = upstream.unary_unary(f"/{service}/Publish")

        def forward(data, context):
            # Reserved test payload. Never forward stalled requests to storage.
            if b'"stall_rpc":true' in data:
                cancelled = threading.Event()
                context.add_callback(cancelled.set)
                (
                    path / ("stalled-node" if b'"node":true' in data else "stalled")
                ).touch()
                cancelled.wait(5)
                context.abort(grpc.StatusCode.UNAVAILABLE, "test stall expired")
            token = dict(context.invocation_metadata())["authorization"]
            return publish(data, metadata=(("authorization", token),), timeout=5)

        def namespaces(data, context):
            if dict(context.invocation_metadata()).get("authorization") != "Bearer query-test":
                context.abort(grpc.StatusCode.UNAUTHENTICATED, "expected query credential")
            from bayoudb.query_pb2 import Namespace
            yield Namespace(id="test", name="TLS", is_default=True).SerializeToString()

        server = grpc.server(pool)
        server.add_generic_rpc_handlers(
            (
                grpc.method_handlers_generic_handler(
                    service, {"Publish": grpc.unary_unary_rpc_method_handler(forward)}
                ),
                grpc.method_handlers_generic_handler(
                    "bayou.query.v1.CatalogService",
                    {"ListNamespaces": grpc.unary_stream_rpc_method_handler(namespaces)}
                ),
            )
        )
        keys = ((path / "server.key").read_bytes(), (path / "server.pem").read_bytes())
        port = server.add_secure_port(
            "127.0.0.1:0", grpc.ssl_server_credentials([keys])
        )
        env.update(
            BAYOU_TEST_TLS=f"localhost:{port}", BAYOU_TEST_CA=str(path / "ca.pem")
        )
        server.start()
        try:
            yield
        finally:
            server.stop(0).wait()


root = Path(__file__).resolve().parent
bench = "--bench" in sys.argv
profile = "release" if bench else "debug"
fixture = root.parent / "target" / profile / "examples" / "sdk_fixture"
with subprocess.Popen(
    [fixture], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
) as server:
    try:
        url, key = server.stdout.readline().strip().split()
        env = dict(
            os.environ,
            BAYOU_TEST_ENDPOINT=url.removeprefix("http://"),
            BAYOU_TEST_KEY=key,
            BAYOU_SDK_PYTHON=sys.executable,
        )
        with nullcontext() if bench else tls_proxy(env):
            for folder, command in [
                (
                    "python",
                    [sys.executable, "benchmark.py"]
                    if bench
                    else [sys.executable, "-m", "pytest", "-q"],
                ),
                (
                    "typescript",
                    ["node", "benchmark.cjs"] if bench else ["bun", "run", "test"],
                ),
            ]:
                subprocess.run(
                    command,
                    env=env,
                    cwd=root / folder,
                    check=True,
                    timeout=None if bench else 600,
                )
    finally:
        server.stdin.close()
        if server.wait(timeout=30):
            raise RuntimeError("SDK fixture failed")
