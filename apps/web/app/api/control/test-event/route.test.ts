import { describe, expect, test } from "bun:test";

import { ApplicationError } from "@/lib/errors/application-error";
import type { PublishValidationEventInput } from "@/lib/ingestion/validation-event";
import type { TestEventResult } from "@/lib/ui/first-run";

import { POSTUsing } from "./route";

const DEFINITION_ID = "11111111-1111-4111-8111-111111111111";
const METRIC_ID = "22222222-2222-4222-8222-222222222222";
const DESCRIPTOR_ID = "33333333-3333-4333-8333-333333333333";
const BODY = {
  event: { acceptance: true, payload: { amount: 49.5 } },
  requiredSnapshotVersion: "17",
  descriptorId: DESCRIPTOR_ID,
  target: { definitionId: DEFINITION_ID, metricId: METRIC_ID },
};

function request(body: unknown): Request {
  return new Request("http://localhost/api/control/test-event", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const reportResult: TestEventResult = {
  outcome: "report",
  upstreamStatus: 202,
  report: {
    accepted: 1,
    rejected: [],
    rows: 0,
    groups: [],
    diagnostics: {
      snapshot_version: "17",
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
  },
};

describe("POST /api/control/test-event transport", () => {
  test("authorizes validation:write before reading and publishes the exact keyless body", async () => {
    const sequence: string[] = [];
    let published: PublishValidationEventInput | undefined;
    const response = await POSTUsing(
      request(BODY),
      async (authorizedRequest, capability, mutation) => {
        sequence.push("authorize");
        expect(authorizedRequest.url).toBe("http://localhost/api/control/test-event");
        expect(capability).toBe("validation:write");
        expect(mutation).toBeTrue();
      },
      async (input) => {
        sequence.push("publish");
        published = input;
        return reportResult;
      },
    );

    expect(sequence).toEqual(["authorize", "publish"]);
    expect(published).toEqual(BODY);
    expect(Object.keys(published!)).toEqual(["event", "requiredSnapshotVersion", "descriptorId", "target"]);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual(reportResult);
  });

  test("returns an authorization error before reading an invalid body or calling the publisher", async () => {
    let published = false;
    const response = await POSTUsing(
      new Request("http://localhost/api/control/test-event", { method: "POST", body: "not json" }),
      async () => { throw new ApplicationError("unauthenticated", "Authentication required"); },
      async () => {
        published = true;
        return reportResult;
      },
    );
    expect(response.status).toBe(401);
    expect(published).toBeFalse();
    expect(await response.json()).toEqual({ error: { code: "unauthenticated", message: "Authentication required" } });
  });

  test.each(["apiKey", "keyOrigin"])("rejects legacy field %s as unknown", async (field) => {
    let published = false;
    const response = await POSTUsing(
      request({ ...BODY, [field]: field === "apiKey" ? "byu_secret" : "created" }),
      async () => undefined,
      async () => {
        published = true;
        return reportResult;
      },
    );
    expect(response.status).toBe(400);
    expect(published).toBeFalse();
    expect(await response.json()).toEqual({
      outcome: "rejected",
      upstreamStatus: 400,
      code: "invalid_request",
      message: "Request contains unknown fields",
    });
  });

  test("rejects malformed JSON, array bodies, and array events with stable codes", async () => {
    const authorize = async () => undefined;
    const publish = async () => reportResult;
    const malformed = await POSTUsing(
      new Request("http://localhost/api/control/test-event", { method: "POST", body: "{" }),
      authorize,
      publish,
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ code: "malformed_json", message: "Request body must be valid JSON" });

    const arrayBody = await POSTUsing(request([]), authorize, publish);
    expect(arrayBody.status).toBe(400);
    expect(await arrayBody.json()).toMatchObject({ code: "invalid_request", message: "Request body must be an object" });

    const arrayEvent = await POSTUsing(request({ ...BODY, event: [] }), authorize, publish);
    expect(arrayEvent.status).toBe(400);
    expect(await arrayEvent.json()).toMatchObject({ code: "invalid_event", message: "event must be one JSON object" });
  });

  test("rejects an oversized request before publishing", async () => {
    let published = false;
    const response = await POSTUsing(
      request({ ...BODY, event: { value: "x".repeat(256 * 1024) } }),
      async () => undefined,
      async () => {
        published = true;
        return reportResult;
      },
    );
    expect(response.status).toBe(413);
    expect(published).toBeFalse();
    expect(await response.json()).toEqual({
      outcome: "rejected",
      upstreamStatus: 413,
      code: "body_too_large",
      message: "Request body exceeds 262144 bytes",
    });
  });

  test.each([
    [{ ...BODY, requiredSnapshotVersion: 1 }, "invalid_snapshot_version", "requiredSnapshotVersion must be a canonical decimal string or null"],
    [{ ...BODY, requiredSnapshotVersion: "01" }, "invalid_snapshot_version", "requiredSnapshotVersion must be a canonical decimal string or null"],
    [{ ...BODY, descriptorId: "not-a-uuid" }, "invalid_descriptor_id", "descriptorId must be a UUID or null"],
    [{ ...BODY, target: { definitionId: DEFINITION_ID } }, "invalid_target", "target must contain valid definitionId and metricId UUIDs"],
    [{ ...BODY, target: { definitionId: DEFINITION_ID, metricId: METRIC_ID, extra: true } }, "invalid_target", "target must contain valid definitionId and metricId UUIDs"],
  ] as const)("rejects invalid nullable transport input", async (body, code, message) => {
    const response = await POSTUsing(request(body), async () => undefined, async () => reportResult);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ outcome: "rejected", upstreamStatus: 400, code, message });
  });

  test("requires all nullable fields to be explicitly present", async () => {
    const { descriptorId: _descriptorId, ...missing } = BODY;
    const response = await POSTUsing(request(missing), async () => undefined, async () => reportResult);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "invalid_request", message: "Request contains unknown fields" });
  });

  test("maps rejected status while report and not-ready outcomes remain HTTP 200", async () => {
    const authorize = async () => undefined;
    const rejected = await POSTUsing(request(BODY), authorize, async () => ({
      outcome: "rejected" as const,
      upstreamStatus: 503,
      code: "validation_ingest_not_configured",
      message: "Validation ingestion is not configured",
    }));
    expect(rejected.status).toBe(503);

    const report = await POSTUsing(request(BODY), authorize, async () => reportResult);
    expect(report.status).toBe(200);

    const pending = await POSTUsing(request(BODY), authorize, async () => ({
      outcome: "not_ready" as const,
      reason: "engine_snapshot_pending" as const,
    }));
    expect(pending.status).toBe(200);
  });
});
