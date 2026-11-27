import type { T } from "@/lib/i18n";

export function libraryReason(reason: string, t: T): string {
	switch (reason) {
		case "Scanned PDF: no text layer": return t("recall.library.reason.scanned");
		case "Unsupported format": return t("recall.library.reason.format");
		case "File exceeds 25 MB": return t("recall.library.reason.size");
		case "Symbolic links are not followed during directory scans.": return t("recall.library.reason.symlink");
		default: return reason;
	}
}
