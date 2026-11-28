const SCHEMA = 'openwiz.room.v1';

const PUBLIC_METRICS = [
  ['prs_merged_total', 'Pull requests merged (total)'],
  ['prs_merged_7d', 'Pull requests merged (7 days)'],
  ['drivers_verified', 'Drivers verified'],
  ['agents_running', 'Agents running'],
];

const PIPELINE_LANES = [
  ['build', 'Build'],
  ['review', 'Review'],
  ['merge', 'Merge'],
];

let renderSeq = 0;

function el(doc, tag, text, attrs) {
  const node = doc.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
  }
  return node;
}

function section(doc, prefix, slug, title, level = 'h3') {
  const id = `${prefix}-${slug}`;
  const sec = el(doc, 'section', null, { 'aria-labelledby': id, 'data-room-section': slug });
  sec.append(el(doc, level, title, { id }));
  return sec;
}

function unavailableMap(scene) {
  const map = new Map();
  if (Array.isArray(scene?.unavailable)) {
    for (const entry of scene.unavailable) {
      if (entry && typeof entry.source === 'string' && typeof entry.reason === 'string') {
        map.set(entry.source, entry.reason);
      }
    }
  }
  return map;
}

function unavailableNote(doc, reasons, source) {
  const reason = reasons.get(source) || `The ${source} source is unavailable.`;
  return el(doc, 'p', `Unavailable: ${reason}`, { role: 'status' });
}

function listFrom(doc, items, formatItem, emptyText) {
  if (items.length === 0) return el(doc, 'p', emptyText);
  const ul = el(doc, 'ul');
  for (const item of items) ul.append(el(doc, 'li', formatItem(item)));
  return ul;
}

function appendListSection(doc, root, prefix, reasons, { slug, title, source, items, format, empty }) {
  const sec = section(doc, prefix, slug, title);
  sec.append(Array.isArray(items) ? listFrom(doc, items, format, empty) : unavailableNote(doc, reasons, source));
  root.append(sec);
}

function formatSafeCount(value) {
  return Number.isInteger(value) && value >= 0 ? String(value) : 'Unavailable';
}

function readAtText(scene) {
  return typeof scene?.read_at === 'string' && scene.read_at.trim()
    ? `Read at ${scene.read_at}`
    : 'Read time unavailable';
}

function renderPublic(doc, root, prefix, scene) {
  root.append(el(doc, 'p', `Public view. ${readAtText(scene)}.`, { role: 'status' }));
  const summary = section(doc, prefix, 'public-summary', 'Public summary');
  const dl = el(doc, 'dl');
  for (const [field, label] of PUBLIC_METRICS) {
    dl.append(el(doc, 'dt', label));
    dl.append(el(doc, 'dd', formatSafeCount(scene[field]), { 'data-public-metric': field }));
  }
  summary.append(dl);
  root.append(summary);
}

function formatFigure(f) {
  const parts = [`${f.name || 'agent'} (${f.role || 'agent'}, ${f.state || 'unknown'})`];
  if (f.text) parts.push(f.text);
  if (f.status_note) parts.push(`Note: ${f.status_note}`);
  return parts.join(' — ');
}

function formatMeter(m) {
  const pct = typeof m.used_percent === 'number' && Number.isFinite(m.used_percent) ? `${m.used_percent}%` : 'unavailable';
  const parts = [`${m.lane || 'lane'} (${m.window || 'window'}): ${pct}`];
  if (m.text) parts.push(m.text);
  return parts.join(' — ');
}

function renderOwner(doc, root, prefix, scene) {
  const reasons = unavailableMap(scene);
  root.append(el(doc, 'p', `Owner view. ${readAtText(scene)}.`, { role: 'status' }));

  appendListSection(doc, root, prefix, reasons, {
    slug: 'stations',
    title: 'Stations',
    source: 'states',
    items: scene.stations,
    format: (s) => `${s.label || s.family || 'Station'} (${s.family || 'unknown'}): ${s.text || ''}`.trim(),
    empty: '0 stations.',
  });

  appendListSection(doc, root, prefix, reasons, {
    slug: 'figures',
    title: 'Figures',
    source: 'states',
    items: scene.figures,
    format: formatFigure,
    empty: '0 figures.',
  });

  const pipelineSec = section(doc, prefix, 'pipeline', 'Pipeline');
  if (scene.pipeline && typeof scene.pipeline === 'object') {
    for (const [key, label] of PIPELINE_LANES) {
      const items = Array.isArray(scene.pipeline[key]) ? scene.pipeline[key] : null;
      const laneSec = section(doc, prefix, `pipeline-${key}`, items ? `${label} (${items.length})` : label, 'h4');
      laneSec.append(
        items
          ? listFrom(doc, items, (pr) => `${pr.repository || ''}#${pr.number ?? '?'}: ${pr.text || ''}`.trim(), '0 pull requests.')
          : unavailableNote(doc, reasons, 'states'),
      );
      pipelineSec.append(laneSec);
    }
  } else {
    pipelineSec.append(unavailableNote(doc, reasons, 'states'));
  }
  root.append(pipelineSec);

  appendListSection(doc, root, prefix, reasons, {
    slug: 'meters',
    title: 'Meters',
    source: 'usage',
    items: scene.meters,
    format: formatMeter,
    empty: '0 meters.',
  });

  appendListSection(doc, root, prefix, reasons, {
    slug: 'requests',
    title: 'Requests',
    source: 'requests',
    items: scene.requests,
    format: (r) => `${r.repository || ''}#${r.number ?? '?'} (${r.stage || 'unknown'}): ${r.text || ''}`.trim(),
    empty: '0 requests.',
  });

  appendListSection(doc, root, prefix, reasons, {
    slug: 'beacons',
    title: 'Needs-you beacons',
    source: 'feed',
    items: scene.beacons,
    format: (b) => `${b.kind || 'beacon'}: ${b.text || ''}`.trim(),
    empty: '0 Needs-you beacons.',
  });
}

export function renderRoom2d(container, scene) {
  if (!container || !container.ownerDocument || typeof container.replaceChildren !== 'function') {
    throw new TypeError('renderRoom2d requires a DOM container element');
  }
  const doc = container.ownerDocument;
  const prefix = `room-2d-${++renderSeq}`;
  const valid = scene && typeof scene === 'object' && scene.schema === SCHEMA && (scene.mode === 'owner' || scene.mode === 'public');

  if (!valid) {
    const root = section(doc, prefix, 'root', 'Factory room (2D)', 'h2');
    root.setAttribute('data-room-2d', 'invalid');
    root.append(el(doc, 'p', 'Room scene unavailable: invalid or missing openwiz.room.v1 scene.', { role: 'status' }));
    container.replaceChildren(root);
    return root;
  }

  const root = section(doc, prefix, 'root', scene.mode === 'public' ? 'Public factory room (2D)' : 'Factory room (2D)', 'h2');
  root.setAttribute('data-room-2d', scene.mode);
  if (scene.mode === 'public') renderPublic(doc, root, prefix, scene);
  else renderOwner(doc, root, prefix, scene);
  container.replaceChildren(root);
  return root;
}
