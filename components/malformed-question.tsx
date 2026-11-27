"use client";

import { Button } from "@/components/ui/button";

const labels = {
    unavailable: "This question could not be displayed.",
    recovery: " Retry it or send a message to continue.",
    retryHint: "Requests a replacement from the model.",
    retry: "Retry question",
};

/** Recovery belongs to the transcript, never the answer dock. The caller
 * only offers it for the current saved malformed batch, not failed/aborted
 * generations or historical attempts. */
export function MalformedQuestion({ onRetry, disabled, reason }: {
	onRetry?: () => void;
	disabled?: boolean;
	reason?: string;
}) {
	return (
		<div data-testid="malformed-question" className="my-2 rounded-xl border border-dashed bg-card/60 p-3 text-sm text-muted-foreground">
			<p>{labels.unavailable}{onRetry ? labels.recovery : ""}</p>
			{onRetry && <Button type="button" variant="outline" size="xs" className="mt-2" disabled={disabled}
				title={reason ?? labels.retryHint} data-testid="retry-malformed-question" onClick={onRetry}>
				{labels.retry}
			</Button>}
			{reason && <p className="mt-1 text-xs">{reason}</p>}
		</div>
	);
}
