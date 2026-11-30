import fs from "node:fs";

export class StoreFileError extends Error {
	constructor(readonly file: string, readonly reason: string) {
		super(`读不了 ${file}：${reason}`);
		this.name = "StoreFileError";
	}
}

/** 文件不存在（ENOENT）返回 undefined；其他读取错误抛 StoreFileError。 */
export function readTextIfExists(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new StoreFileError(file, error instanceof Error ? error.message : String(error));
	}
}

/** 同上，再解析 JSON；解析失败时报出出错位置。 */
export function readJsonIfExists(file: string): unknown | undefined {
	const text = readTextIfExists(file);
	return text === undefined ? undefined : parseStoreJson(file, text);
}

/** JSON.parse that reports only the position: some engines quote the text
 *  around the error, and for auth.json that text can be part of a key. */
export function parseStoreJson(file: string, text: string): unknown {
	try {
		return JSON.parse(text);
	} catch (error) {
		const at = /position (\d+)/.exec(error instanceof Error ? error.message : "");
		throw new StoreFileError(file, at ? `不是有效的 JSON（第 ${at[1]} 个字符附近）` : "不是有效的 JSON");
	}
}

/** A route's answer when a store file cannot be read: the reason, as a 500. */
export function storeFileErrorResponse(error: unknown): Response | undefined {
	return error instanceof StoreFileError ? Response.json({ error: error.message }, { status: 500 }) : undefined;
}
