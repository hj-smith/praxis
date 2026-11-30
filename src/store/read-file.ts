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

/** 同上，再解析 JSON；解析失败时附上原始错误信息。 */
export function readJsonIfExists(file: string): unknown | undefined {
	const text = readTextIfExists(file);
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new StoreFileError(file, "不是有效的 JSON：" + (error instanceof Error ? error.message : String(error)));
	}
}
