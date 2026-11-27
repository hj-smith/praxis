import { z } from "zod";
import { learnerProfileView, updateLearnerProfile } from "@/src/server";

export const dynamic = "force-dynamic";

const patchSchema = z.object({
	preferenceOrder: z.enum(["examples-first", "principles-first"]).nullable().optional(),
	sessionMinutes: z.number().int().positive().nullable().optional(),
	commonErrorNotes: z.string().nullable().optional(),
	dailyNewLimit: z.number().int().min(5).max(40).nullable().optional(),
	requestRetention: z.number().min(0.8).max(0.95).optional(),
}).strict();

export async function GET() {
	return Response.json(learnerProfileView());
}

export async function PATCH(request: Request) {
	const patch = patchSchema.safeParse(await request.json());
	if (!patch.success) return Response.json({ error: "invalid_learner_profile_patch" }, { status: 400 });
	return Response.json(updateLearnerProfile(patch.data));
}
