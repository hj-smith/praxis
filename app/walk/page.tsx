import { AudioWalkView } from "@/components/audio-walk-view";

export default async function WalkPage({ searchParams }: { searchParams: Promise<{ route?: string | string[] }> }) {
	const { route } = await searchParams;
	return <AudioWalkView key={typeof route === "string" ? route : undefined} routeKey={typeof route === "string" ? route : undefined} />;
}
