import { MissionStudioShell } from "@/components/mission-studio-shell";
import { listMissionsOverview } from "@/src/server";

export const dynamic = "force-dynamic";

export default function MissionStudioPage() {
	const initialData = listMissionsOverview();
	return <MissionStudioShell initialData={initialData} />;
}
