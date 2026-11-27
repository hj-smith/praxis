import { reviewView } from "@/src/server";

/** GET /api/review — the spaced-review snapshot (due queue, session picks,
 *  per-proposition FSRS state), with current learner-profile parameters. */

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json(reviewView());
}
