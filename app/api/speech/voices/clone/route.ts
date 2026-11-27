// Speech is not exported by the server barrel; the routes import the proxy directly.
// eslint-disable-next-line import/no-restricted-paths
import { proxySpeech } from "@/src/server/speech";

/** Save a voice cloned from a 3–30 s recording (multipart: audio, name, transcript?). */
export function POST(request: Request): Promise<Response> {
	return proxySpeech(request, "voices/clone");
}
