import type {
	EpistemicRecord, GraphHistoryPayload, GraphMutationRecord, GraphNode, GraphSnapshot,
	NodeLearnMemory, NodeLearnState, ReviewEvent, TerrainGraphSnapshot, TerrainMemoryBand,
} from "@/src/core";

import type { GraphPin } from "@/src/core";
import type { GraphSourceAnchor } from "@/src/core";

export type GraphNodeOutline = Pick<GraphNode, "id" | "name" | "createdAt"> & { sourceIds: string[] };
type GraphMemory = NodeLearnMemory & { band: TerrainMemoryBand };

export interface GraphOverview extends Pick<GraphSnapshot, "edges" | "logicalEdges" | "impLinks" | "chains" | "sessions" | "fileSources" | "clusters" | "regions" | "analogies" | "positions"> {
	nodes: GraphNodeOutline[];
	at: number;
	memories: Record<string, GraphMemory>;
	fsrsWeights?: number[];
	learningStates?: Record<string, Pick<NodeLearnState, "brightness" | "dueRing" | "masteredGold" | "mastery">>;
	terrainSessions: TerrainGraphSnapshot["terrain"]["sessions"];
	hasHistory: boolean;
	selfKnownIds?: string[];
	nodePins?: Record<string, GraphPin[]>;
	latestFileSourceId?: string;
	fileSourceNames?: Record<string, string>;
	activity?: Record<string, number>;
	aliases?: Record<string, string>;
}

type GraphHistoryMutation = Pick<GraphMutationRecord, "id" | "kind" | "at" | "addedNodeIds" | "addedChainIds" | "restoredNodeIds" | "restoredChainIds" | "deletedChains"> & {
	deletedNodes?: GraphNodeOutline[];
	changes?: {
		nodes: { id: string; before: GraphNodeOutline[]; after: GraphNodeOutline[] }[];
		chains: NonNullable<GraphMutationRecord["changes"]>["chains"];
	};
};

export interface GraphHistoryView {
	terrain: TerrainGraphSnapshot["terrain"];
	timeline: GraphHistoryPayload;
	mutations: GraphHistoryMutation[];
}

export interface GraphNodeDetail {
	node: GraphNode;
	reviewEvents: ReviewEvent[];
	epistemic?: EpistemicRecord;
	readableSourceIds?: string[];
	previousLessonId?: string;
	confusions?: Pick<GraphNode, "id" | "name" | "statement">[];
	sourceAnchors?: GraphSourceAnchor[];
}
