import { graphProposals, validateGraphProposals } from "@/src/core";
import { discoverCrossContinentAnalogies, graphChainTable, graphLearningCompletion } from "@/src/server";

export async function POST(req: Request) {
	const zh = new URL(req.url).searchParams.get("locale") !== "en";
	const { propositions, chains } = graphChainTable();
	const candidates = graphProposals(propositions, chains, zh);
	const analogyPromise = discoverCrossContinentAnalogies(
		AbortSignal.any([req.signal, AbortSignal.timeout(25_000)]),
		{ zh, save: false },
	).then(
		({ bridges }) => ({ analogyProposals: bridges }),
		(error) => ({ analogyError: error instanceof Error ? error.message : String(error) }),
	);

	if (!candidates.length) {
		return Response.json({ proposals: [], ...await analogyPromise, method: "structure" });
	}
	const ids = new Set(candidates.flatMap(({ from, to }) => [from, to]));
	const nodes = propositions.filter(({ id }) => ids.has(id)).map(({ id, name, statement }) => ({ id, name, statement }));
	try {
		const response = await graphLearningCompletion(
			`Review candidate knowledge-graph edits. Keep only plausible duplicates or directed inferences supported by the statements. Use only the supplied kind/from/to tuples. Return a JSON array of {kind,from,to,reason}; use ${zh ? "Simplified Chinese" : "English"} for the reason.`,
			JSON.stringify({ nodes, candidates }), AbortSignal.any([req.signal, AbortSignal.timeout(12_000)]),
		);
		const parsed: unknown = JSON.parse(response.replace(/^```(?:json)?\s*|\s*```$/gi, ""));
		const proposals = validateGraphProposals(parsed, candidates);
		if (proposals.length || (Array.isArray(parsed) && !parsed.length)) {
			return Response.json({ proposals, ...await analogyPromise, method: "model" });
		}
	} catch {
		// The graph-derived suggestions also work with local or unconfigured models.
	}
	return Response.json({ proposals: candidates, ...await analogyPromise, method: "structure" });
}
