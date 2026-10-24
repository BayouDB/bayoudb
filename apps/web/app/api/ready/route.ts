import postgres from "postgres";

export const dynamic = "force-dynamic";

let pendingCheck: Promise<boolean> | undefined;

/** One shared, bounded check keeps concurrent probes outside the request pool. */
async function databaseReady(): Promise<boolean> {
  if (!process.env.DATABASE_URL) return false;
  const sql = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 2, idle_timeout: 1 });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      sql`SELECT 1`.execute(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Readiness deadline exceeded")), 1_500);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    await sql.end({ timeout: 1 });
  }
}

export async function GET() {
  pendingCheck ??= databaseReady().finally(() => { pendingCheck = undefined; });
  const ready = await pendingCheck;
  return new Response(ready ? "ok" : "not ready", {
    status: ready ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
}
