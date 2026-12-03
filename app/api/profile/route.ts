import { z } from "zod";
import { DAILY_NEW_LIMIT_MIN } from "@/src/core";
import { learnerProfileView, scheduleReviewPreparation, updateLearnerProfile } from "@/src/server";

export const dynamic = "force-dynamic";

const patchSchema = z.object({
	preferenceOrder: z.enum(["examples-first", "principles-first"]).nullable().optional(),
	sessionMinutes: z.number().int().positive().nullable().optional(),
	commonErrorNotes: z.string().nullable().optional(),
	dailyNewLimit: z.number().int().min(DAILY_NEW_LIMIT_MIN).nullable().optional(),
	requestRetention: z.number().optional(),
});

export async function GET() {
	return Response.json(learnerProfileView());
}

export async function PATCH(request: Request) {
	const patch = patchSchema.safeParse(await request.json());
	if (!patch.success) return Response.json({ error: "invalid_learner_profile_patch" }, { status: 400 });
	const profile = updateLearnerProfile(patch.data);
	scheduleReviewPreparation();
	return Response.json(profile);
}
