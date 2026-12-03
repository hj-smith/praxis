import { filePathLabel, isDirectoryReference, parseFilePaths } from "./file-paths.ts";
import { userFacingTextOf, type LhMessage } from "./native-messages.ts";

/** The paperclip stores rooted path tokens in user messages. Reader-started
 * sessions also have a legacy, quoted source line with a section/page suffix. */
export function sessionFilePaths(messages: readonly LhMessage[]): string[] {
	const files = new Set<string>();
	for (const message of messages) {
		if (message.role !== "user") continue;
		for (const text of userFacingTextOf(message.content)) {
			for (const token of parseFilePaths(text)) {
				if (token.kind === "path" && !isDirectoryReference(token.path)) files.add(token.path);
			}
			for (const match of text.matchAll(/^(?:来源|Source)[:：]\s*["“]((?:[A-Za-z]:[\\/]|\\\\|\/|~\/)[^"”\r\n]+)["”]/gim)) {
				if (!isDirectoryReference(match[1]!)) files.add(match[1]!);
			}
		}
	}
	return [...files];
}

export function sessionFileNames(messages: readonly LhMessage[]): string[] {
	return [...new Set(sessionFilePaths(messages).map(filePathLabel))];
}
