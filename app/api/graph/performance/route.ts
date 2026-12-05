import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { PATHS } from "../../../../config.ts";
import { requestDeviceToken } from "../../../../src/server/desktop-access.ts";
import { verifyDeviceToken } from "../../../../src/server/device-pairing.ts";
import { dataPath } from "../../../../src/store/data-path.ts";

const range = (value: unknown, max: number): value is number => typeof value === "number" && value >= 0 && value <= max;

function performanceRecord(value: unknown) {
	if (!value || typeof value !== "object") return;
	const { id, at, platform, os, kind, ms, cache, nodes, mode, selected, startZoom, endZoom, frames, settleMs, labelMs } =
		value as Record<string, unknown>;
	if (typeof id !== "string" || !/^[a-z0-9-]{1,64}$/.test(id) || !range(at, 1e14)
		|| (platform !== "ios" && platform !== "android" && platform !== "web")
		|| typeof os !== "string" || !/^[0-9.]{1,24}$/.test(os)) return;
	const common = { id, at, platform, os };
	if (kind === "drawer" && range(ms, 600_000)) return { ...common, kind, ms };
	if (kind === "first-frame" && range(ms, 600_000) && range(nodes, 1e7)
		&& (cache === "memory" || cache === "disk" || cache === "cold")) return { ...common, kind, ms, cache, nodes };
	if (kind === "gesture" && (mode === "pan" || mode === "pinch" || mode === "mixed") && typeof selected === "boolean"
		&& range(nodes, 1e7) && range(startZoom, 1e6) && range(endZoom, 1e6) && (settleMs === null || range(settleMs, 600_000))
		&& (labelMs === undefined || range(labelMs, 600_000))
		&& Array.isArray(frames) && frames.length <= 600 && frames.every((frame: unknown) =>
			Array.isArray(frame) && frame.length === 4 && frame.every((number: unknown) => range(number, 600_000)))) {
		return { ...common, kind, nodes, mode, selected, startZoom, endZoom, frames, settleMs, labelMs };
	}
}

export async function POST(request: Request) {
	const token = requestDeviceToken(request.headers);
	const device = token && verifyDeviceToken(token);
	if (!device) return Response.json({ error: "需要已配对设备" }, { status: 401 });
	const raw = await request.text();
	if (Buffer.byteLength(raw) > 96_000) return Response.json({ error: "性能记录批次过大" }, { status: 413 });
	let input: unknown;
	try {
		input = JSON.parse(raw);
	} catch {
		return Response.json({ error: "性能记录不是有效的 JSON" }, { status: 400 });
	}
	const records = (input as { records?: unknown } | null)?.records;
	if (!Array.isArray(records) || !records.length || records.length > 4) {
		return Response.json({ error: "需要 1 到 4 条性能记录" }, { status: 400 });
	}
	const batch = records.map(performanceRecord);
	if (batch.some((record) => !record)) return Response.json({ error: "性能记录字段不符合格式" }, { status: 400 });
	const file = dataPath(PATHS.data, "graph", "performance.jsonl");
	await mkdir(path.dirname(file), { recursive: true });
	const receivedAt = Date.now();
	await appendFile(file, batch.map((record) => JSON.stringify({ ...record, receivedAt, deviceId: device.id })).join("\n") + "\n", { mode: 0o600 });
	return Response.json({ accepted: batch.length }, { status: 202 });
}
