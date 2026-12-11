/**
 * Persistent state.
 *
 * Everything lives in localStorage under one namespace: the essays the user
 * imported, every word that was looked up, and a few reading settings. The
 * user imports all essays themselves — nothing is preloaded.
 */

import { mergeSnapshots, normalizeSnapshot } from './merge.js';

const NS = 'essay-reader:v2';

const defaults = {
  /** id -> { id, title, text, words, source, addedAt } */
  essays: {},
  /** essayId -> [wordKey, ...] words clicked inside that essay */
  seen: {},
  /** key -> { key, raw, glosses, phonetics, examples, firstAt, lastAt, hits } */
  words: {},
  /** id -> deletion timestamp (ms) */
  deletedEssays: {},
  /** key -> deletion timestamp (ms) */
  deletedWords: {},
  /** last opened essay */
  current: null,
  settings: {
    theme: 'dark',
    themeVersion: 2,
    /** reader type size, px */
    fontSize: 20,
    /** measure line length for comfortable reading */
    measure: true,
  },
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// Declared first, then filled: assigning inside the initialiser of
// `let state = loadState()` would hit the temporal dead zone.
let state;

/**
 * Listeners notified after every successful write to localStorage.
 *
 * Sync uses this to notice local edits without every call site having to
 * remember to announce them — a new call site that forgets would otherwise
 * silently stop syncing.
 */
const changeListeners = new Set();

/** Subscribe to state writes. Returns an unsubscribe function. */
export function onStateChange(fn) {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

function notifyChanged() {
  for (const fn of changeListeners) {
    try { fn(); } catch { /* a broken listener must not break saving */ }
  }
}

/** Load from localStorage, merged over the defaults. */
export function loadState() {
  let stored = null;
  try {
    const raw = localStorage.getItem(NS);
    if (raw) stored = JSON.parse(raw);
  } catch (err) {
    console.warn('state: stored data unreadable, starting fresh', err);
  }
  const merged = clone(defaults);
  if (stored && typeof stored === 'object') {
    Object.assign(merged.essays, stored.essays || {});
    Object.assign(merged.seen, stored.seen || {});
    Object.assign(merged.words, stored.words || {});
    Object.assign(merged.deletedEssays, stored.deletedEssays || {});
    Object.assign(merged.deletedWords, stored.deletedWords || {});
    Object.assign(merged.settings, stored.settings || {});
    if (!stored.settings?.themeVersion) {
      if (merged.settings.theme === 'paper') merged.settings.theme = 'dark';
      merged.settings.themeVersion = 2;
    }
    if (stored.current) merged.current = stored.current;
  }
  state = merged;
  return merged;
}

export function saveState() {
  try {
    localStorage.setItem(NS, JSON.stringify(state));
  } catch (err) {
    console.warn('state: could not persist', err);
  }
  notifyChanged();
}

export function getState() {
  return state;
}

export function getSetting(name) {
  return state.settings[name];
}

export function setSetting(name, value) {
  state.settings[name] = value;
  saveState();
  return value;
}

/* ------------------------------------------------------------------ essays */

export function listEssays() {
  return Object.values(state.essays).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
}

export function getEssay(id) {
  return state.essays[id] || null;
}

/** Add or replace one imported essay. Returns the stored record. */
export function putEssay(essay) {
  const existing = state.essays[essay.id] || {};
  const now = Math.max(Date.now(), (state.deletedEssays[essay.id] || 0) + 1);
  const record = {
    ...existing,
    ...essay,
    addedAt: existing.addedAt || now,
    updatedAt: now,
  };
  state.essays[essay.id] = record;
  delete state.deletedEssays[essay.id];
  saveState();
  return record;
}

export function deleteEssay(id) {
  if (!state.essays[id]) return false;
  const prev = Number(state.essays[id]?.updatedAt || state.essays[id]?.addedAt) || 0;
  state.deletedEssays[id] = Math.max(Date.now(), prev + 1);
  delete state.essays[id];
  delete state.seen[id];
  if (state.current === id) state.current = null;
  saveState();
  return true;
}

export function setCurrent(id) {
  state.current = id;
  saveState();
}

export function getCurrent() {
  return state.current ? state.essays[state.current] || null : null;
}

/* ------------------------------------------------------------------- words */

export function getWord(key) {
  return state.words[key];
}

export function listWords() {
  return Object.values(state.words).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
}

/** Remember a looked-up word together with its Chinese meaning. */
export function recordWord({ key, raw, entry }) {
  if (!key) return;
  const prev = state.words[key];
  const now = Math.max(Date.now(), (state.deletedWords[key] || 0) + 1);
  state.words[key] = {
    key,
    raw: raw || prev?.raw || key,
    glosses: entry?.glosses?.length ? entry.glosses : prev?.glosses || [],
    phonetics: entry?.phonetics || prev?.phonetics || { us: '', uk: '' },
    examples: entry?.examples || prev?.examples || [],
    source: entry?.source || prev?.source || 'none',
    firstAt: prev?.firstAt || now,
    lastAt: now,
    hits: (prev?.hits || 0) + 1,
  };
  delete state.deletedWords[key];
  saveState();
}

export function forgetWord(key) {
  if (!state.words[key]) return false;
  const prev = Number(state.words[key]?.lastAt || state.words[key]?.firstAt) || 0;
  state.deletedWords[key] = Math.max(Date.now(), prev + 1);
  delete state.words[key];
  for (const essayId of Object.keys(state.seen)) {
    state.seen[essayId] = state.seen[essayId].filter((w) => w !== key);
  }
  saveState();
  return true;
}

export function clearWords() {
  const now = Date.now();
  for (const k of Object.keys(state.words)) {
    const prev = Number(state.words[k]?.lastAt || state.words[k]?.firstAt) || 0;
    state.deletedWords[k] = Math.max(now, prev + 1);
  }
  state.words = {};
  state.seen = {};
  saveState();
}

/** Mark a word as looked up inside one essay (drives the dotted underline). */
export function markSeen(essayId, key) {
  if (!essayId || !key) return;
  const list = state.seen[essayId] || [];
  if (!list.includes(key)) list.push(key);
  state.seen[essayId] = list;
  saveState();
}

export function seenKeysFor(essayId) {
  return new Set(state.seen[essayId] || []);
}

/* ------------------------------------------------------------------- stats */

/**
 * @returns {{essays:number, essayWords:number, lookedUp:number, totalClicks:number,
 *   byDay:Array<[string, number]>, newest:Array}}
 */
export function stats() {
  const words = Object.values(state.words);
  const byDayMap = new Map();
  let totalClicks = 0;
  for (const w of words) {
    totalClicks += w.hits || 1;
    const day = new Date(w.lastAt || w.firstAt || Date.now()).toISOString().slice(0, 10);
    byDayMap.set(day, (byDayMap.get(day) || 0) + 1);
  }
  const essayWords = Object.values(state.essays).reduce((sum, e) => sum + (e.words || 0), 0);
  return {
    essays: Object.keys(state.essays).length,
    essayWords,
    lookedUp: words.length,
    totalClicks,
    byDay: [...byDayMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    newest: [...words].sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0)).slice(0, 6),
  };
}

/* ------------------------------------------------------------------- sync  */

/**
 * The part of the state that is shared between devices.
 *
 * `settings` and `current` are deliberately excluded: theme and font size are
 * per-device preferences, and "which essay is open" means nothing on another
 * machine. Syncing them would make a phone and a laptop fight over zoom.
 */
export function getSyncSnapshot() {
  return {
    essays: clone(state.essays),
    seen: clone(state.seen),
    words: clone(state.words),
    deletedEssays: clone(state.deletedEssays || {}),
    deletedWords: clone(state.deletedWords || {}),
  };
}

/**
 * Replace the shared part of the state with a merged snapshot from the cloud.
 *
 * Only the shared sections are touched, so a sync can never overwrite
 * the font size or theme of the device it is running on. The open essay is
 * dropped if the cloud no longer has it, which happens when it was deleted on
 * another device.
 *
 * @param {{essays:object, seen:object, words:object, deletedEssays?:object, deletedWords?:object}} snapshot
 * @returns {boolean} whether anything actually changed.
 */
export function applySyncSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return false;

  const nextEssays = snapshot.essays && typeof snapshot.essays === 'object' ? snapshot.essays : {};
  const nextSeen = snapshot.seen && typeof snapshot.seen === 'object' ? snapshot.seen : {};
  const nextWords = snapshot.words && typeof snapshot.words === 'object' ? snapshot.words : {};
  const nextDelEssays = snapshot.deletedEssays && typeof snapshot.deletedEssays === 'object' ? snapshot.deletedEssays : {};
  const nextDelWords = snapshot.deletedWords && typeof snapshot.deletedWords === 'object' ? snapshot.deletedWords : {};

  const before = JSON.stringify([state.essays, state.seen, state.words, state.deletedEssays, state.deletedWords]);
  const after = JSON.stringify([nextEssays, nextSeen, nextWords, nextDelEssays, nextDelWords]);
  if (before === after) return false;

  state.essays = clone(nextEssays);
  state.seen = clone(nextSeen);
  state.words = clone(nextWords);
  state.deletedEssays = clone(nextDelEssays);
  state.deletedWords = clone(nextDelWords);
  if (state.current && !state.essays[state.current]) state.current = null;
  saveState();
  return true;
}

/** Clear local essays and words on this device without writing cloud tombstones. */
export function clearLocalDataOnly() {
  state.essays = {};
  state.seen = {};
  state.words = {};
  state.deletedEssays = {};
  state.deletedWords = {};
  state.current = null;
  saveState();
}

/* ----------------------------------------------------------------- backup  */

export function exportJson() {
  return JSON.stringify({ app: 'essay-reader', version: 2, exportedAt: new Date().toISOString(), data: state }, null, 2);
}

/** Restore a backup (merges with existing local data by default). Returns an error message or null on success. */
export function importJson(text, options = {}) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return `That file is not valid JSON: ${err.message}`;
  }
  const data = parsed?.data;
  if (!data || typeof data !== 'object' || !data.essays) {
    return 'That file does not look like an Essay Reader backup.';
  }
  if (options.replace) {
    const merged = clone(defaults);
    Object.assign(merged.essays, data.essays);
    Object.assign(merged.seen, data.seen || {});
    Object.assign(merged.words, data.words || {});
    Object.assign(merged.deletedEssays, data.deletedEssays || {});
    Object.assign(merged.deletedWords, data.deletedWords || {});
    Object.assign(merged.settings, data.settings || {});
    merged.current = data.current || null;
    state = merged;
    saveState();
    return null;
  }
  const mergedSnap = mergeSnapshots(getSyncSnapshot(), normalizeSnapshot(data));
  state.essays = mergedSnap.essays;
  state.seen = mergedSnap.seen;
  state.words = mergedSnap.words;
  state.deletedEssays = mergedSnap.deletedEssays;
  state.deletedWords = mergedSnap.deletedWords;
  if (state.current && !state.essays[state.current]) state.current = null;
  saveState();
  return null;
}

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
  const bin = atob(b64 + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function streamTransform(bytes, stream) {
  const writer = stream.writable.getWriter();
  writer.write(bytes);
  writer.close();
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

/** Export a compact cross-device sync code for offline/manual transfer. */
export async function exportSyncCode() {
  const rawBytes = new TextEncoder().encode(JSON.stringify({ v: 2, d: getSyncSnapshot() }));
  if (typeof CompressionStream === 'function') {
    const compressed = await streamTransform(rawBytes, new CompressionStream('deflate-raw'));
    return `ER2:${bytesToBase64Url(compressed)}`;
  }
  return `ER2J:${bytesToBase64Url(rawBytes)}`;
}

/** Merge a cross-device sync code (or raw backup JSON) into local state. */
export async function importSyncCode(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return { ok: false, error: 'empty' };

  if (trimmed.startsWith('{')) {
    const err = importJson(trimmed);
    if (err) return { ok: false, error: 'bad_sync_code' };
    return { ok: true, essays: Object.keys(state.essays).length, words: Object.keys(state.words).length };
  }

  try {
    let jsonText;
    if (trimmed.startsWith('ER2:')) {
      if (typeof DecompressionStream !== 'function') return { ok: false, error: 'bad_sync_code' };
      const bytes = base64UrlToBytes(trimmed.slice(4));
      const out = await streamTransform(bytes, new DecompressionStream('deflate-raw'));
      jsonText = new TextDecoder().decode(out);
    } else if (trimmed.startsWith('ER2J:')) {
      jsonText = new TextDecoder().decode(base64UrlToBytes(trimmed.slice(5)));
    } else {
      return { ok: false, error: 'bad_sync_code' };
    }
    const payload = JSON.parse(jsonText);
    const snap = normalizeSnapshot(payload?.d || payload?.data || payload);
    const mergedSnap = mergeSnapshots(getSyncSnapshot(), snap);
    state.essays = mergedSnap.essays;
    state.seen = mergedSnap.seen;
    state.words = mergedSnap.words;
    state.deletedEssays = mergedSnap.deletedEssays;
    state.deletedWords = mergedSnap.deletedWords;
    if (state.current && !state.essays[state.current]) state.current = null;
    saveState();
    return { ok: true, essays: Object.keys(state.essays).length, words: Object.keys(state.words).length };
  } catch {
    return { ok: false, error: 'bad_sync_code' };
  }
}

// Populate the store as soon as this module is imported. Called last so the
// function declarations above are all initialised.
loadState();
