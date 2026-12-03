import { refitLearnerProfile, scheduleReviewPreparation } from "@/src/server";

export async function POST() {
	const profile = refitLearnerProfile();
	scheduleReviewPreparation();
	return Response.json(profile);
}
