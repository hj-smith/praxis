// Practice is a read-only snapshot, ordered by the saved deck/proposition/cue order.
export function buildPracticeCards(state, scope = {}) {
  if (!state) return [];
  const decks = scope.deckIds === undefined ? null : new Set(scope.deckIds);
  const propositions = scope.propositionIds === undefined ? null : new Set(scope.propositionIds);
  const cues = scope.cueIds === undefined ? null : new Set(scope.cueIds);
  const active = state.propositions.filter(p => !p.archived && !p.trashedAt);
  const byId = new Map(active.map(p => [p.id, p]));
  const grouped = new Set(state.decks.filter(d => !d.trashedAt).flatMap(d => d.propositionIds));
  const ordered = state.decks.filter(d => !d.trashedAt && (!decks || decks.has(d.id))).flatMap(d => d.propositionIds);
  if (!decks) ordered.push(...active.filter(p => !grouped.has(p.id)).map(p => p.id));
  const cards = [];
  for (const id of new Set(ordered)) {
    const p = byId.get(id);
    if (!p || (propositions && !propositions.has(id))) continue;
    for (const cue of p.cues) {
      if (cue.deleted || cue.trashedAt || !cue.answer.trim() || (cues && !cues.has(cue.id))) continue;
      cards.push({ propositionId: p.id, cueId: cue.id, propositionName: p.name, question: cue.question, answer: cue.answer });
    }
  }
  return cards;
}
