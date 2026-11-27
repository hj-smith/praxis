export async function register() {
	if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NODE_ENV !== "test") {
		const { startInboxOrganizer } = await import("./src/server/inbox-organizer.ts");
		startInboxOrganizer();
		const { startDailyPlanner } = await import("./src/server/daily-plan.ts");
		startDailyPlanner();
	}
}
