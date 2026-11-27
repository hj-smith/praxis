import type { ServerResponse } from "node:http";

/** POST remains stateless; authenticated GET streams carry discovery invalidations. */
export class ToolListNotifications {
	private streams = new Set<{ key: string; signature: string; res: ServerResponse }>();
	private notify(res: ServerResponse) {
		res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
	}
	subscribe(key: string, names: string[], res: ServerResponse) {
		res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "Connection": "keep-alive" });
		const stream = { key, signature: [...names].sort().join("\n"), res };
		this.streams.add(stream);
		// Reconnect after an upgrade must invalidate a connector's persisted list.
		this.notify(res);
		const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 20_000);
		heartbeat.unref();
		res.once("close", () => { clearInterval(heartbeat); this.streams.delete(stream); });
	}
	observe(key: string, names: string[]) {
		const signature = [...names].sort().join("\n");
		for (const stream of this.streams) {
			if (stream.key === key && stream.signature !== signature) {
				stream.signature = signature; this.notify(stream.res);
			}
		}
	}
	close() { for (const { res } of this.streams) res.end(); }
}
