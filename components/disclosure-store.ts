"use client";

import { useEffect, useState } from "react";
import { DISCLOSURE_KINDS, type DisclosureKind } from "@/src/core";
import { useAppearance } from "@/components/settings/appearance";

type Listener = (open: boolean) => void;

const keyboardSets: Partial<Record<DisclosureKind, boolean>> = {};
const listeners = Object.fromEntries(
	DISCLOSURE_KINDS.map((kind) => [kind, new Set<Listener>()]),
) as Record<DisclosureKind, Set<Listener>>;

function setAll(kind: DisclosureKind, open: boolean) {
	for (const listener of listeners[kind]) listener(open);
}

/** Where every block of the kind stands: the last keyboard set, else the setting. */
export function kindOpen(kind: DisclosureKind, expandByDefault: boolean): boolean {
	return keyboardSets[kind] ?? expandByDefault;
}

export function toggleAllDisclosures(kind: DisclosureKind, expandByDefault: boolean): void {
	const open = !kindOpen(kind, expandByDefault);
	keyboardSets[kind] = open;
	setAll(kind, open);
}

export function applyExpandByDefault(kind: DisclosureKind, open: boolean): void {
	delete keyboardSets[kind];
	setAll(kind, open);
}

export function useDisclosure(kind: DisclosureKind) {
	const expandByDefault = useAppearance().appearance.expandByDefault[kind];
	const [open, setOpen] = useState(() => kindOpen(kind, expandByDefault));
	useEffect(() => {
		const subscribed = listeners[kind];
		subscribed.add(setOpen);
		const set = keyboardSets[kind];
		if (set !== undefined) setOpen(set);
		return () => {
			subscribed.delete(setOpen);
		};
	}, [kind]);
	return [open, setOpen] as const;
}
