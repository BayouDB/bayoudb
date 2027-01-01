import { expect, test } from "bun:test";
import { FullStackFixture } from "./full-stack-fixture";

test("two organizations isolate browser, machine queries, ingestion and samples", async () => {
  const fixture = await FullStackFixture.start();
  try {
    let cookie = await fixture.login();
    const call = async (
      path: string,
      body: unknown,
      auth = cookie,
      method = "POST",
    ) =>
      fetch(`${fixture.controlOrigin}${path}`, {
        method,
        headers: {
          cookie: auth,
          origin: fixture.controlOrigin,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    async function configure() {
      const namespaceId = await fixture.defaultNamespaceId(cookie);
      const descriptor = await fixture.mutate<{
        value: { descriptorId: string };
      }>(cookie, "/api/control/descriptors", {
        name: "Identical event",
        selectors: [
          {
            path: "eventName",
            expected: { type: "string", value: "checkout" },
          },
        ],
        timestampSource: { kind: "wallClock" },
      });
      const definition = await fixture.mutate<{
        value: { definitionId: string; metricId: string; revision: number };
      }>(cookie, "/api/control/definitions", {
        namespaceId,
        name: "checkout_value",
        enabled: true,
        descriptors: [{ descriptorId: descriptor.value.descriptorId }],
        valueExpression: "amount",
        filterExpression: null,
        valueType: "numeric",
        granularitySeconds: 30,
        rowSource: { kind: "event" },
        labels: [],
        timestampSource: { kind: "wallClock" },
      });
      const producer = await fixture.mutate<{
        value: { apiKey: string };
        snapshotVersion: string;
      }>(cookie, "/api/control/ingestion-keys", { name: "Producer" });
      const query = await fixture.mutate<{ id: string; key: string }>(
        cookie,
        "/api/control/query-keys",
        { name: "Dashboard" },
      );
      return {
        namespaceId,
        descriptor: descriptor.value.descriptorId,
        definition: definition.value.definitionId,
        revision: definition.value.revision,
        metricId: definition.value.metricId,
        producer,
        query,
      };
    }
    const a = await configure();
    const cookieA = await fixture.login();
    const org = await fixture.mutate<{ id: string }>(
      cookie,
      "/api/control/organizations",
      { name: "Second tenant" },
    );
    const switched = await call("/api/control/organizations/switch", {
      organizationId: org.id,
    });
    expect(switched.status).toBe(200);
    cookie = switched.headers.get("set-cookie")!.split(";", 1)[0]!;
    const b = await configure();
    expect(a.namespaceId).not.toBe(b.namespaceId);
    await fixture.ingestWhenReady(
      a.producer.value.apiKey,
      JSON.stringify({ eventName: "checkout", amount: 3, tenantId: org.id }),
    );
    await fixture.ingestWhenReady(
      b.producer.value.apiKey,
      JSON.stringify({ eventName: "checkout", amount: 7, tenantId: "default" }),
    );
    async function query(key: string, target: typeof a) {
      return fetch(`${fixture.controlOrigin}/api/query/v1`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          namespaceId: target.namespaceId,
          source: {
            kind: "metric",
            definitionId: target.definition,
            aggregation: { kind: "sum" },
          },
          from: new Date(Date.now() - 120_000).toISOString(),
          to: new Date(Date.now() + 60_000).toISOString(),
          groupBy: [],
        }),
      });
    }
    const address = await fixture.startQueryGrpc();
    async function checkGrpc(retired = false) {
      const grpcTest = Bun.spawn(
        ["node", "--import", "tsx", "integration/query-tenant.ts"],
        {
          env: {
            ...process.env,
            BAYOU_TEST_ADDRESS: address,
            BAYOU_TEST_RETIRED: String(retired),
            BAYOU_TEST_TARGETS: JSON.stringify(
              [a, b].map(({ namespaceId, definition, query }) => ({
                namespaceId,
                definition,
                key: query.key,
              })),
            ),
          },
          stderr: "inherit",
        },
      );
      expect(await grpcTest.exited).toBe(0);
    }
    await checkGrpc();
    const qa = await query(a.query.key, a);
    expect(qa.status).toBe(200);
    const qb = await query(b.query.key, b);
    expect(qb.status).toBe(200);
    const ja = await qa.json(),
      jb = await qb.json();
    expect(
      ja.series.flatMap((s: { points: unknown[] }) => s.points),
    ).toHaveLength(1);
    expect(
      jb.series.flatMap((s: { points: unknown[] }) => s.points),
    ).toHaveLength(1);
    expect(ja.series[0].points[0].value).toBe(3);
    expect(jb.series[0].points[0].value).toBe(7);
    expect((await query(a.query.key, b)).status).toBe(404);
    expect((await query(b.query.key, a)).status).toBe(404);
    expect(
      (
        await fetch(
          `${fixture.controlOrigin}/api/control/descriptors/${a.descriptor}/catalog`,
          { headers: { cookie } },
        )
      ).status,
    ).toBe(404);
    for (const [auth, own, other] of [
      [cookieA, a, b],
      [cookie, b, a],
    ] as const) {
      const response = await fetch(
        `${fixture.controlOrigin}/api/control/overview`,
        { headers: { cookie: auth } },
      );
      const overview = await response.json();
      expect(response.status, JSON.stringify(overview)).toBe(200);
      expect(
        overview.metrics.map((m: { metricId: string }) => m.metricId),
      ).toEqual([own.metricId]);
      expect(overview.metrics[0].observations).toBe(1);
      expect(
        (
          await fetch(
            `${fixture.controlOrigin}/api/control/overview?metricId=${other.metricId}`,
            { headers: { cookie: auth } },
          )
        ).status,
      ).toBe(404);
    }
    const physical = await fixture.clickhouse(
      "SELECT tenant_id, sumMerge(num_sum) AS value FROM metrics GROUP BY tenant_id ORDER BY value FORMAT JSONEachRow",
      fixture.clickhouseDatabase,
    );
    expect(
      physical
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { tenant_id: "default", value: 3 },
      { tenant_id: org.id, value: 7 },
    ]);
    await fixture.waitForCatalogEntries("descriptor", a.descriptor, 1);
    await fixture.waitForCatalogEntries("descriptor", b.descriptor, 1);
    const samples = await fixture.clickhouse(
      "SELECT DISTINCT tenant_id, JSONExtractInt(payload, 'amount') AS value FROM event_key_samples ORDER BY value FORMAT JSONEachRow",
      fixture.clickhouseDatabase,
    );
    expect(
      samples
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { tenant_id: "default", value: 3 },
      { tenant_id: org.id, value: 7 },
    ]);
    const roles = await fetch(`${fixture.controlOrigin}/api/control/roles`, {
      headers: { cookie },
    }).then((r) => r.json());
    const adminRole = roles.roles.find(
      (role: { name: string }) => role.name === "Administrator",
    );
    async function inviteOperator() {
      const invite = await fixture.mutate<{ url: string }>(
        cookie,
        "/api/control/organizations/invitations",
        {
          email: "tenant-operator@example.test",
          roleIds: [adminRole.id],
        },
      );
      const accepted = await call(
        "/api/auth/invitations/accept",
        {
          token: new URL(invite.url).hash.slice(1),
          name: "Tenant operator",
          password: "operator-password-123",
        },
        "",
      );
      expect(accepted.status).toBe(200);
    }
    await inviteOperator();
    const local = (
      await fetch(`${fixture.controlOrigin}/api/control/users`, {
        headers: { cookie },
      }).then((r) => r.json())
    ).users.find(
      (u: { email: string }) => u.email === "tenant-operator@example.test",
    );
    const login = await call(
      "/api/auth/login",
      {
        identifier: "tenant-operator@example.test",
        password: "operator-password-123",
      },
      "",
    );
    expect(login.status).toBe(200);
    const operatorCookie = login.headers.get("set-cookie")!.split(";", 1)[0]!;
    expect(
      (
        await fetch(`${fixture.controlOrigin}/api/control/users`, {
          headers: { cookie: operatorCookie },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(
          `${fixture.controlOrigin}/api/control/storage/connections`,
          { headers: { cookie: operatorCookie } },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          `/api/platform/users/${local.id}/status`,
          { revision: local.revision, disabled: true },
          operatorCookie,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          `/api/control/users/${local.id}`,
          { revision: local.revision, roleIds: [adminRole.id] },
          operatorCookie,
          "PATCH",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          "/api/control/organizations/switch",
          { organizationId: "default" },
          operatorCookie,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          "/api/control/organizations/members",
          { userId: local.id },
          cookie,
          "DELETE",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${fixture.controlOrigin}/api/control/users`, {
          headers: { cookie: operatorCookie },
        })
      ).status,
    ).toBe(401);
    await inviteOperator();
    // Rejoining creates a fresh membership and cannot restore old browser access; new roles come from the invitation.
    expect(
      (
        await fetch(`${fixture.controlOrigin}/api/control/users`, {
          headers: { cookie: operatorCookie },
        })
      ).status,
    ).toBe(401);
    const members = await fetch(`${fixture.controlOrigin}/api/control/users`, {
      headers: { cookie },
    }).then((r) => r.json());
    expect(
      members.users.find((u: { id: string }) => u.id === local.id).roles,
    ).toEqual([{ id: adminRole.id, name: "Administrator" }]);
    await fixture.request(
      cookie,
      "DELETE",
      "/api/control/definitions/" + b.definition + "?revision=" + b.revision,
      {},
    );
    await checkGrpc(true);
    const revoked = await call(
      "/api/control/query-keys",
      { id: b.query.id },
      cookie,
      "DELETE",
    );
    expect(revoked.status).toBe(200);
    expect((await query(b.query.key, b)).status).toBe(401);
  } finally {
    await fixture.stop();
  }
}, 240_000);
