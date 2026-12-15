'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function atomicWrite(file, content) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, content); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
function migrate(state) {
  let changed = false;
  for (const key of ['creationReceipts', 'deletionReceipts']) if (Object.hasOwn(state, key)) {
    delete state[key]; changed = true;
  }
  for (const p of Object.values(state.propositions)) {
    if (!Array.isArray(p?.cues)) continue;
    for (const cue of p.cues) if (cue.creation) {
      delete cue.creation; changed = true;
    }
    const active = p.cues.filter(c => !c.deleted);
    if (active.length !== p.cues.length) {
      changed = true;
      p.cues = active; p.version = (p.version ?? 0) + 1;
      if (p.learningCueId && !active.some(c => c.id === p.learningCueId)) p.learningCueId = null;
    }
  }
  return changed;
}
const defaults = () => ({ retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, fuzz: false, chunkBudget: 4000, modelOverride: null });
function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
function normalizeState(raw) {
  if (!isRecord(raw)) throw new Error('Unsupported or invalid Flashcards data. No data was changed.');
  if (raw.decks !== undefined && !Array.isArray(raw.decks)) throw new Error('Unsupported or invalid Flashcards data. No data was changed.');
  if (raw.propositions !== undefined && !isRecord(raw.propositions)) throw new Error('Unsupported or invalid Flashcards data. No data was changed.');
  if (raw.reviews !== undefined && !Array.isArray(raw.reviews)) throw new Error('Unsupported or invalid Flashcards data. No data was changed.');
  if (raw.batches !== undefined && !Array.isArray(raw.batches)) throw new Error('Unsupported or invalid Flashcards data. No data was changed.');
  if (raw.settings !== undefined && !isRecord(raw.settings)) throw new Error('Unsupported or invalid Flashcards data. No data was changed.');
  const knownVersion = raw.version === undefined || raw.version === 1;
  if (!knownVersion && raw.decks === undefined && raw.propositions === undefined) {
    throw new Error('Unsupported or invalid Flashcards data. No data was changed.');
  }
  const hasReadableContent = Array.isArray(raw.decks) || isRecord(raw.propositions);
  if (!knownVersion && !hasReadableContent) {
    throw new Error('Unsupported or invalid Flashcards data. No data was changed.');
  }
  return {
    knownVersion,
    state: {
      ...raw,
      version: raw.version ?? 1,
      revision: Number.isSafeInteger(raw.revision) ? raw.revision : 0,
      settings: { ...defaults(), ...(raw.settings ?? {}) },
      decks: raw.decks ?? [],
      propositions: raw.propositions ?? {},
      reviews: raw.reviews ?? [],
      batches: raw.batches ?? [],
    },
  };
}
function openStore(directory) {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'flashcards.json');
  let raw, existed = true;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Could not read Flashcards data: ${error.message}`);
    existed = false;
    raw = { version: 1, revision: 0, settings: defaults(), decks: [], propositions: {}, reviews: [], batches: [] };
  }
  let { knownVersion, state } = normalizeState(raw);
  if (existed && knownVersion) {
    const migrated = structuredClone(state);
    if (migrate(migrated)) {
      migrated.revision++;
      atomicWrite(file, JSON.stringify(migrated));
      state = migrated;
    }
  }
  const sourceFile = id => {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('Invalid file source ID.');
    return path.join(directory, 'sources', `${id}.md`);
  };
  return {
    get: () => state,
    writeSource(id, markdown) { const file = sourceFile(id); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); atomicWrite(file, markdown); },
    readSource(id) { return fs.readFileSync(sourceFile(id), 'utf8'); },
    removeSource(id) { try { fs.unlinkSync(sourceFile(id)); } catch (error) { if (error.code !== 'ENOENT') throw error; } },
    change(update) {
      const next = structuredClone(state);
      const result = update(next);
      next.revision++;
      atomicWrite(file, JSON.stringify(next));
      state = next;
      return result;
    },
  };
}
module.exports = { openStore, defaults };
