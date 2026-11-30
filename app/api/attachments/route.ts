import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PATHS } from "../../../config.ts";

const beijingDate = new Intl.DateTimeFormat("en-CA", {
	timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});

function attachmentDate(): string {
	const parts = Object.fromEntries(beijingDate.formatToParts(new Date()).map(({ type, value }) => [type, value]));
	return `${parts.year}-${parts.month}-${parts.day}`;
}

async function saveAttachment(directory: string, file: File): Promise<string> {
	const name = file.name;
	// Multipart supplies a filename, not a path (including a Windows NTFS stream).
	if (path.basename(name) !== name || name === "." || name === ".." || (process.platform === "win32" && name.includes(":"))) {
		throw new Error(`Expected an attachment filename: ${name}`);
	}
	const extension = path.extname(name);
	const stem = path.basename(name, extension);
	const bytes = new Uint8Array(await file.arrayBuffer());
	for (let index = 1; ; index++) {
		const target = path.join(/* turbopackIgnore: true */ directory, index === 1 ? name : `${stem} (${index})${extension}`);
		try {
			await writeFile(target, bytes, { flag: "wx" });
			return target;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

export async function POST(request: Request) {
	let form: FormData;
	try {
		form = await request.formData();
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
	}
	const files = form.getAll("files").filter((entry): entry is File => typeof entry !== "string");
	const paths: string[] = [];
	if (!files.length) return Response.json({ paths });

	try {
		const directory = path.join(/* turbopackIgnore: true */ PATHS.data, "attachments", attachmentDate());
		await mkdir(directory, { recursive: true });
		for (const file of files) paths.push(await saveAttachment(directory, file));
		return Response.json({ paths });
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
	}
}
