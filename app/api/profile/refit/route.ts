import { refitLearnerProfile } from "@/src/server";

export async function POST() {
	return Response.json(refitLearnerProfile());
}
