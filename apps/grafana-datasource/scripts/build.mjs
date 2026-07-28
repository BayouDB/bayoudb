import { cp, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { rollup } from "rollup";

const root = path.resolve(import.meta.dirname, "..");
const outdir = path.join(root, "dist");
const intermediate = path.join(root, ".module.esm.js");
const apiUrl = process.env.BAYOU_GRAFANA_API_URL ?? "https://bayou.invalid";
const parsedApiUrl = new URL(apiUrl);
// `just demo` builds against the control plane running on the developer's own
// machine, which has no TLS. That is the only case where plaintext is allowed,
// and it takes both an explicit opt-in and a host that cannot leave the box —
// query keys traverse this origin, so every other build stays HTTPS-only.
const localHosts = new Set(["127.0.0.1", "localhost", "[::1]", "host.docker.internal"]);
const localHttp = process.env.BAYOU_GRAFANA_ALLOW_LOCAL_HTTP === "1"
  && parsedApiUrl.protocol === "http:"
  && localHosts.has(parsedApiUrl.hostname);
if ((parsedApiUrl.protocol !== "https:" && !localHttp) || parsedApiUrl.username || parsedApiUrl.password || parsedApiUrl.pathname !== "/" || parsedApiUrl.search || parsedApiUrl.hash) {
  throw new Error("BAYOU_GRAFANA_API_URL must be an HTTPS origin without credentials, path, query, or fragment");
}
await rm(outdir, { recursive: true, force: true });
await mkdir(path.join(outdir, "img"), { recursive: true });
const bundled = await Bun.build({
  entrypoints: [path.join(root, "src/module.ts")],
  outdir: root,
  naming: path.basename(intermediate),
  target: "browser",
  format: "esm",
  external: ["react", "@grafana/data", "@grafana/runtime"],
});
if (!bundled.success) {
  for (const log of bundled.logs) console.error(log);
  process.exit(1);
}
try {
  const bundle = await rollup({
    input: intermediate,
    external: ["react", "@grafana/data", "@grafana/runtime"],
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
await Promise.all([
  cp(path.join(root, "src/logo.svg"), path.join(outdir, "img/logo.svg")),
  cp(path.join(root, "README.md"), path.join(outdir, "README.md")),
]);
const pluginJson = (await readFile(path.join(root, "src/plugin.json"), "utf8")).replace("__BAYOU_API_URL__", parsedApiUrl.origin);
await Bun.write(path.join(outdir, "plugin.json"), pluginJson);
const output = await readFile(path.join(outdir, "module.js"), "utf8");
if (!output.startsWith("System.register(")) throw new Error("Grafana bundle must use System.register format");
console.log(`Built Grafana SystemJS plugin at ${outdir}`);
