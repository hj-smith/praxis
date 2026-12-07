import { SourceStudyPage } from "@/components/source-study-page";
import { graphSourceStudy } from "@/src/server/source-study";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ sourceId: string }> }) {
	const { sourceId } = await params;
	const initialStudy = await graphSourceStudy(sourceId).catch(() => undefined);
	return <SourceStudyPage key={sourceId} sourceId={sourceId} initialStudy={initialStudy ?? undefined} />;
}
