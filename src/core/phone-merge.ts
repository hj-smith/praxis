/** Both sides may have edited since they last met: an untouched field takes the
 *  phone's text, and a field changed on both sides keeps the later edit. */
export function mergeEdit<K extends string>(current: Record<K, string>, phone: Record<K, string>, base: Record<string, string> | undefined, phoneIsLater: boolean): Partial<Record<K, string>> {
	return Object.fromEntries((Object.keys(phone) as K[]).filter((key) => phone[key] !== current[key]
		&& (base === undefined ? phoneIsLater : key in base && (base[key] === current[key] || phoneIsLater)))
		.map((key) => [key, phone[key]])) as Partial<Record<K, string>>;
}
