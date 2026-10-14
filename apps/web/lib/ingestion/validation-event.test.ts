import { describe, expect, test } from "bun:test";

import type { Database } from "../db/client";
import {
  publishValidationEvent,
  publishValidationEventUsing,
  validationIngestConfigFromEnvironment,
} from "./validation-event";
import type { PublishValidationEventInput, ValidationIngestConfig } from "./validation-event";

const TOKEN = "validation-secret-that-must-not-leak";
const EVENT = { acceptance: true, payload: { amount: 49.5, marker: "event-payload-must-not-leak" } };
const INPUT: PublishValidationEventInput = {
  event: EVENT,
  requiredSnapshotVersion: null,
  descriptorId: null,
  target: null,
};
const CONFIG: ValidationIngestConfig = {
  url: new URL("https://engine.invalid/ingest/validation"),
  token: TOKEN,
  deadlineMs: 10_000,
};

function diagnosticReport(snapshotVersion = "7") {
  return {
    accepted: 0,
    rejected: [],
    rows: 0,
    groups: [],
    diagnostics: {
      snapshot_version: snapshotVersion,
      events_with_descriptor_match: 0,
      descriptor_matches: 0,
      candidate_evaluations: 0,
      filter_passed: 0,
      filter_skipped: 0,
      filter_failed: 0,
      source_missed: 0,
      value_misses: 0,
      array_item_candidates: 0,
      array_items_missed: 0,
      array_items_failed: 0,
      rows_emitted: 0,
      empty_arrays: 0,
      extraction_failures: {},
      planned_sample_count: 0,
      planned_samples: [],
      planned_samples_truncated: false,
    },
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

function databaseReturning(...resultSets: unknown[][]): Database {
  let query = 0;
  return {
    select() {
      const rows = resultSets[query++] ?? [];
      const chain = {
        from: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        orderBy: async () => rows,
      };
      return chain;
    },
  } as unknown as Database;
}

function fetchSequence(responses: Array<Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = (async (resource: URL | RequestInfo, init?: RequestInit) => {
    calls.push({ url: resource.toString(), init: init ?? {} });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (!next) throw new Error("unexpected validation fetch");
    return next;
  }) as typeof fetch;
  return { calls, fetcher };
}

function reportWithDiagnostics(patch: Record<string, unknown>) {
  const report = diagnosticReport();
  return { ...report, diagnostics: { ...report.diagnostics, ...patch } };
}

async function expectMalformedDiagnostics(report: unknown) {
  const { fetcher } = fetchSequence([jsonResponse(report)]);
  const result = await publishValidationEventUsing(databaseReturning(), fetcher, CONFIG, INPUT, "default");
  expect(result).toEqual({
    outcome: "rejected",
    upstreamStatus: 502,
    code: "malformed_upstream",
    message: "The ingestion service returned an invalid response",
  });
  expect(JSON.stringify(result)).not.toContain(TOKEN);
  expect(JSON.stringify(result)).not.toContain("event-payload-must-not-leak");
}

describe("validation ingestion configuration", () => {
  test("accepts only an HTTP(S) URL and non-empty token, clearing query and fragment", () => {
    const previousUrl = process.env.BAYOU_VALIDATION_INGEST_URL;
    const previousToken = process.env.BAYOU_VALIDATION_INGEST_TOKEN;
    try {
      process.env.BAYOU_VALIDATION_INGEST_URL = "https://engine.invalid/ingest/validation?leak=yes#fragment";
      process.env.BAYOU_VALIDATION_INGEST_TOKEN = TOKEN;
      expect(validationIngestConfigFromEnvironment()).toEqual({
        url: new URL("https://engine.invalid/ingest/validation"),
        token: TOKEN,
        deadlineMs: 10_000,
      });

      process.env.BAYOU_VALIDATION_INGEST_URL = "/ingest/validation";
      expect(validationIngestConfigFromEnvironment()).toBeNull();
      process.env.BAYOU_VALIDATION_INGEST_URL = "file:///tmp/validation";
      expect(validationIngestConfigFromEnvironment()).toBeNull();
      process.env.BAYOU_VALIDATION_INGEST_URL = "https://engine.invalid/ingest/validation";
      process.env.BAYOU_VALIDATION_INGEST_TOKEN = "   ";
      expect(validationIngestConfigFromEnvironment()).toBeNull();
    } finally {
      if (previousUrl === undefined) delete process.env.BAYOU_VALIDATION_INGEST_URL;
      else process.env.BAYOU_VALIDATION_INGEST_URL = previousUrl;
      if (previousToken === undefined) delete process.env.BAYOU_VALIDATION_INGEST_TOKEN;
      else process.env.BAYOU_VALIDATION_INGEST_TOKEN = previousToken;
    }
  });

  test("returns the stable unavailable result before database access when configuration is missing", async () => {
    const previousUrl = process.env.BAYOU_VALIDATION_INGEST_URL;
    const previousToken = process.env.BAYOU_VALIDATION_INGEST_TOKEN;
    delete process.env.BAYOU_VALIDATION_INGEST_URL;
    delete process.env.BAYOU_VALIDATION_INGEST_TOKEN;
    try {
      expect(await publishValidationEvent(INPUT)).toEqual({
        outcome: "rejected",
        upstreamStatus: 503,
        code: "validation_ingest_not_configured",
        message: "Validation ingestion is not configured",
      });
    } finally {
      if (previousUrl !== undefined) process.env.BAYOU_VALIDATION_INGEST_URL = previousUrl;
      if (previousToken !== undefined) process.env.BAYOU_VALIDATION_INGEST_TOKEN = previousToken;
    }
  });
});

describe("publishValidationEventUsing", () => {
  test("preflights with [] and sends the serialized event once using only the configured URL and token", async () => {
    const { calls, fetcher } = fetchSequence([
      jsonResponse(diagnosticReport("7")),
      jsonResponse({ ...diagnosticReport("7"), accepted: 1 }),
    ]);

    const result = await publishValidationEventUsing(databaseReturning(), fetcher, CONFIG, INPUT, "default");

    expect(result).toMatchObject({ outcome: "report", upstreamStatus: 200, report: { accepted: 1 } });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://engine.invalid/ingest/validation?diagnostics=summary");
    expect(calls[1]!.url).toBe("https://engine.invalid/ingest/validation?diagnostics=summary");
    expect(calls[0]!.init.body).toBe("[]");
    expect(new TextDecoder().decode(calls[1]!.init.body as Uint8Array)).toBe(JSON.stringify(EVENT));
    expect(calls[0]!.init.headers).toEqual({ "x-bayou-tenant-id": "default", authorization: `Bearer ${TOKEN}`, "content-type": "application/json" });
    expect(calls[1]!.init.headers).toEqual(calls[0]!.init.headers);
    expect(calls.map(({ init }) => ({
      method: init.method,
      redirect: init.redirect,
      cache: init.cache,
      signal: init.signal,
    }))).toEqual([
      { method: "POST", redirect: "error", cache: "no-store", signal: calls[0]!.init.signal },
      { method: "POST", redirect: "error", cache: "no-store", signal: calls[0]!.init.signal },
    ]);
  });

  test("puts exact target diagnostics on the real send but not the preflight", async () => {
    const descriptorId = "11111111-1111-4111-8111-111111111111";
    const definitionId = "22222222-2222-4222-8222-222222222222";
    const metricId = "33333333-3333-4333-8333-333333333333";
    const { calls, fetcher } = fetchSequence([jsonResponse(diagnosticReport()), jsonResponse(diagnosticReport())]);
    const database = databaseReturning(
      [{ id: descriptorId, enabled: true, definitionId: null, definitionName: null, definitionEnabled: null }],
      [{ id: definitionId, metricId, enabled: true, descriptorId: null, descriptorName: null, descriptorEnabled: null, rowSourceKind: "event", rowSourceExpression: null }],
    );

    await publishValidationEventUsing(database, fetcher, CONFIG, {
      ...INPUT,
      descriptorId,
      target: { definitionId, metricId },
    }, "default");

    expect(calls[0]!.url).toBe("https://engine.invalid/ingest/validation?diagnostics=summary");
    const realUrl = new URL(calls[1]!.url);
    expect(Object.fromEntries(realUrl.searchParams)).toEqual({
      diagnostics: "summary",
      target_descriptor_id: descriptorId,
      target_definition_id: definitionId,
      target_metric_id: metricId,
    });
  });

  test("returns engine_snapshot_pending without sending the event when the preflight snapshot is stale", async () => {
    const { calls, fetcher } = fetchSequence([jsonResponse(diagnosticReport("8"))]);
    const result = await publishValidationEventUsing(databaseReturning(), fetcher, CONFIG, {
      ...INPUT,
      requiredSnapshotVersion: "9",
    }, "default");
    expect(result).toEqual({ outcome: "not_ready", reason: "engine_snapshot_pending" });
    expect(calls).toHaveLength(1);
  });

  test.each([401, 403])("maps upstream status %s to a sanitized server authorization failure", async (status) => {
    const expected = {
      outcome: "rejected",
      upstreamStatus: 502,
      code: "validation_ingest_unauthorized",
      message: "Validation ingestion is not authorized",
    } as const;
    const preflight = fetchSequence([jsonResponse({ error: { code: TOKEN, message: JSON.stringify(EVENT) } }, status)]);
    expect(await publishValidationEventUsing(databaseReturning(), preflight.fetcher, CONFIG, INPUT, "default")).toEqual(expected);
    const realSend = await publishValidationEventUsing(
      databaseReturning(),
      fetchSequence([jsonResponse(diagnosticReport()), jsonResponse({ error: { code: TOKEN, message: JSON.stringify(EVENT) } }, status)]).fetcher,
      CONFIG,
      INPUT, "default",
    );
    expect(realSend).toEqual(expected);
    expect(JSON.stringify(realSend)).not.toContain(TOKEN);
    expect(JSON.stringify(realSend)).not.toContain("event-payload-must-not-leak");
  });

  test("returns only the stable rejected envelope from an ordinary upstream error", async () => {
    const { fetcher } = fetchSequence([
      jsonResponse(diagnosticReport()),
      jsonResponse({ error: { code: "invalid_event", message: "Event was rejected", internal: "operator detail" }, extra: true }, 422),
    ]);
    expect(await publishValidationEventUsing(databaseReturning(), fetcher, CONFIG, INPUT, "default")).toEqual({
      outcome: "rejected",
      upstreamStatus: 422,
      code: "invalid_event",
      message: "Event was rejected",
    });
  });

  test("sanitizes network failures and never retries the real event", async () => {
    const { calls, fetcher } = fetchSequence([jsonResponse(diagnosticReport()), new Error(`${TOKEN} ${JSON.stringify(EVENT)}`)]);
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...values: unknown[]) => { logged.push(values.map(String).join(" ")); };
    try {
      const result = await publishValidationEventUsing(databaseReturning(), fetcher, CONFIG, INPUT, "default");
      expect(result).toEqual({
        outcome: "rejected",
        upstreamStatus: 502,
        code: "ingest_unavailable",
        message: "The ingestion service is unavailable",
      });
      expect(calls).toHaveLength(2);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      expect(JSON.stringify(result)).not.toContain("event-payload-must-not-leak");
      expect(logged.join("\n")).not.toContain(TOKEN);
      expect(logged.join("\n")).not.toContain("event-payload-must-not-leak");
    } finally {
      console.error = originalError;
    }
  });

  test("uses one deadline across both requests and sanitizes timeout errors", async () => {
    let calls = 0;
    const fetcher = (async (_resource: URL | RequestInfo, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) return jsonResponse(diagnosticReport());
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error(`${TOKEN} ${JSON.stringify(EVENT)}`)), { once: true });
      });
    }) as typeof fetch;
    const result = await publishValidationEventUsing(databaseReturning(), fetcher, { ...CONFIG, deadlineMs: 1 }, INPUT, "default");
    expect(result).toEqual({
      outcome: "rejected",
      upstreamStatus: 502,
      code: "ingest_unavailable",
      message: "The ingestion service is unavailable",
    });
    expect(calls).toBe(2);
  });

  test("rejects malformed upstream bodies without exposing their contents", async () => {
    const malformed = { accepted: 1, token: TOKEN, event: EVENT };
    const { fetcher } = fetchSequence([jsonResponse(malformed)]);
    const result = await publishValidationEventUsing(databaseReturning(), fetcher, CONFIG, INPUT, "default");
    expect(result).toEqual({
      outcome: "rejected",

      upstreamStatus: 502,
      code: "malformed_upstream",
      message: "The ingestion service returned an invalid response",
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain("event-payload-must-not-leak");
  });

  test.each([
    ["negative array counter", reportWithDiagnostics({ array_item_candidates: -1 })],
    ["fractional array counter", reportWithDiagnostics({ array_items_failed: 1.5 })],
    ["unknown target sample outcome", reportWithDiagnostics({ target_sample: { outcome: "unexpected" } })],
    ["unknown target outcome", reportWithDiagnostics({
      target: {
        outcome: "unexpected",
        rows_planned: 0,
        rows_committed: 0,
        rows_buffered: 0,
        rows_failed: 0,
        rows_unwritable: 0,
        array_item_candidates: 0,
        array_items_missed: 0,
        array_items_failed: 0,
      },
    })],
    ["negative target counter", reportWithDiagnostics({
      target: {
        outcome: "row_planned",
        rows_planned: -1,
        rows_committed: 0,
        rows_buffered: 0,
        rows_failed: 0,
        rows_unwritable: 0,
        array_item_candidates: 0,
        array_items_missed: 0,
        array_items_failed: 0,
      },
    })],
    ["negative planned sample index", reportWithDiagnostics({
      planned_samples: [{ event_index: -1, scope_kind: "descriptor", key_hash: "hash" }],
    })],
    ["unknown planned sample scope", reportWithDiagnostics({
      planned_samples: [{ event_index: 0, scope_kind: "unexpected", key_hash: "hash" }],
    })],
    ["empty planned sample key hash", reportWithDiagnostics({
      planned_samples: [{ event_index: 0, scope_kind: "descriptor", key_hash: "" }],
    })],
    ["negative extraction failure count", reportWithDiagnostics({
      extraction_failures: { value_missing: -1 },
    })],
    ["non-map extraction failures", reportWithDiagnostics({ extraction_failures: [] })],
  ])("rejects malformed current diagnostics: %s", async (_label, report) => {
    await expectMalformedDiagnostics(report);
  });

  test("accepts an event exactly at the 256 KiB UTF-8 boundary", async () => {
    const { calls, fetcher } = fetchSequence([jsonResponse(diagnosticReport()), jsonResponse(diagnosticReport())]);
    const event = { value: "x".repeat((256 * 1024) - 12) };
    expect(new TextEncoder().encode(JSON.stringify(event)).byteLength).toBe(256 * 1024);
    expect((await publishValidationEventUsing(databaseReturning(), fetcher, CONFIG, { ...INPUT, event }, "default")).outcome).toBe("report");
    expect(calls).toHaveLength(2);
  });

  test("rejects an oversized serialized event before fetch", async () => {
    const { calls, fetcher } = fetchSequence([]);
    const result = await publishValidationEventUsing(databaseReturning(), fetcher, CONFIG, {
      ...INPUT,
      event: { value: "x".repeat(256 * 1024) },
    }, "default");
    expect(result).toEqual({
      outcome: "rejected",
      upstreamStatus: 413,
      code: "body_too_large",
      message: "Request body exceeds 262144 bytes",
    });
    expect(calls).toHaveLength(0);
  });

  test("rejects unavailable descriptor and stale metric targets before fetch without leaking inputs", async () => {
    const descriptorFetch = fetchSequence([]);
    const descriptorResult = await publishValidationEventUsing(databaseReturning([]), descriptorFetch.fetcher, CONFIG, {
      ...INPUT,
      descriptorId: "11111111-1111-4111-8111-111111111111",
    }, "default");
    expect(descriptorResult).toEqual({
      outcome: "rejected",
      upstreamStatus: 400,
      code: "descriptor_not_available",
      message: "Selected descriptor is not available",
    });
    expect(descriptorFetch.calls).toHaveLength(0);

    const targetFetch = fetchSequence([]);
    const targetResult = await publishValidationEventUsing(
      databaseReturning([{ id: "definition", metricId: "different", enabled: true, descriptorId: null, rowSourceKind: "event", rowSourceExpression: null }]),
      targetFetch.fetcher,
      CONFIG,
      { ...INPUT, target: { definitionId: "definition", metricId: "requested" } }, "default",
    );
    expect(targetResult).toEqual({
      outcome: "rejected",
      upstreamStatus: 400,
      code: "metric_not_current",
      message: "Selected metric version is not current",
    });
    expect(targetFetch.calls).toHaveLength(0);
    const outputs = JSON.stringify([descriptorResult, targetResult]);
    expect(outputs).not.toContain(TOKEN);
    expect(outputs).not.toContain("event-payload-must-not-leak");
  });
});
