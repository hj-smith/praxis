"use client";

import { useState } from "react";
import { CheckCircle2Icon, ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { EpistemicRecord, GraphNode } from "@/src/core";

export function NodeEpistemicQuickBar({
	node,
	epistemic,
	onUpdated,
}: {
	node: GraphNode;
	epistemic?: EpistemicRecord;
	onUpdated: () => void;
}) {
	const { locale } = useI18n();
	const zh = locale === "zh-CN";
	const [saving, setSaving] = useState(false);

	const status = epistemic?.status ?? (node.provenance.length > 0 && node.provenance.every((p) => p.chatId.startsWith("src_")) ? "unverified" : "verified");

	const updateStatus = async (nextStatus: "verified" | "disputed") => {
		setSaving(true);
		try {
			const res = await fetch(`/api/graph/nodes/${encodeURIComponent(node.id)}/epistemic`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ status: nextStatus, verifiedBy: "user" }),
			});
			if (res.ok) onUpdated();
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="mt-3 space-y-2 border-t border-border pt-2.5 text-xs" data-testid="node-epistemic-bar">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="inline-flex items-center gap-1 font-medium">
					{status === "verified" ? (
						<>
							<CheckCircle2Icon className="size-3.5 text-[var(--lh-success)]" aria-hidden="true" />
							<span className="text-[var(--lh-success)]">{zh ? "已确认" : "Confirmed"}</span>
						</>
					) : status === "disputed" ? (
						<>
							<ShieldAlertIcon className="size-3.5 text-destructive" aria-hidden="true" />
							<span className="text-destructive">{zh ? "说法有出入" : "Disputed"}</span>
						</>
					) : (
						<>
							<ShieldCheckIcon className="size-3.5 text-[var(--lh-warning)]" aria-hidden="true" />
							<span className="text-[var(--lh-warning)]">{zh ? "来自资料·待确认" : "From source · unconfirmed"}</span>
						</>
					)}
				</span>
				{status !== "verified" && (
					<button
						type="button"
						disabled={saving}
						data-testid="promote-verified-btn"
						onClick={() => void updateStatus("verified")}
						className="rounded border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
					>
						{zh ? "标为已确认" : "Mark confirmed"}
					</button>
				)}
			</div>

		</div>
	);
}
