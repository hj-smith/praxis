/** Practice sessions created before the bridge rework were titled
 *  "Practice: <lesson>". The kind already shows as an icon, so the prefix is
 *  dropped for display; the stored title is left alone. Without a kind
 *  (graph and timeline rows) the prefix is dropped too. */
export function displayTitle(title: string, kind?: string): string {
	return kind === undefined || kind === "practice" ? title.replace(/^Practice:\s*/i, "") : title;
}
