#!/usr/bin/env node
// Assemble a native, editable .drawio file from a compact JSON spec, applying
// the style tokens derived in references/style-guide.md and embedding custom
// icons from the bundled libraries so the result is portable.
//
//   node build-diagram.mjs spec.json --out diagram.drawio
//   node build-diagram.mjs spec.json --out diagram.drawio --defaults   house style only
//   node build-diagram.mjs --print-style                              what a build would use
//
// A person's own conventions, chosen with apply-style.mjs, are merged in from
// <ARKITECT_HOME>/drawio/style-overrides.json on every CLI build (#89).
// Anything that rebuilds a committed example passes --defaults, so the example
// builds the same on every machine.
//
// An existing target is never overwritten silently: a timestamped sibling
// backup is written first (see backupExisting), and once the new file is
// written the oldest and the newest five backups of it are kept (see
// pruneBackups; --keep-backups N, 0 keeps all).
//
// Placement is on a column/row grid using the observed pitch, which keeps
// generated output collision-free and readable. See the style guide's note on
// grid snapping - the reference diagrams are placed free-hand, so this is a
// deliberate normalisation, not an observed convention.

import { writeFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { backupExisting, pruneBackups, outProblem, replacesForeign, foreignNote, droppedNote, changedNote, unignoredBackupNote, DEFAULT_KEEP_BACKUPS } from './lib/backups.mjs';
export { backupExisting, pruneBackups, DEFAULT_KEEP_BACKUPS } from './lib/backups.mjs';
import { resolve, unattended, drawnMark, catalogId, recommendedSize, styleSafeDataUri, loadCatalog, onDemandNext, lifecycleOf, EXCALIDRAW_ITEM } from './find-icon.mjs';
import { getLogo, logoStyle, logoBox, DEFAULT_LOGO_SIZE } from './fetch-logo.mjs';
import { parseCliOrExit, exitUsage, parseMxfile, extractCells, parseStyle, parseDataUri, unescapeXml, SPEC_ATTR, carriedSpec, diagramInImage } from './lib/drawio-core.mjs';
import { staleImageNotes } from './lib/embedded-images.mjs';
export { SPEC_ATTR };
import { readJson } from './lib/read-json.mjs';
import {
  numberProblems, defaulted, gridProblems, nonFiniteBoxes,
  FINITE, POSITIVE, NON_NEGATIVE, SPAN,
} from './lib/spec-numbers.mjs';
import { textProblems } from './lib/spec-text.mjs';
import { engineStore } from './lib/store.mjs';
import { looksLikeBoundary } from './lib/fake-boundaries.mjs';
import { strayMembers, strayNote } from './lib/stray-members.mjs';
import { autoPlace } from './lib/auto-place.mjs';
import { namedProducts } from './lib/named-products.mjs';
import { numberedEntries, ENTRY_RULE } from './lib/numbered-entries.mjs';
import { iconKind, unusedIcon } from './lib/icon-kind.mjs';
import { resolveStyle, loadStyleOrWarn, styleSummary, printedStyle } from './lib/style-tokens.mjs';
import { planEdges, readEnd, SIDES } from './lib/edge-plan.mjs';
import { captionBox } from './lib/routes.mjs';
import { todoOf, verdict } from './lib/todo.mjs';
import { validateFile, RESTATED } from './validate-drawio.mjs';
import { foldEdits, readEdits, carriedBy } from './lib/fold-edits.mjs';

// ---------------------------------------------------------------- tokens

// The house style's tokens (`T`) and connector kinds (`EDGE_KINDS`) live in
// lib/style-tokens.mjs, beside the per-install override layer that can restyle
// them (#89).
export { T, EDGE_KINDS, resolveStyle, loadStyle, validateOverrides } from './lib/style-tokens.mjs';

// Icon captions render below the cell; boundaries must leave room for them.
const CAPTION_ROOM = 34;
// A child boundary sits at least this far inside its parent's sides and
// bottom, and NEST_HEAD below its top, clear of the parent's name: an AWS
// group draws a 25px icon in that corner with its label beside it. The
// starter template's pipeline sat 18px down and its top line ran under the
// "AWS Cloud" label (#295).
const NEST_GAP = 10;
const NEST_HEAD = 30;
// Height of one caption line at the body font size, for captions that wrap onto
// several lines (#45).
const CAPTION_LINE = 15;
// Clear space between the title block and the highest thing on the page (#239).
const TITLE_GAP = 12;

// Node kinds the builder draws. Any other kind still draws, as a box, and is
// named in the build report so a typo cannot silently change the diagram (#48).
const NODE_KINDS = ['box', 'icon', 'aws4', 'logo', 'note', 'text'];
const BOUNDARY_KINDS = ['scope', 'aws-cloud', 'aws-group', 'lane'];
// Draw.io Desktop's AWS4 sidebar group icons. Keeping the finite list here
// makes a typo visible instead of drawing an empty corner (#476).
const AWS_GROUP_ICONS = [
  'group_account', 'group_actions', 'group_auto_scaling_group', 'group_availability_zone',
  'group_aws_cloud', 'group_aws_cloud_alt', 'group_aws_step_functions_workflow', 'group_config',
  'group_corporate_data_center', 'group_director', 'group_ec2_instance_contents', 'group_elastic_beanstalk',
  'group_elastic_load_balancing', 'group_iot_greengrass', 'group_iot_greengrass_deployment', 'group_map',
  'group_on_premise', 'group_region', 'group_security_group', 'group_service', 'group_spot_fleet',
  'group_subnet', 'group_switch', 'group_vpc', 'group_vpc2',
].map((name) => `mxgraph.aws4.${name}`);

// Every key each part of a spec may carry. An unknown key is not a broken
// spec - one written against a field this builder does not have yet still has
// to build - so it is reported rather than refused. What it must never be is
// silent: an agent that writes a field and is told nothing believes it took
// effect, and the diagram it describes is not the diagram it got (#205).
const BOUNDARY_FIELDS = ['id', 'label', 'kind', 'parent', 'col', 'row', 'cols', 'rows',
  'color', 'dashed', 'grIcon', 'padLeft', 'padRight', 'padTop', 'padBottom', 'labelAlign'];
// Where a boundary's name sits along its top. The default is the kind's own (#250).
const LABEL_ALIGNS = ['left', 'center', 'right'];
const NODE_FIELDS = ['id', 'label', 'kind', 'parent', 'col', 'row', 'width', 'height',
  'icon', 'pack', 'logo', 'size', 'resIcon', 'color', 'fontSize', 'bold', 'align'];
const EDGE_FIELDS = ['id', 'kind', 'from', 'to', 'label', 'labelPos', 'exit', 'entry'];
// What a page of a multi-page spec may carry (#184).
const PAGE_FIELDS = ['name', 'id', 'title', 'subtitle', 'titleColor', 'boundaries', 'nodes', 'edges', 'legend', 'legendX', 'legendY'];
// What the spec itself may carry. A misspelled `edges` dropped every connector
// in silence (#221). A key starting with `_` is a comment: the committed
// templates use `_comment`, and agents copy them.
const SPEC_FIELDS = ['pages', 'layout', 'context', 'page', 'pageId', 'title', 'subtitle', 'titleColor',
  'boundaries', 'nodes', 'edges', 'legend', 'legendX', 'legendY'];
// What the spec's shared `layout` and `context` may carry (#393).
const LAYOUT_FIELDS = ['originX', 'originY', 'colPitch', 'rowPitch'];
const CONTEXT_FIELDS = ['packs'];
const SPEC_HINTS = {
  edge: 'not a field: connectors go in `edges`',
  node: 'not a field: nodes go in `nodes`',
  boundary: 'not a field: boundaries go in `boundaries`',
};

// A raw style string is what an agent reaches for when it wants something the
// house style will not give it, and it is the one field worth answering rather
// than only naming.
const FIELD_HINTS = {
  style: 'not a field: the look comes from `kind`, and from color, fontSize, bold or align',
  fill: 'not a field: pick the `kind` that means it, or set `color`',
  note: 'not a field: a note is a node with kind "note"',
};

const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

const unknownKeys = (item, field, valid) => Object.keys(item).filter((key) => !valid.includes(key))
  .map((key) => ({
    field: `${field}.${key}`, value: item[key], valid,
    ...(FIELD_HINTS[key] ? { hint: FIELD_HINTS[key] } : {}),
  }));

export function unknownFields(spec) {
  if (!isObject(spec)) return [];
  const pages = Array.isArray(spec.pages) ? spec.pages.map((page, n) => [page, `pages[${n}]`]) : [[spec, '']];
  const out = Object.keys(spec).filter((key) => !key.startsWith('_') && !SPEC_FIELDS.includes(key))
    .map((key) => ({
      field: key, value: spec[key], valid: SPEC_FIELDS,
      ...(SPEC_HINTS[key] ? { hint: SPEC_HINTS[key] } : {}),
    }));
  // `layout.colPich` moved nothing and was named nowhere (#393).
  for (const [part, valid] of [['layout', LAYOUT_FIELDS], ['context', CONTEXT_FIELDS]]) {
    if (isObject(spec[part])) out.push(...unknownKeys(spec[part], part, valid).filter(({ field }) => !field.startsWith(`${part}._`)));
  }
  for (const [page, at] of pages) {
    if (!isObject(page)) continue;
    if (at) out.push(...unknownKeys(page, at, PAGE_FIELDS));
    for (const [part, valid] of [['boundaries', BOUNDARY_FIELDS], ['nodes', NODE_FIELDS], ['edges', EDGE_FIELDS]]) {
      const list = Array.isArray(page[part]) ? page[part] : [];
      for (const [i, item] of list.entries()) {
        if (isObject(item)) out.push(...unknownKeys(item, `${at ? `${at}.` : ''}${part}[${i}]`, valid));
      }
    }
  }
  return out;
}

export const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Every label is html=1, where a newline is whitespace, and XML turns one in an
// attribute into a space anyway: a two-line caption drew on one line (#238).
// `<br>` is what Draw.io itself stores; one already written stays as it is.
const BREAK = /\r?\n|<br\s*\/?>/gi;
// html=1 also parses the text as HTML once XML is done with it, so the text
// between breaks is escaped twice: "List<String>" drew as "List" (#350).
const htmlText = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const labelValue = (s) => esc(String(s ?? '').split(BREAK).map(htmlText).join('<br>'));
const linesOf = (s) => String(s ?? '').split(BREAK);

// Room a heading needs on one line, generous enough that Draw.io never wraps it.
const textWidth = (s, size, bold) => Math.ceil(Math.max(...linesOf(s).map((l) => l.length)) * size * (bold ? 0.62 : 0.56)) + 16;

// Every style string the builder writes, from one resolved set of tokens and
// kinds. Literals that used to be baked in here - corner rounding, the note
// colours, the scope stroke, the edge-label size - go through named tokens now
// (#89); with the shipped tokens each string is exactly what it always was.
const stylesFor = (T, EDGE_KINDS) => ({
  icon: (uri) => `shape=image;html=1;verticalLabelPosition=bottom;verticalAlign=top;`
    + `labelBackgroundColor=none;imageAspect=0;aspect=fixed;fontSize=${T.fontBody};fontColor=${T.text};image=${uri};`,
  aws4: (resIcon, fill) => `sketch=0;points=[[0,0,0],[0.25,0,0],[0.5,0,0],[0.75,0,0],[1,0,0],[0,1,0],[0.25,1,0],[0.5,1,0],`
    + `[0.75,1,0],[1,1,0],[0,0.25,0],[0,0.5,0],[0,0.75,0],[1,0.25,0],[1,0.5,0],[1,0.75,0]];outlineConnect=0;`
    + `fontColor=${T.text};gradientColor=none;fillColor=${fill};strokeColor=#ffffff;dashed=0;`
    + `verticalLabelPosition=bottom;verticalAlign=top;align=center;html=1;fontSize=${T.fontBody};fontStyle=0;`
    + `aspect=fixed;shape=mxgraph.aws4.resourceIcon;resIcon=${resIcon};`,
  box: `rounded=${T.rounded};whiteSpace=wrap;html=1;fillColor=none;strokeColor=${T.text};fontColor=${T.text};fontSize=${T.fontBody};`,
  note: `rounded=${T.rounded};whiteSpace=wrap;html=1;fillColor=${T.noteFill};strokeColor=${T.noteStroke};fontColor=${T.noteText};`
    + `fontSize=${T.fontBody};align=left;verticalAlign=top;spacing=6;`,
  text: (size, color, bold, align = 'center') =>
    `text;html=1;whiteSpace=wrap;align=${align};verticalAlign=middle;rounded=${T.rounded};fillColor=none;strokeColor=none;`
    + `fontSize=${size};fontColor=${color};${bold ? 'fontStyle=1;' : ''}`,
  // Copied from the reference corpus verbatim apart from grIcon/colour.
  awsGroup: (grIcon, color) => 'points=[[0,0],[0.25,0],[0.5,0],[0.75,0],[1,0],[1,0.25],[1,0.5],[1,0.75],[1,1],'
    + '[0.75,1],[0.5,1],[0.25,1],[0,1],[0,0.75],[0,0.5],[0,0.25]];outlineConnect=0;gradientColor=none;html=1;'
    + `whiteSpace=wrap;fontSize=${T.fontBody};fontStyle=0;container=1;pointerEvents=0;collapsible=0;recursiveResize=0;`
    + `shape=mxgraph.aws4.group;${grIcon ? `grIcon=${grIcon};` : ''}strokeColor=${color};fillColor=none;verticalAlign=top;align=left;`
    + `spacingLeft=${grIcon ? 30 : 8};fontColor=${color};dashed=0;`,
  scope: (color, dashed) => `rounded=${T.rounded};whiteSpace=wrap;html=1;fillColor=none;strokeColor=${color};strokeWidth=${T.scopeStrokeWidth};`
    + `${dashed ? `dashed=1;dashPattern=${T.scopeDashPattern};` : 'dashed=0;'}fontColor=${color};fontSize=${T.fontBody};`
    + 'verticalAlign=top;align=left;spacingLeft=8;spacingTop=2;container=1;collapsible=0;pointerEvents=0;',
  lane: `swimlane;html=1;whiteSpace=wrap;rounded=${T.rounded};fillColor=none;strokeColor=${T.text};fontColor=${T.text};`
    + `fontSize=${T.fontHeading};fontStyle=1;startSize=34;horizontal=1;collapsible=0;container=1;`,
  edge: (k) => {
    const e = Object.hasOwn(EDGE_KINDS, k) ? EDGE_KINDS[k] : EDGE_KINDS.flow;
    return `edgeStyle=orthogonalEdgeStyle;rounded=${T.edgeRounded};html=1;jettySize=auto;orthogonalLoop=1;`
      + `strokeColor=${e.stroke};strokeWidth=${e.width};dashed=${e.dashed};endArrow=classic;endFill=1;`;
  },
  edgeLabel: (color) => `edgeLabel;html=1;align=center;verticalAlign=middle;resizable=0;`
    + `labelBackgroundColor=${T.labelBg};fontSize=${T.fontEdgeLabel};fontColor=${color ?? T.text};`,
});

// ---------------------------------------------------------------- helpers

// Resolution never guesses. `spec.context.packs` biases the search toward the
// stack being drawn, a node's own `pack` pins it outright, and anything the
// resolver is not confident about is reported rather than silently drawn - a
// GCP diagram must not quietly receive an Azure icon.
export function resolveIcon(node, catalog, report, contextPacks) {
  const query = typeof node === 'string' ? node : node.icon;
  if (!query) return null;
  const pinned = typeof node === 'object' ? node.pack ?? null : null;
  // Each entry names its node, so two nodes on one query are told apart (#409).
  const at = typeof node === 'object' && node.id != null ? { node: node.id } : {};

  // Whatever route chose the mark, an on-demand entry ships no bytes: it is
  // reported to fetch, never swapped for something that does draw.
  const take = (chosen) => {
    // Drawn or not, a product that was discontinued, renamed or absorbed is
    // named in the report, so the person reading the diagram hears it (#83).
    const lifecycle = lifecycleOf(chosen, catalog);
    if (lifecycle) (report.lifecycle ??= []).push({ ...at, query, id: chosen.id, ...lifecycle });
    if (chosen.bytes === 'on-demand') {
      report.needsFetch.push({
        ...at, query, id: chosen.id, licence: chosen.licence, reason: chosen.reason, artwork: chosen.artwork,
        ...(chosen.fetch ? { fetch: chosen.fetch } : { next: onDemandNext(chosen) }),
      });
      return null;
    }
    report.used.push({ ...at, query, title: chosen.title, id: chosen.id, pack: chosen.pack });
    return chosen;
  };

  // An exact catalog id is an instruction, not a search term. `<pack>/<slug>`
  // is what a search prints and what the skill tells an agent to put in a
  // spec; sending it through text search drew another product's mark for 752
  // of the 4,843 committed ids and a plain box for 227 more (#95). Excalidraw's
  // `drawio:<pack>/<slug>` is the same instruction (#440).
  const exact = catalogId(catalog, query);
  if (exact) {
    // A node that pins a pack the id does not belong to is a spec arguing with
    // itself, and neither half is safe to act on unattended. Searching the
    // pinned pack for the id is the same bug in miniature: "aws" plus
    // `databases/postgresql` scores Amazon RDS, confidently.
    if (pinned && exact.pack !== pinned) {
      report.missing.push({
        ...at,
        query,
        pack: pinned,
        reason: `${query} is in the "${exact.pack}" pack, but this node pins "${pinned}"`,
      });
      return null;
    }
    return take(exact);
  }

  const r = resolve(query, { catalog, limit: 3, packs: contextPacks, pack: pinned });
  if (!r.groups.length) {
    report.missing.push({ ...at, query, ...(pinned ? { pack: pinned } : {}), ...(r.reason === EXCALIDRAW_ITEM ? { reason: r.reason } : {}) });
    return null;
  }

  // A leader the search is unsure of is another product's mark often enough
  // to be the harm: a vendor's mark on a component named in generic words
  // (#231), the JavaScript file mark for "java" (#432). The node gets the
  // labelled box, and the report the ids to choose from.
  const chosen = unattended(r);
  if (!chosen) {
    report.missing.push({ ...at, query, reason: r.reason, alternatives: r.groups.slice(0, 4).map((x) => x.variants[0].id) });
    return null;
  }

  // One product's own variants: the leader draws, and the others are named.
  if (!r.confident) {
    report.ambiguous.push({
      ...at,
      query,
      reason: r.reason,
      chose: chosen.id,
      alternatives: r.groups.slice(0, 4).flatMap((x) => x.variants.slice(0, 2)).map((v) => v.id)
        .filter((id) => id !== chosen.id),
      fix: 'pin it with "pack": "<id>" on the node, or name the product more precisely',
    });
  }

  return take(chosen);
}

// ---------------------------------------------------------------- spec checks

// A spec is checked before anything is built, backed up or written (#36). A typo
// in an edge endpoint used to produce a successful build with a dangling edge.
// Every problem is collected, so one run lists them all, each naming its field.
export class SpecError extends Error {
  constructor(errors) {
    super(`invalid spec:\n  ${errors.join('\n  ')}`);
    this.name = 'SpecError';
    this.errors = errors;
  }
}

// Ids the builder writes cells under itself. Automatic edge ids (`e1`, `e2`, ...)
// are not listed: they skip any id the spec already uses instead.
const RESERVED_IDS = /^(?:0|1|title|subtitle|legend|legend-[abet]\d+)$|-lbl$/;

// Coordinates may be fractional or negative; sizes, spans and pitches may not.
const LAYOUT_NUMBERS = { originX: FINITE, originY: FINITE, colPitch: POSITIVE, rowPitch: POSITIVE };
const BOUNDARY_NUMBERS = {
  col: FINITE, row: FINITE, cols: SPAN, rows: SPAN,
  padLeft: NON_NEGATIVE, padTop: NON_NEGATIVE, padRight: NON_NEGATIVE, padBottom: NON_NEGATIVE,
};
const NODE_NUMBERS = { col: FINITE, row: FINITE, width: POSITIVE, height: POSITIVE, size: POSITIVE, fontSize: POSITIVE };

// Only what did not come out as a number, keyed by attribute, for the guard
// above; mxPoint children are derived from these boxes and follow them.
function geometryOf(cell) {
  const out = {};
  for (const tag of cell.match(/<mxGeometry\b[^>]*>/g) ?? []) {
    for (const [, key, value] of tag.matchAll(/\b(x|y|width|height)="([^"]*)"/g)) {
      const n = Number(value);
      if (!Number.isFinite(n)) out[key] = n;
    }
  }
  return out;
}

// A spec with `pages` keeps these on each page. Left at the top as well they
// would be drawn on no page, which is the silence #205 was about (#184).
const PAGE_KEYS = ['boundaries', 'nodes', 'edges', 'title', 'subtitle', 'titleColor', 'legend', 'legendX', 'legendY', 'page', 'pageId'];

// The name and id each page is written under. Draw.io keys a page by its id
// and shows its name on the tab.
export const pagesOf = (spec) => (Array.isArray(spec.pages)
  ? spec.pages.map((page, n) => ({
    at: `pages[${n}].`, page, name: page.name ?? `Page ${n + 1}`, id: page.id ?? `generated-page-${n + 1}`,
  }))
  : [{ at: '', page: spec, name: spec.page ?? 'Architecture', id: spec.pageId ?? 'generated-page-1' }]);

// No node and no boundary. A list that is not an array has its own error.
const drawsNothing = (page) => ['nodes', 'boundaries'].every((key) => page[key] === undefined
  || (Array.isArray(page[key]) && !page[key].length));

// The id each of a page's edges is written under. An automatic one skips any id
// the spec already uses, so a node called `e1` never shares its id with the
// first unnamed edge (#36).
function edgeIds(page) {
  const taken = new Set([...(page.boundaries ?? []), ...(page.nodes ?? []), ...(page.edges ?? [])].map((x) => x.id));
  let seq = 0;
  return (page.edges ?? []).map((e) => {
    let id = e.id;
    while (id === undefined) {
      const next = `e${++seq}`;
      if (!taken.has(next)) id = next;
    }
    return id;
  });
}

export function validateSpec(spec) {
  if (!isObject(spec)) return ['spec: expected a JSON object'];
  if (spec.pages === undefined) {
    const errors = pageProblems(spec, '', { layout: true });
    // `{}` built an empty page that validated (#433). A spec of boundaries
    // alone still builds: the pattern fragments are some.
    if (drawsNothing(spec)) {
      errors.unshift(`nodes: the spec draws nothing; ${spec.node !== undefined
        ? `\`node\` is ${SPEC_HINTS.node}` : 'list each component in `nodes`'}`);
    }
    return errors;
  }

  const errors = [];
  if (!Array.isArray(spec.pages) || !spec.pages.length || !spec.pages.every(isObject)) {
    return ['pages: expected a non-empty array of page objects'];
  }
  const stray = PAGE_KEYS.filter((key) => spec[key] !== undefined);
  if (stray.length) errors.push(`pages: ${stray.join(', ')} ${stray.length > 1 ? 'belong' : 'belongs'} on a page in a spec with pages`);
  if (spec.layout != null && !isObject(spec.layout)) errors.push('layout: expected an object');
  else if (spec.layout) errors.push(...numberProblems('layout', spec.layout, LAYOUT_NUMBERS));

  const pages = pagesOf(spec);
  for (const [key, what] of [['id', 'id'], ['name', 'name']]) {
    const first = new Map();
    pages.forEach((p, n) => {
      if (typeof p[key] !== 'string' || !p[key]) errors.push(`pages[${n}].${key}: expected a non-empty string`);
      else if (first.has(p[key])) errors.push(`pages[${n}].${key}: ${JSON.stringify(p[key])} is already the ${what} of pages[${first.get(p[key])}]`);
      else first.set(p[key], n);
    });
  }
  // Where each id lives, so an edge that names a node on another page is told so.
  const pageOf = new Map();
  spec.pages.forEach((page, n) => {
    for (const key of ['boundaries', 'nodes']) {
      for (const item of Array.isArray(page[key]) ? page[key] : []) {
        if (isObject(item) && typeof item.id === 'string' && !pageOf.has(item.id)) pageOf.set(item.id, n);
      }
    }
  });
  spec.pages.forEach((page, n) => errors.push(...pageProblems(page, `pages[${n}].`, { pageOf, n })));
  if (spec.pages.every(drawsNothing)) errors.push('pages: no page draws anything; list each component in its page\'s `nodes`');
  return errors;
}

// One page's boundaries, nodes and edges: ids, parents, edge ends and numbers.
// A spec without pages is its own single page, with the layout checked here in
// the order it always was.
function pageProblems(spec, at, { layout = false, pageOf = null, n = 0 } = {}) {
  const errors = [];
  const show = (v) => JSON.stringify(v);
  const listOf = (key) => {
    if (spec[key] === undefined) return [];
    if (Array.isArray(spec[key])) return spec[key];
    errors.push(`${at}${key}: expected an array`);
    return [];
  };
  const boundaries = listOf('boundaries');
  const nodes = listOf('nodes');
  const edges = listOf('edges');

  // Boundaries, nodes and named edges all become cells, so they share one id space.
  const declaredBy = new Map();
  const declare = (field, item, required) => {
    if (!isObject(item)) { errors.push(`${field}: expected an object`); return; }
    if (item.id === undefined && !required) return;
    if (typeof item.id !== 'string' || !item.id) { errors.push(`${field}.id: expected a non-empty string`); return; }
    if (RESERVED_IDS.test(item.id)) errors.push(`${field}.id: ${show(item.id)} is reserved for a cell the builder generates`);
    if (declaredBy.has(item.id)) errors.push(`${field}.id: ${show(item.id)} is already used by ${declaredBy.get(item.id)}`);
    else declaredBy.set(item.id, field);
  };
  boundaries.forEach((b, i) => declare(`${at}boundaries[${i}]`, b, true));
  nodes.forEach((n, i) => declare(`${at}nodes[${i}]`, n, true));
  edges.forEach((e, i) => declare(`${at}edges[${i}]`, e, false));

  const idsOf = (list) => new Set(list.filter(isObject).map((x) => x.id).filter((id) => typeof id === 'string' && id));
  const boundaryIds = idsOf(boundaries);
  const nodeIds = idsOf(nodes);

  // Coordinates are laid out relative to a boundary, so a parent must be one.
  const checkParent = (field, item) => {
    if (item.parent === undefined || item.parent === null) return;
    if (!boundaryIds.has(item.parent)) errors.push(`${field}.parent: ${show(item.parent)} is not a boundary id`);
  };
  boundaries.forEach((b, i) => { if (isObject(b)) checkParent(`${at}boundaries[${i}]`, b); });
  nodes.forEach((n, i) => { if (isObject(n)) checkParent(`${at}nodes[${i}]`, n); });

  const parentOf = new Map(boundaries.filter(isObject).map((b) => [b.id, b.parent]));
  boundaries.forEach((b, i) => {
    if (!isObject(b) || !boundaryIds.has(b.id)) return;
    const chain = [b.id];
    const seen = new Set(chain);
    for (let p = parentOf.get(b.id); boundaryIds.has(p); p = parentOf.get(p)) {
      chain.push(p);
      if (p === b.id) {
        errors.push(`${at}boundaries[${i}].parent: boundary ${show(b.id)} is nested inside itself (${chain.join(' -> ')})`);
        break;
      }
      if (seen.has(p)) break;
      seen.add(p);
    }
  });

  // Draw.io can connect an edge to a container, so a boundary is a valid end.
  // It cannot connect two pages: each page is its own graph.
  edges.forEach((e, i) => {
    if (!isObject(e)) return;
    for (const end of ['from', 'to']) {
      const ref = e[end];
      const field = `${at}edges[${i}].${end}`;
      if (ref === undefined || ref === null || ref === '') errors.push(`${field}: missing`);
      else if (nodeIds.has(ref) || boundaryIds.has(ref)) continue;
      else if (pageOf?.has(ref) && pageOf.get(ref) !== n) errors.push(`${field}: ${show(ref)} is on pages[${pageOf.get(ref)}]; an edge cannot cross pages`);
      else errors.push(`${field}: ${show(ref)} is not a node or boundary id`);
    }
  });

  // Geometry the builder multiplies and writes out; a missing col or row is 0 (#115).
  if (layout) {
    if (spec.layout != null && !isObject(spec.layout)) errors.push('layout: expected an object');
    else if (spec.layout) errors.push(...numberProblems('layout', spec.layout, LAYOUT_NUMBERS));
  }
  errors.push(...numberProblems(at ? at.slice(0, -1) : 'spec', spec, { legendX: FINITE, legendY: FINITE }));
  boundaries.forEach((b, i) => { if (isObject(b)) errors.push(...numberProblems(`${at}boundaries[${i}]`, b, BOUNDARY_NUMBERS)); });
  nodes.forEach((n, i) => { if (isObject(n)) errors.push(...numberProblems(`${at}nodes[${i}]`, n, NODE_NUMBERS)); });
  edges.forEach((e, i) => { if (isObject(e)) errors.push(...numberProblems(`${at}edges[${i}]`, e, { labelPos: FINITE })); });

  // Text a list or an object would draw as its String() (#488).
  errors.push(...textProblems(at ? at.slice(0, -1) : 'spec', spec, ['title', 'subtitle']));
  for (const [key, list] of [['boundaries', boundaries], ['nodes', nodes], ['edges', edges]]) {
    list.forEach((item, i) => { if (isObject(item)) errors.push(...textProblems(`${at}${key}[${i}]`, item, ['label'])); });
  }

  return errors;
}

// ---------------------------------------------------------------- build

// `style` is what to draw with: the shipped house style unless the caller hands
// over another (resolveStyle(override) or loadStyle()). This never reads an
// install's override itself - main() does - so an example built through here is
// the same on every machine (#89).
export function buildDiagram(spec, { style = resolveStyle() } = {}) {
  const problems = validateSpec(spec);
  if (problems.length) throw new SpecError(problems);
  // Taken before anything reads the spec, so the file carries it as written.
  const carried = JSON.stringify(spec);
  // The resolved tokens and kinds, under the names the drawing code has always used.
  const T = style.tokens;
  const EDGE_KINDS = style.edgeKinds;
  const STYLE = stylesFor(T, EDGE_KINDS);
  const catalog = loadCatalog();
  const report = {
    used: [], missing: [], ambiguous: [], needsFetch: [], sameArtwork: [], lifecycle: [], logos: [], missingLogos: [], opaqueLogos: [], unknownKinds: [], unknownFields: unknownFields(spec), looksLikeBoundary: [], namesAProduct: [], notes: [],
    style: { source: style.source, reason: style.reason, file: style.file, overridden: style.overridden, errors: style.errors },
  };
  const drawnIcons = [];
  // Packs named by the spec win ties, so a diagram declared as GCP resolves
  // "cloud run" inside GCP rather than wherever the string happens to match.
  const contextPacks = spec.context?.packs ?? null;
  // defaulted, not a plain spread: an explicit null is documented as taking the
  // default, and a spread writes it over the default instead (#153).
  const L = { originX: 80, originY: 100, colPitch: T.colPitch, rowPitch: T.rowPitch, ...defaulted(spec.layout) };
  const colX = (c) => L.originX + c * L.colPitch;
  const rowY = (r) => L.originY + r * L.rowPitch;

  // Each page is its own graph, drawn from its own boundaries, nodes and edges;
  // the layout, the icon context and the style are the file's (#184). A spec
  // without `pages` is one page, written exactly as it always was.
  const diagrams = pagesOf(spec).map(({ at, page: written, name, id: pageId }) => {
    // A page that places nothing is placed along its edges (#495).
    const auto = autoPlace(written);
    const spec = auto?.page ?? written;
    if (auto) {
      report.layout = 'auto';
      report.grid = { ...report.grid, ...Object.fromEntries(Object.entries(auto.grid).map(([id, cell]) => [at + id, cell])) };
    }
    const cells = [];
    const push = (xml) => cells.push(xml);

    // Finite operands, non-finite product: refused here, naming the field, rather
    // than written out as pageWidth="Infinity" and a coordinate of its own (#153).
    const grid = gridProblems(spec, { colX, rowY });
    if (grid.length) throw new SpecError(grid.map((problem) => at + problem));

    let pageW = 0; let pageH = 0;
    const track = (x, y, w, h) => { pageW = Math.max(pageW, x + w); pageH = Math.max(pageH, y + h); };

    // A boundary spans whole grid cells. Its box runs from the left edge of its
    // first column to the right edge of its last, with room under the bottom row
    // for the icon captions that hang below their cells. That is a minimum: the
    // box then grows to hold what names it as `parent` (#295).
    const boundaries = spec.boundaries ?? [];
    const byBoundaryId = new Map(boundaries.map((b) => [b.id, b]));
    const padOf = (b) => ({ left: b.padLeft ?? 40, top: b.padTop ?? 55, right: b.padRight ?? 40, bottom: b.padBottom ?? 25 });
    // A missing col or row is 0, as in Excalidraw (#115).
    const gridBox = (b) => {
      const col = b.col ?? 0;
      const row = b.row ?? 0;
      const pad = padOf(b);
      const left = colX(col) - pad.left;
      const top = rowY(row) - pad.top;
      const right = colX(col + (b.cols ?? 1) - 1) + T.iconSize + pad.right;
      const bottom = rowY(row + (b.rows ?? 1) - 1) + T.iconSize + CAPTION_ROOM + pad.bottom;
      return { x: left, y: top, width: right - left, height: bottom - top };
    };

    const boundaryStyles = new Map();
    for (const [i, b] of boundaries.entries()) {
      if (b.kind != null && !BOUNDARY_KINDS.includes(b.kind)) {
        report.unknownKinds.push({ field: `${at}boundaries[${i}].kind`, value: b.kind, drawnAs: 'scope', valid: BOUNDARY_KINDS });
      }
      let style;
      if (b.kind === 'aws-cloud') style = STYLE.awsGroup('mxgraph.aws4.group_aws_cloud_alt', b.color ?? T.text);
      else if (b.kind === 'aws-group') {
        const known = AWS_GROUP_ICONS.includes(b.grIcon);
        if (!known) {
          report.unknownKinds.push({
            field: `${at}boundaries[${i}].grIcon`, value: b.grIcon, drawnAs: 'plain aws-group', valid: AWS_GROUP_ICONS,
          });
        }
        style = STYLE.awsGroup(known ? b.grIcon : null, b.color ?? T.text);
      }
      else if (b.kind === 'lane') style = STYLE.lane;
      else style = STYLE.scope(b.color ?? T.neutralStroke, b.dashed !== false);
      if (b.labelAlign !== undefined) {
        if (LABEL_ALIGNS.includes(b.labelAlign)) style = `${style.replace(/(^|;)align=\w+;/, '$1')}align=${b.labelAlign};${b.labelAlign === 'right' ? 'spacingRight=8;' : ''}`;
        else report.unknownKinds.push({ field: `${at}boundaries[${i}].labelAlign`, value: b.labelAlign, drawnAs: 'the default', valid: LABEL_ALIGNS });
      }
      boundaryStyles.set(b.id, style);
    }

    // Every node's style and box, on the page. Written after the boundaries,
    // whose size depends on them.
    const nodeBox = new Map();
    // Where each node landed on the page, and whether a caption hangs below it.
    const placed = new Map();
    const footprints = [];
    const pending = [];
    for (const [i, node] of (spec.nodes ?? []).entries()) {
      const n = iconKind(node);
      const unused = unusedIcon(node, `${at}nodes[${i}]`, ['icon']);
      if (unused) report.notes.push(unused);
      const parent = n.parent ?? '1';
      if (n.kind != null && !NODE_KINDS.includes(n.kind)) {
        report.unknownKinds.push({ field: `${at}nodes[${i}].kind`, value: n.kind, drawnAs: 'box', valid: NODE_KINDS });
      }
      const w = n.width ?? (n.kind === 'icon' ? T.iconSize : 190);
      const h = n.height ?? (n.kind === 'icon' ? T.iconSize : 60);

      let style;
      if (n.kind === 'note') style = STYLE.note;
      else if (n.kind === 'text') style = STYLE.text(n.fontSize ?? T.fontBody, n.color ?? T.text, n.bold ?? false, n.align ?? 'center');
      else if (n.kind === 'aws4') {
        // No shape name drew an empty orange square with `resIcon=undefined` (#489).
        if (typeof n.resIcon === 'string' && n.resIcon) style = STYLE.aws4(n.resIcon, n.color ?? '#ED7100');
        else {
          report.unknownKinds.push({
            field: `${at}nodes[${i}].resIcon`, value: n.resIcon, drawnAs: 'box', valid: ['mxgraph.aws4.<shape>'],
          });
          style = STYLE.box;
        }
      }
      else if (n.kind === 'icon') {
        const icon = resolveIcon(n.icon ? n : { ...n, icon: n.label }, catalog, report, contextPacks);
        if (icon) {
          drawnIcons.push({ node: n.id, id: icon.id, sha256: icon.sha256 });
          const dim = recommendedSize(icon, n.width ?? T.iconSize);
          style = STYLE.icon(styleSafeDataUri(icon));
          nodeBox.set(n.id, { w: dim.width, h: dim.height });
        } else {
          style = STYLE.box;
        }
      } else if (n.kind === 'logo') {
        // Third-party product logo from the local cache (see fetch-logo.mjs).
        const entry = getLogo(n.logo ?? n.label);
        if (entry) {
          const box = logoBox(entry, n.size ?? DEFAULT_LOGO_SIZE);
          style = logoStyle(entry);
          nodeBox.set(n.id, { w: n.width ?? box.width, h: n.height ?? box.height });
          report.logos.push({ name: entry.name, transparent: entry.transparent });
          if (!entry.transparent) {
            report.opaqueLogos.push(`${entry.name} (${entry.transparencyNote}) — renders as a solid box`);
          }
        } else {
          report.missingLogos.push(n.logo ?? n.label);
          style = STYLE.box;
        }
      } else style = STYLE.box;

      const box = nodeBox.get(n.id) ?? { w, h };
      // Every shape is centred on its grid cell in both axes, from the box it is
      // drawn at, so a box, a wordmark and an icon on one row share a centre line
      // and connectors between them run straight. Centring on the asked-for size
      // hung a wordmark from the top of its cell and put a logo 63px left (#255).
      const x = colX(n.col ?? 0) + (T.iconSize - box.w) / 2;
      const y = rowY(n.row ?? 0) + (T.iconSize - box.h) / 2;
      const caption = Boolean(n.label) && style.includes('verticalLabelPosition=bottom');
      placed.set(n.id, { x, y, w: box.w, h: box.h, caption, lines: linesOf(n.label).length, leaf: n.kind !== 'text' });
      footprints.push({
        field: `${at}nodes[${i}]`, id: n.id, width: n.width, height: n.height, label: n.label, col: n.col, row: n.row, auto: Boolean(auto),
        plain: n.kind == null || n.kind === 'box' || !NODE_KINDS.includes(n.kind),
        box: { x, y, width: box.w, height: box.h },
      });
      pending.push({ n, parent, style, x, y, box, caption });
    }

    // A box grown to hold its children, bottom up (#295). The grid span was
    // the only input, so a default 190px box crossed both sides of a one-cell
    // scope, and a boundary given no col or row sat at the page origin while
    // its children were drawn hundreds of pixels away; validate passed both.
    // Now each child node is held with the boundary's own padding (its caption
    // included), each child boundary with NEST_GAP on three sides and NEST_HEAD
    // above, under the parent's name. A boundary that asks for a col, row,
    // cols or rows keeps that span as its minimum; one that asks for none is
    // as big as what it holds.
    const sized = new Map();
    const boxOf = (b, seen = new Set()) => {
      if (sized.has(b.id)) return sized.get(b.id);
      if (seen.has(b.id)) return gridBox(b);
      seen.add(b.id);
      const pad = padOf(b);
      const need = [];
      for (const d of pending) {
        if (d.parent !== b.id) continue;
        const bottom = d.y + d.box.h + (d.caption ? CAPTION_ROOM : 0);
        need.push({ x: d.x - pad.left, y: d.y - pad.top, r: d.x + d.box.w + pad.right, b: bottom + pad.bottom });
        if (d.caption) {
          const c = captionBox({ x: d.x, y: d.y, width: d.box.w, height: d.box.h }, linesOf(d.n.label), T.fontBody);
          need.push({ x: c.x - NEST_GAP, y: d.y, r: c.x + c.width + NEST_GAP, b: c.y + c.height + pad.bottom });
        }
      }
      for (const k of boundaries) {
        if (k.parent !== b.id) continue;
        const g = boxOf(k, seen);
        need.push({ x: g.x - NEST_GAP, y: g.y - NEST_HEAD, r: g.x + g.width + NEST_GAP, b: g.y + g.height + NEST_GAP });
      }
      const asked = ['col', 'row', 'cols', 'rows'].some((key) => b[key] !== undefined);
      let edges = null;
      if (asked || !need.length) {
        const g = gridBox(b);
        edges = { x: g.x, y: g.y, r: g.x + g.width, b: g.y + g.height };
      }
      for (const e of need) {
        edges = edges ? { x: Math.min(edges.x, e.x), y: Math.min(edges.y, e.y), r: Math.max(edges.r, e.r), b: Math.max(edges.b, e.b) } : e;
      }
      const box = { x: edges.x, y: edges.y, width: edges.r - edges.x, height: edges.b - edges.y };
      sized.set(b.id, box);
      return box;
    };
    // Origin a child's coordinates are relative to. boxOf already returns
    // absolute page coordinates, so this is the parent's own box - not a sum up
    // the chain, which would count every ancestor twice.
    const originOf = (parentId) => {
      const b = byBoundaryId.get(parentId);
      return b ? boxOf(b) : { x: 0, y: 0 };
    };

    for (const b of boundaries) {
      const abs = boxOf(b);
      const origin = originOf(b.parent);
      push(`<mxCell id="${esc(b.id)}" value="${labelValue(b.label)}" style="${boundaryStyles.get(b.id)}" vertex="1" parent="${esc(b.parent ?? '1')}">`
        + `<mxGeometry x="${Math.round(abs.x - origin.x)}" y="${Math.round(abs.y - origin.y)}" `
        + `width="${Math.round(abs.width)}" height="${Math.round(abs.height)}" as="geometry" /></mxCell>`);
      track(abs.x, abs.y, abs.width, abs.height);
    }

    for (const { n, parent, style, x, y, box } of pending) {
      const origin = originOf(parent);
      push(`<mxCell id="${esc(n.id)}" value="${labelValue(n.label)}" style="${style}" vertex="1" parent="${esc(parent)}">`
        + `<mxGeometry x="${Math.round(x - origin.x)}" y="${Math.round(y - origin.y)}" width="${box.w}" height="${box.h}" as="geometry" /></mxCell>`);
      if (parent === '1') track(x - origin.x, y - origin.y, box.w, box.h);
    }

    // The title sat at a fixed 70px above the origin, across the header of any
    // boundary at row 0, in a 900px box (#239). It now ends above whatever is
    // highest on the page, and is as wide as its text. A page whose content
    // starts lower keeps the title where it always was.
    if (spec.title) {
      const top = Math.min(...boundaries.map((b) => boxOf(b).y), ...[...placed.values()].map((p) => p.y));
      const height = 30 + (spec.subtitle ? 22 : 0);
      const y = Math.min(L.originY - 70, top - height - TITLE_GAP);
      const titleCells = [`<mxCell id="title" value="${labelValue(spec.title)}" style="${STYLE.text(T.fontHeading, spec.titleColor ?? T.text, true, 'left')}" vertex="1" parent="1">`
        + `<mxGeometry x="${L.originX}" y="${Math.round(y)}" width="${textWidth(spec.title, T.fontHeading, true)}" height="30" as="geometry" /></mxCell>`];
      if (spec.subtitle) {
        titleCells.push(`<mxCell id="subtitle" value="${labelValue(spec.subtitle)}" style="${STYLE.text(T.fontBody, T.text, false, 'left')}" vertex="1" parent="1">`
          + `<mxGeometry x="${L.originX}" y="${Math.round(y + 30)}" width="${textWidth(spec.subtitle, T.fontBody, false)}" height="20" as="geometry" /></mxCell>`);
      }
      cells.unshift(...titleCells);
    }

    // A non-member set between two members is drawn inside the boundary (#378).
    const members = [
      ...boundaries.map((b) => ({ id: b.id, parent: b.parent, box: boxOf(b), boundary: true })),
      ...pending.filter((d) => placed.get(d.n.id).leaf)
        .map((d) => ({ id: d.n.id, parent: d.n.parent, box: { x: d.x, y: d.y, width: d.box.w, height: d.box.h } })),
    ];
    for (const stray of strayMembers(members)) report.notes.push(at + strayNote(stray));

    report.looksLikeBoundary.push(...looksLikeBoundary(footprints));
    // The same verdict an icon node would get, so what is listed would draw
    // (#240), and never an on-demand entry, which ships no bytes to draw (#434).
    // As the spec wrote them: an entry pasted back with a builder's col would
    // leave every other node at 0 (#495).
    const plainBoxes = footprints.filter((f) => f.plain).map((f) => (written.nodes ?? []).find((n) => n.id === f.id));
    report.namesAProduct.push(...namedProducts(plainBoxes, (text) => drawnMark(resolve(text, { catalog, limit: 3, packs: contextPacks }))));

    // An unknown kind draws as a plain flow. It used to crash on the edge label.
    const kindOf = (e) => (Object.hasOwn(EDGE_KINDS, e.kind ?? '') ? e.kind : 'flow');

    // Sides, spread, waypoints and label positions for every edge (#237, #241).
    const boxes = new Map(placed);
    for (const b of boundaries) {
      const g = boxOf(b);
      boxes.set(b.id, { x: g.x, y: g.y, w: g.width, h: g.height, caption: false, lines: 0 });
    }
    const rect = (q) => ({ x: q.x, y: q.y, width: q.w, height: q.h });
    const plans = planEdges({
      edges: spec.edges ?? [],
      boxes,
      obstacles: [...placed].filter(([, q]) => q.leaf).map(([id, q]) => ({ id, box: rect(q) })),
      captions: [...placed].filter(([, q]) => q.caption)
        .map(([id, q]) => ({ id, box: captionBox(rect(q), linesOf((spec.nodes ?? []).find((n) => n.id === id).label), T.fontBody) })),
      containers: boundaries.map((b) => ({ id: b.id, box: boxOf(b) })),
      grid: { colX, rowY, colPitch: L.colPitch, rowPitch: L.rowPitch, iconSize: T.iconSize, captionRoom: CAPTION_ROOM, captionLine: CAPTION_LINE },
      label: (text) => {
        const lines = linesOf(text);
        return { width: Math.max(...lines.map((l) => l.length)) * T.fontEdgeLabel * 0.55 + 8, height: lines.length * T.fontEdgeLabel * 1.25 + 4 };
      },
    });
    const ids = edgeIds(spec);
    for (const [i, e] of (spec.edges ?? []).entries()) {
      if (e.kind != null && !Object.hasOwn(EDGE_KINDS, e.kind)) {
        report.unknownKinds.push({ field: `${at}edges[${i}].kind`, value: e.kind, drawnAs: 'flow', valid: Object.keys(EDGE_KINDS) });
      }
      const id = ids[i];
      // Drawn to the border, where it reads as the nearest child's (#245).
      for (const end of ['from', 'to']) {
        if (!byBoundaryId.has(e[end])) continue;
        const kids = [...(spec.nodes ?? []), ...boundaries].filter((x) => x.parent === e[end]).map((x) => x.id);
        report.notes.push(`${at}edges[${i}].${end}: "${e[end]}" is a boundary, so the edge is drawn to its border`
          + `${kids.length ? `; if one component is meant, connect it: ${kids.join(', ')}` : ''}`);
      }
      for (const end of ['exit', 'entry']) {
        if (readEnd(e[end])?.bad) report.unknownKinds.push({ field: `${at}edges[${i}].${end}`, value: e[end], drawnAs: 'the side the grid gives', valid: SIDES });
      }
      const kind = kindOf(e);
      const plan = plans[i];
      const points = plan?.points.length
        ? `<Array as="points">${plan.points.map((pt) => `<mxPoint x="${pt.x}" y="${pt.y}" />`).join('')}</Array>` : '';
      push(`<mxCell id="${esc(id)}" style="${STYLE.edge(kind)}${plan?.style ?? ''}" edge="1" parent="1" `
        + `source="${esc(e.from)}" target="${esc(e.to)}">`
        + (points ? `<mxGeometry relative="1" as="geometry">${points}</mxGeometry></mxCell>` : '<mxGeometry relative="1" as="geometry" /></mxCell>'));
      if (e.label) {
        const color = EDGE_KINDS[kind].stroke === T.flow ? T.text : EDGE_KINDS[kind].stroke;
        push(`<mxCell id="${esc(id)}-lbl" value="${labelValue(e.label)}" style="${STYLE.edgeLabel(color)}" vertex="1" connectable="0" parent="${esc(id)}">`
          + `<mxGeometry x="${e.labelPos ?? plan?.labelX ?? -0.1}" relative="1" as="geometry"><mxPoint as="offset" /></mxGeometry></mxCell>`);
      }
    }

    const specEdges = (spec.edges ?? []).map((e, i) => ({ id: `${at}edges[${i}]`, from: e.from, to: e.to, label: e.label }));
    for (const { to, edges } of numberedEntries(specEdges)) {
      report.notes.push(`${edges.join(', ')} into "${to}" are numbered as steps: ${ENTRY_RULE}`);
    }

    // Legend: the reference corpus documents line semantics explicitly, so any
    // diagram using more than one connector kind gets one.
    const kinds = [...new Set((spec.edges ?? []).map(kindOf))];
    if (spec.legend !== false && kinds.length > 1) {
      const lx = spec.legendX ?? pageW + 120;
      const ly = spec.legendY ?? L.originY;
      push(`<mxCell id="legend" value="Legend" style="${STYLE.text(T.fontHeading, T.text, true, 'left')}" vertex="1" parent="1">`
        + `<mxGeometry x="${Math.round(lx)}" y="${Math.round(ly - 40)}" width="200" height="26" as="geometry" /></mxCell>`);
      kinds.forEach((k, i) => {
        const e = EDGE_KINDS[k] ?? EDGE_KINDS.flow;
        const y = ly + i * 40;
        push(`<mxCell id="legend-a${i}" value="" style="${STYLE.text(1, T.text, false)}" vertex="1" parent="1">`
          + `<mxGeometry x="${Math.round(lx)}" y="${Math.round(y)}" width="1" height="1" as="geometry" /></mxCell>`);
        push(`<mxCell id="legend-b${i}" value="" style="${STYLE.text(1, T.text, false)}" vertex="1" parent="1">`
          + `<mxGeometry x="${Math.round(lx + 70)}" y="${Math.round(y)}" width="1" height="1" as="geometry" /></mxCell>`);
        push(`<mxCell id="legend-e${i}" style="${STYLE.edge(k)}" edge="1" parent="1" source="legend-a${i}" target="legend-b${i}">`
          + '<mxGeometry relative="1" as="geometry" /></mxCell>');
        push(`<mxCell id="legend-t${i}" value="${esc(htmlText(e.meaning))}" style="${STYLE.text(T.fontBody, T.text, false, 'left')}" vertex="1" parent="1">`
          + `<mxGeometry x="${Math.round(lx + 86)}" y="${Math.round(y - 15)}" width="230" height="30" as="geometry" /></mxCell>`);
        track(lx + 86, y - 15, 230, 30);
      });
    } else if (kinds.length > 1) {
      // Honoured, never reported: a reader of the diagram cannot tell what the
      // dashed line means (#384).
      report.notes.push(`${at}legend: false drew no legend for ${kinds.length} connector kinds (${kinds.join(', ')}): `
        + 'a legend is a non-negotiable with more than one kind (pattern 8); remove the key, or say why in the report');
    }

    // The last word before anything is written. main() backs up and writes only
    // after buildDiagram returns, so a throw here leaves the target untouched.
    const drawn = cells.map((cell) => ({ id: /\bid="([^"]*)"/.exec(cell)?.[1] ?? 'a cell with no id', ...geometryOf(cell) }));
    const nonFinite = nonFiniteBoxes([...drawn, { id: 'the page', width: pageW, height: pageH }]);
    if (nonFinite.length) throw new SpecError(nonFinite.map((problem) => at + problem));

    const model = `<mxGraphModel dx="1400" dy="800" grid="0" gridSize="10" guides="1" tooltips="1" `
      + `connect="1" arrows="1" fold="1" page="0" pageScale="1" pageWidth="${Math.max(850, Math.round(pageW + 120))}" `
      + `pageHeight="${Math.max(1100, Math.round(pageH + 120))}" math="0" shadow="0">\n`
      + `    <root>\n      <mxCell id="0" />\n      <mxCell id="1" parent="0" />\n      `
      + cells.join('\n      ') + '\n    </root>\n  </mxGraphModel>';

    return `  <diagram name="${esc(name)}" id="${esc(pageId)}">\n    ` + model + '\n  </diagram>';
  });

  // Different ids that draw the same picture, e.g. azure/groups beside
  // azure/my-customers: two concepts a reader cannot tell apart (#77).
  const byPayload = new Map();
  for (const d of drawnIcons) byPayload.set(d.sha256, [...(byPayload.get(d.sha256) ?? []), d]);
  for (const group of byPayload.values()) {
    const ids = [...new Set(group.map((d) => d.id))].sort();
    if (ids.length > 1) report.sameArtwork.push({ ids, nodes: group.map((d) => d.node) });
  }

  // Draw.io writes the page count on a multi-page file. A single page leaves it
  // off, so a spec without `pages` builds exactly what it always did.
  const count = Array.isArray(spec.pages) ? ` pages="${diagrams.length}"` : '';
  // Assumptions go on the canvas, not only in the reply; nothing checked it on
  // any host (#384). A sheet of icons with no connector claims no flow.
  const drawnPages = pagesOf(spec).map(({ page }) => page);
  const allNodes = drawnPages.flatMap((page) => page.nodes ?? []);
  if (allNodes.length > 3 && drawnPages.some((page) => page.edges?.length) && !allNodes.some((n) => n.kind === 'note')) {
    report.notes.push('no note on the canvas: put the assumptions from your report on it, a `note` node (pattern 9)');
  }
  // The spec rides on <mxfile>, which Draw.io Desktop clones on save and keeps,
  // so an edit can print it, change it and rebuild instead of hand-writing XML
  // (#388). Every label in it is already in the file. Beside it, what each
  // cell looked like, so a rebuild can tell a cell changed since (#403).
  const pagesXml = diagrams.join('\n');
  const xml = `<mxfile host="Electron" agent="arkitect-drawio" version="29.0.3"${count} ${SPEC_ATTR}="${esc(carried)}"`
    + ` ${BUILT_ATTR}="${builtRecord(pagesXml)}">\n${pagesXml}\n</mxfile>\n`;

  return { xml, report, pitch: { col: L.colPitch, row: L.rowPitch, mark: T.iconSize } };
}

// The builder writes agent="arkitect-drawio" on <mxfile>; Draw.io Desktop
// rewrites it on save, so a file edited by hand since read as not ours (#339).
// The spec it also writes there survives the save, and says the same (#388).
export const isArkitectDrawio = (text) => /<mxfile\b[^>]*\b(agent="arkitect-drawio"|arkitect-spec=")/.test(text.slice(0, 4096));

// The spec a file was built from, parsed, or null when it carries none.
export const specOf = (text) => carriedSpec(parseMxfile(text).attrs);

// The cells of a file this build replaces that the build does not draw (#376):
// added since by hand, or dropped from the spec. The ids the builder makes up
// for itself are left out; they change with the spec, not with an edit. A cell
// id is unique only within its page, so a cell is kept only by the same id on
// the same page, never by one on another page (#425).
const GENERATED = /^(?:[01]|e\d+|title|subtitle|legend(?:-[abet]\d+)?)$|-lbl$/;
const cellsOf = (xml) => parseMxfile(xml).pages.flatMap((page) => extractCells(page.xml).map((c) => ({ ...c, at: `${page.id}\u0000${c.id}` })));
const plainText = (value) => value.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim().slice(0, 40);
export function droppedCells(oldText, newXml) {
  const drawn = new Set(cellsOf(newXml).map((c) => c.at));
  return cellsOf(oldText).filter((c) => c.id && (c.vertex || c.edge) && !drawn.has(c.at) && !GENERATED.test(c.id))
    .map((c) => ({ id: c.id, label: plainText(c.value) }));
}

// What each cell looked like when it was built (#403): `<key>:<print>` pairs,
// a short hash of the cell's page and id, then one of its style, label, ends
// and geometry. A rebuild names a cell whose print no longer matches, so a
// colour or position changed in an editor is not replaced with nothing said.
// Desktop keeps <mxfile>'s attributes on save, as it keeps the spec. What a
// save may spell differently counts by value: the order of style keys and of
// attributes, an x of 0 left out, an embedded image by its bytes, not by how
// its data URI is written.
export const BUILT_ATTR = 'arkitect-built';
const short = (value) => createHash('sha256').update(value).digest('base64url').slice(0, 8);
const num = (n) => Math.round((Number(n) || 0) * 10) / 10;
function lookOf(c) {
  const s = parseStyle(c.style);
  return Object.keys(s).sort().map((k) => {
    const image = k === 'image' && typeof s[k] === 'string' ? parseDataUri(s[k]) : null;
    return `${k}=${image ? image.hash : s[k]}`;
  }).join(';');
}
function cellPrint(c) {
  const style = lookOf(c);
  const g = c.geometry ?? {};
  const geometry = [g.x, g.y, g.width, g.height, g.offset?.x, g.offset?.y, ...c.points.flatMap((p) => [p.x, p.y])].map(num).join(',');
  return short([style, c.value, c.parent, c.source ?? '', c.target ?? '', geometry].join('\u0000'));
}
const recordable = (c) => c.id && (c.vertex || c.edge);
const builtRecord = (pagesXml) => cellsOf(pagesXml).filter(recordable).map((c) => `${short(c.at)}:${cellPrint(c)}`).join(' ');
const recordOf = (text) => new Map((parseMxfile(text).attrs[BUILT_ATTR] ?? '').split(' ').filter(Boolean).map((pair) => pair.split(':')));
const changedFrom = (record) => (c) => recordable(c) && record.has(short(c.at)) && record.get(short(c.at)) !== cellPrint(c);
export function changedCells(oldText) {
  const record = recordOf(oldText);
  if (!record.size) return [];
  return cellsOf(oldText).filter(changedFrom(record))
    .map((c) => ({ id: c.id, label: plainText(c.value), page: c.at.split('\u0000')[0], line: c.edge || c.id.endsWith('-lbl') }));
}

// A label as the spec writes one. Desktop's editor leaves a line as <br> or as
// a <div>, and any tag left after those is formatting a spec cannot hold.
function labelOf(value) {
  const lines = value.replace(/<div[^>]*>\s*<br[^>]*>\s*<\/div>/gi, '<br>').replace(/<br[^>]*>/gi, '\n')
    .replace(/(?:<\/?(?:div|p)\b[^>]*>)+/gi, (_, at) => (at ? '\n' : '')).replace(/\n$/, '');
  const text = lines.replace(/<\/?[a-z][^>]*>/gi, '');
  return { text: unescapeXml(text.replace(/&nbsp;|\u00a0/g, ' ')), formatted: text !== lines };
}

// A diagram, the file or a build, page by page as lib/fold-edits.mjs compares
// them: what each entry of `spec` looks like in `text`, in page coordinates.
function describePages(text, spec) {
  const changed = changedFrom(recordOf(text));
  const pages = parseMxfile(text).pages;
  return pagesOf(spec).map(({ page, id: pageId, name }) => {
    const at = pages.find((p) => p.id === pageId);
    const cells = new Map((at ? extractCells(at.xml) : []).map((c) => [c.id, { ...c, at: `${pageId}\u0000${c.id}` }]));
    // Every container a cell is in, a group someone made in the editor included.
    const above = (c) => {
      const chain = [];
      for (let p = cells.get(c.parent); p && p.id !== '0' && p.id !== '1' && !chain.includes(p); p = cells.get(p.parent)) chain.push(p);
      return chain;
    };
    const boundaryIds = new Set((page.boundaries ?? []).map((b) => b.id));
    const shape = (kind, id, index) => {
      const c = cells.get(id);
      if (!c) return null;
      const chain = above(c);
      const sum = (key) => [c, ...chain].reduce((n, x) => n + (x.geometry?.[key] ?? 0), 0);
      return {
        kind, id, index, touched: changed(c), swept: chain.some((p) => changed(p) || !boundaryIds.has(p.id)),
        box: { x: sum('x'), y: sum('y'), width: c.geometry?.width ?? 0, height: c.geometry?.height ?? 0 },
        // An icon that drew its mark fits it to `width`; anything else, one that
        // drew a labelled box included, is as wide and high as it says.
        sized: kind !== 'node' ? null : iconKind(page.nodes[index]).kind === 'icon' && parseStyle(c.style).shape === 'image' ? 'mark' : 'box',
        ...labelOf(c.value), look: lookOf(c), parent: chain.find((p) => boundaryIds.has(p.id))?.id ?? null,
      };
    };
    const end = (id) => `${boundaryIds.has(id) ? 'boundary' : 'node'}:${id}`;
    const ids = edgeIds(page);
    const edge = (e, index) => {
      const c = cells.get(ids[index]);
      if (!c) return null;
      const label = cells.get(`${c.id}-lbl`);
      return {
        kind: 'edge', id: c.id, index, name: `${e.from} -> ${e.to}`, touched: changed(c) || Boolean(label && changed(label)),
        // One with no label takes what is typed on the line itself.
        ...labelOf(label?.value ?? c.value), look: lookOf(c) + (label ? c.value : ''), ends: `${end(c.source)}\n${end(c.target)}`,
        route: c.points.map((p) => `${num(p.x)},${num(p.y)}`).join(' '),
        textLook: label ? lookOf(label) : null,
        textAt: label ? [label.geometry?.x, label.geometry?.offset?.x, label.geometry?.offset?.y].map(num).join() : null,
      };
    };
    const legend = [...cells.values()].filter((c) => /^legend(?:-[abet]\d+)?$/.test(c.id));
    return {
      id: pageId, name, renamed: at && at.name !== name ? at.name : null,
      items: [
        ...(page.boundaries ?? []).map((b, i) => shape('boundary', b.id, i)), ...(page.nodes ?? []).map((n, i) => shape('node', n.id, i)),
        ...(page.edges ?? []).map(edge), ...['title', 'subtitle'].filter((key) => page[key]).map((key) => shape(key, key, 0)),
        legend.length ? { kind: 'legend', id: 'legend', index: 0, touched: legend.some(changed), look: legend.map(cellPrint).join() } : null,
      ].filter(Boolean),
    };
  });
}
const readerOf = (text, spec, style) => ({
  build: (s) => { const { xml, pitch } = buildDiagram(s, { style }); return { xml, pitch, pages: describePages(xml, s) }; },
  file: () => describePages(text, spec),
  added: ({ xml }) => droppedCells(text, xml),
});

// The carried spec with what was moved, resized or relabelled in an editor
// folded in (#494), or null when the file records no build to compare it with.
export const withEdits = (text, { style } = {}) => (recordOf(text).size ? foldEdits(specOf(text), readerOf(text, specOf(text), style)) : null);

// The changed cells this build does not draw as the file has them: an edit its
// spec already holds is not replaced, so there is nothing to say about it.
function replacedCells(oldText, { xml }, spec, style) {
  const changed = changedCells(oldText);
  const before = changed.length ? specOf(oldText) : null;
  if (!before) return changed;
  let edits;
  try { edits = readEdits(before, readerOf(oldText, before, style)); } catch { return changed; }
  const kept = new Set(carriedBy(edits, describePages(xml, spec)));
  return changed.filter((c) => {
    const mine = edits.filter((e) => e.page === c.page && e.id === c.id.replace(/-lbl$/, ''));
    // A connector with no edit of its own only followed a shape that moved.
    return mine.length ? !mine.every((e) => kept.has(e)) : !c.line;
  });
}

const USAGE = 'usage: build-diagram.mjs <spec.json> --out <file.drawio> [--keep-backups N] [--defaults]\n'
  + '       build-diagram.mjs --print-style [--verbose] [--defaults]';

// styleSummary() says where the style came from and what it changed, and
// loadStyleOrWarn() warns once about an override it ignores; both are shared with
// Excalidraw's build, in lib/style-layer.mjs.
function main(argv) {
  const { options, positionals } = parseCliOrExit(argv, {
    values: { '--out': null, '--keep-backups': null }, switches: ['--defaults', '--print-style', '--verbose'],
  }, USAGE);
  if (options.verbose && !options['print-style']) exitUsage('--verbose applies to --print-style', USAGE);
  if (options['print-style']) {
    if (positionals.length || options.out !== undefined || options['keep-backups'] !== undefined) {
      exitUsage('--print-style builds nothing, so it takes no spec, --out or --keep-backups', USAGE);
    }
    const style = loadStyleOrWarn(Boolean(options.defaults));
    console.log(JSON.stringify(options.verbose ? { store: engineStore('drawio'), ...styleSummary(style, { full: true }) } : printedStyle(style), null, 2));
    return;
  }
  if (positionals.length !== 1) {
    exitUsage(positionals.length ? `expected one spec file, got ${positionals.length}` : 'expected a spec file', USAGE);
  }
  if (!options.out) exitUsage('--out <file.drawio> is required', USAGE);
  const [specPath] = positionals;
  const { out } = options;
  const outBad = outProblem(out, { inputs: [specPath], exts: ['.drawio', '.dio', '.xml'], install: !options.defaults });
  if (outBad) exitUsage(outBad, USAGE);
  const keep = options['keep-backups'] ?? String(DEFAULT_KEEP_BACKUPS);
  if (!/^\d+$/.test(keep) || !Number.isSafeInteger(Number(keep))) {
    exitUsage(`--keep-backups expects how many backups to keep, a whole number (0 keeps all), got ${keep}`, USAGE);
  }

  // One line, not a stack trace: the message never quotes the spec's content.
  let spec;
  try {
    spec = readJson(specPath);
  } catch (error) {
    exitUsage(error.code === 'ENOENT' ? `no spec file at ${specPath}`
      : error instanceof SyntaxError ? `${specPath} is not valid JSON`
        : `cannot read spec ${specPath}: ${error.code ?? error.message}`);
  }
  const style = loadStyleOrWarn(Boolean(options.defaults));
  let built;
  try {
    built = buildDiagram(spec, { style });
  } catch (error) {
    if (!(error instanceof SpecError)) throw error;
    // Refused before the backup and the write, so an existing file is untouched.
    console.error(JSON.stringify({ ok: false, spec: specPath, wrote: null, errors: error.errors }, null, 2));
    process.exit(1);
  }
  const { xml, report } = built;
  // A missing output folder is created, not reported as a stack trace (#113).
  mkdirSync(dirname(out), { recursive: true });
  const foreign = replacesForeign(out, isArkitectDrawio);
  // A file someone added to since it was built: name what this build drops,
  // and keep the backup that holds it out of retention (#376). Draw.io Desktop
  // drops the mark on save but keeps cell ids, so a file only opened and saved
  // drops nothing, and its backup is pruned as usual. A cell restyled or moved
  // there is named the same way (#403).
  let dropped = [];
  let changed = [];
  if (existsSync(out)) {
    try {
      const old = readFileSync(out, 'utf8');
      dropped = droppedCells(old, xml);
      changed = replacedCells(old, built, spec, style).filter((c) => !dropped.some((d) => d.id === c.id));
    } catch { /* a page it cannot read drops nothing it can name */ }
  }
  const backup = backupExisting(out, { kept: dropped.length + changed.length > 0 });
  writeFileSync(out, xml);
  if (foreign) report.notes.unshift(foreignNote(out, backup));
  else report.notes.unshift(...(dropped.length ? [droppedNote(out, backup, dropped)] : []), ...(changed.length ? [changedNote(out, backup, changed)] : []));
  // A backup that git would commit, said once and only then (#497).
  const unignored = unignoredBackupNote(out, backup);
  if (unignored) report.notes.push(unignored);
  // A README picture rendered from the file this build replaced still holds that diagram (#480).
  report.notes.push(...staleImageNotes(out, 'drawio', (bytes) => { const held = diagramInImage(bytes); return held == null ? null : held === xml; }, { pages: parseMxfile(xml).pages.length }));
  // Only once the new file is written: a failed write keeps every backup (#49).
  const pruned = pruneBackups(out, { keep: Number(keep) });

  const printed = {
    wrote: out, bytes: Buffer.byteLength(xml), backup, pruned,
    icons: {
      resolved: report.used.length,
      missing: report.missing,
      ambiguous: report.ambiguous,
      needsFetch: report.needsFetch,
      sameArtwork: report.sameArtwork,
      lifecycle: report.lifecycle,
      ...(spec.context?.packs ? { contextPacks: spec.context.packs } : {}),
    },
    logos: { embedded: report.logos.length, missing: report.missingLogos, opaqueBackground: report.opaqueLogos },
    // Only where the builder chose the cells (#495).
    ...(report.layout ? { layout: report.layout, grid: report.grid } : {}),
    // Drawn, but not as the spec said. Treat it like an unresolved icon: fix the
    // kind and rebuild, or say why it stays (#48).
    unknownKinds: report.unknownKinds,
    // Written, and not drawn at all: a key this builder has no use for. Same
    // treatment - fix it or report it; do not let it stand as done (#205).
    unknownFields: report.unknownFields,
    // A plain box laid over nodes it does not own, or sized in grid cells.
    // Drawn as asked; fix it or say why it stays (#204).
    looksLikeBoundary: report.looksLikeBoundary,
    // A plain box whose label names a product with a bundled mark: drawn as
    // text. Paste an entry's `replace` over its node, or say why it stays text
    // (#240, #287).
    namesAProduct: report.namesAProduct,
    notes: report.notes,
    // Which style drew this: the house style, or this install's override (#89).
    style: styleSummary(style),
  };
  // The file as written, checked as `validate` checks it, and every line above
  // that needs acting on, in one list (#437).
  const validated = validateFile(out);
  console.log(JSON.stringify({ ...printed, validate: verdict(validated), todo: todoOf(printed, validated, RESTATED) }, null, 2));
}

if (process.argv[1] && process.argv[1].endsWith('build-diagram.mjs')) main(process.argv.slice(2));
