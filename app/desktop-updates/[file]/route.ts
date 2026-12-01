import { open } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { PATHS } from "@/config";
import { dataPath } from "@/src/store/data-path";

export async function GET(_request: Request, { params }: { params: Promise<{ file: string }> }) {
	const { file } = await params;
	const name = path.win32.basename(file);
	const target = dataPath(PATHS.data, "desktop-updates", name);
	const handle = await open(target, "r").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EISDIR") return null;
		throw error;
	});
	if (!handle) return new Response(null, { status: 404 });

	try {
		const stat = await handle.stat();
		if (stat.isFile()) {
			return new Response(Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>, {
				headers: {
					"Content-Type": path.extname(name) === ".yml" ? "text/yaml; charset=utf-8" : "application/octet-stream",
					"Content-Length": String(stat.size),
				},
			});
		}
	} catch (error) {
		await handle.close();
		throw error;
	}
	await handle.close();
	return new Response(null, { status: 404 });
}
