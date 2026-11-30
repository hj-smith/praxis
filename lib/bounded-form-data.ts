/** Parse the whole multipart upload and allow cancellation of a blocked body read. */
export async function readUploadFormData(request: Request, signal?: AbortSignal): Promise<FormData> {
	if (!signal) return request.formData();
	signal.throwIfAborted();
	const reader = request.body?.getReader();
	if (!reader) throw new SyntaxError("Missing upload body");
	const cancel = () => { void reader.cancel().catch(() => undefined); };
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				const { done, value } = await reader.read();
				if (done) controller.close();
				else controller.enqueue(value);
			},
		});
		const form = await new Response(body, { headers: request.headers }).formData();
		signal.throwIfAborted();
		return form;
	} catch (error) {
		signal.throwIfAborted();
		throw error;
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
}
