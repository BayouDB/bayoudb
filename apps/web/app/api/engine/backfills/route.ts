import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { getSystemDb } from "@/lib/db/client";
import { metricBackfills } from "@/lib/db/schema";
import { readStorageView } from "@/lib/storage/store";
import { authorized } from "@/lib/engine/snapshot-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const headers = { "Cache-Control": "private, no-store", Vary: "Authorization" };

export async function POST(request: Request): Promise<Response> {
  const token = process.env.BAYOU_ENGINE_SYNC_TOKEN;
  if (!token || !authorized(request.headers.get("authorization"), token)) return new Response(null, { status: 401, headers });
  // Bound the authenticated command too; never read an unbounded body.
  const reader = request.body?.getReader();
  let bytes = 0; const chunks: Uint8Array[] = [];
  if (reader) for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    bytes += value.length;
    if (bytes > 4096) { await reader.cancel(); return new Response(null, { status: 413, headers }); }
    chunks.push(value);
  }
  let body: Record<string, unknown>;
  try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { return new Response(null, { status: 400, headers }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return new Response(null, { status: 400, headers });
  const db = getSystemDb();
  if (body.action === "claim") {
    if (typeof body.connectionId !== "string" || !uuid.test(body.connectionId) || !Number.isInteger(body.revision)) return new Response(null, { status: 400, headers });
    const current = await readStorageView(db);
    if (!current || current.id !== body.connectionId || current.revision !== body.revision) return new Response(null, { status: 409, headers });
    const job = await db.transaction(async tx => {
      await tx.update(metricBackfills).set({ status: "failed", errorCode: "storage_changed", completedAt: new Date() })
        .where(and(eq(metricBackfills.status, "queued"), sql`(${metricBackfills.storageConnectionId} <> ${current.id} OR ${metricBackfills.storageRevision} <> ${current.revision})`));
      // An abandoned claim is never requeued: writes may already have committed.
      await tx.update(metricBackfills).set({ status: "interrupted", errorCode: "worker_interrupted", completedAt: new Date() })
        .where(and(eq(metricBackfills.status, "running"), sql`${metricBackfills.startedAt} < now() - interval '16 minutes'`));
      const [candidate] = await tx.select().from(metricBackfills)
        .where(and(eq(metricBackfills.status, "queued"), eq(metricBackfills.storageConnectionId, body.connectionId as string), eq(metricBackfills.storageRevision, body.revision as number)))
        .orderBy(metricBackfills.toMs).limit(1).for("update", { skipLocked: true });
      if (!candidate) return null;
      const claimToken = randomUUID();
      await tx.update(metricBackfills).set({ status: "running", claimToken, startedAt: new Date() }).where(eq(metricBackfills.id, candidate.id));
      return { id: candidate.id, claimToken, fromMs: candidate.fromMs, toMs: candidate.toMs, snapshot: candidate.snapshot };
    });
    return Response.json({ job }, { headers });
  }
  if (body.action === "progress" || body.action === "finish") {
    if (typeof body.id !== "string" || !uuid.test(body.id) || typeof body.claimToken !== "string" || !uuid.test(body.claimToken)
      || !Number.isInteger(body.scannedEvents) || (body.scannedEvents as number) < 0 || (body.scannedEvents as number) > 1_000_000
      || !Number.isInteger(body.committedRows) || (body.committedRows as number) < 0 || (body.committedRows as number) > 100_000_000
      || (body.action === "finish" && body.status !== "completed" && body.status !== "failed")
      || (body.errorCode != null && !["read_failed", "evaluation_failed", "write_failed", "limit_exceeded", "worker_interrupted", "invalid_job"].includes(body.errorCode as string))) return new Response(null, { status: 400, headers });
    const [updated] = await db.update(metricBackfills).set({
      scannedEvents: body.scannedEvents as number, committedRows: body.committedRows as number,
      ...(body.action === "finish" ? { status: body.status as string, errorCode: (body.errorCode as string | null) ?? null, completedAt: new Date() } : {}),
    }).where(and(eq(metricBackfills.id, body.id), eq(metricBackfills.claimToken, body.claimToken), eq(metricBackfills.status, "running"))).returning({ id: metricBackfills.id });
    return new Response(null, { status: updated ? 204 : 409, headers });
  }
  return new Response(null, { status: 400, headers });
}
