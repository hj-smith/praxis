import { recallSuggestions, recallResponse } from "@/src/server/recall";

export const runtime = "nodejs";

export async function GET(request: Request) {
	const locale = new URL(request.url).searchParams.get("locale");
	const acceptLanguage = request.headers.get("accept-language");
	return recallResponse(() => recallSuggestions(undefined, { locale, acceptLanguage }));
}
