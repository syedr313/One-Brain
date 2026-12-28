// Graph + exports derived from the user's Markdown items (source of truth).
// Nodes: projects, items, decisions. Edges: in_project, supersedes.
// All labels are escaped for XML/SVG and Mermaid — titles are user data.
import { slugify } from './vault.mjs';

export function escapeXml(value) {
  // Strip XML 1.0-invalid chars (control chars, lone surrogates,
  // U+FFFE/U+FFFF) so user titles can never break the SVG document.
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ufffe\uffff]/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function buildGraph(items = []) {
  const nodes = new Map();
  const edges = [];
  const projectNode = (slug) => {
    const id = `project:${slug}`;
    if (!nodes.has(id)) nodes.set(id, { id, kind: 'project', label: slug, slug });
    return id;
  };
  for (const item of items) {
    if (item.kind === 'project') {
      const slug = slugify(item.title);
      const id = projectNode(slug);
      nodes.get(id).label = item.title;
      nodes.get(id).itemId = item.id;
    }
  }
  for (const item of items) {
    if (item.kind !== 'project')
      nodes.set(item.id, { id: item.id, kind: item.kind, label: item.title, status: item.status });
    for (const slug of item.projects || [])
      edges.push({ from: item.kind === 'project' ? projectNode(slugify(item.title)) : item.id, to: projectNode(slug), relation: 'in_project' });
    if (item.supersedes && items.some(i => i.id === item.supersedes))
      edges.push({ from: item.id, to: item.supersedes, relation: 'supersedes' });
  }
  // Dedupe edges, drop self-edges
  const seen = new Set();
  const cleanEdges = edges.filter(e => {
    if (e.from === e.to) return false;
    const k = `${e.from}|${e.to}|${e.relation}`;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
  return { nodes: [...nodes.values()], edges: cleanEdges };
}

const COLORS = { project: '#7c5cff', decision: '#ffb020', note: '#2ea8ff', knowledge: '#2ee6a8', 'link-card': '#ff7a59', 'session-note': '#9aa4b2' };

export function graphToSvg(graph, { width = 960, height = 640 } = {}) {
  const nodes = graph.nodes || [];
  const cx = width / 2, cy = height / 2;
  const radius = Math.max(80, Math.min(width, height) / 2 - 90);
  const pos = new Map();
  nodes.forEach((node, i) => {
    if (nodes.length === 1) pos.set(node.id, { x: cx, y: cy });
    else {
      const angle = (i / nodes.length) * Math.PI * 2 - Math.PI / 2;
      pos.set(node.id, { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) });
    }
  });
  const lines = (graph.edges || []).map(e => {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) return '';
    return `  <line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="#8a93a6" stroke-width="1.5" data-relation="${escapeXml(e.relation)}"/>`;
  }).filter(Boolean);
  const circles = nodes.map(node => {
    const p = pos.get(node.id);
    const label = escapeXml(String(node.label || node.id).slice(0, 48));
    return `  <g><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${node.kind === 'project' ? 16 : 11}" fill="${COLORS[node.kind] || '#9aa4b2'}"/><text x="${p.x.toFixed(1)}" y="${(p.y + 30).toFixed(1)}" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#222">${label}</text></g>`;
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="One Brain graph">`,
    `  <rect width="${width}" height="${height}" fill="#ffffff"/>`,
    ...lines, ...circles,
    '</svg>', '',
  ].join('\n');
}

export function graphToMermaid(graph) {
  // Unique ids: 'a-b' and 'a_b' must not collide after sanitising.
  const idMap = new Map(); const used = new Set();
  const safeId = (id) => {
    const key = String(id);
    if (idMap.has(key)) return idMap.get(key);
    let base = 'n_' + key.replace(/[^A-Za-z0-9]+/g, '_');
    let candidate = base, n = 2;
    while (used.has(candidate)) candidate = `${base}_${n++}`;
    used.add(candidate); idMap.set(key, candidate);
    return candidate;
  };
  const label = (v) => String(v ?? '').replace(/[<>"[\]{}()|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'item';
  const lines = ['flowchart LR'];
  for (const node of graph.nodes || [])
    lines.push(`  ${safeId(node.id)}["${label(node.label)}"]`);
  for (const e of graph.edges || [])
    lines.push(`  ${safeId(e.from)} -->|${label(e.relation)}| ${safeId(e.to)}`);
  return lines.join('\n') + '\n';
}
