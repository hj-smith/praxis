import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import type { PiEngine } from "./models.ts";

export function isModelQuotaError(message: string): boolean {
	return /(?:^|\b(?:HTTP|status(?: code)?|code)[\s:=]+)429\b|["'](?:status|code)["']\s*:\s*429\b|credits (?:balance is )?too low|insufficient[_ ](?:quota|credits|balance)|resource[_ ]exhausted|(?:quota|credit|rate)[ _-]limit(?:ed|[_ ]exceeded)?|too many requests|(?:quota|credits?)(?:\s+\w+){0,3}\s+(?:exceeded|exhausted)|额度(?:不足|已用完|耗尽)|配额(?:不足|已用完|耗尽|超限)/i.test(message);
}

export type QuotaBackupLookupResult =
	| PiEngine
	| { engine?: PiEngine; unavailableReason?: string }
	| undefined;

function unpackBackup(result: QuotaBackupLookupResult): { engine?: PiEngine; unavailableReason?: string } {
	if (!result) return {};
	if ("streamFn" in result && "model" in result) return { engine: result };
	return result;
}

/** One replacement request per turn. Tool calls can execute only after a successful model response. */
export function withQuotaBackup(
	primary: PiEngine,
	getBackup: (primary: PiEngine) => QuotaBackupLookupResult | Promise<QuotaBackupLookupResult>,
) {
	let active = primary;
	let notice: string | undefined;
	const engine: PiEngine = {
		...primary,
		streamFn: (model, context, options) => lazyStream(model, async () => {
			return { [Symbol.asyncIterator]: async function* () {
				let started = false;
				let annotate = false;
				const stamp = (message: AssistantMessage) => annotate ? { ...message, modelFallback: notice } : message;
				for (;;) {
					const current = active;
					const requestOptions = current === primary ? options : { ...options, apiKey: undefined };
					const requestModel = current === primary ? model : current.model;
					const stream = lazyStream(requestModel, async () => current.streamFn(requestModel, context, requestOptions), undefined, options?.signal);
					let retry = false;
					for await (const event of stream) {
						const error = event.type === "error" && event.reason === "error" ? event.error.errorMessage : undefined;
						let unavailableReason: string | undefined;
						if (current === primary && !options?.signal?.aborted && isModelQuotaError(error ?? "")) {
							const lookup = unpackBackup(await getBackup(primary));
							if (lookup.engine) {
								active = lookup.engine;
								notice = `${primary.model.name}额度不足，已改用${lookup.engine.model.name}`;
								retry = annotate = true;
								break;
							}
							unavailableReason = lookup.unavailableReason;
						}
						let forwarded: AssistantMessageEvent;
						if (event.type === "start") {
							forwarded = started ? { type: "text_start", contentIndex: 0, partial: stamp(event.partial) } : { ...event, partial: stamp(event.partial) };
							started = true;
						} else if (event.type === "done") forwarded = { ...event, message: stamp(event.message) };
						else if (event.type === "error") {
							const baseError = stamp(event.error);
							forwarded = unavailableReason
								? {
										...event,
										error: {
											...baseError,
											errorMessage: `${baseError.errorMessage ?? "Quota error"}（${unavailableReason}）`,
										},
									}
								: { ...event, error: baseError };
						} else forwarded = { ...event, partial: stamp(event.partial) };
						yield forwarded;
					}
					if (!retry) return;
				}
			} };
		}, undefined, options?.signal),
	};
	return { engine, notice: () => notice };
}
