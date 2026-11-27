/** Constant-time readiness: no learning stores, scheduling, providers or teacher. */
export const dynamic = "force-dynamic";
export function GET() { return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } }); }
