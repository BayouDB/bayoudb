import { cp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { rollup } from "rollup";

if (!Bun.which("go")) throw new Error("Install Go 1.27.2 (see .go-version) to build the Grafana backend");

const root = path.resolve(import.meta.dirname, "..");
const outdir = path.join(root, "dist");
const intermediate = path.join(root, ".module.esm.js");
await mkdir(outdir, { recursive: true });
await Promise.all((await readdir(outdir)).map((entry) => rm(path.join(outdir, entry), { recursive: true, force: true })));
await mkdir(path.join(outdir, "img"), { recursive: true });
const bundled = await Bun.build({
  entrypoints: [path.join(root, "src/module.ts")],
  outdir: root,
  naming: path.basename(intermediate),
  target: "browser",
  format: "esm",
  external: ["react", "@grafana/data", "@grafana/runtime", "@grafana/ui", "rxjs"],
});
if (!bundled.success) {
  for (const log of bundled.logs) console.error(log);
  process.exit(1);
}
try {
  const bundle = await rollup({
    input: intermediate,
    external: ["react", "@grafana/data", "@grafana/runtime", "@grafana/ui", "rxjs"],
  });
  await bundle.write({
    file: path.join(outdir, "module.js"),
    format: "system",
    sourcemap: true,
  });
  await bundle.close();
} finally {
  await rm(intermediate, { force: true });
}
// Grafana containers run Linux on either architecture. Build static executables
// so the dist directory is the complete installable plugin on both hosts.
const platforms = (process.env.BAYOU_GRAFANA_PLATFORMS ?? "linux_amd64,linux_arm64").split(",");
for (const platform of platforms) {
  if (!/^(linux|darwin|windows)_(amd64|arm64)$/.test(platform)) throw new Error(`Unsupported backend platform: ${platform}`);
  const [GOOS, GOARCH] = platform.split("_");
  const result = Bun.spawnSync(["go", "build", "-mod=readonly", "-trimpath", "-ldflags=-s -w -buildid=", "-o",
    path.join(outdir, `gpx_bayoudb_${platform}${GOOS === "windows" ? ".exe" : ""}`), "./pkg"], {
    cwd: root, env: { ...process.env, CGO_ENABLED: "0", GOOS, GOARCH }, stdout: "inherit", stderr: "inherit",
  });
  if (result.exitCode !== 0) throw new Error(`Go backend build failed for ${platform}; install the Go version in .go-version`);
}
await Promise.all([
  cp(path.join(root, "src/logo.png"), path.join(outdir, "img/logo.png")),
  cp(path.join(root, "README.md"), path.join(outdir, "README.md")),
]);
const output = await readFile(path.join(outdir, "module.js"), "utf8");
if (!output.startsWith("System.register(")) throw new Error("Grafana bundle must use System.register format");
const pluginJson = await readFile(path.join(root, "src/plugin.json"), "utf8");
const parsedPlugin = JSON.parse(pluginJson);
const proxyRoute = parsedPlugin.routes?.find((route) => route.path === "bayou");
if (proxyRoute?.url !== "{{ .JsonData.apiUrl }}" || proxyRoute.headers?.[0]?.name !== "Authorization" || proxyRoute.headers?.[0]?.content !== "Bearer {{ .SecureJsonData.queryKey }}") {
  throw new Error("Generated plugin proxy route must use the datasource origin and secure Authorization templates");
}
// Grafana loads `module.js?_cache=<info.version>` under `max-age=3600`, so a
// fixed version serves a stale bundle for an hour after every rebuild — and
// forever across rebuilds at the same version. Semver build metadata carrying
// the bundle digest makes the URL change exactly when the bundle changes, and
// keeps the build reproducible: identical input yields an identical version.
const digest = new Bun.CryptoHasher("sha256").update(output).digest("hex").slice(0, 12);
parsedPlugin.info.version = `${parsedPlugin.info.version}+${digest}`;
await Bun.write(path.join(outdir, "plugin.json"), `${JSON.stringify(parsedPlugin, null, 2)}\n`);
console.log(`Built Grafana SystemJS plugin at ${outdir} (version ${parsedPlugin.info.version})`);
