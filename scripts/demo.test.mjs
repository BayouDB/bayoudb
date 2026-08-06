import { describe, expect, test } from "bun:test";

import { ensureDemoAuthEnvironment } from "./demo.mjs";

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

  test("preserves explicit deployment auth settings", () => {
    const result = ensureDemoAuthEnvironment([
      "BAYOU_CONTROL_PLANE_URL=http://127.0.0.1:4100",
      "BAYOU_PUBLIC_URL=https://bayou.example",
      "BAYOU_ADMIN_USERNAME=operator",
      "BAYOU_ADMIN_PASSWORD=a-custom-operator-password",
      "BAYOU_AUTH_SECRET=custom-auth-secret-at-least-32-bytes",
      "BAYOU_ENGINE_SYNC_TOKEN=custom-engine-token",
      "",
    ].join("\n"), "unused-generated-secret-at-least-32-bytes");

    expect(assignment(result, "BAYOU_PUBLIC_URL")).toBe("https://bayou.example");
    expect(assignment(result, "BAYOU_AUTH_SECRET")).toBe("custom-auth-secret-at-least-32-bytes");
    expect(assignment(result, "BAYOU_ADMIN_USERNAME")).toBe("operator");
    expect(assignment(result, "BAYOU_ADMIN_PASSWORD")).toBe("a-custom-operator-password");
    expect(assignment(result, "BAYOU_ENGINE_SYNC_TOKEN")).toBe("custom-engine-token");
  });
});
