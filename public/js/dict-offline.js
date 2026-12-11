/**
 * Offline dictionary engine.
 *
 * The dictionary is split so a phone downloads as little as possible, and split
 * again into parallel chunks because the slow part of a cold load is per-request
 * latency, not bandwidth: six chunks in parallel finish in about a tenth of the
 * time it takes to fetch one large file after another.
 *
 *   data/core-0.json … core-5.json   ~19k everyday words, fetched concurrently
 *   data/shards/<a-z>.json          uncommon words, fetched by first letter
 *
 * Chunks are installed as they arrive, so clicking a word works as soon as the
 * chunk holding it lands — the app does not wait for the whole set.
 */

const CORE_CHUNKS = 6;
const coreUrl = (i) => `./data/core-${i}.json`;
const instantUrl = './data/instant.json';
const shardUrl = (letter) => `./data/shards/${letter}.json`;

const core = new Map();
const shards = new Map(); // letter -> Map | Promise
let coreLoading = null;
let coreReady = false;
let ready = false;
let instantReady = false;

/** How long a miss waits for the remaining chunks before answering. */
const LOOKUP_GRACE_MS = 2500;

/** Entries found for words that were first asked about before their chunk landed. */
const cacheShadow = new Map();

/** True once lookups can start (the instant tier has arrived). */
export function isLoaded() {
  return ready;
}

/**
 * True once every core chunk has arrived, so a miss is a real miss.
 *
 * This distinction matters: on a slow connection the six chunks can take half a
 * minute to arrive, and reporting "no such word" during that window is a lie
 * about the dictionary rather than a fact about the word.
 */
export function isComplete() {
  return coreReady;
}

/**
 * Resolves when the whole dictionary is in memory (or has failed to load).
 *
 * Cards opened while chunks are still streaming use this to fill themselves in
 * later, instead of making the reader tap the same word again.
 */
export function awaitDictionary() {
  loadDictionary();
  return coreLoading || Promise.resolve();
}

/** Whether the small "instant" tier is loaded yet, for status display. */
export function isInstantReady() {
  return instantReady;
}

/** Words currently in memory (core chunks that arrived, plus loaded shards). */
export function dictSize() {
  let n = core.size;
  for (const value of shards.values()) {
    if (value instanceof Map) n += value.size;
  }
  return n;
}

/** How many of the core chunks have arrived, for progress reporting. */
let coreChunksLoaded = 0;
export function coreProgress() {
  return { loaded: coreChunksLoaded, total: CORE_CHUNKS };
}

async function fetchJson(url) {
  const res = await fetch(url, { cache: 'force-cache' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

/**
 * Resolves as soon as the first core chunk is usable. Lookups wait on this,
 * never on the whole set — the reader should not sit and watch a progress bar
 * while five more chunks stream in.
 */
let firstChunkReady = null;
let resolveFirstChunk = null;
firstChunkReady = new Promise((resolve) => {
  resolveFirstChunk = resolve;
});

/**
 * Load the dictionary in two waves.
 *
 * Wave 1 is `instant.json`: the 2,000 most frequent words, about 64 KB
 * compressed, which lands in roughly a second even on a poor connection. It
 * covers the words a reader is most likely to click first, so the very first
 * card opens almost immediately.
 *
 * Wave 2 is the six core chunks, about 550 KB compressed, streamed in parallel
 * behind it. A word that arrives with wave 2 is answered without the reader
 * noticing, because they are still reading the first paragraph.
 */
export function loadDictionary() {
  if (coreReady) return Promise.resolve();
  if (coreLoading) return coreLoading;

  const install = (json) => {
    for (const [word, def] of Object.entries(json)) {
      if (!core.has(word)) core.set(word, def);
    }
  };

  const loadChunk = (i) =>
    fetchJson(coreUrl(i))
      .then((json) => {
        install(json);
        coreChunksLoaded += 1;
      })
      .catch((err) => {
        console.warn(`core chunk ${i} unavailable:`, err.message);
        coreChunksLoaded += 1;
      });

  // Wave 1: the small tier. Its arrival is what releases the first lookup.
  const instant = fetchJson(instantUrl)
    .then((json) => {
      install(json);
      instantReady = true;
    })
    .catch((err) => {
      console.warn('instant tier unavailable, falling back to the core:', err.message);
    })
    .finally(() => {
      if (!ready) {
        ready = true;
        resolveFirstChunk();
      }
    });

  // Wave 2: everything else, started immediately so it overlaps with wave 1.
  const rest = Promise.all(Array.from({ length: CORE_CHUNKS }, (_, i) => loadChunk(i)));

  coreLoading = Promise.all([instant, rest]).then(() => {
    coreReady = true;
    ready = true;
    resolveFirstChunk();
  });

  return coreLoading;
}

/** Load one letter shard, sharing concurrent requests. */
function loadShard(letter) {
  const existing = shards.get(letter);
  if (existing instanceof Map) return Promise.resolve(existing);
  if (existing) return existing;

  const promise = fetchJson(shardUrl(letter))
    .then((json) => {
      const map = new Map(Object.entries(json));
      shards.set(letter, map);
      return map;
    })
    .catch((err) => {
      // A missing shard (404) is permanent; transient offline/network errors
      // should not poison the shard cache for the rest of the session.
      const empty = new Map();
      if (/HTTP 404/.test(err?.message)) shards.set(letter, empty);
      else shards.delete(letter);
      return empty;
    });

  shards.set(letter, promise);
  return promise;
}

/** Candidate spellings, simplest-last, for inflected forms the core may lack. */
export function stemCandidates(word) {
  const w = word.toLowerCase().replace(/[’]/g, "'");
  const out = [w];
  const push = (c) => {
    if (c.length >= 2 && !out.includes(c)) out.push(c);
  };
  if (w.endsWith("'s")) push(w.slice(0, -2));
  if (w.endsWith("s'")) push(w.slice(0, -2));
  if (w.endsWith('ies') && w.length > 4) push(`${w.slice(0, -3)}y`);
  if (w.endsWith('es') && w.length > 4) {
    push(w.slice(0, -2));
    push(w.slice(0, -1));
  }
  if (w.endsWith('s') && !/(ss|us|is)$/.test(w) && w.length > 3) push(w.slice(0, -1));
  if (w.endsWith('ing') && w.length > 5) {
    push(w.slice(0, -3));
    push(`${w.slice(0, -3)}e`);
    if (/([^aeiou])\1$/.test(w.slice(0, -3))) push(w.slice(0, -4));
  }
  if (w.endsWith('ed') && w.length > 4) {
    if (w.endsWith('ied')) push(`${w.slice(0, -3)}y`);
    push(w.slice(0, -2));
    push(w.slice(0, -1));
    if (/([^aeiou])\1ed$/.test(w)) push(w.slice(0, -3));
  }
  if (w.endsWith('er') && w.length > 5) {
    if (w.endsWith('ier')) push(`${w.slice(0, -3)}y`);
    push(w.slice(0, -2));
    push(w.slice(0, -1));
    if (/([^aeiou])\1er$/.test(w)) push(w.slice(0, -3));
  }
  if (w.endsWith('est') && w.length > 6) {
    if (w.endsWith('iest')) push(`${w.slice(0, -4)}y`);
    push(w.slice(0, -3));
    push(w.slice(0, -2));
    if (/([^aeiou])\1est$/.test(w)) push(w.slice(0, -4));
  }
  if (w.endsWith('ly') && w.length > 5) {
    if (w.endsWith('ily')) push(`${w.slice(0, -3)}y`);
    if (w.endsWith('bly')) push(`${w.slice(0, -1)}e`);
    if (w.endsWith('ally') && w.length > 6) {
      push(w.slice(0, -2));
      push(w.slice(0, -4));
    }
    push(w.slice(0, -2));
    push(`${w.slice(0, -2)}e`);
  }
  return out.slice(0, 8);
}

/** Split a stored definition string into part-of-speech / sense pairs. */
export function splitSenses(text) {
  return String(text)
    .split('；')
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const m = /^([a-z]{1,5}\.)\s*(.+)$/i.exec(chunk);
      if (m) return { pos: m[1].toLowerCase(), text: m[2].trim() };
      return { pos: '', text: chunk };
    })
    .filter((s) => s.text);
}

/** Build the UI entry from a stored definition. */
function toEntry(requestedWord, matchedWord, def) {
  const lemma = def.l || (matchedWord !== requestedWord ? matchedWord : null);
  const isStemMatch = Boolean(lemma && lemma !== requestedWord);
  let glosses = splitSenses(def.t);

  // When an unlisted -ly adverb falls back to a pure-adjective stem, display
  // adv. rather than a./adj. so the card matches the tapped word's role.
  if (
    matchedWord !== requestedWord &&
    requestedWord.endsWith('ly') &&
    glosses.some((g) => /^(a|adj)\.?$/i.test(g.pos)) &&
    glosses.every((g) => !g.pos || /^(a|adj)\.?$/i.test(g.pos))
  ) {
    glosses = glosses.map((g) => (g.pos ? { ...g, pos: 'adv.' } : g));
  }

  return {
    word: requestedWord,
    phonetics: isStemMatch ? { us: '', uk: '' } : { us: def.p || '', uk: def.p || '' },
    glosses,
    phrases: [],
    examples: [],
    exam: def.x || [],
    rank: def.f || 0,
    matchedFrom: isStemMatch ? lemma : null,
    source: 'offline',
  };
}

/**
 * Resolve against both core and the letter shard, always checking exact
 * spelling across all tiers before falling back to any stem candidate.
 */
function resolveFromLoaded(key, shard) {
  const exact = core.get(key) || shard.get(key);
  if (exact) return { entry: toEntry(key, key, exact) };

  for (const candidate of stemCandidates(key).slice(1)) {
    const def = core.get(candidate) || shard.get(candidate);
    if (def) return { entry: toEntry(key, candidate, def) };
  }
  return null;
}

/**
 * Look up one word offline.
 *
 * Exact matches are checked across all tiers (core and letter shard) before
 * any stem fallback runs, so a common base word in `core` (e.g. "vital") can
 * never hijack an exact inflected/derived entry in a shard (e.g. "vitally").
 *
 * @param {string} raw
 * @returns {Promise<{entry: object|null, pending?: boolean}|null>}
 */
export async function lookupOffline(raw) {
  const key = String(raw || '').replace(/[’']/g, "'").trim().toLowerCase();
  if (!key) return null;

  // Begin loading, then wait only for the FIRST chunk (instant tier).
  loadDictionary();
  await firstChunkReady;

  // 1. Exact match already in memory.
  const exactFast = core.get(key);
  if (exactFast) return { entry: toEntry(key, key, exactFast) };

  // 2. Fetch the letter shard right away so exact shard entries can answer
  //    without waiting for every core chunk to finish.
  const letter = /^[a-z]/.test(key) ? key[0] : '_';
  const shardPromise = loadShard(letter);

  // 3. While core chunks are still streaming, race exact hits and full
  //    resolution within the grace window — never fall back to a stem in
  //    `instant` / partial `core` until all core chunks and the shard settle.
  if (!coreReady) {
    const allLoaded = Promise.all([loadDictionary(), shardPromise]);
    const outcome = await new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => finish({ timedOut: true }), LOOKUP_GRACE_MS);

      shardPromise.then((s) => {
        const hit = s.get(key);
        if (hit) finish({ result: { entry: toEntry(key, key, hit) } });
      }).catch(() => {});

      loadDictionary().then(() => {
        const hit = core.get(key);
        if (hit) finish({ result: { entry: toEntry(key, key, hit) } });
      }).catch(() => {});

      allLoaded.then(([, s]) => {
        finish({ result: resolveFromLoaded(key, s) });
      }).catch(() => finish({ result: null }));
    });

    if (!outcome.timedOut) return outcome.result;

    const justLanded = core.get(key);
    if (justLanded) return { entry: toEntry(key, key, justLanded) };

    allLoaded.then(([, s]) => {
      const late = resolveFromLoaded(key, s);
      if (late) cacheShadow.set(key, late.entry);
    }).catch(() => {});
    return { entry: null, pending: true };
  }

  // 4. Steady state: core is complete, wait for the shard and resolve exact
  //    matches before stem fallbacks.
  const shard = await shardPromise;
  const resolved = resolveFromLoaded(key, shard);
  if (resolved) return resolved;

  // A previous miss may have been resolved by a chunk that has since arrived.
  const shadow = cacheShadow.get(key);
  if (shadow) return { entry: shadow };

  return null;
}

/**
 * Preload what one essay needs, so a click while reading never waits.
 *
 * The essay's own words are the best predictor of what will be clicked, so
 * their letter shards are fetched in the background as soon as the page opens.
 * Because a shard covers a whole letter, a handful of requests usually covers
 * every unfamiliar word in a long article.
 *
 * @param {string} text essay body
 */
/**
 * Preload what one essay needs.
 *
 * Deliberately does nothing but keep loading the core. An aggressive version
 * fetched every letter shard the essay might need, and measurements showed it
 * made a real click *slower*: those downloads competed with the dictionary
 * chunks and with the word the reader was actually waiting on. The lazy path —
 * fetch the shard when a word from that letter is clicked — wins.
 *
 * @param {string} _text essay body (unused)
 */
export function prefetchShards(_text) {
  loadDictionary().catch(() => null);
  return Promise.resolve(null);
}
