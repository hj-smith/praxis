"use client";

import { usePathname } from "next/navigation";

declare global {
	interface Window {
		TURBOPACK_CHUNK_BASE_PATH?: string;
	}
}

export function getMountPrefix(): string {
	if (typeof window === "undefined") return "";
	const base = window.TURBOPACK_CHUNK_BASE_PATH;
	if (!base || !base.startsWith("/") || !base.endsWith("/_next/")) return "";
	return base.slice(0, -"/_next/".length);
}

export function stripMountPrefix(pathname: string): string {
	const prefix = getMountPrefix();
	if (!prefix) return pathname;
	if (pathname === prefix) return "/";
	if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length) || "/";
	return pathname;
}

export function useAppPathname(): string {
	return stripMountPrefix(usePathname());
}
