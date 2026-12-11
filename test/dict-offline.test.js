/**
 * Unit tests for the offline dictionary engine. Run with: node --test test/
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'public', 'data');

function installDiskFetch({ coreDelayMs = 0 } = {}) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const clean = String(url).replace(/^\.\//, '');
    if (!clean.startsWith('data/')) {
      throw new Error(`unexpected fetch in unit test: ${url}`);
    }
    const rel = clean.slice('data/'.length);
    const full = path.join(DATA_DIR, rel);
    if (coreDelayMs > 0 && /^core-\d+\.json$/.test(rel)) {
      await new Promise((r) => setTimeout(r, coreDelayMs));
    }
    if (!fs.existsSync(full)) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    const text = fs.readFileSync(full, 'utf8');
    return {
      ok: true,
      status: 200,
      json: async () => JSON.parse(text),
    };
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

test('wave-1 cold start: core words are not hijacked by instant-tier stems', async () => {
  const restore = installDiskFetch({ coreDelayMs: 120 });
  try {
    const mod = await import(`../public/js/dict-offline.js?cold=${Date.now()}`);

    const [bother, beautifully] = await Promise.all([
      mod.lookupOffline('bother'),
      mod.lookupOffline('beautifully'),
    ]);

    assert.equal(bother?.entry?.word, 'bother');
    assert.equal(bother?.entry?.matchedFrom, null);
    assert.ok(
      bother?.entry?.glosses.some((g) => /烦扰|打扰|麻烦/.test(g.text)),
      'bother must not resolve to both',
    );

    assert.equal(beautifully?.entry?.word, 'beautifully');
    assert.equal(beautifully?.entry?.matchedFrom, null);
    assert.equal(beautifully?.entry?.glosses[0]?.pos, 'adv.');
  } finally {
    restore();
  }
});

test('shard entries are never hijacked by core stems', async () => {
  const restore = installDiskFetch();
  try {
    const mod = await import(`../public/js/dict-offline.js?steady=${Date.now()}`);
    await mod.awaitDictionary();

    const vit = await mod.lookupOffline('vitally');
    assert.equal(vit?.entry?.word, 'vitally');
    assert.equal(vit?.entry?.matchedFrom, null);
    assert.equal(vit?.entry?.phonetics?.us, "'vaitli");
    assert.equal(vit?.entry?.glosses[0]?.pos, 'adv.');

    for (const adv of ['crucially', 'markedly', 'strikingly', 'relentlessly']) {
      const hit = await mod.lookupOffline(adv);
      assert.equal(hit?.entry?.word, adv, `${adv} keeps its own word`);
      assert.equal(hit?.entry?.matchedFrom, null, `${adv} is an exact match`);
      assert.equal(hit?.entry?.glosses[0]?.pos, 'adv.', `${adv} keeps adv. POS`);
    }

    const dem = await mod.lookupOffline('demanding');
    assert.equal(dem?.entry?.word, 'demanding');
    assert.equal(dem?.entry?.matchedFrom, null);
    assert.equal(dem?.entry?.glosses[0]?.pos, 'a.');
  } finally {
    restore();
  }
});

test('unlisted derived -ly adverbs fall back cleanly with adv. POS and no stem IPA', async () => {
  const restore = installDiskFetch();
  try {
    const mod = await import(`../public/js/dict-offline.js?derived=${Date.now()}`);
    await mod.awaitDictionary();

    const pureAdjAdverbs = {
      sustainably: 'sustainable',
      detrimentally: 'detrimental',
      unprecedentedly: 'unprecedented',
    };

    for (const [word, base] of Object.entries(pureAdjAdverbs)) {
      const hit = await mod.lookupOffline(word);
      assert.ok(hit?.entry, `${word} should resolve via stem fallback`);
      assert.equal(hit.entry.word, word, `${word} keeps tapped word for TTS`);
      assert.equal(hit.entry.matchedFrom, base, `${word} notes base form ${base}`);
      assert.equal(hit.entry.phonetics.us, '', `${word} does not copy stem IPA`);
      assert.equal(hit.entry.glosses[0]?.pos, 'adv.', `${word} shows adv. instead of a.`);
    }

    for (const [word, base] of Object.entries({
      indispensably: 'indispensable',
      affordably: 'affordable',
    })) {
      const hit = await mod.lookupOffline(word);
      assert.ok(hit?.entry, `${word} should resolve via stem fallback`);
      assert.equal(hit.entry.word, word, `${word} keeps tapped word for TTS`);
      assert.equal(hit.entry.matchedFrom, base, `${word} notes base form ${base}`);
      assert.equal(hit.entry.phonetics.us, '', `${word} does not copy stem IPA`);
    }
  } finally {
    restore();
  }
});

test('pre-indexed irregular forms keep requested word and omit base IPA', async () => {
  const restore = installDiskFetch();
  try {
    const mod = await import(`../public/js/dict-offline.js?irreg=${Date.now()}`);
    await mod.awaitDictionary();

    const went = await mod.lookupOffline('went');
    assert.equal(went?.entry?.word, 'went');
    assert.equal(went?.entry?.matchedFrom, 'go');
    assert.equal(went?.entry?.phonetics?.us, '');

    const was = await mod.lookupOffline('was');
    assert.equal(was?.entry?.word, 'was');
    assert.equal(was?.entry?.matchedFrom, 'be');
    assert.equal(was?.entry?.phonetics?.us, '');
  } finally {
    restore();
  }
});
