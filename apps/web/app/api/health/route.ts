export const dynamic = "force-dynamic";

/** Process liveness deliberately does not depend on a database. */
export function GET() {
  return new Response("ok", { headers: { "Cache-Control": "no-store" } });
}
