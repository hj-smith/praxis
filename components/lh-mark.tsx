import type { SVGProps } from "react";

/** The Praxis mark (same as the desktop and iPhone icons): a rounded tile,
 *  a serif P and a small seal in the theme accent; follows the theme. */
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
			<rect x="1" y="1" width="30" height="30" rx="7" fill="var(--card)" stroke="var(--border)" />
			<path
				fill="currentColor"
				d="M20.68 12.29Q20.68 13.44 20.23 14.32Q19.78 15.2 18.98 15.78Q18.2 16.36 17.26 16.62Q16.32 16.89 15.27 16.89H13.63V21.33Q13.63 21.69 13.75 21.96Q13.87 22.23 14.24 22.38Q14.43 22.45 14.9 22.51Q15.36 22.57 15.76 22.58V23.32H9.48V22.58Q9.72 22.56 10.19 22.51Q10.66 22.46 10.85 22.38Q11.16 22.24 11.3 21.99Q11.44 21.73 11.44 21.33V10.77Q11.44 10.41 11.33 10.12Q11.23 9.83 10.85 9.68Q10.46 9.55 10.07 9.49Q9.68 9.44 9.4 9.42V8.68H16.09Q18.13 8.68 19.4 9.67Q20.68 10.65 20.68 12.29ZM17.54 14.79Q17.89 14.29 18 13.76Q18.12 13.23 18.12 12.81Q18.12 12.22 17.98 11.61Q17.84 11 17.5 10.55Q17.14 10.07 16.55 9.8Q15.96 9.53 15.09 9.53H13.63V15.99H14.68Q15.8 15.99 16.49 15.65Q17.19 15.3 17.54 14.79Z"
			/>
			<rect x="20.4" y="19.9" width="3.8" height="3.8" rx="0.9" fill="var(--lh-accent)" />
		</svg>
	);
}
