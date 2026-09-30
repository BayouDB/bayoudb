import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database, DatabaseTransaction } from "@/lib/db/client";
import type { DerivedMetricAuthoringView } from "@/lib/db/derived";
import type { DerivedFormulaNode } from "@/lib/db/metadata-types";
import type { DerivedMetricDraft } from "@/lib/derived/draft";
import { ApplicationError } from "@/lib/errors/application-error";
import { METRIC_NAME_FORMAT_MESSAGE } from "@/lib/validation/metric-name";

/**
 * Whether this file's module replacements are active. Off outside it, so the
 * other control-plane auth suites keep exercising the real request boundary.
 */
let intercepting = false;

const SOURCE_A_DEFINITION = "11111111-1111-4111-8111-111111111111";
const SOURCE_A_VERSION = "aaaaaaaa-1111-4111-8111-111111111111";
const SOURCE_A_VERSION_2 = "aaaaaaaa-9999-4999-8999-999999999999";
const SOURCE_B_DEFINITION = "22222222-2222-4222-8222-222222222222";
const SOURCE_B_VERSION = "bbbbbbbb-2222-4222-8222-222222222222";
const DERIVED_ID = "cccccccc-3333-4333-8333-333333333333";
const REGION = "d0000000-0000-4000-8000-000000000001";
const ZONE = "d0000000-0000-4000-8000-000000000002";
const NAMESPACE_ID = "e0000000-0000-4000-8000-000000000001";

const ERROR_SHARE: DerivedFormulaNode = {
  kind: "binary",
  op: "/",
  left: { kind: "binary", op: "*", left: { kind: "constant", value: 100 }, right: { kind: "input", slot: 6 } },
  right: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 1 } },
};

const SOURCE_ROWS = [
  {
    metricVersionId: SOURCE_A_VERSION,
    definitionId: SOURCE_A_DEFINITION,
    namespaceId: NAMESPACE_ID,
    version: 1,
    valueType: "numeric",
    granularitySeconds: 30,
    labels: [{ name: "datacenter", path: "payload.dc" }],
    deletedAt: null,
  },
  {
    metricVersionId: SOURCE_B_VERSION,
    definitionId: SOURCE_B_DEFINITION,
    namespaceId: NAMESPACE_ID,
    version: 1,
    valueType: "numeric",
    granularitySeconds: 45,
    labels: [{ name: "region", path: "payload.region" }],
    deletedAt: null,
  },
];

/** The transport body a wizard publishes: sparse slots `[6, 1]`, driver 6. */
function draftBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    namespaceId: NAMESPACE_ID,
    name: "error_share",
    outputUnit: "percent",
    driverSlot: 6,
    outputDimensions: [
      { id: REGION, name: "region", driverSourceLabelName: "datacenter", driverMappingConfirmed: true },
    ],
    inputs: [
      {
        slot: 6,
        alias: "errors",
        sourceDefinitionId: SOURCE_A_DEFINITION,
        sourceMetricVersionId: SOURCE_A_VERSION,
        aggregation: "sum",
        percentileLevel: null,
        aggregationConfirmed: true,
        filters: [],
        labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "datacenter" }],
        confirmedBroadcastDimensionIds: [],
        missingPolicy: "zero",
      },
      {
        slot: 1,
        alias: "successes",
        sourceDefinitionId: SOURCE_B_DEFINITION,
        sourceMetricVersionId: SOURCE_B_VERSION,
        aggregation: "sum",
        percentileLevel: null,
        aggregationConfirmed: true,
        filters: [],
        labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }],
        confirmedBroadcastDimensionIds: [],
        missingPolicy: "omit",
      },
    ],
    formulaAst: ERROR_SHARE,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Seams
// ---------------------------------------------------------------------------

const auth = { authorized: true, calls: [] as { capability: string; mutation: boolean }[] };

const database = {
  selects: [] as unknown[][],
  selectIndex: 0,
  tables: [] as string[],
  updates: [] as Record<string, unknown>[],
  committed: false,
  touched: false,
};

const clickhouse = { body: "", calls: [] as { sql: string; budget: unknown }[] };

/**
 * A Drizzle-shaped fake driven by an ordered `select` queue; once the queue is
 * spent it repeats its last answer, so a route that reads the same catalog
 * twice needs one entry rather than a brittle duplicate.
 */
function fakeDatabase(): Database {
  const builder = (rows: unknown[]) => {
    const self: Record<string, unknown> = {};
    for (const method of ["from", "where", "orderBy", "innerJoin", "leftJoin", "for", "as"]) self[method] = () => self;
    self.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
    return self;
  };
  const tx = {
    // Namespace mutations acquire advisory locks before liveness and pin checks;
    // this fixture needs no IDs, only the same transaction-shaped seam.
    execute: async () => [],
    select: () => {
      const rows = database.selects[Math.min(database.selectIndex, database.selects.length - 1)] ?? [];
      database.selectIndex += 1;
      return builder(rows);
    },
    insert: (table: PgTable) => ({
      values: () => {
        database.tables.push(getTableName(table));
        return {
          returning: async () => [{ id: DERIVED_ID, revision: 1 }],
          then: (resolve: (value: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
        };
      },
    }),
    update: (table: PgTable) => ({
      set: (value: Record<string, unknown>) => {
        database.tables.push(`update:${getTableName(table)}`);
        database.updates.push(value);
        return {
          where: () => ({
            returning: async () => [{ revision: 8 }],
            then: (resolve: (value: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
          }),
        };
      },
    }),
  } as unknown as DatabaseTransaction;
  return {
    ...tx,
    transaction: async (callback: (value: DatabaseTransaction) => Promise<unknown>) => {
      const result = await callback(tx);
      database.committed = true;
      return result;
    },
  } as unknown as Database;
}

/**
 * `mock.module` is process-global and permanent: a bare replacement here would
 * still be installed while every other suite's control-auth test runs, and
 * those assert the REAL 401-before-storage behaviour. Each mock therefore
 * delegates to the implementation it replaced.
 *
 * The real functions are destructured out of the namespace *before* the
 * replacement is registered. A namespace object's bindings are live: reading
 * `namespace.fn` after `mock.module` returns the mock and recurses forever.
 *
 * The authorization delegate keys off the request path — the one signal that
 * is correct no matter how the runner orders files — while the two storage
 * delegates key off a flag this file's `beforeEach` raises, which is safe
 * because a non-derived route cannot get past real authorization to reach them.
 *
 * Dynamic imports are required, not stylistic: `mock.module` has to run before
 * the module graph under test is loaded, and the real values have to be
 * captured before they are replaced.
 */
const {
  authenticateControlRequest: realAuthenticate,
  requireSameOrigin,
} = await import("@/lib/auth/request");
const testPrincipal = {
  tenantId: "default",
  kind: "user" as const,
  subject: "operator",
  name: "Operator",
  email: "operator@example.com",
  roles: [{
    id: "administrator",
    name: "Administrator",
    systemKey: "administrator" as const,
    permissions: [],
    namespaceAccess: { kind: "all" as const },
  }],
  passwordChangeRequired: false,
  authentication: { kind: "browser" as const, sessionId: "session", expiresAt: new Date(Date.now() + 60_000) },
};
function capabilityFor(request: Request): string {
  const pathname = new URL(request.url).pathname;
  if (request.method === "GET") return "definitions:read";
  return pathname.endsWith("/validate") || pathname.endsWith("/preview")
    ? "definitions:write"
    : "definitions:write";
}
mock.module("@/lib/auth/request", () => ({
  requireSameOrigin,
  authenticateControlRequest: async (request: Request, mutation = false) => {
    if (!new URL(request.url).pathname.startsWith("/api/control/derived")) {
      return realAuthenticate(request, mutation);
    }
    const capability = capabilityFor(request);
    auth.calls.push({ capability, mutation });
    if (!auth.authorized) throw new ApplicationError("unauthenticated", "Authentication required");
    return testPrincipal;
  },
}));

const realDatabaseModule = { ...(await import("@/lib/db/client")) };
const { getDb: realGetDb } = realDatabaseModule;
mock.module("@/lib/db/client", () => ({
  ...realDatabaseModule,
  currentTenantId: () => intercepting ? "default" : realDatabaseModule.currentTenantId(),
  getDb: () => {
    if (!intercepting) return realGetDb();
    database.touched = true;
    return fakeDatabase();
  },
}));

const realTenantModule = { ...(await import("@/lib/auth/tenant")) };
mock.module("@/lib/auth/tenant", () => ({
  ...realTenantModule,
  tenantRoute: (request: Request, run: () => Promise<Response>) => intercepting
    ? run() : realTenantModule.tenantRoute(request, run),
}));

const realClickHouse = { ...(await import("@/lib/clickhouse/client")) };
mock.module("@/lib/clickhouse/client", () => ({
  ...realClickHouse,
  executeClickHouseQuery: async (sql: string, parameters?: never, bytes?: number, budget?: unknown) => {
    if (!intercepting) return realClickHouse.executeClickHouseQuery(sql, parameters, bytes, budget as never);
    clickhouse.calls.push({ sql, budget });
    return clickhouse.body;
  },
}));

/** The authoring view `review-source-update` reads; assembly is proven in `lib/db/derived.test.ts`. */
const authoringView: DerivedMetricAuthoringView = {
  namespaceId: "00000000-0000-4000-8000-000000000001",
  namespaceName: "default",
  definitionId: DERIVED_ID,
  name: "error_share",
  description: null,
  enabled: true,
  revision: 7,
  deletedAt: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  status: "needs_review",
  dependencyIssues: [],
  currentVersion: {
    sourceVersionId: "eeeeeeee-4444-4444-8444-444444444444",
    version: 3,
    isCurrent: true,
    driverSlot: 6,
    outputDimensions: [
      { id: REGION, name: "region", driverSourceLabelName: "datacenter" },
      { id: ZONE, name: "zone", driverSourceLabelName: "rack" },
    ],
    formulaAst: ERROR_SHARE,
    formulaSummary: "100 × errors ÷ (errors + successes)",
    outputUnit: "percent",
    minimumGranularitySeconds: 90,
    inputs: [
      {
        slot: 6,
        alias: "errors",
        sourceDefinitionId: SOURCE_A_DEFINITION,
        sourceMetricVersionId: SOURCE_A_VERSION,
        sourceDefinitionName: "Requests with errors",
        sourceMetricVersion: 1,
        aggregation: "sum",
        percentileLevel: null,
        filters: [],
        labelMappings: [
          { outputDimensionId: REGION, sourceLabelName: "datacenter" },
          { outputDimensionId: ZONE, sourceLabelName: "rack" },
        ],
        missingPolicy: "zero",
      },
      {
        slot: 1,
        alias: "successes",
        sourceDefinitionId: SOURCE_B_DEFINITION,
        sourceMetricVersionId: SOURCE_B_VERSION,
        sourceDefinitionName: "Successful requests",
        sourceMetricVersion: 1,
        aggregation: "sum",
        percentileLevel: null,
        filters: [],
        // Mapped on `region`, broadcast across `zone` — the published row says
        // so by omission, which the returned draft has to reconstruct.
        labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }],
        missingPolicy: "omit",
      },
    ],
  },
};

const repository = {
  view: authoringView,
  calls: [] as { name: string; args: unknown[] }[],
};

const realDerived = await import("@/lib/db/derived");
mock.module("@/lib/db/derived", () => ({
  ...realDerived,
  // The wrappers are replaced; every `*Using` function stays real so the routes
  // exercise the actual revision/version-mint logic against the fake database.
  listDerivedMetrics: async (options: { namespaceId: string; includeHistory?: boolean }) => {
    repository.calls.push({ name: "list", args: [options] });
    return [];
  },
  getDerivedMetric: async (id: string, includeHistory = false) => {
    repository.calls.push({ name: "get", args: [id, includeHistory] });
    return repository.view;
  },
  createDerivedMetric: (draft: DerivedMetricDraft) => realDerived.createDerivedMetricUsing(fakeDatabase(), draft),
  updateDerivedMetric: (id: string, revision: number, draft: DerivedMetricDraft) =>
    realDerived.updateDerivedMetricUsing(fakeDatabase(), id, revision, draft),
  setDerivedMetricEnabled: (id: string, enabled: boolean, revision: number) =>
    realDerived.setDerivedMetricEnabledUsing(fakeDatabase(), id, enabled, revision),
  softDeleteDerivedMetric: (id: string, revision: number) =>
    realDerived.softDeleteDerivedMetricUsing(fakeDatabase(), id, revision),
}));

// `mock.module` must be registered before the route graph is imported, so these
// are loaded dynamically; a static import would be hoisted above the mocks.
const collection = await import("./route");
const item = await import("./[id]/route");
const enabled = await import("./[id]/enabled/route");
const validate = await import("./validate/route");
const preview = await import("./preview/route");
const reviewSourceUpdate = await import("./[id]/review-source-update/route");

function post(url: string, body: unknown): Request {
  return new Request(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
}
const params = { params: Promise.resolve({ id: DERIVED_ID }) };

afterAll(() => {
  intercepting = false;
});

beforeEach(() => {
  intercepting = true;
  auth.authorized = true;
  auth.calls = [];
  database.selects = [SOURCE_ROWS];
  database.selectIndex = 0;
  database.tables = [];
  database.updates = [];
  database.committed = false;
  database.touched = false;
  clickhouse.body = "";
  clickhouse.calls = [];
  repository.view = authoringView;
  repository.calls = [];
});

// ---------------------------------------------------------------------------
// Authorization ordering
// ---------------------------------------------------------------------------

describe("authorization ordering", () => {
  const unauthorized: [string, () => Promise<Response>][] = [
    ["POST /derived", () => collection.POST(post("http://localhost/api/control/derived", "not-an-object"))],
    ["PATCH /derived/[id]", () => item.PATCH(post("http://localhost/api/control/derived/x", "nope"), rejectingParams())],
    ["DELETE /derived/[id]", () => item.DELETE(new Request("http://localhost/api/control/derived/x", { method: "DELETE" }), rejectingParams())],
    ["PATCH /derived/[id]/enabled", () => enabled.PATCH(post("http://localhost/api/control/derived/x/enabled", "nope"), rejectingParams())],
    ["POST /derived/validate", () => validate.POST(post("http://localhost/api/control/derived/validate", "nope"))],
    ["POST /derived/preview", () => preview.POST(post("http://localhost/api/control/derived/preview", "nope"))],
    ["POST /derived/[id]/review-source-update", () => reviewSourceUpdate.POST(post("http://localhost/api/control/derived/x/review", "nope"), rejectingParams())],
    ["GET /derived", () => collection.GET(new Request("http://localhost/api/control/derived"))],
    ["GET /derived/[id]", () => item.GET(new Request("http://localhost/api/control/derived/x"), rejectingParams())],
  ];

  /** Awaiting params before authorizing would surface as a rejected promise, not a 401. */
  function rejectingParams(): { params: Promise<{ id: string }> } {
    const promise = Promise.reject(new Error("params awaited before authorization"));
    promise.catch(() => {});
    return { params: promise };
  }

  test.each(unauthorized)("%s rejects before parsing the body, awaiting params, or touching storage", async (_label, invoke) => {
    auth.authorized = false;
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const response = await invoke();
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(database.touched).toBe(false);
      expect(clickhouse.calls).toEqual([]);
      expect(repository.calls).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });

  test("reads need only definitions:read; every mutation demands write plus same-origin", async () => {
    await collection.GET(new Request("http://localhost/api/control/derived"));
    expect(auth.calls).toEqual([{ capability: "definitions:read", mutation: false }]);

    auth.calls = [];
    await collection.POST(post("http://localhost/api/control/derived", draftBody()));
    expect(auth.calls).toEqual([{ capability: "definitions:write", mutation: true }]);
  });
});

// ---------------------------------------------------------------------------
// Collection and item
// ---------------------------------------------------------------------------

describe("GET /api/control/derived", () => {
  test("requires namespace scope and passes history through", async () => {
    const missing = await collection.GET(new Request("http://localhost/api/control/derived?history=true"));
    expect(missing.status).toBe(400);
    const response = await collection.GET(new Request(`http://localhost/api/control/derived?namespaceId=${NAMESPACE_ID}&history=true`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ definitions: [] });
    expect(repository.calls).toEqual([{ name: "list", args: [{ namespaceId: NAMESPACE_ID, includeHistory: true }] }]);
  });

  test("history defaults to false inside the required namespace", async () => {
    await collection.GET(new Request(`http://localhost/api/control/derived?namespaceId=${NAMESPACE_ID}`));
    expect(repository.calls[0]!.args).toEqual([{ namespaceId: NAMESPACE_ID, includeHistory: false }]);
  });
});

describe("POST /api/control/derived", () => {
  test("publishes version 1 atomically", async () => {
    const response = await collection.POST(post("http://localhost/api/control/derived", draftBody()));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ version: 1, revision: 1, versionCreated: true });
    expect(database.tables).toEqual([
      "derived_metric_definitions",
      "derived_metric_versions",
      "derived_metric_inputs",
    ]);
    expect(database.committed).toBe(true);
  });

  test("a malformed body is a structured 400 and writes nothing", async () => {
    const response = await collection.POST(post("http://localhost/api/control/derived", draftBody({ name: "" })));
    expect(response.status).toBe(400);
    expect((await response.json()).error.fields.name).toBeDefined();
    expect(database.tables).toEqual([]);
  });

  test("rejects noncanonical names as structured name fields after authorization", async () => {
    for (const name of ["Checkout latency", "checkout.latency", "checkout__latency", "métrique", `a${"1".repeat(63)}`]) {
      const response = await collection.POST(post("http://localhost/api/control/derived", draftBody({ name })));
      expect(response.status).toBe(400);
      expect((await response.json()).error.fields.name).toEqual([METRIC_NAME_FORMAT_MESSAGE]);
      expect(database.tables).toEqual([]);
    }
  });

  test("a draft that fails source validation writes nothing", async () => {
    const response = await collection.POST(post("http://localhost/api/control/derived", draftBody({
      inputs: (draftBody().inputs as Record<string, unknown>[]).map((input, index) =>
        index === 1 ? { ...input, sourceMetricVersionId: "99999999-9999-4999-8999-999999999999" } : input,
      ),
    })));
    expect(response.status).toBe(400);
    expect(database.tables).toEqual([]);
  });
});

describe("GET /api/control/derived/[id]", () => {
  test("returns the authorized authoring view with source display metadata", async () => {
    const response = await item.GET(new Request("http://localhost/api/control/derived/x?history=true"), params);
    expect(response.status).toBe(200);
    const definition = await response.json();
    expect(definition.definitionId).toBe(DERIVED_ID);
    expect(definition.currentVersion.inputs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sourceDefinitionName: "Requests with errors",
        sourceMetricVersion: 1,
      }),
      expect.objectContaining({
        sourceDefinitionName: "Successful requests",
        sourceMetricVersion: 1,
      }),
    ]));
    expect(definition).not.toHaveProperty("sql");
    expect(definition).not.toHaveProperty("credentials");
    expect(repository.calls).toEqual([{ name: "get", args: [DERIVED_ID, true] }]);
  });
});

describe("PATCH /api/control/derived/[id]", () => {
  const currentVersionRow = {
    id: "version-1",
    definitionId: DERIVED_ID,
    version: 3,
    isCurrent: true,
    driverInputId: "input-6",
    outputDimensions: [{ id: REGION, name: "region", driverSourceLabelName: "datacenter" }],
    formulaAst: ERROR_SHARE,
    outputUnit: "percent",
  };
  const currentInputRows = [
    {
      id: "input-6",
      slot: 6,
      alias: "errors",
      sourceDefinitionId: SOURCE_A_DEFINITION,
      sourceMetricVersionId: SOURCE_A_VERSION,
      aggregation: "sum",
      percentileLevel: null,
      filters: [],
      labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "datacenter" }],
      missingPolicy: "zero",
    },
    {
      id: "input-1",
      slot: 1,
      alias: "successes",
      sourceDefinitionId: SOURCE_B_DEFINITION,
      sourceMetricVersionId: SOURCE_B_VERSION,
      aggregation: "sum",
      percentileLevel: null,
      filters: [],
      labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }],
      missingPolicy: "omit",
    },
  ];

  test("a name-only edit bumps the revision without minting a version", async () => {
    database.selects = [
      [{ namespaceId: NAMESPACE_ID, name: "error_share" }],
      [{ id: NAMESPACE_ID }],
      [],
      [{ id: DERIVED_ID }],
      [{ id: NAMESPACE_ID }],
      SOURCE_ROWS,
      [currentVersionRow],
      currentInputRows,
    ];
    const response = await item.PATCH(
      post("http://localhost/api/control/derived/x", { ...draftBody({ name: "failure_share" }), revision: 7 }),
      params,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ version: 3, revision: 8, versionCreated: false });
    expect(database.tables).toEqual(["update:derived_metric_definitions"]);
  });

  test("a formula edit mints a new immutable version in the same transaction", async () => {
    database.selects = [
      [{ namespaceId: NAMESPACE_ID, name: "error_share" }],
      [{ id: NAMESPACE_ID }],
      [],
      [{ id: DERIVED_ID }],
      [{ id: NAMESPACE_ID }],
      SOURCE_ROWS,
      [currentVersionRow],
      currentInputRows,
    ];
    const response = await item.PATCH(
      post("http://localhost/api/control/derived/x", {
        ...draftBody({ formulaAst: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 1 } } }),
        revision: 7,
      }),
      params,
    );
    expect(await response.json()).toMatchObject({ version: 4, versionCreated: true });
    expect(database.tables).toEqual([
      "update:derived_metric_definitions",
      "update:derived_metric_versions",
      "derived_metric_versions",
      "derived_metric_inputs",
    ]);
    expect(database.committed).toBe(true);
  });

  test("a stale revision surfaces as 409", async () => {
    database.selects = [
      [{ namespaceId: NAMESPACE_ID, name: "error_share" }],
      [{ id: NAMESPACE_ID }],
      [],
      [{ id: DERIVED_ID }],
      [{ id: NAMESPACE_ID }],
      SOURCE_ROWS,
      [],
      [{ id: DERIVED_ID }],
    ];
    const response = await item.PATCH(
      post("http://localhost/api/control/derived/x", { ...draftBody(), revision: 2 }),
      params,
    );
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("conflict");
  });

  test("a missing or non-positive revision is a 400", async () => {
    const response = await item.PATCH(post("http://localhost/api/control/derived/x", { ...draftBody(), revision: 0 }), params);
    expect(response.status).toBe(400);
    expect((await response.json()).error.fields.revision).toBeDefined();
  });
});

describe("DELETE /api/control/derived/[id]", () => {
  test("takes its revision from the query string", async () => {
    database.selects = [[{ id: DERIVED_ID, revision: 8 }]];
    const response = await item.DELETE(
      new Request("http://localhost/api/control/derived/x?revision=7", { method: "DELETE" }),
      params,
    );
    expect(response.status).toBe(200);
    expect(database.updates[0]!.deletedAt).toBeInstanceOf(Date);
    expect(database.updates[0]!.enabled).toBe(false);
  });

  test("a missing revision is a 400 before storage", async () => {
    const response = await item.DELETE(new Request("http://localhost/api/control/derived/x", { method: "DELETE" }), params);
    expect(response.status).toBe(400);
    expect(database.updates).toEqual([]);
  });
});

describe("PATCH /api/control/derived/[id]/enabled", () => {
  test("disables the definition at the expected revision", async () => {
    database.selects = [[{ id: DERIVED_ID, revision: 8 }]];
    const response = await enabled.PATCH(
      post("http://localhost/api/control/derived/x/enabled", { enabled: false, revision: 7 }),
      params,
    );
    expect(response.status).toBe(200);
    expect(database.updates[0]!.enabled).toBe(false);
  });

  test("a non-boolean enabled is a 400", async () => {
    const response = await enabled.PATCH(post("http://localhost/api/control/derived/x/enabled", { enabled: "off", revision: 7 }), params);
    expect(response.status).toBe(400);
    expect((await response.json()).error.fields.enabled).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Validate
// ---------------------------------------------------------------------------

describe("POST /api/control/derived/validate", () => {
  test("a sound draft returns an empty diagnostic list with its summary and minimum", async () => {
    const response = await validate.POST(post("http://localhost/api/control/derived/validate", { draft: draftBody() }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      diagnostics: [],
      formulaSummary: "100 × errors ÷ (errors + successes)",
      minimumGranularitySeconds: 90,
    });
  });

  test("an incomplete draft is a 200 with diagnostics, not a 4xx", async () => {
    const inputs = (draftBody().inputs as Record<string, unknown>[]).map((input) => ({ ...input, aggregationConfirmed: false }));
    const response = await validate.POST(post("http://localhost/api/control/derived/validate", { draft: draftBody({ inputs }) }));
    expect(response.status).toBe(200);
    expect((await response.json()).diagnostics.length).toBeGreaterThan(0);
  });

  test("malformed transport is still a 400", async () => {
    const response = await validate.POST(post("http://localhost/api/control/derived/validate", { draft: 7 }));
    expect(response.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

const previewQuery = { from: "2026-01-01T00:00:00Z", to: "2026-01-01T01:00:00Z", groupBy: ["region"], pointLimit: 10 };

describe("POST /api/control/derived/preview", () => {
  test("executes exactly one derived statement under the derived budget and explains omissions", async () => {
    clickhouse.body = [
      JSON.stringify({ bucket: "2026-01-01T00:00:00Z", labels: { region: "iad" }, input_1_value: 8, input_6_value: 2, value: 20, missing_input: 0 }),
      JSON.stringify({ bucket: "2026-01-01T00:01:30Z", labels: { region: "iad" }, input_1_value: null, input_6_value: 2, value: null, missing_input: 1 }),
      JSON.stringify({ bucket: "2026-01-01T00:03:00Z", labels: { region: "iad" }, input_1_value: 0, input_6_value: 0, value: null, missing_input: 0 }),
    ].join("\n");

    const response = await preview.POST(post("http://localhost/api/control/derived/preview", { stage: "calculation", draft: draftBody(), query: previewQuery }));
    expect(response.status).toBe(200);
    expect(clickhouse.calls).toHaveLength(1);
    expect(clickhouse.calls[0]!.budget).toEqual({ maxMemoryBytes: 512 * 1024 * 1024, joinUseNulls: true });

    const payload = await response.json();
    expect(payload.stage).toBe("calculation");
    expect(payload.rows.map((row: { omissionReason: string | null }) => row.omissionReason)).toEqual([
      null,
      "missing_input",
      "division_by_zero",
    ]);
    // A null value is a row, not an absence: the omission is the answer.
    expect(payload.rows).toHaveLength(3);
    expect(payload.rows[1].value).toBeNull();
  });

  test("an alignment stage runs one bounded query with no compiled formula, unnamed and formula-free", async () => {
    clickhouse.body = [
      JSON.stringify({ bucket: "2026-01-01T00:00:00Z", labels: { region: "iad" }, input_1_value: 8, input_6_value: 2 }),
      JSON.stringify({ bucket: "2026-01-01T00:01:30Z", labels: { region: "dub" }, input_1_value: null, input_6_value: 4 }),
    ].join("\n");

    const response = await preview.POST(post("http://localhost/api/control/derived/preview", {
      stage: "alignment",
      // Neither a name nor a usable formula exists yet — which is exactly when
      // an operator wants to see whether their alignment works.
      draft: draftBody({ name: "", formulaAst: { kind: "constant", value: 0 } }),
      query: previewQuery,
    }));
    expect(response.status).toBe(200);
    expect(clickhouse.calls).toHaveLength(1);
    const projection = clickhouse.calls[0]!.sql.slice(
      clickhouse.calls[0]!.sql.indexOf("\nSELECT\n"),
      clickhouse.calls[0]!.sql.indexOf("\nFROM input_"),
    );
    expect(projection).toContain("input_1_value");
    expect(projection).not.toContain("AS value");

    const payload = await response.json();
    expect(payload.stage).toBe("alignment");
    expect(payload.rows).toEqual([
      { bucket: "2026-01-01T00:00:00Z", labels: { region: "iad" }, inputs: [{ slot: 1, value: 8 }, { slot: 6, value: 2 }] },
      { bucket: "2026-01-01T00:01:30Z", labels: { region: "dub" }, inputs: [{ slot: 1, value: null }, { slot: 6, value: 4 }] },
    ]);
    expect(payload.coverage).toEqual({
      driverRows: 2,
      byInput: { "1": { presentRows: 1, totalDriverRows: 2 }, "6": { presentRows: 2, totalDriverRows: 2 } },
    });
  });

  test("a calculation stage previews an unnamed draft; only publishing needs the name", async () => {
    clickhouse.body = JSON.stringify({ bucket: "a", labels: {}, input_1_value: 8, input_6_value: 2, value: 20, missing_input: 0 });
    const response = await preview.POST(post("http://localhost/api/control/derived/preview", {
      stage: "calculation",
      draft: draftBody({ name: "" }),
      query: previewQuery,
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).rows[0].value).toBe(20);
  });

  test("an alignment stage still refuses an incomplete mapping, and never reaches ClickHouse", async () => {
    const inputs = (draftBody().inputs as Record<string, unknown>[]).map((input, index) =>
      index === 1 ? { ...input, labelMappings: [], confirmedBroadcastDimensionIds: [] } : input,
    );
    const response = await preview.POST(post("http://localhost/api/control/derived/preview", {
      stage: "alignment",
      draft: draftBody({ inputs }),
      query: previewQuery,
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error.fields.labelMappings).toBeDefined();
    expect(clickhouse.calls).toEqual([]);
  });

  test.each([[undefined], ["calculate"], [7]])("an unknown stage %p is a field error before any execution", async (stage) => {
    const response = await preview.POST(post("http://localhost/api/control/derived/preview", {
      stage,
      draft: draftBody(),
      query: previewQuery,
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error.fields.stage).toEqual(["must be alignment or calculation"]);
    expect(clickhouse.calls).toEqual([]);
  });

  test("the driver column has no alignment question and a broadcaster names every dimension", async () => {
    clickhouse.body = "";
    const inputs = (draftBody().inputs as Record<string, unknown>[]).map((input, index) =>
      index === 1 ? { ...input, labelMappings: [], confirmedBroadcastDimensionIds: [REGION] } : input,
    );
    const response = await preview.POST(post("http://localhost/api/control/derived/preview", {
      stage: "calculation",
      draft: draftBody({ inputs }),
      query: previewQuery,
    }));
    const payload = await response.json();
    expect(payload.columns).toEqual([
      { slot: 1, alias: "successes", alignmentByDimension: { region: "broadcast" } },
      { slot: 6, alias: "errors", alignmentByDimension: {} },
    ]);
  });

  test("coverage counts rows inside the selected range only", async () => {
    clickhouse.body = [
      JSON.stringify({ bucket: "a", labels: {}, input_1_value: 8, input_6_value: 2, value: 20, missing_input: 0 }),
      JSON.stringify({ bucket: "b", labels: {}, input_1_value: null, input_6_value: 2, value: null, missing_input: 1 }),
    ].join("\n");
    const response = await preview.POST(post("http://localhost/api/control/derived/preview", { stage: "calculation", draft: draftBody(), query: previewQuery }));
    expect((await response.json()).coverage).toEqual({
      driverRows: 2,
      outputRows: 1,
      byInput: { "1": { presentRows: 1, totalDriverRows: 2 }, "6": { presentRows: 2, totalDriverRows: 2 } },
    });
  });

  test("a draft with diagnostics is rejected with the structured envelope and never reaches ClickHouse", async () => {
    const response = await preview.POST(post("http://localhost/api/control/derived/preview", {
      stage: "calculation",
      draft: draftBody({ driverSlot: 3 }),
      query: previewQuery,
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error.fields.driverSlot).toBeDefined();
    expect(clickhouse.calls).toEqual([]);
  });

  test("a malformed query is a 400 before any execution", async () => {
    const response = await preview.POST(post("http://localhost/api/control/derived/preview", {
      stage: "calculation",
      draft: draftBody(),
      query: { from: "2026-01-01", to: "2026-01-01T01:00:00Z" },
    }));
    expect(response.status).toBe(400);
    expect(clickhouse.calls).toEqual([]);
  });

  test("an invalid pinned source is a field error and makes zero ClickHouse calls", async () => {
    const inputs = (draftBody().inputs as Record<string, unknown>[]).map((input, index) =>
      index === 1 ? { ...input, sourceMetricVersionId: "99999999-9999-4999-8999-999999999999" } : input,
    );
    const response = await preview.POST(post("http://localhost/api/control/derived/preview", {
      stage: "alignment",
      draft: draftBody({ inputs }),
      query: previewQuery,
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error.fields.inputs).toBeDefined();
    expect(clickhouse.calls).toEqual([]);
  });

  test("a result past the point limit is rejected rather than silently clipped", async () => {
    clickhouse.body = Array.from({ length: 3 }, (_, index) =>
      JSON.stringify({ bucket: `b${index}`, labels: {}, input_1_value: 1, input_6_value: 1, value: 1, missing_input: 0 }),
    ).join("\n");
    const response = await preview.POST(post("http://localhost/api/control/derived/preview", {
      stage: "calculation",
      draft: draftBody(),
      query: { ...previewQuery, pointLimit: 2 },
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error.fields.pointLimit).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Review source update
// ---------------------------------------------------------------------------

describe("POST /api/control/derived/[id]/review-source-update", () => {
  test("a re-pinned driver withdraws every input's alignment, not only its own", async () => {
    // Slot 1's source is unchanged; slot 6 — the driver — has moved on.
    database.selects = [[
      { id: SOURCE_A_VERSION_2, definitionId: SOURCE_A_DEFINITION },
      { id: SOURCE_B_VERSION, definitionId: SOURCE_B_DEFINITION },
    ]];
    const response = await reviewSourceUpdate.POST(
      post("http://localhost/api/control/derived/x/review", { revision: 7 }),
      params,
    );
    expect(response.status).toBe(200);
    const { draft, changedSlots } = await response.json();
    expect(changedSlots).toEqual([6]);

    const errors = draft.inputs.find((input: { slot: number }) => input.slot === 6);
    expect(errors.sourceMetricVersionId).toBe(SOURCE_A_VERSION_2);
    expect(errors.aggregationConfirmed).toBe(false);
    expect(errors.labelMappings).toEqual([]);
    expect(errors.confirmedBroadcastDimensionIds).toEqual([]);

    const successes = draft.inputs.find((input: { slot: number }) => input.slot === 1);
    // The pin itself is untouched, and its aggregate answer still stands…
    expect(successes.sourceMetricVersionId).toBe(SOURCE_B_VERSION);
    expect(successes.aggregationConfirmed).toBe(true);
    // …but its alignment was answered against dimensions whose driver label is
    // now unknown, so retaining it would assert something meaningless.
    expect(successes.labelMappings).toEqual([]);
    expect(successes.confirmedBroadcastDimensionIds).toEqual([]);
  });

  test("a re-pinned non-driver withdraws only its own answers", async () => {
    // Slot 1 moved; the driver (slot 6) did not.
    database.selects = [[
      { id: SOURCE_A_VERSION, definitionId: SOURCE_A_DEFINITION },
      { id: "bbbbbbbb-9999-4999-8999-999999999999", definitionId: SOURCE_B_DEFINITION },
    ]];
    const response = await reviewSourceUpdate.POST(post("http://localhost/api/control/derived/x/review", { revision: 7 }), params);
    const { draft, changedSlots } = await response.json();
    expect(changedSlots).toEqual([1]);

    const successes = draft.inputs.find((input: { slot: number }) => input.slot === 1);
    expect(successes.labelMappings).toEqual([]);
    expect(successes.confirmedBroadcastDimensionIds).toEqual([]);
    expect(successes.aggregationConfirmed).toBe(false);

    const errors = draft.inputs.find((input: { slot: number }) => input.slot === 6);
    expect(errors.aggregationConfirmed).toBe(true);
    expect(errors.labelMappings).toEqual([
      { outputDimensionId: REGION, sourceLabelName: "datacenter" },
      { outputDimensionId: ZONE, sourceLabelName: "rack" },
    ]);
    // The result shape never changed, so the dimensions keep their driver labels.
    expect(draft.outputDimensions).toEqual([
      { id: REGION, name: "region", driverSourceLabelName: "datacenter", driverMappingConfirmed: true },
      { id: ZONE, name: "zone", driverSourceLabelName: "rack", driverMappingConfirmed: true },
    ]);
  });

  test("a changed driver invalidates every dimension's driver mapping", async () => {
    database.selects = [[
      { id: SOURCE_A_VERSION_2, definitionId: SOURCE_A_DEFINITION },
      { id: SOURCE_B_VERSION, definitionId: SOURCE_B_DEFINITION },
    ]];
    const response = await reviewSourceUpdate.POST(post("http://localhost/api/control/derived/x/review", { revision: 7 }), params);
    const { draft } = await response.json();
    expect(draft.outputDimensions).toEqual([
      { id: REGION, name: "region", driverSourceLabelName: null, driverMappingConfirmed: false },
      { id: ZONE, name: "zone", driverSourceLabelName: null, driverMappingConfirmed: false },
    ]);
  });

  test("an unchanged catalog returns the published draft intact and no changed slots", async () => {
    database.selects = [[
      { id: SOURCE_A_VERSION, definitionId: SOURCE_A_DEFINITION },
      { id: SOURCE_B_VERSION, definitionId: SOURCE_B_DEFINITION },
    ]];
    const response = await reviewSourceUpdate.POST(post("http://localhost/api/control/derived/x/review", { revision: 7 }), params);
    const { draft, changedSlots } = await response.json();
    expect(changedSlots).toEqual([]);
    expect(draft.outputDimensions[0].driverMappingConfirmed).toBe(true);
    expect(draft.inputs.every((input: { aggregationConfirmed: boolean }) => input.aggregationConfirmed)).toBe(true);
  });

  test("a stale revision is a 409 and persists nothing", async () => {
    const response = await reviewSourceUpdate.POST(post("http://localhost/api/control/derived/x/review", { revision: 6 }), params);
    expect(response.status).toBe(409);
    expect(database.tables).toEqual([]);
    expect(database.updates).toEqual([]);
  });
});
