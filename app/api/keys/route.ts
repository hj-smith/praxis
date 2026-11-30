/** Masked credential inventory and the built-in provider catalog. */
import { keyStatuses, providerKeyList } from "@/src/server";
import { storeFileErrorResponse } from "@/src/store/read-file";

export const dynamic = "force-dynamic";

export async function GET() {
	try {
		return Response.json({ keys: keyStatuses(true), providers: providerKeyList() });
	} catch (error) {
		const response = storeFileErrorResponse(error);
		if (response) return response;
		throw error;
	}
}
