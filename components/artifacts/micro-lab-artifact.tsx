"use client";

import type { ArtifactPartProps, MicroLabSpec } from "@/src/core";
import { MicroLabCard } from "@/components/micro-lab-card";

export function MicroLabArtifactCard({ part }: ArtifactPartProps) {
	const rawPart = part as { state?: string; input?: unknown; output?: unknown };
	const details = (rawPart.output as { details?: { spec?: MicroLabSpec } } | undefined)?.details;
	const spec = details?.spec ?? (rawPart.input && typeof rawPart.input === "object" && "axes" in rawPart.input
		? (rawPart.input as MicroLabSpec)
		: undefined);
	if (!spec) return null;
	return (
		<div className="my-3 w-full max-w-3xl" data-testid="micro-lab-artifact">
			<MicroLabCard spec={spec} />
		</div>
	);
}
