import { createSnapshotHandler } from "@/lib/engine/snapshot-route";
import { PostgresSnapshotStore } from "@/lib/engine/snapshot-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const token = process.env.BAYOU_ENGINE_SYNC_TOKEN;
  if (!token) {
    console.error("BAYOU_ENGINE_SYNC_TOKEN is required");
    return new Response(null, { status: 500 });
  }

  return createSnapshotHandler(new PostgresSnapshotStore(), token)(request);
}
