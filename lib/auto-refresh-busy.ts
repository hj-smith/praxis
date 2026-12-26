"use client";

import { useEffect } from "react";

declare global {
	interface Window {
		__busy?: () => boolean;
	}
}

let busyHolders = 0;

function syncWindowBusy() {
	if (typeof window === "undefined") return;
	window.__busy = () => busyHolders > 0;
}

export function acquireAutoRefreshBusy(): () => void {
	busyHolders += 1;
	syncWindowBusy();
	let released = false;
	return () => {
		if (released) return;
		released = true;
		busyHolders = Math.max(0, busyHolders - 1);
		syncWindowBusy();
	};
}

export function useAutoRefreshBusy(active: boolean) {
	useEffect(() => {
		if (!active) return;
		return acquireAutoRefreshBusy();
	}, [active]);
}
