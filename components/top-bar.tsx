"use client";

import type { MouseEventHandler, ReactNode } from "react";
import { SidebarToggle } from "@/components/sidebar";

/** Shared 60px Electron drag band. Native interactive children remain no-drag. */
export function TopBar({
	drag = true,
	onMouseDown,
	children,
	className = "",
}: {
	drag?: boolean;
	onMouseDown?: MouseEventHandler<HTMLElement>;
	children?: ReactNode;
	className?: string;
}) {
	return (
		<header
			onMouseDown={onMouseDown}
			className={`${drag ? "lh-drag " : ""}lh-top-bar lh-wco-gutter flex h-15 shrink-0 select-none items-center gap-3 border-b border-border px-4 ${className}`}
		>
			<SidebarToggle />
			{children}
		</header>
	);
}
