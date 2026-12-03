/** Plugins use the documented per-server initialization hook. A plugin failure
 * must not prevent access to existing learning data or teaching/practice. */
export async function register() {
	if (process.env.NEXT_RUNTIME === "nodejs") {
		const { initializeModelCatalog } = await import("./src/server/remote-model-catalog.ts");
		initializeModelCatalog();
		const { initializePlugins } = await import("./src/server/plugins.ts");
		try { await initializePlugins(); }
		catch (error) { console.error("[plugins] Initialization failed; plugin management will report the error:", error); }
		if (process.env.NODE_ENV !== "test") {
			const { startInboxOrganizer } = await import("./src/server/inbox-organizer.ts");
			startInboxOrganizer();
			const { startDailyPlanner } = await import("./src/server/daily-plan.ts");
			startDailyPlanner();
			const { startReviewPreparation } = await import("./src/server/review-preparation.ts");
			startReviewPreparation();
		}
	}
}
