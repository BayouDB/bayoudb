import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ensureDemoAuthEnvironment, writeProvisioning } from "./demo.mjs";

function assignment(text, key) {
  return text.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1];
}

describe("demo Better Auth environment", () => {
  test("migrates the legacy demo login and derives the public URL", () => {
    const result = ensureDemoAuthEnvironment([
      "BAYOU_CONTROL_PLANE_URL=http://127.0.0.1:4100",
      "BAYOU_PUBLIC_URL=http://127.0.0.1:3000",
      "BAYOU_ADMIN_USERNAME=admin",
      "BAYOU_ADMIN_PASSWORD=admin",
      "BAYOU_SESSION_SECRET=legacy-session-secret",
      "",
    ].join("\n"), "generated-auth-secret-at-least-32-bytes");

    expect(assignment(result, "BAYOU_PUBLIC_URL")).toBe("http://127.0.0.1:4100");
    expect(assignment(result, "BAYOU_AUTH_SECRET")).toBe("generated-auth-secret-at-least-32-bytes");
    expect(assignment(result, "BAYOU_ADMIN_PASSWORD")).toBe("bayoudb-demo-admin");
  });

  test("migrates the previous default origin away from the MCP callback port", () => {
    const result = ensureDemoAuthEnvironment([
      "BAYOU_CONTROL_PLANE_URL=http://127.0.0.1:3000",
      "BAYOU_PUBLIC_URL=http://127.0.0.1:3000",
      "",
    ].join("\n"), "generated-auth-secret-at-least-32-bytes");

    expect(assignment(result, "BAYOU_CONTROL_PLANE_URL")).toBe("http://127.0.0.1:3100");
    expect(assignment(result, "BAYOU_PUBLIC_URL")).toBe("http://127.0.0.1:3100");
  });

  test("provisions complete validation-ingest configuration for missing and placeholder values", () => {
    for (const input of [
      "BAYOU_ENGINE_SYNC_TOKEN=demo-existing-sync-token\n",
      "BAYOU_ENGINE_SYNC_TOKEN=demo-existing-sync-token\nBAYOU_VALIDATION_INGEST_TOKEN=replace-with-a-distinct-high-entropy-development-secret\nBAYOU_VALIDATION_INGEST_URL=replace-with-a-private-validation-route\n",
    ]) {
      const result = ensureDemoAuthEnvironment(input, "generated-auth-secret-at-least-32-bytes");
      const validationToken = assignment(result, "BAYOU_VALIDATION_INGEST_TOKEN");
      expect(validationToken).toStartWith("demo-");
      expect(validationToken).not.toBe(assignment(result, "BAYOU_ENGINE_SYNC_TOKEN"));
      expect(assignment(result, "BAYOU_VALIDATION_INGEST_URL")).toBe("http://127.0.0.1:8080/ingest/validation");
    }
  });

  test("preserves explicit deployment auth settings", () => {
    const result = ensureDemoAuthEnvironment([
      "BAYOU_CONTROL_PLANE_URL=http://127.0.0.1:4100",
      "BAYOU_PUBLIC_URL=https://bayou.example",
      "BAYOU_ADMIN_USERNAME=operator",
      "BAYOU_ADMIN_PASSWORD=a-custom-operator-password",
      "BAYOU_AUTH_SECRET=custom-auth-secret-at-least-32-bytes",
      "BAYOU_ENGINE_SYNC_TOKEN=custom-engine-token",
      "BAYOU_VALIDATION_INGEST_TOKEN=custom-validation-token",
      "BAYOU_VALIDATION_INGEST_URL=https://engine.example/ingest/validation",
      "",
    ].join("\n"), "unused-generated-secret-at-least-32-bytes");

    expect(assignment(result, "BAYOU_PUBLIC_URL")).toBe("https://bayou.example");
    expect(assignment(result, "BAYOU_AUTH_SECRET")).toBe("custom-auth-secret-at-least-32-bytes");
    expect(assignment(result, "BAYOU_ADMIN_USERNAME")).toBe("operator");
    expect(assignment(result, "BAYOU_ADMIN_PASSWORD")).toBe("a-custom-operator-password");
    expect(assignment(result, "BAYOU_ENGINE_SYNC_TOKEN")).toBe("custom-engine-token");
    expect(assignment(result, "BAYOU_VALIDATION_INGEST_TOKEN")).toBe("custom-validation-token");
    expect(assignment(result, "BAYOU_VALIDATION_INGEST_URL")).toBe("https://engine.example/ingest/validation");
  });
});

describe("demo Grafana provisioning", () => {
  test("is readable by non-root Grafana without exposing the query key", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bayoudb-demo-"));
    const datasourceDir = path.join(root, "datasources");
    const datasourcePath = path.join(datasourceDir, "bayoudb.yaml");
    try {
      await mkdir(datasourceDir, { recursive: true });
      await writeFile(datasourcePath, "legacy provisioning with a credential\n", { mode: 0o600 });

      await writeProvisioning("namespace-id", "definition-id", root);

      const provisioning = await readFile(datasourcePath, "utf8");
      expect(provisioning).toContain("queryKey: $__env{BAYOU_DEMO_QUERY_KEY}");
      expect(provisioning).not.toContain("byq_");
      expect((await stat(datasourcePath)).mode & 0o777).toBe(0o644);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
