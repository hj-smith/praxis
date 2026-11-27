"use client";

import { CheckIcon, CircleIcon, MapPinIcon } from "lucide-react";
import type { SceneSpec } from "@/src/core";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export const SCENE_CAST_COLORS = ["bg-primary", "bg-[var(--lh-water)]", "bg-[var(--lh-contour)]"] as const;

export function SceneHeader({ spec, goalsDone = [] }: { spec: SceneSpec; goalsDone?: readonly boolean[] }) {
	const t = useT();
	return (
		<header data-testid="scene-header" className="space-y-3">
			<div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
				<MapPinIcon className="size-4" aria-hidden />
				{t("lang.scene.title")}
			</div>
			<p className="text-base leading-relaxed text-foreground">{spec.setting}</p>
			<p className="text-sm leading-relaxed">
				<span className="mr-2 text-muted-foreground">{t("lang.scene.yourRole")}</span>
				{spec.learnerRole}
			</p>
			<div>
				<h3 className="mb-1.5 text-xs font-medium text-muted-foreground">{t("lang.scene.goals")}</h3>
				<ul className="space-y-1.5 text-sm">
					{spec.goals.map((goal, index) => (
						<li
							key={index}
							data-goal-done={Boolean(goalsDone[index])}
							aria-label={t(goalsDone[index] ? "lang.scene.goalDone" : "lang.scene.goalOpen", { goal })}
							className={cn("flex items-start gap-2 leading-relaxed", goalsDone[index] && "text-muted-foreground")}
						>
							{goalsDone[index]
								? <CheckIcon className="mt-0.5 size-4 shrink-0 text-[var(--lh-success)]" aria-hidden />
								: <CircleIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />}
							<span>{goal}</span>
						</li>
					))}
				</ul>
			</div>
			<div className="flex flex-wrap gap-x-4 gap-y-2 border-t pt-3 text-xs text-muted-foreground">
				{spec.cast.map((member, index) => (
					<span key={member.id} className="inline-flex items-center gap-1.5">
						<span className={cn("size-2 rounded-full", SCENE_CAST_COLORS[index])} aria-hidden />
						{member.name}
					</span>
				))}
			</div>
		</header>
	);
}
