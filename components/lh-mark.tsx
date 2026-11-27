import type { SVGProps } from "react";

/** A course control and a northward bearing; inherits the current theme. */
export function LhMark({ className = "", ...props }: SVGProps<SVGSVGElement>) {
	return (
		<svg
			viewBox="0 0 32 32"
			className={className}
			fill="none"
			aria-hidden="true"
			focusable="false"
			{...props}
		>
			<circle cx="16" cy="16" r="13" stroke="var(--lh-course)" strokeWidth="2.5" />
			<path d="m10 22 6-14 6 14M12.6 16h6.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
			<path d="m24.5 5.5 2 2" stroke="var(--lh-course)" strokeWidth="2.5" strokeLinecap="round" />
		</svg>
	);
}
