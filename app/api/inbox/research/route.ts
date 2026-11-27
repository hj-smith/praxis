import { researchRequest } from "@/src/server";
export const runtime = "nodejs";
export function POST() {
	return researchRequest();
}
