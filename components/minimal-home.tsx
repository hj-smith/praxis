"use client";

/**
 * THE MINIMAL HOME (owner, 2026-10-06 — the no-graph home, take two):
 * when GRAPH RENDERING is off (graph.rendering in settings), the home's
 * main view is this — deliberately quiet, deliberately minimal. The
 * eventual plan is the DATA VIEW as home; until that is designed and
 * built, this is the placeholder that asks for nothing new: the SAME
 * composer blob home already floats (teach/practice switcher + pick
 * pill — untouched), the graph chrome's survivors in the SAME places
 * the graph view keeps them (top-right column: actions row, cost pill
 * BELOW it), and a centered, quiet summary of the knowledge base in
 * numbers. No recent sessions (the sidebar owns that), no canvas, no
 * list scrolling under the composer.
 *
 * The CHAIN TABLE stays behind its button exactly as on the graph view:
 * the standard overlay, unchanged — this component owns only the button.
 * The practice pick flow mirrors GraphView's contract verbatim (home
 * lifts the pick set; the chip opens the overlay in select mode).
 */
import { useT } from "@/lib/i18n";
import { useCallback, useEffect, useState } from "react";
import { ListTreeIcon } from "lucide-react";
import { ChainTableOverlay } from "@/components/chain-table.tsx";
import { GraphCostControl } from "@/components/graph-view.tsx";
import { NotesImportControl, NotesImportErrors, NotesImportNotices, useNotesImport } from "@/components/notes-import.tsx";
import { Hint } from "@/components/ui/hint";
import { requestTodayData } from "@/components/today-panel";
import type { ChatSummary, GraphCostSummary, GraphSnapshot } from "@/src/core";

type HomeErrors = Partial<Record<"graph" | "costs" | "chats", string>>;

/** The quiet centered summary — a pure body (props in, markup out) so
 * the render suite can pin it statically. Very quiet by owner ruling:
 * muted small text, no cards, no chrome. */
export function KnowledgeSummary({
	propositions,
	chains,
	teachSessions,
	practiceSessions,
	importedNotes,
	errors = {},
}: {
	propositions?: number;
	chains?: number;
	teachSessions?: number;
	practiceSessions?: number;
	importedNotes?: number;
	errors?: HomeErrors;
}) {
	const t = useT();
	const empty =
		!Object.keys(errors).length && propositions === 0 && chains === 0 && teachSessions === 0 && practiceSessions === 0 && importedNotes === 0;
	const errorLine = (label: string, reason: string) => (
		<p role="alert" className="max-w-sm break-words font-ui text-sm text-destructive">
			{label} · {t("main.loadFailed", { reason })}
		</p>
	);
	return (
		<div data-testid="knowledge-summary" className="flex flex-col items-center text-center">
			{/* Own-line law (owner, 2026-10-06): every count sits on its own
			    row — no dot separators; the two blocks (graph, sessions)
			    part with one empty line; the notes COUNT (never the file
			    list) rides after the same parting. */}
			<div className="flex flex-col gap-1">
				{errors.graph && errorLine(t("main.homeGraph"), errors.graph)}
				{propositions !== undefined && <p className="font-ui text-sm text-muted-foreground">
					{t("main.propositionCount", { n: propositions })}
				</p>}
				{chains !== undefined && <p className="font-ui text-sm text-muted-foreground">
					{t("main.chainCount", { n: chains })}
				</p>}
			</div>
			<div className="h-4" aria-hidden="true" />
			<div className="flex flex-col gap-1">
				{errors.chats && errorLine(t("main.homeChats"), errors.chats)}
				{teachSessions !== undefined && <p className="font-ui text-sm text-muted-foreground">
					{t("main.teachCount", { n: teachSessions })}
				</p>}
				{practiceSessions !== undefined && <p className="font-ui text-sm text-muted-foreground">
					{t("main.practiceCount", { n: practiceSessions })}
				</p>}
			</div>
			<div className="h-4" aria-hidden="true" />
			{importedNotes !== undefined && <p className="font-ui text-sm text-muted-foreground">
				{t("main.noteCount", { n: importedNotes })}
			</p>}
			{errors.costs && errorLine(t("main.homeCosts"), errors.costs)}
			{empty && (
				<div className="pt-2 font-ui text-xs text-muted-foreground/70">
					<p>{t("main.startLearning")}</p>
					<p className="mt-1">{t("main.attachMaterial")}</p>
				</div>
			)}
		</div>
	);
}

export function MinimalHome({
	chainSelectOpen = false,
	onBeginSelection,
	practiceSelection,
	onPracticeSelectionChange,
	onChainSelectClose,
}: {
	/** The lifted pick set drives the overlay's select mode (Done instead
	 * of the delete fence); the chip in home's composer reflects it. */
	chainSelectOpen?: boolean;
	onBeginSelection?: () => void;
	practiceSelection?: ReadonlySet<string>;
	onPracticeSelectionChange?: (nodes: { id: string; name: string; statement: string }[]) => void;
	onChainSelectClose?: () => void;
}) {
	const t = useT();
	const [snapshot, setSnapshot] = useState<GraphSnapshot | null>(null);
	const [costs, setCosts] = useState<GraphCostSummary | null>(null);
	const [chats, setChats] = useState<ChatSummary[] | null>(null);
	const [chainsOpen, setChainsOpen] = useState(false);
	const [errors, setErrors] = useState<HomeErrors>({});

	const readState = useCallback(() => {
		function read<T>(section: keyof HomeErrors, url: string, apply: (data: T) => void) {
			void requestTodayData<T>(url).then(data => {
				apply(data);
				setErrors(previous => {
					const next = { ...previous };
					delete next[section];
					return next;
				});
			}, (error: unknown) => {
				setErrors(previous => ({ ...previous, [section]: error instanceof Error ? error.message : String(error) }));
			});
		}
		read<GraphSnapshot>("graph", "/api/graph", setSnapshot);
		read<GraphCostSummary>("costs", "/api/graph/costs", setCosts);
		read<{ chats: ChatSummary[] }>("chats", "/api/chats", body => setChats(body.chats));
	}, []);
	useEffect(() => {
		readState();
		window.addEventListener("lh:graph-revision", readState);
		return () => window.removeEventListener("lh:graph-revision", readState);
	}, [readState]);

	// The practice chip opens the table in select mode (GraphView's law):
	// the pick intent raises the overlay; Done/close reports back down.
	useEffect(() => {
		if (chainSelectOpen) setChainsOpen(true);
	}, [chainSelectOpen]);

	// Refetch even after incomplete imports: earlier writes and spend remain.
	const notesImport = useNotesImport({ onFinish: readState });
	const { importing, onImportFiles } = notesImport;

	const teachSessions = chats?.filter((c) => c.kind === "teach").length;
	const practiceSessions = chats?.filter((c) => c.kind === "practice").length;

	return (
		<div className="relative h-full">
			{/* The quiet summary — centered, biased up off the composer. */}
			<div className="lh-minimal-graph-summary pointer-events-none flex h-full items-center justify-center pb-40">
				<KnowledgeSummary
					propositions={snapshot?.propositions.length}
					chains={snapshot?.chains.length}
					teachSessions={teachSessions}
					practiceSessions={practiceSessions}
					importedNotes={snapshot ? Object.keys(snapshot.fileSources ?? {}).length : undefined}
					errors={errors}
				/>
			</div>

			{/* The chrome survivors in the graph view's own places (owner,
			    2026-10-06): the top-right column — actions row (Chains +
			    Import, the same 36px band pills), the cost pill BELOW it.
			    The column carries lh-no-drag EXACTLY like the graph
			    chrome's (the DOM-order mask law): without it the drag band
			    swallows the clicks in Electron — the buttons dragged the
			    window instead. Node search and the render-settings gear are
			    canvas things and stay gone; Import ALWAYS renders (the
			    entry law). */}
			<div className="lh-minimal-graph-chrome lh-no-drag lh-wco-floating absolute right-2 top-2 z-10 flex max-w-[calc(100%-5.5rem)] flex-col items-end gap-2">
				<div className="flex min-w-0 items-start gap-2">
					<div className="graph-chrome-fade-in shrink-0 rounded-xl border bg-card/85 px-1 py-[3px] shadow-lg backdrop-blur">
						<Hint label={t("main.everyChain")} side="bottom">
							<button
								type="button"
								onClick={() => setChainsOpen(true)}
								data-testid="open-chain-table"
								className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent"
							>
								<ListTreeIcon className="size-3" />
								{t("main.chains")}
							</button>
						</Hint>
					</div>
					<NotesImportControl importing={importing} onImportFiles={onImportFiles} />
				</div>
				<NotesImportErrors errors={notesImport.errors} />
				<NotesImportNotices notices={notesImport.notices} />
				{costs && costs.runs.length > 0 && <GraphCostControl costs={costs} />}
			</div>

			{/* The chain table — the STANDARD overlay, unchanged, behind its
			    button. LAST CHILD OF THE ROOT, DELIBERATELY (the graph view's
			    DOM-order drag law): app-region subtraction resolves by DOM
			    order, so a full-bleed surface covering the drag band must
			    paint after everything it covers. */}
			<ChainTableOverlay
				open={chainsOpen}
				nodes={snapshot?.propositions ?? []}
				chains={snapshot?.chains ?? []}
				sessions={snapshot?.sessions ?? {}}
				fileSources={snapshot?.fileSources ?? {}}
				onClose={() => {
					setChainsOpen(false);
					onChainSelectClose?.();
				}}
				selectMode={chainSelectOpen}
				onBeginSelection={onBeginSelection}
				learningActions
				sourceLearning
				controlledSelection={practiceSelection}
				onSelectionChange={(ids) => {
					// Resolve ids → nodes against the live snapshot; the
					// caller holds the pick set (count + seed).
					const props = snapshot?.propositions ?? [];
					const picked: { id: string; name: string; statement: string }[] = [];
					for (const id of ids) {
						const n = props.find((node) => node.id === id);
						if (n) picked.push({ id: n.id, name: n.name, statement: n.statement });
					}
					onPracticeSelectionChange?.(picked);
				}}
			/>
		</div>
	);
}
