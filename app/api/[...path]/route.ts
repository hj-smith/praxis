/**
 * Unmatched /api/* paths answer as JSON 404s.
 *
 * Without this route Next renders its not-found page. Its Server Action
 * handler treats any multipart POST as a possible action and, because this
 * app defines none, answers `409 Server Action unavailable` instead of 404
 * (observed 2026-11-11: the live build predated app/api/speech/analyze, so
 * the voice service's multipart upload looked like a broken Server Action).
 * Matching API routes always win over this catch-all.
 */
const notFound = () => Response.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });

export function GET(_request: Request) {
	return notFound();
}

export function POST(_request: Request) {
	return notFound();
}

export function PUT(_request: Request) {
	return notFound();
}

export function PATCH(_request: Request) {
	return notFound();
}

export function DELETE(_request: Request) {
	return notFound();
}
