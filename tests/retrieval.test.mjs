import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultStore } from '../packages/core/src/index.mjs';

const pairs = JSON.parse(readFileSync(new URL('../fixtures/retrieval.json', import.meta.url), 'utf8'));

test('retrieval fixture: >=20 pairs, top-5 hit rate >=85%', () => {
  assert.ok(pairs.length >= 20, `fixture has ${pairs.length} pairs`);
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-retrieval-')));
  for (const p of pairs) {
    store.save({ kind: 'knowledge', status: 'ready', title: p.expectTitle, body: p.body, topics: p.topics });
  }
  let hits = 0;
  const misses = [];
  for (const p of pairs) {
    const top5 = store.search(p.query, { limit: 5 }).map((r) => r.item.title);
    if (top5.includes(p.expectTitle)) hits++;
    else misses.push(`${p.query} -> ${top5.join(' | ')}`);
  }
  const rate = hits / pairs.length;
  assert.ok(rate >= 0.85, `top-5 hit rate ${(rate * 100).toFixed(1)}% (${hits}/${pairs.length}); misses: ${misses.join('; ')}`);
});
