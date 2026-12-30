/**
 * THE SERVER-SIDE SURFACE — the only src module (besides the core barrel)
 * that app/ may import. Route handlers and server components come through
 * here; nothing under app/ touches src/store or src/agent directly.
 */

export * from "./chat-handler.ts";
export * from "./events-stream.ts";
export * from "./mobile-plugin-session.ts";
export * from "./chats.ts";
export { listChatsWithUnreadable } from "../store/chats.ts";
export * from "./graph.ts";
export * from "./graph-translations.ts";
export {
	addAnalogyBridge,
	deleteAnalogyBridge,
	deriveGraphRegions,
	discoverCrossContinentAnalogies,
	graphRegionLocale,
	listGraphAnalogies,
	listTrashedAnalogies,
	nameGraphRegionsNow,
	restoreAnalogyBridge,
} from "./graph-regions.ts";
export { refactorGraph, undoGraphRefactor } from "../store/graph.ts";
export { graphLearningCompletion, graphLightAction, graphLightInput, graphSourceLesson, nodeLesson, recentGraphSources } from "./graph-learning.ts";
export { storeFileErrorResponse } from "../store/read-file.ts";
export * from "./review.ts";
export { createSeededSession } from "./session-creation.ts";
export { preparedReview, hiddenReviewId, openReview, scheduleReviewPreparation } from "./review-preparation.ts";
export * from "./source-organization.ts";
export * from "./source-deletion.ts";
export { NotesImportError } from "../agent/subagents/extraction.ts";
export { convertPdf } from "../agent/subagents/pdf-ops.ts";
export { joinPages } from "../agent/subagents/pdf-markdown.ts";
export * from "./commit-positions.ts";
export * from "./jobs.ts";
export { prepareSubmissionImages, prepareSubmissionImageChannels } from "./submission-images.ts";
export * from "./stores.ts";
export { readRenderSettings, writeRenderSettings } from "../store/render-settings.ts";
// The settings record + prompt overrides (settings-storage wave, 2026-09-19).
// The *Record aliases keep the app/api/settings routes explicit about which
// seam they touch (the raw record, not the chat-section convenience view).
export {
	readSettings as readSettingsRecord,
	writeSettings as writeSettingsRecord,
	settingsStore,
} from "../store/settings.ts";
export { promptOverrides } from "../store/prompt-overrides.ts";
export { themeStore } from "../store/themes.ts";
export { readThemeBoot, type ThemeBoot } from "./theme-boot.ts";
export { isValidSegmentPath } from "../core/prompt-segments.ts";
// The canonical segment discovery/resolution lives in the agent layer
// (composition is an agent concern); the barrel re-exports it for the
// routes — server→agent is the lawful direction (chat-handler precedent).
export { effectivePromptSegments, allSegmentPaths, readPromptOverride } from "../agent/prompt-segments.ts";

// The auth/keys composition (auth-keys wave, 2026-09-19): the curated
// key catalog + the env-reflecting store behind GET/PUT/DELETE /api/keys.
// Importing this module runs the idempotent boot fill-gap — every consumer
// keeps its plain process.env reads (that seam is the point).
export * from "./keys.ts";
export * from "./search.ts";
export { authStore } from "../store/auth.ts";
export * from "./settings-body.ts";
export { fileAccessConfigurationError } from "./file-access.ts";
export * from "./turn-liveness.ts";
export * from "./turn-runs.ts";
export * from "./dismissal-park.ts";
export * from "./compaction.ts";
export * from "./lesson-memory.ts";
export { sideChats, createSideChatService, type SideChatService, type SideChatDeps, type SideStreamEvent } from "./side-chat.ts";
export { runPiTurn, piTurnResponse, type PiTurnHandle, type PiTurnSpec } from "./pi/ui-stream.ts";
export * from "./observability.ts";
export { abortPluginWorkerActivity } from "./plugin-worker-activity.ts";
export * from "./model-catalog.ts";
export { refreshGatewayModels } from "./gateway-models.ts";
export { audioResponse, queueAudio } from "./language-audio.ts";
export { getLanguageDrill } from "./language-drill.ts";
export { getComprehensibleStory } from "./language-story.ts";
export { saveWord, updateWord, deleteWord, restoreWord, notebookView, readNotebook, type NotebookEntry } from "./language-notebook.ts";
export { translateSelection, translateParagraphs, readGlossary, writeGlossary, type GlossaryTerm } from "./language-translate.ts";
export { refreshModelCatalog } from "./remote-model-catalog.ts";
export { renderMobileDiagram } from "./mobile-diagram.ts";
export { pairedSubscriptionStatusResponse, subscriptionControlsResponse, subscriptionBrowserResponse } from "./web-subscription-http.ts";
export { sessionCost } from "./pricing.ts";
export { initializePlugins, getPluginHost, getPluginAgentContributions, getPluginQuestionTypeResolver, pluginTransport } from "./plugins.ts";
export { createPluginDocumentRoute } from "./plugin-transport.ts";
export { pluginProblemAvailabilityOf, type ProblemTypeResolver } from "./plugin-problems.ts";
export { pluginQuestionAvailabilityOf, reconcilePluginQuestionCompatibility, preparePluginQuestionDismissal, type QuestionTypeResolver } from "./plugin-questions.ts";
export { antigravityInstallationResponse } from "./antigravity.ts";
export { claudeCodeInstallationResponse } from "./claude-code.ts";
export { externalCliResponse } from "./external-cli.ts";
export { probeLocalGateway, connectLocalGateway } from "./gateway-probe.ts";
export { getSpeechSetupStatus, handleSpeechSetupAction } from "./speech-runtime.ts";
// The custom endpoint module (registers into piModels() + probes for models).
// No import side effects; the boot sync lives in stores.ts.
export * from "./custom-provider.ts";
export { customProviderGet, customProviderMutation } from "./custom-provider-http.ts";
// [bridge] Lesson-to-practice transport surface.
export { practiceBridgeResponse, startPracticeBridge } from "./practice-bridge.ts";
export { proxySpeech } from "./speech.ts";
export { sceneTurnResponse } from "./scene.ts";
export * from "./learner-profile.ts";

export { recall, recallSuggestions, recordRecallFeedback, reindexRecall } from "./recall.ts";
export { recallStatus } from "./recall.ts";
export { readLibrarySources, libraryResponse, addLibrary, scanLibrary, removeLibrary } from "./library.ts";
export * from "./hypergraph-intel.ts";
export * from "./library-preview.ts";
export * from "./micro-lab.ts";
export * from "./feynman.ts";
export * from "./arena.ts";
export * from "./audio-walk.ts";
export * from "./missions.ts";
export * from "./translate-thinking.ts";
export * from "./chem-render.ts";
export * from "./illustrate.ts";
export { planIllustrations } from "./plan-illustrations.ts";
export { backfillSessionTitles, requestSessionTitle, sessionProgress } from "./session-title.ts";
export { companionReviewResponse } from "./companion-review.ts";
export { getQuickReviewQueue, pregenerateQuickCards, quickReviewResponse, submitQuickReviewResult } from "./quick-review.ts";
export type { QuickCardGenerator, QuickReviewQueueResponse, QuickReviewSubmitRequest, QuickReviewSubmitResponse } from "./quick-review.ts";

export { captureRequest, teachingPriorities } from "./capture.ts";

export { organizeInbox, startInboxOrganizer } from "./inbox-organizer.ts";
export { researchInbox, scheduleInboxResearch, researchRequest, learningCardsResponse } from "./inbox-research.ts";

export { dailyPlanResponse, runPlanRequest, updatePlanItemRequest } from "./daily-plan.ts";
export { todayActionsResponse } from "./today-actions.ts";

export { dailyWrapupResponse, weeklyReviewResponse } from "./routines.ts";

export { gradeWebReview } from "./web-review.ts";
export { modelServicesRequest } from "./model-services.ts";

export { purposeDefault } from "./model-service-runtime.ts";

export { graphStudyDetail, graphSourcePage } from "./graph-source.ts";
export { graphNoteInput, graphNotes } from "./graph-notes.ts";

export { feedbackCredentials, feedbackToken, localFeedbackWindow, publishFeedback, saveFeedbackCredentials } from "./feedback.ts";
export { submitAsyncJob, readAsyncJob, cancelAsyncJob } from "./async-jobs.ts";
