import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "bun:test";

const root = path.resolve(import.meta.dirname, "..");
// A cold Go cache must cross-compile both Linux executables.
const crossBuildTimeoutMs = 180_000;

test("generated plugin uses the datasource-configured origin and secure authorization template", async () => {
  const result = Bun.spawnSync([process.execPath, "run", "scripts/build.mjs"], {
    cwd: root,
    // A build environment value must not pin an origin into the shared artifact.
    env: { ...process.env, BAYOU_GRAFANA_API_URL: "https://ignored.example.com" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: crossBuildTimeoutMs,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const dist = path.join(root, "dist");
  const plugin = JSON.parse(await readFile(path.join(dist, "plugin.json"), "utf8")) as {
    info: {
      version: string;
      logos: { small: string; large: string };
    };
    backend: boolean; alerting: boolean; executable: string;
    routes: Array<{ path: string; url: string; headers: Array<{ name: string; content: string }> }>;
  };
  expect(plugin.backend).toBe(true);
  expect(plugin.alerting).toBe(true);
  expect(plugin.executable).toBe("gpx_bayoudb");
  for (const arch of ["amd64", "arm64"]) {
    const binary = await readFile(path.join(dist, `gpx_bayoudb_linux_${arch}`));
    expect(binary.subarray(0, 4).toString()).toBe("\x7fELF");
    expect((await stat(path.join(dist, `gpx_bayoudb_linux_${arch}`))).mode & 0o111).not.toBe(0);
  }
  expect(plugin.routes.find(({ path: routePath }) => routePath === "bayou")).toEqual({
    path: "bayou",
    url: "{{ .JsonData.apiUrl }}",
    headers: [{ name: "Authorization", content: "Bearer {{ .SecureJsonData.queryKey }}" }],
  });
  // Grafana busts its plugin-module cache with info.version alone, so the version
  // must track the bundle: without this a rebuilt editor keeps serving stale JS.
  const bundle = await readFile(path.join(dist, "module.js"), "utf8");
  const digest = new Bun.CryptoHasher("sha256").update(bundle).digest("hex").slice(0, 12);
  expect(plugin.info.version).toBe(`0.1.0+${digest}`);
  expect(plugin.info.logos).toEqual({ small: "img/logo.png", large: "img/logo.png" });
  expect(await Bun.file(path.join(dist, plugin.info.logos.small)).exists()).toBe(true);
}, crossBuildTimeoutMs + 5000);
