'use strict';
const { randomUUID, createHash } = require('node:crypto');
const path = require('node:path');
const { openStore } = require('./store.cjs');
const scheduler = require('./scheduler.cjs');
const { statistics } = require('./statistics.cjs');
const fileGeneration = require('./file-generation.cjs');

const { graphInstructions: instructions, graphPromptFor: promptFor } = require('./generation-prompts.cjs');
const resultSchema = {
  type: 'object', additionalProperties: false, required: ['propositions'], properties: {
    propositions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['propositionId', 'cards'], properties: {
      propositionId: { type: 'string', minLength: 1 }, cards: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['question', 'answer'], properties: { question: { type: 'string', minLength: 1 }, answer: { type: 'string', minLength: 1 } } } },
    } } },
  },
};
const estimate = (input) => Math.ceil(Buffer.byteLength(instructions + JSON.stringify(resultSchema) + promptFor(input), 'utf8') / 3) + 256;
const fingerprint = (input) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const activeBatches = (s) => s.batches.filter(b => ['running', 'queued', 'cancelling'].includes(b.status));
const runningBatch = (s) => s.batches.find(b => ['running', 'cancelling'].includes(b.status));
const activeDecks = s => s.decks.filter(d => !d.trashedAt);
const memberships = (s, id) => activeDecks(s).filter(d => d.propositionIds.includes(id)).map(d => d.id);
const activeCue = c => !c.deleted && !c.trashedAt;
const reviewableCue = c => activeCue(c) && !!c.answer.trim();
const trashedTarget = p => p.trashedAt || (p.cues.length && !p.cues.some(activeCue));
const visibleReview = (s, r) => {
  const p = s.propositions[r.propositionId];
  return !p || (!trashedTarget(p) && !p.cues.find(c => c.id === r.cueId)?.trashedAt);
};
const isLocal = p => p.origin === 'file' || p.origin === 'manual';
const cardKey = (question, answer) => fingerprint([question.trim(), answer.trim()]);
const fail = (message) => { throw new Error(message); };
function requiredText(value, label) { if (typeof value !== 'string' || !value.trim()) fail(`${label} must not be blank.`); return value; }
function validateSettings(patch, old) {
  const allowed = new Set(['retention', 'learningSteps', 'relearningSteps', 'dayStart', 'chunkBudget', 'modelOverride', 'thinkingOverride']);
  for (const key of Object.keys(patch)) if (!allowed.has(key)) fail(`Unsupported setting: ${key}`);
  const s = { ...old, ...patch };
  if (s.thinkingOverride === null) delete s.thinkingOverride;
  if (!Number.isFinite(s.retention) || s.retention <= 0 || s.retention > 1) fail('Desired retention must be greater than 0% and at most 100%.');
  for (const key of ['learningSteps', 'relearningSteps']) {
    if (!Array.isArray(s[key]) || !s[key].length || s[key].some(v => !Number.isSafeInteger(v) || v < 1)) fail('Use nonempty positive whole-minute steps.');
  }
  if (!Number.isInteger(s.dayStart) || s.dayStart < 0 || s.dayStart > 23) fail('Study-day start must be a whole hour from 0 to 23.');
  if (!Number.isSafeInteger(s.chunkBudget) || s.chunkBudget < 1) fail('Input budget must be a positive safe whole number.');
  if (s.modelOverride !== null && (!s.modelOverride || typeof s.modelOverride.provider !== 'string' || typeof s.modelOverride.id !== 'string')) fail('Invalid model override.');
  if (s.thinkingOverride !== undefined && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(s.thinkingOverride)) fail('Invalid thinking level.');
  return s;
}
function validateResult(result, context) {
  const input = context.input;
  if (!result || !Array.isArray(result.propositions)) fail('Return a propositions array.');
  const remaining = new Set(input.targets), selected = new Set(input.targets);
  for (const row of result.propositions) {
    if (!selected.has(row.propositionId)) fail(`Unknown target: ${row.propositionId}`);
    remaining.delete(row.propositionId);
    if (!Array.isArray(row.cards)) fail('Each target needs a cards array.');
    for (const card of row.cards) {
      requiredText(card.question, 'Question'); requiredText(card.answer, 'Answer');
    }
  }
  if (remaining.size) fail(`Missing targets: ${[...remaining].join(', ')}`);
}
function pack(graph, ids, state) {
  const nodes = new Map(graph.propositions.map(n => [n.id, n]));
  const targets = [...new Set(ids)];
  if (!targets.length) fail('Select at least one proposition.');
  for (const id of targets) if (!nodes.has(id)) fail(`Selected proposition is no longer in the graph: ${id}`);
  function assemble(selected) {
    const selectedSet = new Set(selected);
    const chains = graph.chains.filter(c => selectedSet.has(c.conclusion) || c.premises.some(id => selectedSet.has(id)));
    const validChains = [], missingChainNodes = new Set();
    for (const c of chains) {
      const missing = [...c.premises, c.conclusion].filter(id => !nodes.has(id));
      if (missing.length) { for (const id of missing) missingChainNodes.add(id); }
      else validChains.push(c);
    }
    const needed = new Set([...selected, ...validChains.flatMap(c => [...c.premises, c.conclusion])]);
    const propositions = [...needed].map(id => {
      const n = nodes.get(id);
      return { id, name: n.name, statement: n.statement };
    });
    const notices = [];
    for (const id of missingChainNodes) notices.push(`Skipped incomplete reasoning chain referencing missing node: ${id}`);
    const sources = selected.map(id => {
      const node = nodes.get(id), sourceId = node.provenance?.[0]?.chatId ?? null;
      if (!sourceId) {
        notices.push(`No birth source is recorded for ${node.name}. Cards will be saved to Ungrouped unless a deck is selected.`);
        return { propositionId: id, sourceId: null, label: null, node };
      }
      const label = graph.sessions[sourceId] ?? (graph.fileSources[sourceId] ? path.basename(graph.fileSources[sourceId]) : sourceId);
      return { propositionId: id, sourceId, label, node };
    });
    const cards = selected.map(id => {
      const cues = state.propositions[id]?.cues ?? [];
      return { propositionId: id, active: cues.filter(activeCue).map(({ question, answer }) => ({ question, answer })) };
    });
    return { targets: selected, propositions, chains: validChains.map(({ id, premises, conclusion }) => ({ id, premises, conclusion })), cards, sources, ...(notices.length ? { notices } : {}) };
  }
  // Like core extraction, the chunk budget covers source material only.
  // Instructions, schema, chains and existing cards still count in estimate()
  // for the full-request preview, but not for chunk grouping.
  const chunks = []; let current = [], currentTokens = 0;
  for (const id of targets) {
    const node = nodes.get(id), tokens = Math.ceil(`${node.name}\n${node.statement}`.length / 4);
    if (current.length && currentTokens + tokens > state.settings.chunkBudget) {
      chunks.push(assemble(current)); current = []; currentTokens = 0;
    }
    // An indivisible over-budget target rides alone, as a core message does.
    current.push(id); currentTokens += tokens;
  }
  if (current.length) chunks.push(assemble(current));
  return chunks;
}

function activate(ctx) {
  if (!ctx.workers?.register || !ctx.learning?.graph) fail('This app build does not provide the plugin capabilities required by Flashcards.');
  const store = openStore(ctx.dataDirectory);
  const preflights = new Map(), tickets = new Map(), observers = new Map(), applicationErrors = new Map(), queuedPlans = new Map();
  let disposed = false, sourceCleanupError = null;
  const alive = () => { if (disposed || ctx.signal.aborted) fail('Flashcards is disabled.'); };
  const notify = (topic = 'changed') => { if (!disposed && !ctx.signal.aborted) ctx.events.emit(topic); };
  function change(update, topic) { alive(); const result = store.change(update); notify(topic); return result; }
  // Commit metadata removal first; a durable queue makes file cleanup retryable
  // after unlink/save failures without resurrecting decks or source records.
  function finishSourceCleanup() {
    const pending = store.get().pendingSourceRemovals ?? [];
    if (!pending.length) { sourceCleanupError = null; return; }
    try {
      for (const id of pending) store.removeSource(id);
      change(s => { delete s.pendingSourceRemovals; });
      sourceCleanupError = null;
    } catch (error) {
      sourceCleanupError = `Content was deleted, but saved-file cleanup is pending: ${error.message}. Retry deletion or reload Flashcards to finish cleanup.`;
      throw new Error(sourceCleanupError);
    }
  }
  try { finishSourceCleanup(); } catch { /* expose pending cleanup in the view; retry on deletion or next activation */ }
  function graphNow() { const g = ctx.learning.graph(); if (!Array.isArray(g.propositions) || !Array.isArray(g.chains)) fail('Could not read the knowledge graph.'); return g; }
  const prop = (s, id) => Object.hasOwn(s.propositions, id) ? s.propositions[id] : fail('Proposition not found.');
  const deck = (s, id) => s.decks.find(d => d.id === id) ?? fail('Deck not found.');
  const fileSource = (s, id) => Object.hasOwn(s.fileSources ?? {}, id) ? s.fileSources[id] : fail('File source not found.');
  function liveIds() { return new Set(graphNow().propositions.map(p => p.id)); }
  const liveTarget = (p, graphIds) => isLocal(p) || graphIds.has(p.id);
  function counts(s, now) {
    const { start, end } = scheduler.dayBounds(now, s.settings.dayStart);
    const result = Object.fromEntries(activeDecks(s).map(d => [d.id, 0]));
    for (const review of s.reviews) if (review.introduced && review.at >= start && review.at < end && visibleReview(s, review)) {
      for (const id of review.deckIds) if (Object.hasOwn(result, id)) result[id]++;
    }
    return result;
  }
  function view() {
    alive(); const s = store.get(), live = liveIds(), now = Date.now();
    const newCounts = counts(s, now);
    const targets = Object.values(s.propositions);
    const decks = activeDecks(s).map(d => ({ ...d, newToday: newCounts[d.id], due: 0 }));
    const byDeck = new Map(decks.map(d => [d.id, d]));
    const deckIdsByTarget = new Map();
    for (const d of decks) for (const id of d.propositionIds) {
      if (!deckIdsByTarget.has(id)) deckIdsByTarget.set(id, []);
      deckIdsByTarget.get(id).push(d.id);
    }
    const propositions = targets.filter(p => !trashedTarget(p)).map(p => {
      const cards = p.cues.filter(activeCue), groups = deckIdsByTarget.get(p.id) ?? [], archived = !liveTarget(p, live);
      if (!archived && cards.some(reviewableCue) && p.schedule.state !== 0 && scheduler.isDue(p.schedule, now, s.settings.dayStart)) {
        for (const id of groups) byDeck.get(id).due++;
      }
      return { ...p, cues: cards, memberships: groups, archived };
    });
    const trash = {
      decks: s.decks.filter(d => d.trashedAt),
      cards: targets.flatMap(p => p.cues.filter(c => c.trashedAt).map(c => ({ ...c, propositionName: p.name }))),
      propositions: targets.filter(p => p.trashedAt),
    };
    const b = runningBatch(s) ?? s.batches.find(x => x.status === 'queued') ?? s.batches.at(-1);
    const queuedBatches = s.batches.filter(x => x.status === 'queued' && x.id !== b?.id).map(x => ({ id: x.id, kind: x.kind ?? 'graph', name: x.name, status: x.status, deckId: x.deckId, total: x.chunks.length }));
    const batch = b ? { ...b, kind: b.kind ?? 'graph', chunks: b.chunks.map(c => {
      if (applicationErrors.has(c.id)) return { ...c, error: applicationErrors.get(c.id) };
      if (['queued', 'running'].includes(c.status) && c.taskId) {
        try { const t = ctx.workers.get(c.taskId); return { ...c, status: t.status === 'succeeded' ? 'saving' : t.status }; }
        catch (error) { return { ...c, error: `Could not query worker task: ${error instanceof Error ? error.message : String(error)}` }; }
      }
      return c;
    }), added: b.chunks.reduce((n, c) => n + (c.added || 0), 0), completed: b.chunks.filter(c => ['applied', 'failed', 'cancelled', 'interrupted'].includes(c.status)).length, total: b.chunks.length,
      failedTargetIds: b.chunks.filter(c => ['failed', 'cancelled', 'interrupted'].includes(c.status)).flatMap(c => c.targetIds ?? []),
      ...(b.kind === 'file' ? { failedChunkIds: b.chunks.filter(c => ['failed', 'cancelled', 'interrupted'].includes(c.status)).map(c => c.id) } : {}),
      error: b.chunks.map(c => applicationErrors.get(c.id)).find(Boolean),
    } : null;
    const active = Object.fromEntries(propositions.map(p => [p.id, { ...p, cues: p.cues.filter(reviewableCue) }]));
    return { revision: s.revision, settings: s.settings, decks, propositions, trash, batch, ...(queuedBatches.length ? { queuedBatches } : {}),
      statistics: statistics({ ...s, propositions: active, reviews: s.reviews.filter(r => visibleReview(s, r)) }, live, now),
      ...(sourceCleanupError ? { cleanupError: sourceCleanupError } : {}) };
  }
  function dispatchBatch(batchId, plan) {
    queueMicrotask(() => {
      if (disposed || ctx.signal.aborted) return;
      const batch = store.get().batches.find(b => b.id === batchId);
      if (!batch || batch.cancelRequested || batch.status !== 'running') return;
      batch.chunks.forEach((chunk, index) => {
        if (disposed || ctx.signal.aborted) return;
        try {
          if (store.get().batches.find(b => b.id === batchId)?.cancelRequested) return;
          const p = plan.plans[index];
          // Leave output sizing and context fit to native Pi/provider handling.
          const task = ctx.workers.start(plan.kind === 'file' ? 'generate-file-facts-v1' : 'generate-cues-v1', { requestId: chunk.requestId, input: plan.kind === 'file' ? { ...p.input, sourceId: plan.sourceId } : p.input, prompt: p.prompt, model: plan.model, purpose: 'user', options: { timeoutMs: 120000, maxRetries: 0 } });
          change(s => { const c = s.batches.find(b => b.id === batchId).chunks.find(c => c.id === chunk.id); c.taskId = task.id; c.status = 'queued'; }, 'batch-changed');
          watch(batchId, chunk.id, task.id);
        } catch (error) {
          // If acceptance happened, the durable request ID is enough to recover it.
          const accepted = ctx.workers.list().find(t => t.requestId === chunk.requestId);
          if (accepted) { watch(batchId, chunk.id, accepted.id); applicationErrors.set(chunk.id, error.message); }
          else { try { change(s => { const b = s.batches.find(b => b.id === batchId), c = b.chunks.find(c => c.id === chunk.id); c.status = 'failed'; c.error = error.message; finishBatch(s, b); }, 'batch-changed'); dispatchNextQueued(); } catch (failure) { applicationErrors.set(chunk.id, failure.message); } }
        }
      });
    });
  }
  function dispatchNextQueued() {
    if (disposed || ctx.signal.aborted) return;
    const s = store.get();
    if (runningBatch(s)) return;
    const next = s.batches.find(b => b.status === 'queued');
    if (!next) return;
    const plan = queuedPlans.get(next.id);
    if (!plan) return;
    queuedPlans.delete(next.id);
    change(state => { const b = state.batches.find(x => x.id === next.id); if (b && b.status === 'queued') b.status = 'running'; }, 'batch-changed');
    dispatchBatch(next.id, plan);
  }
  function finishBatch(s, b) {
    if (b.chunks.some(c => !['applied', 'failed', 'cancelled', 'interrupted'].includes(c.status))) return;
    b.status = b.cancelRequested ? 'cancelled' : b.chunks.every(c => c.status === 'applied') ? 'completed' : b.chunks.every(c => c.status === 'interrupted') ? 'interrupted' : 'partial';
    delete b.removedTargets;
    delete b.removedSources;
    delete b.removedCues;
  }
  function applyOutcome(batchId, chunkId, task) {
    if (disposed || ctx.signal.aborted) return;
    try {
      change(s => {
        const b = s.batches.find(b => b.id === batchId), c = b?.chunks.find(c => c.id === chunkId);
        if (!c || c.status === 'applied' || ['failed', 'cancelled', 'interrupted'].includes(c.status)) return;
        if (b.cancelRequested) { c.status = 'cancelled'; finishBatch(s, b); return; }
        if (task.status !== 'succeeded') { c.status = task.status === 'cancelled' ? 'cancelled' : task.status === 'interrupted' ? 'interrupted' : 'failed'; c.error = `Worker did not return a result (${task.error?.code || task.status}). Check Background agents for details.`; finishBatch(s, b); return; }
        let added = 0;
        const duplicates = [];
        function addCards(p, cards, seen, target) {
          for (const card of cards) {
            const key = cardKey(card.question, card.answer);
            if (seen.has(key)) { duplicates.push(card.question); continue; }
            if (b.removedCues?.some(([id, hash]) => id === target && hash === key)) continue;
            seen.add(key);
            p.cues.push({ id: randomUUID(), question: card.question, answer: card.answer, latestRating: null });
            p.version++; added++;
          }
        }
        if (b.kind === 'file') {
          const source = s.fileSources?.[b.sourceId], destination = s.decks.find(d => d.id === source?.deckId);
          if (destination && !destination.trashedAt) {
            const facts = new Map(Object.values(s.propositions).filter(p => p.origin === 'file' && p.sourceId === source.id).map(p => [p.statement.trim(), p]));
            const seenByFact = new Map([...facts.entries()].map(([stmt, p]) => [stmt, new Set(p.cues.map(c => cardKey(c.question, c.answer)))]));
            const repeatedFacts = new Set();
            for (const row of task.result.facts) {
              const statement = row.statement.trim();
              let p = facts.get(statement);
              const target = fingerprint(statement);
              if ((p && trashedTarget(p)) || b.removedTargets?.includes(target)) continue;
              if (repeatedFacts.has(statement)) duplicates.push(row.statement);
              repeatedFacts.add(statement);
              const fresh = !p;
              p ??= { id: `file:${randomUUID()}`, origin: 'file', sourceId: source.id, name: row.name, statement: row.statement, cues: [], schedule: scheduler.createSchedule(), firstReviewedAt: null, learningCueId: null, version: 0 };
              let seen = seenByFact.get(statement);
              if (!seen) { seen = new Set(p.cues.map(c => cardKey(c.question, c.answer))); seenByFact.set(statement, seen); }
              addCards(p, row.cards, seen, target);
              if (fresh && p.cues.length) {
                facts.set(statement, p); s.propositions[p.id] = p; destination.propositionIds.push(p.id);
              }
            }
          }
        } else for (const row of task.result.propositions) {
          const source = task.input.sources.find(x => x.propositionId === row.propositionId);
          let p = s.propositions[row.propositionId];
          if ((p && trashedTarget(p)) || b.removedTargets?.includes(row.propositionId)) continue;
          const fresh = !p;
          let destination = null;
          if (fresh) {
            if (b.deckId) {
              destination = s.decks.find(d => d.id === b.deckId && !d.trashedAt) ?? null;
            } else if (source.sourceId) {
              destination = s.decks.find(d => d.sourceId === source.sourceId && !d.trashedAt) ?? null;
              if (!destination && (s.decks.some(d => d.sourceId === source.sourceId && d.trashedAt) || b.removedSources?.includes(source.sourceId))) continue;
            }
            p = { id: row.propositionId, origin: 'graph', name: source.node.name, statement: source.node.statement, snapshot: source.node, cues: [], schedule: scheduler.createSchedule(), firstReviewedAt: null, learningCueId: null, version: 0 };
          }
          addCards(p, row.cards, new Set(p.cues.map(c => cardKey(c.question, c.answer))), row.propositionId);
          if (fresh && p.cues.length) {
            if (!destination && !b.deckId && source.sourceId) {
              destination = { id: randomUUID(), name: source.label, sourceId: source.sourceId, newLimit: 20, propositionIds: [] };
              s.decks.push(destination);
            }
            s.propositions[p.id] = p;
            if (destination) destination.propositionIds.push(p.id);
          }
        }
        c.status = 'applied'; c.added = added;
        if (duplicates.length) c.duplicates = duplicates;
        finishBatch(s, b);
      }, 'batch-changed');
      applicationErrors.delete(chunkId);
      dispatchNextQueued();
    } catch (error) { applicationErrors.set(chunkId, `Result could not be saved: ${error.message}`); notify('batch-changed'); }
  }
  function watch(batchId, chunkId, taskId) {
    if (observers.has(taskId)) return;
    let last = '';
    const unsubscribe = ctx.workers.subscribe(taskId, task => {
      const current = `${task.status}:${task.turns}:${task.activity}`;
      if (current !== last) { last = current; notify('batch-changed'); }
    });
    observers.set(taskId, unsubscribe);
    ctx.workers.wait(taskId, ctx.signal).then(() => {
      if (disposed || ctx.signal.aborted) return;
      applyOutcome(batchId, chunkId, ctx.workers.get(taskId));
      observers.get(taskId)?.(); observers.delete(taskId);
    }).catch(error => { if (!disposed && !ctx.signal.aborted) { applicationErrors.set(chunkId, error.message); notify('batch-changed'); } });
  }
  function reconcile() {
    alive(); const tasks = ctx.workers.list();
    for (const b of store.get().batches) for (const c of b.chunks) {
      if (['applied', 'failed', 'cancelled', 'interrupted'].includes(c.status)) continue;
      const t = tasks.find(t => t.requestId === c.requestId);
      if (!t) {
        if (c.taskId && !b.cancelRequested) { applicationErrors.set(c.id, 'The worker record could not be read. No result has been assumed.'); continue; }
        change(s => { const batch = s.batches.find(x => x.id === b.id), chunk = batch.chunks.find(x => x.id === c.id); chunk.status = batch.cancelRequested ? 'cancelled' : 'interrupted'; finishBatch(s, batch); }, 'batch-changed'); continue;
      }
      if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(t.status)) applyOutcome(b.id, c.id, t);
      else {
        if (!c.taskId) change(s => { const chunk = s.batches.find(x => x.id === b.id).chunks.find(x => x.id === c.id); chunk.taskId = t.id; chunk.status = t.status; }, 'batch-changed');
        watch(b.id, c.id, t.id);
      }
    }
  }
  ctx.cleanup(ctx.workers.register({ id: 'generate-cues-v1', instructions, resultSchema, validateResult }));
  ctx.cleanup(ctx.workers.register({ id: 'generate-file-facts-v1', instructions: fileGeneration.instructions, resultSchema: fileGeneration.resultSchema, validateResult: fileGeneration.validateResult }));
  reconcile();

  async function resolveModel(settings) {
    const catalog = await ctx.inference.catalog(); alive();
    const pin = settings.modelOverride ? { model: settings.modelOverride } : catalog.slots?.cheap;
    if (!pin?.model) fail('Configure the cheap model slot or choose a Flashcards model override.');
    const entry = catalog.models.find(m => m.provider === pin.model.provider && m.id === pin.model.id);
    if (!entry) fail('The selected model is unavailable. Choose a configured model.');
    const thinkingLevel = settings.thinkingOverride ?? pin.thinkingLevel;
    if (thinkingLevel && !entry.supportedLevels.includes(thinkingLevel)) fail('The selected thinking level is not supported by this model.');
    return { spec: { ...pin.model, ...(thinkingLevel ? { thinkingLevel } : {}) }, entry };
  }
  function register(name, handler) { ctx.handle(name, (input = {}) => { alive(); if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid operation input.'); return handler(input); }); }
  register('get-state', view);
  register('get-catalog', () => ctx.inference.catalog());
  register('save-settings', patch => { change(s => { s.settings = validateSettings(patch, s.settings); }); return view(); });
  register('create-deck', ({ name = '' }) => { change(s => s.decks.push({ id: randomUUID(), name: name.trim(), newLimit: 20, propositionIds: [] })); return view(); });
  function createManualCard({ deckId, name = '', propositionId, question = '', answer = '' }, newTarget) {
    const created = change(s => {
      let p;
      if (newTarget) {
        const d = deck(s, deckId);
        p = { id: `manual:${randomUUID()}`, origin: 'manual', name: name.trim(), statement: '', cues: [], schedule: scheduler.createSchedule(), firstReviewedAt: null, learningCueId: null, version: 0 };
        s.propositions[p.id] = p; d.propositionIds.push(p.id);
      } else p = prop(s, propositionId);
      const cue = { id: randomUUID(), question, answer, latestRating: null };
      p.cues.push(cue); p.version++;
      return { propositionId: p.id, cueId: cue.id };
    });
    return { state: view(), ...created };
  }
  register('create-card', input => createManualCard(input, true));
  register('create-cue', input => createManualCard(input, false));
  register('save-deck', patch => {
    change(s => {
      const d = deck(s, patch.id);
      if (Object.hasOwn(patch, 'name')) d.name = patch.name.trim();
      if (Object.hasOwn(patch, 'newLimit')) { if (!Number.isSafeInteger(patch.newLimit) || patch.newLimit < 0) fail('Daily limit must be a nonnegative safe whole number.'); d.newLimit = patch.newLimit; }
      for (const source of Object.values(s.fileSources ?? {})) if (source.deckId === d.id) { source.deckName = d.name; source.newLimit = d.newLimit; }
    }); return view();
  });
  register('save-proposition', ({ id, name = '' }) => {
    change(s => {
      const p = prop(s, id);
      p.name = String(name ?? '').trim();
      p.version++;
    }); return view();
  });
  function contentSelection(input) {
    const ids = key => {
      const values = input[key] ?? [];
      if (!Array.isArray(values) || values.some(id => typeof id !== 'string' || !id.trim())) fail(`Invalid ${key} deletion selection.`);
      return new Set(values);
    };
    return { decks: ids('deckIds'), targets: ids('propositionIds'), cues: ids('cueIds') };
  }
  register('delete-content', input => {
    const selection = contentSelection(input), at = new Date().toISOString();
    const trash = (entry, withDeck) => {
      if (entry.trashedAt) return;
      entry.trashedAt = at;
      if (withDeck) entry.trashedWith = withDeck;
    };
    change(s => {
      const removed = activeDecks(s).filter(d => selection.decks.has(d.id));
      for (const d of removed) trash(d);
      const inherited = new Map();
      for (const d of removed) for (const id of d.propositionIds) if (!memberships(s, id).length && !inherited.has(id)) inherited.set(id, d.id);
      for (const p of Object.values(s.propositions)) {
        const withDeck = inherited.get(p.id);
        if (!p.cues.length && (withDeck || selection.targets.has(p.id))) trash(p, withDeck);
        for (const c of p.cues) {
          if (selection.targets.has(p.id) || selection.cues.has(c.id)) trash(c);
          else if (withDeck) trash(c, withDeck);
        }
      }
    });
    return view();
  });
  register('restore-content', input => {
    const selection = contentSelection(input);
    const restore = entry => { delete entry.trashedAt; delete entry.trashedWith; };
    change(s => {
      for (const d of s.decks) if (selection.decks.has(d.id)) restore(d);
      for (const p of Object.values(s.propositions)) {
        if (selection.targets.has(p.id) || selection.decks.has(p.trashedWith)) restore(p);
        for (const c of p.cues) if (selection.cues.has(c.id) || selection.decks.has(c.trashedWith)) restore(c);
      }
    });
    return view();
  });
  register('purge-content', input => {
    const selection = contentSelection(input);
    change(s => {
      const running = activeBatches(s);
      const removed = s.decks.filter(d => d.trashedAt && selection.decks.has(d.id));
      const removedIds = new Set(removed.map(d => d.id));
      s.decks = s.decks.filter(d => !removedIds.has(d.id));
      for (const b of running) if (b.kind !== 'file') for (const d of removed) if (d.sourceId) (b.removedSources ??= []).push(d.sourceId);
      for (const p of Object.values(s.propositions)) {
        const oldCount = p.cues.length;
        const affectedBatches = running.filter(b => b.kind === 'file' ? b.sourceId === p.sourceId : !isLocal(p));
        const target = p.origin === 'file' ? fingerprint(p.statement.trim()) : p.id;
        p.cues = p.cues.filter(c => {
          // Cards that entered the bin with a purged deck leave with it (like folder purge).
          if (c.trashedAt && (selection.cues.has(c.id) || removedIds.has(c.trashedWith))) {
            for (const b of affectedBatches) (b.removedCues ??= []).push([target, cardKey(c.question, c.answer)]);
            return false;
          }
          return true;
        });
        if (!p.cues.length && (oldCount || (p.trashedAt && (selection.targets.has(p.id) || removedIds.has(p.trashedWith))))) {
          for (const b of affectedBatches) (b.removedTargets ??= []).push(target);
          delete s.propositions[p.id];
          for (const d of s.decks) d.propositionIds = d.propositionIds.filter(id => id !== p.id);
        } else if (p.cues.length !== oldCount && p.learningCueId && !p.cues.some(c => c.id === p.learningCueId)) p.learningCueId = null;
      }
      for (const source of Object.values(s.fileSources ?? {})) if (removedIds.has(source.deckId)) {
        delete s.fileSources[source.id];
        (s.pendingSourceRemovals ??= []).push(source.id);
      }
    });
    finishSourceCleanup(); return view();
  });
  register('set-memberships', ({ propositionId, deckIds }) => {
    change(s => {
      if (!Array.isArray(deckIds) || deckIds.some(id => typeof id !== 'string')) fail('Use an array of deck IDs.');
      const selected = new Set(deckIds); for (const id of selected) deck(s, id);
      const p = prop(s, propositionId);
      for (const d of activeDecks(s)) { d.propositionIds = d.propositionIds.filter(id => id !== p.id || selected.has(d.id)); if (selected.has(d.id) && !d.propositionIds.includes(p.id)) d.propositionIds.push(p.id); }
      p.version++;
    }); return view();
  });
  register('save-cue', ({ propositionId, cueId, question = '', answer = '' }) => {
    change(s => { const p = prop(s, propositionId); const c = p.cues.find(c => c.id === cueId && activeCue(c)) ?? fail('Card not found.'); c.question = question; c.answer = answer; p.version++; }); return view();
  });
  register('reorder', ({ kind, id, deckId, propositionId, direction }) => {
    if (![-1, 1].includes(direction)) fail('Invalid order direction.');
    const live = kind === 'proposition' ? liveIds() : null;
    change(s => {
      const list = kind === 'deck' ? s.decks : kind === 'proposition' ? deck(s, deckId).propositionIds : kind === 'cue' ? prop(s, propositionId).cues : fail('Invalid order kind.');
      const positions = list.flatMap((x, i) => {
        if (kind === 'cue') return activeCue(x) ? [i] : [];
        if (kind === 'deck') return x.trashedAt ? [] : [i];
        const p = s.propositions[x];
        return p && !trashedTarget(p) && liveTarget(p, live) ? [i] : [];
      });
      const index = positions.findIndex(i => (typeof list[i] === 'string' ? list[i] : list[i].id) === id);
      if (index < 0) fail('Item not found.');
      const other = index + direction;
      if (other >= 0 && other < positions.length) { const a = positions[index], b = positions[other]; [list[a], list[b]] = [list[b], list[a]]; }
    }); return view();
  });
  register('preflight', async ({ propositionIds, deckId }) => {
    if (!Array.isArray(propositionIds) || propositionIds.some(id => typeof id !== 'string')) fail('Select proposition IDs.');
    if (deckId !== undefined) deck(store.get(), deckId);
    const resolved = await resolveModel(store.get().settings);
    const state = store.get(), chunks = pack(graphNow(), propositionIds, state);
    const plans = chunks.map(input => ({ input, prompt: promptFor(input), tokens: estimate(input) }));
    const notices = [...new Set(chunks.flatMap(chunk => chunk.notices ?? []))];
    const id = randomUUID();
    preflights.set(id, { kind: 'graph', ...(deckId ? { deckId } : {}), model: resolved.spec, plans, createdAt: Date.now() });
    return { id, chunkCount: plans.length, propositionCount: new Set(propositionIds).size, estimatedTokens: plans.reduce((n, p) => n + p.tokens, 0), modelLabel: resolved.entry.name, ...(notices.length ? { notices } : {}) };
  });
  function rememberFilePlan(file, resolved, state, source, ranges, retryOf) {
    const plans = fileGeneration.prepareFileChunks({ name: file.name, markdown: file.markdown, chunkBudget: state.settings.chunkBudget, ...(ranges ? { ranges } : {}) });
    const id = randomUUID(), sourceId = source?.id ?? randomUUID(), deckId = source?.deckId ?? randomUUID();
    preflights.set(id, { kind: 'file', file, sourceId, deckId, retryOf, model: resolved.spec, plans, createdAt: Date.now() });
    return { id, kind: 'file', name: file.name, chunkCount: plans.length, estimatedTokens: plans.reduce((n, p) => n + p.tokens, 0), modelLabel: resolved.entry.name };
  }
  register('preflight-file', async input => {
    const file = fileGeneration.validateFileInput(input), state = store.get();
    const resolved = await resolveModel(state.settings);
    return rememberFilePlan(file, resolved, store.get());
  });
  register('open-file-deck', ({ sourceId }) => {
    const source = fileSource(store.get(), sourceId);
    deck(store.get(), source.deckId);
    return { state: view(), deckId: source.deckId };
  });
  register('preflight-file-retry', async ({ batchId }) => {
    const state = store.get(), batch = state.batches.find(b => b.id === batchId);
    if (!batch || batch.kind !== 'file') fail('File generation batch not found.');
    let ranges = batch.chunks.filter(c => ['failed', 'cancelled', 'interrupted'].includes(c.status)).map(({ start, end }) => ({ start, end }));
    // Old batch IDs cannot replay portions already accepted by a later retry.
    for (const b of state.batches.filter(b => b.sourceId === batch.sourceId)) for (const c of b.chunks.filter(c => c.status === 'applied')) {
      ranges = ranges.flatMap(r => c.end <= r.start || c.start >= r.end ? [r] : [r.start < c.start ? { start: r.start, end: c.start } : null, c.end < r.end ? { start: c.end, end: r.end } : null].filter(Boolean));
    }
    if (!ranges.length) fail('No failed file chunks remain to retry.');
    const source = fileSource(state, batch.sourceId), file = fileGeneration.validateFileInput({ name: source.name, markdown: store.readSource(source.id) });
    if (file.fingerprint !== source.fingerprint) fail('The saved file source changed. Retry was not started.');
    const resolved = await resolveModel(state.settings);
    return rememberFilePlan(file, resolved, state, source, ranges, batch.id);
  });
  register('start-generation', async ({ preflightId, requestId }) => {
    requiredText(requestId, 'Request ID');
    const previous = store.get().batches.find(b => b.requestId === requestId);
    if (previous) { if (previous.preflightId !== preflightId) fail('This request ID was already used for different work.'); return view(); }
    const plan = preflights.get(preflightId) ?? fail('The generation plan expired. Run preflight again.');
    const resolved = await resolveModel(store.get().settings);
    const accepted = store.get().batches.find(b => b.requestId === requestId);
    if (accepted) { if (accepted.preflightId !== preflightId) fail('This request ID was already used for different work.'); return view(); }
    if (fingerprint(plan.model) !== fingerprint(resolved.spec)) fail('The model changed. Run preflight again.');
    if (plan.kind === 'file') {
      const checked = fileGeneration.validateFileInput(plan.file);
      if (checked.fingerprint !== plan.file.fingerprint) fail('The file changed. Run preflight again.');
      if (plan.retryOf) fileSource(store.get(), plan.sourceId);
    } else {
      const live = new Set(graphNow().propositions.map(n => n.id));
      if (plan.plans.some(p => p.input.targets.some(id => !live.has(id)))) fail('Selected knowledge changed. Run preflight again.');
    }
    const batchId = randomUUID();
    const newSource = plan.kind === 'file' && !Object.hasOwn(store.get().fileSources ?? {}, plan.sourceId);
    if (newSource) store.writeSource(plan.sourceId, plan.file.markdown);
    let queued = false;
    try {
      change(s => {
        queued = !!runningBatch(s);
        if (plan.kind === 'file') {
          s.fileSources ??= {};
          s.fileSources[plan.sourceId] ??= { id: plan.sourceId, name: plan.file.name, fingerprint: plan.file.fingerprint, deckId: plan.deckId, deckName: plan.file.name, newLimit: 20 };
          const source = fileSource(s, plan.sourceId);
          if (newSource) s.decks.push({ id: source.deckId, name: source.deckName, newLimit: source.newLimit, propositionIds: [] });
          else deck(s, source.deckId);
        }
        s.batches.push({ id: batchId, kind: plan.kind ?? 'graph', requestId, preflightId, status: queued ? 'queued' : 'running', cancelRequested: false, createdAt: Date.now(),
          ...(plan.kind === 'file' ? { sourceId: plan.sourceId, deckId: plan.deckId, name: plan.file.name } : plan.deckId ? { deckId: plan.deckId } : {}),
          chunks: plan.plans.map(p => ({ id: randomUUID(), requestId: randomUUID(), ...(plan.kind === 'file' ? { start: p.start, end: p.end } : { targetIds: p.input.targets }), status: 'pending', taskId: null, added: 0 })) });
      }, 'batch-changed');
    } catch (error) { if (newSource && !Object.hasOwn(store.get().fileSources ?? {}, plan.sourceId)) store.removeSource(plan.sourceId); throw error; }
    preflights.delete(preflightId);
    // Dispatch is backend-owned; navigation cannot stop accepted work.
    if (queued) queuedPlans.set(batchId, plan);
    else dispatchBatch(batchId, plan);
    return view();
  });
  register('cancel-generation', ({ batchId }) => {
    const b = store.get().batches.find(b => b.id === batchId) ?? fail('Batch not found.');
    queuedPlans.delete(b.id);
    change(s => { const current = s.batches.find(x => x.id === b.id); current.cancelRequested = true; current.status = 'cancelling'; for (const c of current.chunks) if (c.status === 'pending') c.status = 'cancelled'; finishBatch(s, current); }, 'batch-changed');
    for (const c of b.chunks) { const t = ctx.workers.list().find(t => t.requestId === c.requestId); if (t && !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(t.status)) ctx.workers.cancel(t.id); }
    reconcile(); dispatchNextQueued(); return view();
  });
  register('resume-results', () => { reconcile(); return view(); });

  function scopeIds(s, scope) {
    const decks = activeDecks(s);
    if (scope.deckIds !== undefined && (!Array.isArray(scope.deckIds) || scope.deckIds.some(id => !s.decks.some(d => d.id === id)))) fail('Selected deck no longer exists.');
    if (scope.propositionIds !== undefined && !Array.isArray(scope.propositionIds)) fail('Invalid review selection.');
    if (scope.cueIds !== undefined && (!Array.isArray(scope.cueIds) || scope.cueIds.some(id => typeof id !== 'string'))) fail('Invalid cue selection: use an array of cue IDs.');
    const ds = scope.deckIds ? decks.filter(d => scope.deckIds.includes(d.id)) : decks;
    const grouped = new Set(decks.flatMap(d => d.propositionIds));
    const ungrouped = new Set(scope.deckIds ? [] : Object.keys(s.propositions).filter(id => !grouped.has(id)));
    let ids = [...new Set([...ds.flatMap(d => d.propositionIds), ...ungrouped])];
    if (scope.propositionIds) ids = ids.filter(id => scope.propositionIds.includes(id));
    return { decks: ds, ids, ungrouped };
  }
  function reviewCues(p, scope) {
    if (p.trashedAt) return [];
    const active = p.cues.filter(reviewableCue);
    if (scope.cueIds === undefined) return active;
    return active.filter(c => scope.cueIds.includes(c.id));
  }
  function validTicket(id) {
    const t = tickets.get(id) ?? fail('This review expired. Load the next card.');
    const s = store.get(), p = prop(s, t.propositionId);
    if (p.trashedAt || !liveTarget(p, liveIds())) fail('The proposition is no longer available.');
    const c = p.cues.find(c => c.id === t.cueId && activeCue(c)) ?? fail('This card is no longer available.');
    return { t, p, c, s };
  }
  const previewIntervals = (p, s, now) => {
    const previews = scheduler.preview(p.schedule, now, s.settings);
    return Object.fromEntries([1, 2, 3, 4].map(r => [r, previews[r].state === 2 ? previews[r].scheduled_days * 86400000 : previews[r].due - now]));
  };
  register('next-review', scope => {
    const s = store.get(), live = liveIds(), now = Date.now();
    const selection = scopeIds(s, scope), used = counts(s, now);
    const candidates = selection.ids.map(id => s.propositions[id]).filter(p => p && liveTarget(p, live) && reviewCues(p, scope).length);
    const ready = candidates.filter(p => p.schedule.state !== 0 && scheduler.isDue(p.schedule, now, s.settings.dayStart));
    ready.sort((a, b) => ((a.schedule.state === 1 || a.schedule.state === 3) ? 0 : 1) - ((b.schedule.state === 1 || b.schedule.state === 3) ? 0 : 1) || a.schedule.due - b.schedule.due);
    let p = ready[0], admittingDeckId = null;
    if (!p) {
      for (const d of selection.decks) {
        if (used[d.id] >= d.newLimit) continue;
        p = candidates.find(p => p.schedule.state === 0 && d.propositionIds.includes(p.id));
        if (p) { admittingDeckId = d.id; break; }
      }
    }
    p ??= candidates.find(p => p.schedule.state === 0 && selection.ungrouped.has(p.id));
    if (!p) {
      const future = candidates.filter(p => [1, 3].includes(p.schedule.state) && p.schedule.due > now).map(p => p.schedule.due);
      return { ticket: null, ...(future.length ? { nextDue: Math.min(...future) } : {}), remaining: 0 };
    }
    // Count introductions in the same deterministic admission order without
    // consuming allowances, changing schedules, or making additional cue choices.
    let remaining = ready.length;
    const simulated = { ...used }, introduced = new Set();
    for (const d of selection.decks) for (const candidate of candidates) {
      if (simulated[d.id] >= d.newLimit) break;
      if (candidate.schedule.state !== 0 || introduced.has(candidate.id) || !d.propositionIds.includes(candidate.id)) continue;
      introduced.add(candidate.id); remaining++;
      for (const id of memberships(s, candidate.id)) simulated[id]++;
    }
    remaining += candidates.filter(p => p.schedule.state === 0 && selection.ungrouped.has(p.id)).length;
    const active = reviewCues(p, scope);
    const chosen = ([1, 3].includes(p.schedule.state) && active.find(c => c.id === p.learningCueId)) || scheduler.chooseCue(active);
    const id = randomUUID();
    tickets.set(id, { id, propositionId: p.id, cueId: chosen.id, scope: structuredClone(scope), admittingDeckId });
    return { ticket: { id, propositionId: p.id, cueId: chosen.id, question: chosen.question, propositionName: p.name }, remaining, intervals: previewIntervals(p, s, now) };
  });
  register('reveal-review', ({ ticketId }) => {
    const now = Date.now();
    const { p, c, s } = validTicket(ticketId);
    return { answer: c.answer, intervals: previewIntervals(p, s, now) };
  });
  register('rate-review', ({ ticketId, rating, requestId }) => {
    requiredText(requestId, 'Request ID');
    const previous = store.get().reviews.find(r => r.requestId === requestId);
    if (previous) { if (previous.ticketId !== ticketId || previous.rating !== rating) fail('This request ID was already used for different work.'); return { ok: true }; }
    if (![1, 2, 3, 4].includes(rating)) fail('Invalid rating.');
    const now = Date.now(), { t } = validTicket(ticketId);
    change(s => {
      const p = prop(s, t.propositionId), c = p.cues.find(c => c.id === t.cueId);
      const before = p.schedule, introduced = p.firstReviewedAt == null;
      p.schedule = scheduler.rate(before, rating, now, s.settings);
      p.learningCueId = [1, 3].includes(p.schedule.state) ? c.id : null;
      p.firstReviewedAt ??= now; c.latestRating = rating; c.lastReviewedAt = now; p.version++;
      s.reviews.push({ id: randomUUID(), requestId, ticketId, propositionId: p.id, cueId: c.id, rating, at: now, before, after: p.schedule, introduced, deckIds: introduced ? memberships(s, p.id) : [], settings: structuredClone(s.settings) });
    });
    tickets.delete(ticketId); return { ok: true };
  });
  const cleanup = () => { disposed = true; for (const stop of observers.values()) stop(); observers.clear(); preflights.clear(); queuedPlans.clear(); tickets.clear(); };
  ctx.cleanup(cleanup);
}
module.exports = { activate, pack, validateResult, estimate, instructions, resultSchema, validateSettings };
