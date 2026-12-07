import { SourceStudyPage } from "@/components/source-study-page";

export default async function Page({ params }: { params: Promise<{ sourceId: string }> }) {
	const { sourceId } = await params;
	return <SourceStudyPage key={sourceId} sourceId={sourceId} />;
}
