"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ArrowDownIcon, ArrowRightIcon, GripVerticalIcon, HeadphonesIcon, PencilIcon, PlusIcon, SparklesIcon, XIcon } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { graphModes, type Footprint, type GraphAnalogyBridge, type GraphMode, type GraphEdit, type GraphProposal, type GraphChain, type GraphNode, type LastGraphEdit } from "@/src/core";

const button = "inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-accent disabled:opacity-50";
const primary = button + " border-primary/30 bg-primary/10 text-primary";
const field = "min-w-0 w-full rounded-md border bg-background px-2.5 py-2 text-sm";
const panel = "lh-no-drag absolute inset-x-3 top-36 overflow-y-auto overscroll-contain rounded-xl border bg-card shadow-sm";

export function GraphViewSelect({ mode, onMode }: { mode: GraphMode; onMode: (mode: GraphMode) => void }) {
	const { t } = useI18n();
	return <select aria-label={t("graph.refactor.views")} value={mode}
		className="min-h-11 min-w-0 max-w-[42%] rounded-lg border bg-card px-2 text-sm"
		onChange={(event) => onMode(event.target.value as GraphMode)}>
		{graphModes.map((view) => <option key={view} value={view}>{t(`graph.refactor.view.${view}`)}</option>)}
	</select>;
}

export function GraphViewModes({ mode, footprint, onMode, onFootprint, onEdit, onAI, toolsOnly = false }: {
	mode: GraphMode; footprint: Footprint; onMode: (mode: GraphMode) => void; onFootprint: (days: Footprint) => void;
	onEdit?: () => void; onAI?: () => void; toolsOnly?: boolean;
}) {
	const { t } = useI18n();
	return <div className={toolsOnly ? "flex min-w-0 flex-wrap items-center gap-2" : "lh-no-drag absolute inset-x-3 top-12 z-[25] hidden min-w-0 flex-wrap items-start gap-1.5 md:flex"}>
		{!toolsOnly && <div role="group" aria-label={t("graph.refactor.views")} className="flex min-w-0 rounded-lg border bg-card p-0.5 shadow-sm">
			{graphModes.map((view) => <button key={view} type="button" aria-pressed={view === mode} onClick={() => onMode(view)}
				className="min-h-9 rounded-md px-1.5 text-xs font-medium hover:bg-accent aria-pressed:bg-primary/10 aria-pressed:text-primary sm:px-2.5">
				{t(`graph.refactor.view.${view}`)}
			</button>)}
		</div>}
		<select aria-label={t("graph.refactor.footprint")} title={t("graph.refactor.footprint")} value={footprint}
			onChange={(event) => onFootprint(Number(event.target.value) as Footprint)}
			className="h-10 rounded-lg border bg-card px-1.5 text-xs shadow-sm">
			{([0, 7, 30] as const).map((days) => <option key={days} value={days}>{t(`graph.refactor.days.${days}`)}</option>)}
		</select>
		{onEdit && <button type="button" className={button + " bg-card shadow-sm"} onClick={onEdit}><PencilIcon className="size-3.5" />{t("graph.refactor.editGraph")}</button>}
		{onAI && <button type="button" className={button + " bg-card shadow-sm"} onClick={onAI}><SparklesIcon className="size-3.5" />{t("graph.refactor.organize")}</button>}
	</div>;
}

export function GraphPathTree({ nodes, levels, visible, chains, root, onSelect }: {
	nodes: readonly GraphNode[]; levels: ReadonlyMap<string, number>; visible: ReadonlySet<string>;
	chains: readonly GraphChain[]; root: string | undefined; onSelect: (id: string) => void;
}) {
	const { t } = useI18n();
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const groups = Map.groupBy([...levels].filter(([id]) => visible.has(id)), ([, depth]) => depth);
	const incoming = Map.groupBy(chains.filter(({ conclusion }) => visible.has(conclusion)), ({ conclusion }) => conclusion);
	return <section aria-label={t("graph.refactor.view.tree")} className={panel + " z-[35] max-h-[calc(100%-14rem)] sm:right-auto sm:w-[min(30rem,calc(58%-1.5rem))]"}>
		<header className="sticky top-0 flex items-center justify-between gap-2 border-b bg-card px-3 py-2">
			<h2 className="text-sm font-semibold">{t("graph.refactor.view.tree")}</h2>
			<span className="text-xs text-muted-foreground">{t("graph.refactor.treeDirection")}</span>
		</header>
		{groups.size === 0 && <p className="p-3 text-sm text-muted-foreground">{t(root ? "graph.refactor.filtered" : "graph.refactor.pickNode")}</p>}
		{[...groups].sort(([a], [b]) => b - a).map(([depth, entries], index) => <div key={depth} className="px-3 pb-2">
			{index > 0 && <ArrowDownIcon className="mx-auto my-1 size-4 text-muted-foreground" />}
			<div className="flex flex-wrap gap-1.5 pt-2">
				{entries.map(([id]) => {
					const precedents = incoming.get(id)?.flatMap(({ premises }) => premises.filter((p) => visible.has(p))) ?? [];
					const names = [...new Set(precedents)].map((p) => byId.get(p)?.name).filter(Boolean);
					return <button key={id} type="button" data-tree-node={id} className={id === root ? primary : button} onClick={() => onSelect(id)}>
						<span className="min-w-0 break-words text-left">
							{byId.get(id)?.name || t("graph.refactor.untitled")}
							{names.length > 0 && <span className="block break-words font-normal text-muted-foreground">{names.join(" + ")} →</span>}
						</span>
					</button>;
				})}
			</div>
		</div>)}
	</section>;
}

type EditMode = "edit" | "create" | "link-premise" | "unlink" | "merge" | "split";
type Draft = { name: string; statement: string };
const blank = (): Draft => ({ name: "", statement: "" });
const editModes: EditMode[] = ["edit", "create", "link-premise", "unlink", "merge", "split"];
export type RefactorResult = { mutationId?: string; focus?: string };

async function graphRequest<T>(url: string, body: unknown): Promise<T> {
	const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
	const data = await response.json();
	if (!response.ok) throw new Error(data.error || response.statusText);
	return data;
}

export function GraphRefactor({ active, selected, nodes, revision, onClose, onUpdated }: {
	active: "edit" | "ai" | null; selected?: GraphNode; nodes: readonly GraphNode[]; revision?: unknown;
	onClose: () => void; onUpdated: (focus?: string) => void;
}) {
	const { t, locale } = useI18n();
	const [toast, setToast] = useState<{ id: string; kind: EditMode | "bridge" | "batch"; previous?: string }>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [proposalList, setProposalList] = useState<{ items: GraphProposal[]; analogies: GraphAnalogyBridge[]; analogyError?: string; method: string }>();
	const [table, setTable] = useState<{ revision: unknown; propositions: GraphNode[]; chains: GraphChain[]; lastEdit?: LastGraphEdit }>();
	const [loading, setLoading] = useState(false);
	const lastEdit = table?.lastEdit;
	const fullName = (id: string) => (table?.propositions ?? nodes).find((node) => node.id === id)?.name || t("graph.refactor.untitled");
	const loadTable = async () => {
		setLoading(true);
		setError("");
		try {
			const response = await fetch("/api/graph?view=chains");
			if (!response.ok) throw new Error(response.statusText);
			setTable({ ...await response.json(), revision });
		} catch (error) { setError(String(error)); }
		finally { setLoading(false); }
	};
	const organize = async () => {
		setLoading(true);
		setError("");
		try {
			const { proposals, analogyProposals = [], analogyError, method } = await graphRequest<{ proposals: GraphProposal[]; analogyProposals?: GraphAnalogyBridge[]; analogyError?: string; method: string }>(
				`/api/graph/reorganize?locale=${locale}`, {},
			);
			setProposalList({ items: proposals, analogies: analogyProposals, analogyError, method });
		} catch (error) { setError(String(error)); }
		finally { setLoading(false); }
	};
	const acceptAnalogy = async (bridge: GraphAnalogyBridge) => {
		setBusy(true);
		setError("");
		try {
			await graphRequest("/api/graph/analogies", {
				action: "add",
				from: bridge.from,
				to: bridge.to,
				title: bridge.title,
				mapping: bridge.mapping,
				evidence: bridge.evidence,
				source: "reorganize",
			});
			setProposalList((list) => list && { ...list, analogies: list.analogies.filter((item) => item.id !== bridge.id) });
			onUpdated();
		} catch (error) {
			setError(String(error));
		} finally {
			setBusy(false);
		}
	};
	useEffect(() => {
		if (active === "edit") void loadTable();
		if (active === "ai" && !proposalList) void organize();
	}, [active]);
	const apply = async (edits: GraphEdit[], label: EditMode | "bridge" | "batch", close: boolean) => {
		setBusy(true);
		setError("");
		try {
			const result = await graphRequest<RefactorResult>("/api/graph/refactor", { edits });
			if (result.mutationId) {
				setToast({ id: result.mutationId, kind: label, previous: selected?.id });
				setTable(undefined);
				onUpdated(result.focus);
			}
			if (close) onClose();
			return true;
		} catch (error) {
			setError(String(error));
			return false;
		} finally { setBusy(false); }
	};
	const undo = async (mutationId: string) => {
		setBusy(true);
		setError("");
		try {
			const { focus } = await graphRequest<RefactorResult>("/api/graph/refactor", { action: "undo", mutationId });
			setToast(undefined);
			setTable(undefined);
			setProposalList(undefined);
			onUpdated(toast ? toast.previous : focus);
			if (active === "edit") void loadTable();
		} catch (error) { setError(String(error)); }
		finally { setBusy(false); }
	};
	const accept = async (items: GraphProposal[]) => {
		if (await apply(items, items.length === 1 ? items[0]!.kind : "batch", false)) {
			setProposalList((list) => list && { ...list, items: list.items.filter((p) => !items.includes(p)) });
		}
	};

	return <>
		{active && <section className={panel + " bottom-20 z-[50] sm:left-auto sm:w-[min(32rem,calc(100%-1.5rem))]"} aria-label={t(active === "edit" ? "graph.refactor.editGraph" : "graph.refactor.organize")}>
			<header className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b bg-card px-3 py-2">
				<h2 className="flex items-center gap-2 text-sm font-semibold">{active === "ai" && <SparklesIcon className="size-4 text-primary" />}{t(active === "edit" ? "graph.refactor.editGraph" : "graph.refactor.organize")}</h2>
				<button type="button" className={button} aria-label={t("graph.learn.close")} onClick={onClose}><XIcon className="size-4" /></button>
			</header>
			<div className="space-y-3 p-3">
				{error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
				{active === "edit" && (loading ? <p role="status" className="text-sm text-muted-foreground">{t("graph.refactor.loading")}</p>
					: table ? <GraphEditForm key={selected?.id} selected={selected} nodes={table.propositions} chains={table.chains}
						busy={busy} onSubmit={(edit) => void apply([edit], edit.kind === "bridge" ? "link-premise" : edit.kind, true)} />
					: <button type="button" className={button} onClick={() => void loadTable()}>{t("graph.refactor.retry")}</button>)}
				{active === "edit" && !loading && !toast && lastEdit && <div data-testid="graph-last-edit" className="flex items-center justify-between gap-2 border-t pt-3">
					<p className="min-w-0 break-words text-xs text-muted-foreground">
						{t(`graph.refactor.done.${lastEdit.kind}`)}{lastEdit.nodeId && ` · ${fullName(lastEdit.nodeId)}`}{" · "}
						<time dateTime={lastEdit.at}>{new Date(lastEdit.at).toLocaleString(locale, {
							month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Shanghai",
						})}</time>
					</p>
					<button type="button" className={button + " shrink-0"} disabled={busy} onClick={() => void undo(lastEdit.id)}>{t("graph.refactor.undo")}</button>
				</div>}
				{active === "ai" && <>
					<p className="text-xs text-muted-foreground">{t("graph.refactor.preview")}</p>
					<div className="flex flex-wrap gap-2">
						<button type="button" className={button} disabled={loading || busy} onClick={() => void organize()}>{t(loading ? "graph.refactor.loading" : "graph.refactor.generate")}</button>
						{!!proposalList?.items.length && <button type="button" className={primary} disabled={busy} onClick={() => void accept(proposalList.items)}>{t("graph.refactor.acceptAll")}</button>}
					</div>
					{proposalList && <p className="text-xs text-muted-foreground">{t(proposalList.method === "model" ? "graph.refactor.fromModel" : "graph.refactor.fromStructure")}</p>}
					{proposalList?.analogyError && <p role="alert" className="break-words text-xs text-destructive">{proposalList.analogyError}</p>}
					{proposalList?.items.length === 0 && proposalList.analogies.length === 0 && !proposalList.analogyError && <p className="text-sm text-muted-foreground">{t("graph.refactor.noProposals")}</p>}
					{proposalList?.analogies.map((bridge) => <article key={bridge.id} className="space-y-2 rounded-lg border border-dashed border-amber-500/50 bg-amber-500/5 p-3">
						<p className="text-xs font-semibold text-amber-600 dark:text-amber-400">⟡ {t("terrain.analogies")} · {bridge.title}</p>
						<div className="flex items-center gap-2 text-sm font-medium">
							<span className="min-w-0 break-words">{fullName(bridge.from)}</span><span className="w-7 shrink-0 border-t border-dashed border-amber-500/65" />
							<span className="min-w-0 break-words">{fullName(bridge.to)}</span>
						</div>
						<p className="break-words text-xs text-foreground">{bridge.mapping}</p>
						<p className="break-words text-[11px] text-muted-foreground">{t("terrain.analogyEvidence")}：{bridge.evidence}</p>
						<div className="flex flex-wrap gap-2">
							<button type="button" className={primary} disabled={busy} onClick={() => void acceptAnalogy(bridge)}>{t("terrain.analogyAccept")}</button>
							<button type="button" className={button} disabled={busy} onClick={() => setProposalList({ ...proposalList, analogies: proposalList.analogies.filter((item) => item.id !== bridge.id) })}>{t("graph.refactor.ignore")}</button>
						</div>
					</article>)}
					{proposalList?.items.map((p) => <article key={`${p.kind}/${p.from}/${p.to}`} className="space-y-2 rounded-lg border border-dashed border-primary/45 bg-primary/5 p-3">
						<p className="text-xs font-semibold text-primary">{t(`graph.refactor.operation.${p.kind}`)}</p>
						<div className="flex items-center gap-2 text-sm font-medium">
							<span className="min-w-0 break-words">{fullName(p.from)}</span><span className="w-7 shrink-0 border-t border-dashed border-primary/65" /><ArrowRightIcon className="size-3.5 shrink-0 text-primary" />
							<span className="min-w-0 break-words">{fullName(p.to)}</span>
						</div>
						<p className="break-words text-xs text-muted-foreground">{p.reason}</p>
						<div className="flex flex-wrap gap-2">
							<button type="button" className={primary} disabled={busy} onClick={() => void accept([p])}>{t("graph.refactor.accept")}</button>
							<button type="button" className={button} disabled={busy} onClick={() => setProposalList({ ...proposalList, items: proposalList.items.filter((item) => item !== p) })}>{t("graph.refactor.ignore")}</button>
						</div>
					</article>)}
				</>}
			</div>
		</section>}
		{toast && <div className="lh-no-drag absolute inset-x-2 bottom-3 z-[60] flex justify-center">
			<div className="flex max-w-full flex-wrap items-center gap-x-2 rounded-xl border bg-card px-2.5 py-1.5 text-sm shadow-lg">
				<span role="status">{t(`graph.refactor.done.${toast.kind}`)}</span>
				<button className={primary} type="button" disabled={busy} onClick={() => void undo(toast.id)}>{t("graph.refactor.undo")}</button>
				<button className={button} type="button" aria-label={t("graph.learn.close")} onClick={() => setToast(undefined)}><XIcon className="size-3.5" /></button>
				{error && !active && <span role="alert" className="basis-full break-words text-xs text-destructive">{error}</span>}
			</div>
		</div>}
	</>;
}

function GraphEditForm({ selected, nodes, chains, busy, onSubmit }: {
	selected?: GraphNode; nodes: readonly GraphNode[]; chains: readonly GraphChain[];
	busy: boolean; onSubmit: (edit: GraphEdit) => void;
}) {
	const { t } = useI18n();
	const [mode, setMode] = useState<EditMode>(selected ? "edit" : "create");
	const [nodeId, setNodeId] = useState(selected?.id ?? "");
	const [other, setOther] = useState("");
	const chosen = nodes.find(({ id }) => id === nodeId);
	const [draft, setDraft] = useState<Draft | undefined>();
	const [children, setChildren] = useState<Draft[]>([blank(), blank()]);
	const [direction, setDirection] = useState("incoming");
	const [chainId, setChainId] = useState("");
	const [premise, setPremise] = useState("");
	const chain = mode === "unlink" ? chains.find((c) => c.id === chainId) : undefined;
	const nameOf = (id: string) => nodes.find((node) => node.id === id)?.name || t("graph.refactor.untitled");
	const changeMode = (value: EditMode) => {
		setMode(value);
		setDraft(undefined);
	};
	const current = draft ?? (mode === "edit" && chosen ? { name: chosen.name, statement: chosen.statement } : blank());
	const connect = () => {
		if (mode !== "merge" && mode !== "link-premise") return;
		const [from, to] = mode === "merge" || direction === "incoming" ? [other, nodeId] : [nodeId, other];
		onSubmit({ kind: mode, from, to });
	};
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (mode === "create") onSubmit({ kind: mode, ...current });
		else if (mode === "edit") onSubmit({ kind: mode, id: nodeId, ...current });
		else if (mode === "split") onSubmit({ kind: mode, id: nodeId, children });
		else if (mode === "unlink" && chain) onSubmit({ kind: mode, chainId, premise: premise || undefined });
		else connect();
	};
	const pair = mode === "merge" || mode === "link-premise";
	const draftInputs = (value: Draft, change: (value: Draft) => void) => <div className="space-y-2">
		<label className="block space-y-1 text-xs">{t("graph.refactor.name")}<input className={field} value={value.name} onChange={(event) => change({ ...value, name: event.target.value })} /></label>
		<label className="block space-y-1 text-xs">{t("graph.refactor.statement")}<textarea className={field} rows={3} value={value.statement} onChange={(event) => change({ ...value, statement: event.target.value })} /></label>
	</div>;
	return <form onSubmit={submit} className="space-y-3">
		<label className="block space-y-1 text-xs">{t("graph.refactor.action")}
			<select aria-label={t("graph.refactor.action")} className={field} value={mode} onChange={(event) => changeMode(event.target.value as EditMode)}>
				{editModes.map((value) => <option key={value} value={value}>{t(`graph.refactor.operation.${value}`)}</option>)}
			</select>
		</label>
		{mode !== "create" && <NodePicker label={t(mode === "merge" ? "graph.refactor.keep" : "graph.refactor.node")} nodes={nodes} value={nodeId}
			onChange={(id) => { setNodeId(id); setDraft(undefined); setChainId(""); if (id === other) setOther(""); }} />}
		{pair && <NodePicker label={t(mode === "merge" ? "graph.refactor.absorb" : "graph.refactor.other")} nodes={nodes} value={other} exclude={nodeId} onChange={setOther} />}
		{mode === "link-premise" && <label className="block space-y-1 text-xs">{t("graph.refactor.direction")}
			<select value={direction} className={field} onChange={(event) => setDirection(event.target.value)}>
				<option value="incoming">{t("graph.refactor.incoming")}</option><option value="outgoing">{t("graph.refactor.outgoing")}</option>
			</select>
		</label>}
		{pair && nodeId && other && <GraphPairDrag
			from={nameOf(mode === "link-premise" && direction === "outgoing" ? nodeId : other)}
			to={nameOf(mode === "link-premise" && direction === "outgoing" ? other : nodeId)}
			busy={busy} onDrop={connect} />}
		{mode === "unlink" && <label className="block space-y-1 text-xs">{t("graph.refactor.chain")}
			<select value={chainId} className={field} onChange={(event) => {
				const chosen = chains.find((c) => c.id === event.target.value);
				setChainId(event.target.value);
				setPremise(chosen && chosen.premises.length > 1 && chosen.premises.includes(nodeId) ? nodeId : "");
			}}>
				<option value="">{t("graph.refactor.pickChain")}</option>
				{chains.filter((c) => c.conclusion === nodeId || c.premises.includes(nodeId)).map((c) => <option key={c.id} value={c.id}>
					{c.premises.map(nameOf).join(" + ")} → {nameOf(c.conclusion)}
				</option>)}
			</select>
		</label>}
		{chain && chain.premises.length > 1 && <label className="block space-y-1 text-xs">{t("graph.refactor.operation.unlink")}
			<select value={premise} className={field} onChange={(event) => setPremise(event.target.value)}>
				<option value="">{chain.premises.map(nameOf).join(" + ")} → {nameOf(chain.conclusion)}</option>
				{chain.premises.map((id) => <option key={id} value={id}>{nameOf(id)} → {nameOf(chain.conclusion)}</option>)}
			</select>
		</label>}
		{(mode === "create" || mode === "edit") && draftInputs(current, setDraft)}
		{mode === "split" && <>
			{children.map((child, index) => <fieldset key={index} className="min-w-0 rounded-lg border p-2">
				<legend className="px-1 text-xs text-muted-foreground">{t("graph.refactor.child", { n: index + 1 })}</legend>
				{draftInputs(child, (value) => setChildren(children.map((draft, i) => i === index ? value : draft)))}
				{children.length > 2 && <button type="button" className={button} onClick={() => setChildren(children.filter((_, i) => i !== index))}>{t("graph.refactor.removeChild")}</button>}
			</fieldset>)}
			<button type="button" className={button} onClick={() => setChildren([...children, blank()])}><PlusIcon className="size-3.5" />{t("graph.refactor.addChild")}</button>
		</>}
		<button type="submit" className={primary} disabled={busy || (mode !== "create" && !nodeId) || (pair && !other) || (mode === "unlink" && !chainId)}>
			{t(`graph.refactor.operation.${mode}`)}
		</button>
	</form>;
}

function GraphPairDrag({ from, to, busy, onDrop }: { from: string; to: string; busy: boolean; onDrop: () => void }) {
	const { t } = useI18n();
	const zone = useRef<HTMLSpanElement>(null);
	const heldAt = useRef<number>(0);
	const [over, setOver] = useState(false);
	const inside = (x: number, y: number) => {
		const rect = zone.current?.getBoundingClientRect();
		return rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
	};
	return <div className="space-y-1 rounded-lg border border-dashed p-2">
		<p className="text-xs text-muted-foreground" id="graph-pair-drag-hint">{t("graph.refactor.dragHint")}</p>
		<div className="flex min-w-0 items-center gap-1.5 text-xs">
			<span data-testid="graph-drag-node" aria-describedby="graph-pair-drag-hint"
				className="flex min-h-10 min-w-0 flex-1 touch-none select-none items-center gap-1 rounded-md border bg-background px-1.5 active:cursor-grabbing"
				onPointerDown={(event) => {
					if (busy) return;
					heldAt.current = event.timeStamp + (event.pointerType === "touch" ? 350 : 0);
					event.currentTarget.setPointerCapture(event.pointerId);
				}}
				onPointerMove={(event) => {
					if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
					setOver(event.timeStamp >= heldAt.current && !!inside(event.clientX, event.clientY));
				}}
				onPointerCancel={() => setOver(false)}
				onPointerUp={(event) => {
					setOver(false);
					if (!busy && event.currentTarget.hasPointerCapture(event.pointerId) && event.timeStamp >= heldAt.current
						&& inside(event.clientX, event.clientY)) onDrop();
				}}>
				<GripVerticalIcon className="size-3.5 shrink-0 text-muted-foreground" /><span className="min-w-0 break-words">{from}</span>
			</span>
			<ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
			<span ref={zone} data-testid="graph-drop-node"
				className={`min-h-10 min-w-0 flex-1 content-center break-words rounded-md border border-dashed px-1.5 ${over ? "border-primary bg-primary/15 text-primary" : "bg-background"}`}>{to}</span>
		</div>
	</div>;
}

function NodePicker({ label, nodes, value, exclude, onChange }: {
	label: string; nodes: readonly GraphNode[]; value: string; exclude?: string; onChange: (id: string) => void;
}) {
	const { t } = useI18n();
	const [search, setSearch] = useState("");
	const query = search.trim().toLowerCase();
	const matches = nodes.filter((node) => node.id !== value && node.id !== exclude && node.name.toLowerCase().includes(query));
	return <div className="space-y-1">
		<input className={field} aria-label={`${label} · ${t("graph.refactor.search")}`} placeholder={t("graph.refactor.search")} value={search} onChange={(e) => setSearch(e.target.value)} />
		<label className="block space-y-1 text-xs">{label}<select aria-label={label} className={field} value={value} onChange={(e) => onChange(e.target.value)}>
			<option value="">{t("graph.refactor.pickNode")}</option>
			{[nodes.find(({ id }) => id === value), ...matches].flatMap((node) => node ? [
				<option key={node.id} value={node.id}>{node.name || t("graph.refactor.untitled")}{node.statement ? ` · ${node.statement.slice(0, 45)}` : ""}</option>,
			] : [])}
		</select></label>
	</div>;
}

export function GraphWalkButton({ ids }: { ids: readonly string[] }) {
	const { t } = useI18n();
	const router = useRouter();
	return <button type="button" className={button} disabled={!ids.length} onClick={() => {
		const key = crypto.randomUUID();
		sessionStorage.setItem(`lh:graph-walk:${key}`, JSON.stringify(ids));
		router.push(`/walk?route=${key}`);
	}}><HeadphonesIcon className="size-4" />{t("graph.refactor.walk")}</button>;
}
