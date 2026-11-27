"use client";

import { useState } from "react";
import type { MissionOverviewData, MissionSourceRef } from "@/src/core";
import { MissionStudio } from "@/components/mission-studio";
import { MicroLabWorkbench } from "@/components/micro-lab-card";
import { FeynmanStudio } from "@/components/feynman-studio";
import { EpistemicArena } from "@/components/epistemic-arena";
import { SourcePreviewDrawer } from "@/components/source-preview-drawer";

export function MissionStudioShell({ initialData }: { initialData: MissionOverviewData }) {
	const [preview, setPreview] = useState<{
		sourceId?: string;
		filePath?: string;
		page?: number;
		title?: string;
	} | null>(null);

	const handlePreview = (ref: MissionSourceRef) => {
		setPreview({
			sourceId: ref.sourceId,
			filePath: ref.filePath,
			page: ref.page,
			title: ref.label,
		});
	};

	return (
		<>
			<MissionStudio
				initialData={initialData}
				onPreviewSource={handlePreview}
				renderMicroLab={(ctx) => (
					<MicroLabWorkbench
						key={ctx.item.id}
						initialNodeId={ctx.item.nodeId}
						initialNodeName={ctx.item.title}
						initialStatement={ctx.item.statement}
						onComplete={() => ctx.onMarkVerified(ctx.item.id)}
					/>
				)}
				renderFeynman={(ctx) => (
					<FeynmanStudio
						key={ctx.item.id}
						initialTargetId={ctx.item.nodeId}
						nodes={initialData.availableNodes}
						onMastered={() => ctx.onMarkVerified(ctx.item.id)}
					/>
				)}
				renderArena={(ctx) => (
					<EpistemicArena
						key={ctx.item.id}
						initialNodeId={ctx.item.nodeId}
						initialClaim={ctx.item.statement}
						initialSourceId={ctx.item.sourceRef?.sourceId}
						nodes={initialData.availableNodes}
						onVerdictCommitted={() => ctx.onMarkVerified(ctx.item.id)}
					/>
				)}
			/>
			<SourcePreviewDrawer
				open={preview !== null}
				sourceId={preview?.sourceId}
				filePath={preview?.filePath}
				initialPage={preview?.page}
				title={preview?.title}
				onClose={() => setPreview(null)}
			/>
		</>
	);
}
