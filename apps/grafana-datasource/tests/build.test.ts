import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "bun:test";

import { validatedApiOrigin } from "../scripts/build-config";

const root = path.resolve(import.meta.dirname, "..");

test("build origin validation accepts HTTPS and rejects unsafe URL components", () => {
  expect(validatedApiOrigin("https://bayou.example.com").origin).toBe("https://bayou.example.com");
  for (const url of [
    "http://bayou.example.com",
    "https://user:secret@bayou.example.com",
    "https://bayou.example.com/path",
    "https://bayou.example.com/?query=yes",
    "https://bayou.example.com/#fragment",
  ]) expect(() => validatedApiOrigin(url)).toThrow("HTTPS origin");
  expect(validatedApiOrigin("http://host.docker.internal:3000", true).origin).toBe("http://host.docker.internal:3000");
});

test("generated plugin pins the accepted origin and secure authorization template", async () => {
  const result = Bun.spawnSync([process.execPath, "run", "scripts/build.mjs"], {
    cwd: root,
    env: { ...process.env, BAYOU_GRAFANA_API_URL: "https://accepted.example.com" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const dist = path.join(root, "dist");
  const plugin = JSON.parse(await readFile(path.join(dist, "plugin.json"), "utf8")) as {
    info: {
      version: string;
      logos: { small: string; large: string };
    };
    routes: Array<{ path: string; url: string; headers: Array<{ name: string; content: string }> }>;
  };
  expect(plugin.routes.find(({ path: routePath }) => routePath === "bayou")).toEqual({
    path: "bayou",
    url: "https://accepted.example.com",
    headers: [{ name: "Authorization", content: "Bearer {{ .SecureJsonData.queryKey }}" }],
  });
  // Grafana busts its plugin-module cache with info.version alone, so the version
  // must track the bundle: without this a rebuilt editor keeps serving stale JS.
  const bundle = await readFile(path.join(dist, "module.js"), "utf8");
  const digest = new Bun.CryptoHasher("sha256").update(bundle).digest("hex").slice(0, 12);
  expect(plugin.info.version).toBe(`0.1.0+${digest}`);
  expect(plugin.info.logos).toEqual({ small: "img/logo.png", large: "img/logo.png" });
  expect(await Bun.file(path.join(dist, plugin.info.logos.small)).exists()).toBe(true);
});
