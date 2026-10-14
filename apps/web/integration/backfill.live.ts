import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { FullStackFixture } from "./full-stack-fixture";

test("computed array sources select items identically during backfill and live ingestion", async () => {
  const fixture = await FullStackFixture.start();
  try {
    const cookie = await fixture.login();
    const namespaceId = await fixture.defaultNamespaceId(cookie);
    const descriptors: string[] = [];
    for (const name of ["Archived events", "Overlapping events"]) {
      const result = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
        name, selectors: [{ path: "kind" }], timestampSource: { kind: "wallClock" }, archiveRetentionHours: 1,
      });
      descriptors.push(result.value.descriptorId);
    }
    const draft = { namespaceId, name: "existing_count", enabled: true,
      descriptors: descriptors.map(descriptorId => ({ descriptorId, keyBinding: [{ path: "kind", values: [{ type: "string", value: "measure" }] }] })),
      valueExpression: "1", filterExpression: null, valueType: "numeric", granularitySeconds: 30,
      rowSource: { kind: "event" }, labels: [], timestampSource: null };
    const existing = await fixture.mutate<{ value: { metricId: string } }>(cookie, "/api/control/definitions", draft);
    const key = await fixture.mutate<{ value: { apiKey: string }; snapshotVersion: string }>(cookie, "/api/control/ingestion-keys", { name: "Archive test" });
    await fixture.waitForEngineSnapshot(key.snapshotVersion);
    await fixture.ingest(key.value.apiKey, '{"kind":"measure","items":[{"won":true,"value":42.5},{"won":false,"value":999},{"won":true,"value":0.125}]}');
    expect(Number(await fixture.clickhouse("SELECT count() FROM event_archive", fixture.clickhouseDatabase))).toBe(2);

    // A second occurrence ten minutes ago proves the replay uses archived arrival time.
    const receivedAt = Date.now() - 600_000;
    const eventId = randomUUID();
    const rows = descriptors.map(descriptor_id => ({ tenant_id: "default", descriptor_id, event_id: eventId,
      received_at_ms: receivedAt, expires_at_ms: Date.now() + 3_600_000,
      payload: '{"kind":"measure","items":[{"won":true,"value":7.25},{"won":false,"value":999}]}' }));
    await fixture.clickhouse(`INSERT INTO event_archive FORMAT JSONEachRow\n${rows.map(row => JSON.stringify(row)).join("\n")}`, fixture.clickhouseDatabase);
    const metric = await fixture.mutate<{ value: { definitionId: string; metricId: string }; snapshotVersion: string }>(cookie, "/api/control/definitions", {
      ...draft, name: "backfilled_values", valueExpression: "item.value", rowSource: { kind: "array", expression: "filter(items, #.won)" }, backfillHours: 1,
    });
    await fixture.waitForEngineSnapshot(metric.snapshotVersion);
    await fixture.ingest(key.value.apiKey, '{"kind":"measure","items":[{"won":true,"value":3.5},{"won":false,"value":999}]}');
    let job: { status: string; scannedEvents: number; committedRows: number; errorCode?: string } | undefined;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const response = await fetch(`${fixture.controlOrigin}/api/control/definitions/${metric.value.definitionId}/backfill`, { headers: { cookie } });
      expect(response.ok).toBe(true);
      job = (await response.json()).backfill;
      if (job && !["queued", "running"].includes(job.status)) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    expect(job, fixture.logs()).toMatchObject({ status: "completed", scannedEvents: 2, committedRows: 3 });
    const record = await fixture.metricRecord("backfilled_values");
    expect(record.rows.reduce((sum, row) => sum + row.value, 0)).toBe(53.375);
    const oldBucket = new Date(Math.floor(receivedAt / 30_000) * 30_000).toISOString().replace(".000Z", "Z");
    expect(record.rows.find(row => row.bucket === oldBucket)?.value).toBe(7.25);
    expect(Number(await fixture.clickhouse(`SELECT countMerge(num_count) FROM metrics WHERE metric_id='${existing.value.metricId}'`, fixture.clickhouseDatabase))).toBe(2);

    const edit = await fetch(`${fixture.controlOrigin}/api/control/definitions/${metric.value.definitionId}`, {
      method: "PATCH", headers: { cookie, origin: fixture.controlOrigin, "content-type": "application/json" },
      body: JSON.stringify({ ...draft, name: "backfilled_values", revision: 1, backfillHours: 1 }),
    });
    expect(edit.status).toBe(400);
    const unauthorized = await fetch(`${fixture.controlOrigin}/api/engine/backfills`, { method: "POST", body: "not-json" });
    expect(unauthorized.status).toBe(401);

    // Competing workers can claim a job only once. An uncertain partial write
    // remains terminal; neither a stale claim nor another worker can restart it.
    await fixture.stopEngine();
    const queued = await fixture.mutate<{ value: { definitionId: string } }>(cookie, "/api/control/definitions", {
      ...draft, name: "failed_backfill", backfillHours: 1,
    });
    const workerHeaders = { authorization: "Bearer live-test-sync-token", "content-type": "application/json" };
    const snapshotResponse = await fetch(`${fixture.controlOrigin}/api/engine/snapshot`, { headers: workerHeaders });
    const { storage } = await snapshotResponse.json() as { storage: { connectionId: string; revision: number } };
    const command = (body: object) => fetch(`${fixture.controlOrigin}/api/engine/backfills`, {
      method: "POST", headers: workerHeaders, body: JSON.stringify(body),
    });
    const claim = { action: "claim", connectionId: storage.connectionId, revision: storage.revision };
    const responses = await Promise.all([command(claim), command(claim)]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    const claims = await Promise.all(responses.map(response => response.json()));
    const jobs = claims.flatMap(result => result.job ? [result.job] : []);
    expect(jobs).toHaveLength(1);
    const claimed = jobs[0];
    const finish = { action: "finish", id: claimed.id, claimToken: claimed.claimToken,
      status: "failed", errorCode: "write_failed", scannedEvents: 2, committedRows: 1 };
    expect((await command({ ...finish, claimToken: randomUUID() })).status).toBe(409);
    expect((await command(finish)).status).toBe(204);
    expect((await command(finish)).status).toBe(409);
    expect(await (await command(claim)).json()).toEqual({ job: null });
    const failedStatus = await fetch(`${fixture.controlOrigin}/api/control/definitions/${queued.value.definitionId}/backfill`, { headers: { cookie } });
    expect((await failedStatus.json()).backfill).toMatchObject({ status: "failed", scannedEvents: 2, committedRows: 1, errorCode: "write_failed" });
  } finally { await fixture.stop(); }
}, 180_000);
