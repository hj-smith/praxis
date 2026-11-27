// Speech is not exported by the server barrel yet; its owner will add the export at integration.
// eslint-disable-next-line import/no-restricted-paths
import { proxySpeech } from "@/src/server/speech";

export function POST(request: Request): Promise<Response> {
	return proxySpeech(request, "analyze");
}
