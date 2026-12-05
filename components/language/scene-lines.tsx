"use client";

import { useId, useState } from "react";
import { EyeIcon, EyeOffIcon, LoaderCircleIcon, SquareIcon, TurtleIcon, Volume2Icon } from "lucide-react";
import type { SceneCastMember, SceneLine } from "@/src/core";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { SCENE_CAST_COLORS } from "./scene-header";

export function SceneLineRow({ line, cast, lang, listenOnly, active, loading, onPlay, onStop }: {
	line: SceneLine;
	cast: readonly SceneCastMember[];
	lang: string;
	listenOnly: boolean;
	active: boolean;
	loading: boolean;
	onPlay: (speed: number) => void;
	onStop: () => void;
}) {
	const t = useT();
	const textId = useId();
	const [revealed, setRevealed] = useState(false);
	const learner = line.role === "learner";
	const index = cast.findIndex((member) => member.id === line.speaker);
	const name = learner ? t("lang.scene.you") : cast[index]!.name;
	const visible = learner || !listenOnly || revealed;
	return (
		<li
			data-testid={learner ? "scene-learner-line" : "scene-character-line"}
			className={cn("min-w-0 rounded-lg px-3 py-3", learner ? "bg-primary/5" : active && "bg-muted")}
		>
			<div className="mb-1.5 flex items-center gap-2 text-xs font-medium text-muted-foreground">
				{!learner && <span className={cn("size-2 rounded-full", SCENE_CAST_COLORS[index])} aria-hidden />}
				{name}
				{active && <span role="status" className="ml-auto text-primary">
					{t(loading ? "lang.scene.loading" : "lang.scene.playing")}
				</span>}
			</div>
			{line.modelFallback && <p role="status" className="mb-1 text-xs text-muted-foreground">{line.modelFallback}</p>}
			{visible && <p id={textId} lang={lang} data-source-message-id={`scene-line${textId}`} className="whitespace-pre-wrap break-words text-base leading-[1.85]">
				{line.text}
			</p>}
			{!learner && (
				<div className="mt-2 flex flex-wrap gap-1.5">
					<Button
						type="button"
						variant={active ? "secondary" : "ghost"}
						onClick={() => active ? onStop() : onPlay(1)}
						aria-label={`${t(active ? "lang.scene.stop" : "lang.scene.play")} · ${name}`}
						aria-pressed={active}
						className="min-h-11 px-2 text-xs"
					>
						{active
							? loading ? <LoaderCircleIcon className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />
								: <SquareIcon className="size-4" aria-hidden />
							: <Volume2Icon className="size-4" aria-hidden />}
						{t(active ? "lang.scene.stop" : "lang.scene.play")}
					</Button>
					<Button
						type="button"
						variant="ghost"
						onClick={() => onPlay(0.75)}
						aria-label={`${t("lang.scene.slow")} · ${name}`}
						className="min-h-11 px-2 text-xs"
					>
						<TurtleIcon className="size-4" aria-hidden />{t("lang.scene.slow")}
					</Button>
					{listenOnly && <Button
						type="button"
						variant="ghost"
						onClick={() => setRevealed((value) => !value)}
						aria-expanded={revealed}
						aria-controls={textId}
						className="min-h-11 px-2 text-xs"
					>
						{revealed ? <EyeOffIcon className="size-4" aria-hidden /> : <EyeIcon className="size-4" aria-hidden />}
						{t(revealed ? "lang.scene.hideLine" : "lang.scene.showLine")}
					</Button>}
				</div>
			)}
		</li>
	);
}
