"""Run both language suites against one temporary Rust engine and database."""

import os
import subprocess
import sys
from pathlib import Path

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
        )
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
            subprocess.run(command, env=env, cwd=root / folder, check=True, timeout=600)
    finally:
        server.stdin.close()
        if server.wait(timeout=30):
            raise RuntimeError("SDK fixture failed")
