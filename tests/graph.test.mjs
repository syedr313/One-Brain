// Graph + exports from Markdown items: JSON nodes/edges, escaped valid
// SVG, Mermaid, JSON export — all per-user scoped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultStore } from '../packages/core/src/index.mjs';
import { createHandler } from '../apps/api/src/handler.mjs';
import { buildGraph, graphToSvg, graphToMermaid, escapeXml } from '../packages/core/src/graph.mjs';

const items = [
  { id: 'p1', kind: 'project', title: 'Alpha <Project> & "Co"', body: 'goal', projects: [], status: 'ready' },
  { id: 'n1', kind: 'note', title: '<script>alert(1)</script>', body: 'x', projects: ['alpha-project-co'], status: 'inbox' },
  { id: 'd1', kind: 'decision', title: 'Use Postgres', body: 'y', projects: ['alpha-project-co'], status: 'ready', supersedes: 'd0' },
  { id: 'd0', kind: 'decision', title: 'Use SQLite', body: 'z', projects: ['alpha-project-co'], status: 'ready', superseded_by: 'd1' },
];

test('buildGraph: project/item/decision nodes and edges', () => {
  const g = buildGraph(items);
  const kinds = Object.fromEntries(g.nodes.map(n => [n.id, n.kind]));
  assert.equal(kinds['project:alpha-project-co'], 'project');
  assert.equal(kinds.n1, 'note');
  assert.equal(kinds.d1, 'decision');
  assert.ok(g.edges.some(e => e.from === 'n1' && e.to === 'project:alpha-project-co' && e.relation === 'in_project'));
  assert.ok(g.edges.some(e => e.from === 'd1' && e.to === 'd0' && e.relation === 'supersedes'));
});

test('SVG: valid XML, escaped titles, no script injection', () => {
  const svg = graphToSvg(buildGraph(items));
  assert.ok(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(svg.includes('<svg'));
  assert.ok(!svg.includes('<script>'), 'raw script tag must be escaped');
  assert.ok(svg.includes('&lt;script&gt;'));
  assert.ok(svg.includes('&amp;'));
  // crude XML well-formedness: balanced svg/g/text tags, no unescaped < in text
  assert.equal((svg.match(/<text/g) || []).length, (svg.match(/<\/text>/g) || []).length);
  assert.equal(escapeXml(`<a href="x">&'</a>`), '&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;');
});

test('Mermaid: flowchart with sanitised ids and escaped labels', () => {
  const m = graphToMermaid(buildGraph(items));
  assert.ok(m.startsWith('flowchart LR'));
  assert.ok(!m.includes('<script>'));
  assert.match(m, /-->|---/);
});

test('endpoints per-user scoped: graph json/svg/mermaid/export.json', async () => {
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-graph-')));
  const handle = createHandler(store, { env: {} });
  const A = { 'x-one-brain-dev-user': 'alice' };
  const B = { 'x-one-brain-dev-user': 'bob' };
  const call = (method, url, headers, body) =>
    handle({ method, url, headers, bodyText: body === undefined ? '' : JSON.stringify(body) });
  await call('POST', '/v1/notes', A, { title: 'Alice graph note', body: 'a', project: 'alice-proj' });
  const gA = JSON.parse((await call('GET', '/v1/graph', A)).body);
  assert.ok(gA.graph.nodes.some(n => n.label === 'Alice graph note'));
  const gB = JSON.parse((await call('GET', '/v1/graph', B)).body);
  assert.equal(gB.graph.nodes.length, 0);
  const svg = await call('GET', '/v1/graph.svg', A);
  assert.equal(svg.status, 200);
  assert.match(svg.headers['content-type'], /image\/svg\+xml/);
  assert.ok(String(svg.body).includes('Alice graph note'));
  assert.ok(!String((await call('GET', '/v1/graph.svg', B)).body).includes('Alice'));
  const mermaid = await call('GET', '/v1/graph.mermaid', A);
  assert.ok(String(mermaid.body).startsWith('flowchart LR'));
  const exp = JSON.parse((await call('GET', '/v1/export.json', A)).body);
  assert.equal(exp.items.length, 1);
  assert.ok(exp.graph.nodes.length >= 2);
  const expB = JSON.parse((await call('GET', '/v1/export.json', B)).body);
  assert.equal(expB.items.length, 0);
});
