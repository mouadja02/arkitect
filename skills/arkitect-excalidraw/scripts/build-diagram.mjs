#!/usr/bin/env node
// Assemble a native, editable .excalidraw scene from a compact JSON spec.
//
//   node build-diagram.mjs spec.json --out architecture.excalidraw
//
// The spec is a column/row grid: nodes name a column and a row, boundaries wrap
// whatever sits inside them, and arrows are bound to real elements so dragging a
// box in the app keeps the wiring. Everything the generator emits uses
// Excalidraw's own vocabulary - default palette, its four font sizes, its three
// stroke widths, real frames, real bound labels - so the result is a scene
// somebody could plausibly have drawn by hand, not an import.
//
// An existing target is never overwritten silently; a timestamped sibling
// backup is written first.
//
// The style is this install's (#90): the shipped tokens in lib/style-tokens.mjs,
// with the person's own override merged in by the CLI. buildDiagram() never
// reads the override itself.
//
//   node build-diagram.mjs spec.json --out a.excalidraw --defaults   the house style, ignoring the override
//   node build-diagram.mjs --print-style                             what a build would use

import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import {
  emptyScene, writeScene, backupExisting, pruneBackups, DEFAULT_KEEP_BACKUPS, reindex,
  rectangle, ellipse, diamond, line, arrow, text, frame, image as imageEl,
  bindLabel, bindArrow, canBind, cloneElements, fillMark, isHatched, HATCH_IS_DRAWING, bbox, elementBox, translate, scaleElements,
  addFile, newId, newSeed, measureText, wrapText,
  PALETTE, CANVAS_BG, FONT, FONT_FAMILY, STROKE_WIDTH, ROUGHNESS, ROUND, EDGE_POINT,
  normalizeName, parseCliOrExit, exitUsage, readProblem, withSeed, parseSeed, SPEC_KEY, sceneInImage,
} from './lib/excalidraw-core.mjs';
export { SPEC_KEY };
import { resolveIcon, unattended } from './find-icon.mjs';
import { connectorCrossings, crossesBorder, segmentHitsBox, STROKE_STYLES, FILL_STYLES, ARROWHEADS, OLD_ARROWHEADS, RESTATED, validateFile } from './validate-excalidraw.mjs';
import { todoOf, verdict, cap } from '../../arkitect-drawio/scripts/lib/todo.mjs';
import { engineStore } from '../../arkitect-drawio/scripts/lib/store.mjs';
import { staleImageNotes } from '../../arkitect-drawio/scripts/lib/embedded-images.mjs';
import { outProblem, replacesForeign, foreignNote, droppedNote, changedNote, unignoredBackupNote } from '../../arkitect-drawio/scripts/lib/backups.mjs';
import { readJson } from '../../arkitect-drawio/scripts/lib/read-json.mjs';
import { looksLikeBoundary } from '../../arkitect-drawio/scripts/lib/fake-boundaries.mjs';
import { strayMembers, strayNote } from '../../arkitect-drawio/scripts/lib/stray-members.mjs';
import { autoPlace } from '../../arkitect-drawio/scripts/lib/auto-place.mjs';
import { namedProducts } from '../../arkitect-drawio/scripts/lib/named-products.mjs';
import { iconKind, unusedIcon } from '../../arkitect-drawio/scripts/lib/icon-kind.mjs';
import { fitCell } from '../../arkitect-drawio/scripts/lib/drawio-core.mjs';
import { routeThrough, crosses, lengthOf, detour, lanes, near } from '../../arkitect-drawio/scripts/lib/routes.mjs';
import {
  numberProblems, defaulted, gridProblems, nonFiniteBoxes,
  FINITE, POSITIVE, NON_NEGATIVE, SPAN,
} from '../../arkitect-drawio/scripts/lib/spec-numbers.mjs';
import { textProblems, numbersAsText } from '../../arkitect-drawio/scripts/lib/spec-text.mjs';
import { command } from '../../arkitect-drawio/scripts/lib/command.mjs';
import { foldEdits, readEdits, carriedBy } from '../../arkitect-drawio/scripts/lib/fold-edits.mjs';
import { STYLE, HOUSE_ACCENTS, resolveStyle, loadStyleOrWarn, styleSummary, printedStyle } from './lib/style-tokens.mjs';

// ---------------------------------------------------------------- style

// STYLE, HOUSE_ACCENTS and the connector kinds live in lib/style-tokens.mjs,
// with the rules an override must meet.
export { STYLE, T, HOUSE_ACCENTS, EDGE_KINDS, resolveStyle, loadStyle, validateOverrides } from './lib/style-tokens.mjs';

// Node kinds the builder draws. Any other kind still draws, as a plain
// rectangle, and is named in the build report so a typo cannot silently change
// the diagram (#48).
export const NODE_KINDS = ['box', 'round', 'ellipse', 'diamond', 'cylinder', 'actor', 'note', 'text', 'icon', 'placeholder'];
const BOUNDARY_KINDS = ['scope', 'frame'];

// Every key each part of a spec may carry. An unknown key is not a broken
// spec - one written against a field this builder does not have yet still has
// to build - so it is reported rather than refused. What it must never be is
// silent: an agent that writes a field and is told nothing believes it took
// effect, and the diagram it describes is not the diagram it got (#205).
const BOUNDARY_FIELDS = ['id', 'label', 'kind', 'parent', 'col', 'row', 'cols', 'rows',
  'padLeft', 'padRight', 'padTop', 'padBottom', 'color', 'accent', 'dashed', 'fill',
  'fontSize', 'labelPlacement', 'roughness', 'strokeStyle', 'strokeWidth'];
const NODE_FIELDS = ['id', 'label', 'kind', 'parent', 'col', 'row', 'width', 'height',
  'icon', 'size', 'sublabel', 'accent', 'align', 'fill', 'fillStyle', 'fontFamily',
  'fontSize', 'labelColor', 'roughness', 'strokeStyle', 'strokeWidth'];
const EDGE_FIELDS = ['id', 'kind', 'from', 'to', 'label', 'route', 'routing', 'gap',
  'color', 'endArrowhead', 'startArrowhead', 'labelBound', 'labelColor', 'labelSize',
  'roughness', 'strokeStyle', 'strokeWidth'];

// A raw style string is what an agent reaches for when it wants something the
// house style will not give it, and it is the one field worth answering rather
// than only naming.
const FIELD_HINTS = {
  style: 'not a field: the look comes from `kind`, and from accent, fill, strokeWidth or roughness',
  note: 'not a field: a note is a node with kind "note"',
  text: 'not a field: the caption is `label`, and a paragraph is a node with kind "text"',
};

// What the spec itself may carry. A misspelled `edges` dropped every arrow in
// silence (#221). A key starting with `_` is a comment: the committed templates
// use `_comment`, and agents copy them.
const SPEC_FIELDS = ['title', 'layout', 'style', 'canvasBackground', 'boundaries', 'nodes', 'edges',
  'legend', 'legendX', 'legendY'];
const SPEC_HINTS = {
  edge: 'not a field: arrows go in `edges`',
  node: 'not a field: nodes go in `nodes`',
  boundary: 'not a field: boundaries go in `boundaries`',
  pages: 'not a field: an Excalidraw scene is one canvas; build one file per page, '
    + 'or draw them on one canvas (pattern 5, current vs proposed; pattern 16, section divider)',
  context: 'not read here: pick an icon by its exact id, e.g. "drawio:aws/aws-lambda"',
};

// What `layout` and `style` may carry. `layout.colPich` moved nothing and was
// named nowhere (#393). `style` takes the tokens `--print-style` lists.
const LAYOUT_FIELDS = ['originX', 'originY', 'colPitch', 'rowPitch', 'cell', 'route'];

// The values the router knows (#380); the scene's own are the validator's.
const ROUTES = ['auto', 'straight', 'elbow', 'avoid'];
const ROUTINGS = ['elbow', 'points'];
// The fields that hold text a scene draws (#488).
const TEXT_FIELDS = { spec: ['title'], boundaries: ['label'], nodes: ['label', 'sublabel'], edges: ['label'] };
// #rgb, #rgba, #rrggbb or #rrggbbaa: what a CSS colour string in a scene may be.
const HEX_COLOUR = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function unknownFields(spec, styleFields = Object.keys(STYLE)) {
  const out = [];
  const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  if (isObject(spec)) {
    for (const key of Object.keys(spec)) {
      if (key.startsWith('_') || SPEC_FIELDS.includes(key)) continue;
      out.push({ field: key, value: spec[key], valid: SPEC_FIELDS, ...(SPEC_HINTS[key] ? { hint: SPEC_HINTS[key] } : {}) });
    }
    for (const [part, valid] of [['layout', LAYOUT_FIELDS], ['style', styleFields]]) {
      if (!isObject(spec[part])) continue;
      for (const key of Object.keys(spec[part])) {
        if (key.startsWith('_') || valid.includes(key)) continue;
        out.push({ field: `${part}.${key}`, value: spec[part][key], valid });
      }
    }
  }
  for (const [part, valid] of [['boundaries', BOUNDARY_FIELDS], ['nodes', NODE_FIELDS], ['edges', EDGE_FIELDS]]) {
    const list = isObject(spec) && Array.isArray(spec[part]) ? spec[part] : [];
    for (const [i, item] of list.entries()) {
      if (!isObject(item)) continue;
      for (const key of Object.keys(item)) {
        if (valid.includes(key)) continue;
        out.push({
          field: `${part}[${i}].${key}`, value: item[key], valid,
          ...(FIELD_HINTS[key] ? { hint: FIELD_HINTS[key] } : {}),
        });
      }
    }
  }
  return out;
}

function accentOf(name) {
  if (!name) return { stroke: PALETTE.black.stroke, bg: 'transparent' };
  if (typeof name === 'object') return { stroke: name.stroke ?? PALETTE.black.stroke, bg: name.bg ?? 'transparent' };
  if (PALETTE[name]) return PALETTE[name];
  if (HOUSE_ACCENTS[name]) return HOUSE_ACCENTS[name];
  if (/^#[0-9a-fA-F]{6}$/.test(name)) return { stroke: name, bg: 'transparent' };
  return { stroke: PALETTE.black.stroke, bg: 'transparent' };
}

// ---------------------------------------------------------------- geometry

// `under` is the caption and sublabel below the shape, { drop, width }, and
// can be wider than it. A route that runs down into them leaves past them,
// not through them (#314).
function anchorOn(box, towards, gap, under = null) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const dx = towards.x - cx;
  const dy = towards.y - cy;
  // Centres a rounding error apart are one centre: past this, exit() below is
  // Infinity on both axes and the point comes out NaN (#532).
  if (Math.abs(dx) <= 1e-6 && Math.abs(dy) <= 1e-6) return { x: cx, y: cy };
  const exit = (halfW, halfH) => Math.min(
    Math.abs(dx) > 1e-6 ? halfW / Math.abs(dx) : Infinity,
    Math.abs(dy) > 1e-6 ? halfH / Math.abs(dy) : Infinity,
  );
  let scale = exit(box.width / 2 + gap, box.height / 2 + gap);
  if (under?.drop && dy > 1e-6) {
    const past = exit(under.width / 2 + gap, box.height / 2 + under.drop + gap);
    if (past > box.height / 2 / dy) scale = Math.max(scale, past);
  }
  return { x: cx + dx * scale, y: cy + dy * scale };
}

// The point half way along a polyline by length, and the unit direction of
// the segment it lands on. Taking the middle vertex instead puts an edge
// caption at the end of the first leg, which on an L-shaped route is up
// against the source. A label is longer than a short jog, and beside one it
// sat on the runs either side, so when the segment is shorter than `room`
// asks the middle of the longest one is used instead.
function polylineMidpoint(pts, room = () => 0) {
  const seg = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const len = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    seg.push(len);
    total += len;
  }
  if (!total) return { x: pts[0].x, y: pts[0].y, dir: { x: 1, y: 0 } };
  const at = (i, t) => {
    const a = pts[i];
    const b = pts[i + 1];
    const dir = seg[i] ? { x: (b.x - a.x) / seg[i], y: (b.y - a.y) / seg[i] } : { x: 1, y: 0 };
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, dir, from: t * seg[i], to: (1 - t) * seg[i] };
  };
  let walked = 0;
  for (let i = 0; i < seg.length; i++) {
    if (walked + seg[i] >= total / 2) {
      const mid = at(i, seg[i] ? (total / 2 - walked) / seg[i] : 0);
      if (seg[i] >= room(mid.dir)) return mid;
      const longest = seg.indexOf(Math.max(...seg));
      return at(longest, 0.5);
    }
    walked += seg[i];
  }
  const last = pts[pts.length - 1];
  return { x: last.x, y: last.y, dir: { x: 1, y: 0 } };
}

// Which side of each shape a route leaves from and arrives at, as the middle
// of that side in Excalidraw's normalised [u, v].
function edgePointsBetween(a, b) {
  const dx = (b.x + b.width / 2) - (a.x + a.width / 2);
  const dy = (b.y + b.height / 2) - (a.y + a.height / 2);
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? [EDGE_POINT.right, EDGE_POINT.left]
      : [EDGE_POINT.left, EDGE_POINT.right];
  }
  return dy >= 0
    ? [EDGE_POINT.bottom, EDGE_POINT.top]
    : [EDGE_POINT.top, EDGE_POINT.bottom];
}

// Straight when the two shapes share a centre line, elbowed otherwise. An
// architecture reads better with square corners; a diagonal across three
// columns reads as noise.
function routePoints(a, b, mode, gap, [underA, underB] = []) {
  const ca = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
  const cb = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  const alignedY = Math.abs(ca.y - cb.y) < 12;
  const alignedX = Math.abs(ca.x - cb.x) < 12;
  const effective = mode === 'auto' || !mode
    ? (alignedX || alignedY ? 'straight' : 'elbow')
    : mode;

  if (effective === 'straight') {
    return [anchorOn(a, cb, gap, underA), anchorOn(b, ca, gap, underB)];
  }

  const horizontalFirst = Math.abs(cb.x - ca.x) >= Math.abs(cb.y - ca.y);
  if (horizontalFirst) {
    const midX = (ca.x + cb.x) / 2;
    const start = anchorOn(a, { x: cb.x, y: ca.y }, gap, underA);
    const end = anchorOn(b, { x: ca.x, y: cb.y }, gap, underB);
    return [start, { x: midX, y: start.y }, { x: midX, y: end.y }, end];
  }
  // Between the ports, not the centres: a port under a caption is lower.
  const start = anchorOn(a, { x: ca.x, y: cb.y }, gap, underA);
  const end = anchorOn(b, { x: cb.x, y: ca.y }, gap, underB);
  const midY = (start.y + end.y) / 2;
  return [start, { x: start.x, y: midY }, { x: end.x, y: midY }, end];
}

// The side of its node a route's end is on: the one it lies furthest outside.
function sideOf(p, box) {
  const out = {
    right: p.x - (box.x + box.width), left: box.x - p.x,
    bottom: p.y - (box.y + box.height), top: box.y - p.y,
  };
  return Object.keys(out).reduce((m, k) => (out[k] > out[m] ? k : m));
}

// The normalised [u, v] Excalidraw stores on an elbow arrow's binding, taken
// from where the route actually meets its node, on the element the arrow is
// bound to. That element can be taller than the shape, with the caption
// under it (#314), so a side's middle is not always 0.5.
function fixedOn(host, p, side) {
  const r = (v) => Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;
  const u = r((p.x - host.x) / host.width);
  const v = r((p.y - host.y) / host.height);
  return { left: [0, v], right: [1, v], top: [u, 0], bottom: [u, 1] }[side];
}

// Ends that meet at one point of one side read as one line: two flows out of
// one port, or a request and its reply, drawn as a single edge (#313). They
// are spread along the side, ordered by where each edge goes so they do not
// cross, as the Draw.io builder does (#246). Wider apart than Draw.io's 16px,
// which puts two 4px arrowheads on top of each other.
const SPREAD = 28;
const SIDE_MARGIN = 12;

// plans: [{ e, pts, corner }], changed in place. A straight level edge whose
// one end moved takes the other end with it when that stays on its side, and
// gets a jog in the middle when it cannot.
function spreadEnds(plans, geom) {
  const axis = (side) => (side === 'left' || side === 'right' ? 'y' : 'x');
  const size = (k) => (k === 'y' ? 'height' : 'width');
  const centre = (box, k) => box[k] + box[size(k)] / 2;
  const bySide = new Map();
  plans.forEach((p, i) => {
    if (p.corner !== null) return;
    for (const [end, node, pt, other] of [['start', p.e.from, p.pts[0], p.e.to], ['end', p.e.to, p.pts.at(-1), p.e.from]]) {
      const side = sideOf(pt, geom.get(node));
      const key = `${node}\u0000${side}`;
      if (!bySide.has(key)) bySide.set(key, []);
      const k = axis(side);
      bySide.get(key).push({ i, end, node, k, at: pt[k], towards: centre(geom.get(other), k) });
    }
  });
  const moved = new Map();
  for (const ends of bySide.values()) {
    const groups = [];
    for (const x of [...ends].sort((m, n) => m.at - n.at)) {
      const last = groups.at(-1);
      if (last && Math.abs(last[0].at - x.at) < 2) last.push(x); else groups.push([x]);
    }
    for (const g of groups) {
      if (g.length < 2) continue;
      const { k, node } = g[0];
      const box = geom.get(node);
      const len = box[size(k)];
      const step = Math.max(0, Math.min(SPREAD, (len - 2 * SIDE_MARGIN) / (g.length - 1)));
      g.sort((m, n) => m.towards - n.towards || m.i - n.i || (m.end === 'start' ? -1 : 1));
      g.forEach((x, n) => {
        const at = g[0].at + (n - (g.length - 1) / 2) * step;
        moved.set(`${x.i}:${x.end}`, Math.min(box[k] + len - 6, Math.max(box[k] + 6, at)));
      });
    }
  }
  plans.forEach((p, i) => {
    const s = moved.get(`${i}:start`);
    const t = moved.get(`${i}:end`);
    if (s === undefined && t === undefined) return;
    const { pts } = p;
    const [a, b] = [pts[0], pts.at(-1)];
    const k = axis(sideOf(a, geom.get(p.e.from)));
    const level = pts.length === 2 && k === axis(sideOf(b, geom.get(p.e.to))) && Math.abs(a[k] - b[k]) < 1;
    if (!level) {
      if (s !== undefined) { a[k] = s; if (pts.length > 2) pts[1][k] = s; }
      const kb = axis(sideOf(b, geom.get(p.e.to)));
      if (t !== undefined) { b[kb] = t; if (pts.length > 2) pts.at(-2)[kb] = t; }
      return;
    }
    const fits = (v, id) => { const box = geom.get(id); return v >= box[k] + 6 && v <= box[k] + box[size(k)] - 6; };
    const sa = s ?? (fits(t, p.e.from) ? t : a[k]);
    const tb = t ?? (fits(s, p.e.to) ? s : b[k]);
    a[k] = sa;
    b[k] = tb;
    if (Math.abs(sa - tb) < 1) return;
    const o = k === 'y' ? 'x' : 'y';
    const mid = (a[o] + b[o]) / 2;
    pts.splice(1, 0, { [o]: mid, [k]: sa }, { [o]: mid, [k]: tb });
    p.jogged = true;
  });
}

// An edge from a node to itself goes over one of its corners, in this order.
// Each loop needs a corner of its own: the app re-routes an elbow arrow with
// the same clearance every time, so two loops sharing a corner merge on the
// first drag (#159). A loop leaves a side a little off its middle and comes
// back into the top or bottom, clear of the points other edges bind to.
export const LOOP_CORNERS = [
  { start: [1, 0.3], end: [0.7, 0] },
  { start: [0, 0.3], end: [0.3, 0] },
  { start: [1, 0.7], end: [0.7, 1] },
  { start: [0, 0.7], end: [0.3, 1] },
];
// What Excalidraw's router leaves between an elbow arrow and its shape, so the
// first drag in the app does not move the loop.
const LOOP_CLEARANCE = 42;

function loopPoints(box, corner, gap, drop = 0) {
  const { start: [su, sv], end: [eu, ev] } = LOOP_CORNERS[corner];
  const out = su === 1 ? 1 : -1;
  const down = ev === 1 ? 1 : -1;
  const side = box.x + box.width * su;
  const edge = box.y + box.height * ev + (ev === 1 ? drop : 0);
  const s = { x: side + out * gap, y: box.y + box.height * sv };
  const e = { x: box.x + box.width * eu, y: edge + down * gap };
  const cx = side + out * LOOP_CLEARANCE;
  const cy = edge + down * LOOP_CLEARANCE;
  return [s, { x: cx, y: s.y }, { x: cx, y: cy }, { x: e.x, y: cy }, e];
}

// route: "avoid" (#124): a detour round every other node, its caption and
// sublabel, each scope's name and any boundary holding neither end, for an
// edge whose own route crosses one.
// Tried from the sides the edge would use, then over the top and under the
// bottom (or round either side); the fewest turns win, then the shortest.
// Null when nothing gets through, and the crossing is reported as before.
const AVOID_MARGIN = LOOP_CLEARANCE;   // the app's own clearance, so a drag keeps the lane

function sidesBetween(a, b) {
  const [s, e] = edgePointsBetween(a, b);
  const name = (pt) => Object.keys(EDGE_POINT).find((k) => EDGE_POINT[k] === pt);
  return [name(s), name(e)];
}

// Two runs on one line read as one edge; two that meet at a point share a
// port, as edges out of one side always have.
const RUN_CLEAR = 8;
const meets = (m, n) => m.some((a) => n.some((b) => Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1));
function alongside([p, q], [r, t]) {
  const flat = (m, n) => Math.abs(m.y - n.y) < 1;
  const upright = (m, n) => Math.abs(m.x - n.x) < 1;
  const shared = (lo1, hi1, lo2, hi2) => Math.min(hi1, hi2) - Math.max(lo1, lo2) > RUN_CLEAR;
  if (flat(p, q) && flat(r, t)) return Math.abs(p.y - r.y) < RUN_CLEAR
    && shared(Math.min(p.x, q.x), Math.max(p.x, q.x), Math.min(r.x, t.x), Math.max(r.x, t.x));
  if (upright(p, q) && upright(r, t)) return Math.abs(p.x - r.x) < RUN_CLEAR
    && shared(Math.min(p.y, q.y), Math.max(p.y, q.y), Math.min(r.y, t.y), Math.max(r.y, t.y));
  return false;
}

function avoidRoute(a, b, gap, blocks, lanesFrom, [underA, underB], runs) {
  const port = (box, side, drop) => ({
    left: { x: box.x - gap, y: box.y + box.height / 2, vertical: false },
    right: { x: box.x + box.width + gap, y: box.y + box.height / 2, vertical: false },
    top: { x: box.x + box.width / 2, y: box.y - gap, vertical: true },
    bottom: { x: box.x + box.width / 2, y: box.y + box.height + drop + gap, vertical: true },
  })[side];
  const clear = (segs) => !blocks.some((r) => segs.some((sg) => crosses(sg, r)))
    && !runs.some((u) => segs.some((sg) => alongside(sg, u) && !meets(sg, u)));
  const [s0, s1] = sidesBetween(a, b);
  const pairs = s0 === 'left' || s0 === 'right'
    ? [[s0, s1], ['top', 'top'], ['bottom', 'bottom']]
    : [[s0, s1], ['left', 'left'], ['right', 'right']];
  // Lanes from every block first. A band as wide as the drawing, a
  // cross-cutting row along the bottom, then leaves no free stretch on its
  // axis but the two outside the whole drawing, and the detour gave up (#319);
  // so failing that, lanes from only the blocks beside the corridor between
  // the two ports.
  const everywhere = [lanes(lanesFrom, 'x', AVOID_MARGIN), lanes(lanesFrom, 'y', AVOID_MARGIN)];
  const beside = (x0, x1, y0, y1) => [
    lanes(lanesFrom.filter((r) => r.y < y1 && r.y + r.height > y0), 'x', AVOID_MARGIN),
    lanes(lanesFrom.filter((r) => r.x < x1 && r.x + r.width > x0), 'y', AVOID_MARGIN),
  ];
  for (const lanesFor of [() => everywhere, beside]) {
    let best = null;
    for (const [es, ns] of pairs) {
      const ex = port(a, es, underA.drop); const en = port(b, ns, underB.drop);
      const [x0, x1] = [ex.x, en.x].sort((m, n) => m - n);
      const [y0, y1] = [ex.y, en.y].sort((m, n) => m - n);
      const [xs, ys] = lanesFor(x0, x1, y0, y1);
      const via = detour(ex, en, es, ns, clear, near(xs, x0, x1), near(ys, y0, y1));
      if (!via) continue;
      const pts = [ex, ...via, en];
      const len = lengthOf(routeThrough(ex, via, en));
      if (!best || pts.length < best.pts.length || (pts.length === best.pts.length && len < best.len)) {
        best = { pts, len, sides: [es, ns] };
      }
    }
    if (best) return best;
  }
  return null;
}

// ---------------------------------------------------------------- node shapes

// An empty slot where a product's mark should go, for a component no bundled
// library covers. Deliberately loud: a dotted violet square with a "?" in it,
// grouped so it can be selected and deleted in one click once the real icon has
// been dropped on top. Borrowing a different product's mark instead, or quietly
// drawing a grey box, is how a wrong diagram gets shipped.
export const PLACEHOLDER = { stroke: '#6741d9', bg: '#f3f0ff' };

export function iconPlaceholder(x, y, size = 100) {
  const group = newId();
  const r = rectangle({
    x, y, width: size, height: size,
    strokeColor: PLACEHOLDER.stroke,
    backgroundColor: PLACEHOLDER.bg,
    fillStyle: 'solid',
    strokeWidth: STROKE_WIDTH.bold,
    strokeStyle: 'dotted',
    roughness: ROUGHNESS.artist,
    roundness: ROUND,
    groupIds: [group],
  });
  const mark = '?';
  const fontSize = Math.round(size * 0.42);
  const m = measureText(mark, fontSize, FONT_FAMILY.hand);
  const q = text({
    text: mark, fontSize, fontFamily: FONT_FAMILY.hand, textAlign: 'center',
    strokeColor: PLACEHOLDER.stroke,
    width: m.width, height: m.height,
    x: Math.round(x + (size - m.width) / 2),
    y: Math.round(y + (size - m.height) / 2),
    groupIds: [group],
  });
  return { elements: [r, q], anchor: r, group };
}

// ---------------------------------------------------------------- shapes

// Excalidraw has no cylinder primitive and cannot clip, so a stack of rectangle
// and ellipses leaves the back half of the bottom ellipse drawn across the body.
// The silhouette is traced as one closed polygon instead, with the lid on top.
function cylinder(x, y, w, h, look) {
  const capH = Math.min(h * 0.28, 34);
  const group = newId();
  const common = {
    strokeColor: look.stroke, backgroundColor: look.bg, fillStyle: look.fillStyle,
    strokeWidth: look.strokeWidth, roughness: look.roughness, groupIds: [group],
  };

  const arc = (cx, cy, rx, ry, from, to, steps = 14) => {
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const t = from + ((to - from) * i) / steps;
      pts.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]);
    }
    return pts;
  };

  const rx = w / 2;
  const ry = capH / 2;
  // Left side down, bottom arc bulging down, right side up, top arc bulging up
  // back to the start. Each arc already begins on the previous point, so its
  // first sample is dropped.
  const silhouette = [
    [0, ry],
    [0, h - ry],
    ...arc(rx, h - ry, rx, ry, Math.PI, 0).slice(1),
    [w, ry],
    ...arc(rx, ry, rx, ry, 0, -Math.PI).slice(1),
  ];
  const body = line({ ...common, x, y, points: silhouette });
  const lid = ellipse({ ...common, x, y, width: w, height: capH });
  return { elements: [body, lid], labelHost: lid, group };
}

function actor(x, y, w, h, look) {
  const group = newId();
  const headR = Math.min(w, h) * 0.3;
  const common = {
    strokeColor: look.stroke, backgroundColor: look.bg, fillStyle: look.fillStyle,
    strokeWidth: look.strokeWidth, roughness: look.roughness, groupIds: [group],
  };
  const cx = x + w / 2;
  const head = ellipse({ ...common, x: cx - headR / 2, y, width: headR, height: headR });
  const spine = line({ ...common, backgroundColor: 'transparent', x: cx, y: y + headR, points: [[0, 0], [0, h * 0.4]] });
  const arms = line({ ...common, backgroundColor: 'transparent', x: cx - w * 0.28, y: y + headR + h * 0.12, points: [[0, 0], [w * 0.56, 0]] });
  const legs = line({
    ...common, backgroundColor: 'transparent',
    x: cx - w * 0.24, y: y + headR + h * 0.4,
    points: [[w * 0.24, -h * 0.02], [0, h * 0.3], [w * 0.24, -h * 0.02], [w * 0.48, h * 0.3]],
  });
  return { elements: [head, spine, arms, legs], labelHost: null, group };
}

// ---------------------------------------------------------------- spec checks

// A spec is checked before anything is built, backed up or written (#36). A typo
// in an edge endpoint used to drop the connection and still produce a scene that
// validated. Every problem is collected, so one run lists them all, each naming
// its field.
export class SpecError extends Error {
  constructor(errors) {
    super(`invalid spec:\n  ${errors.join('\n  ')}`);
    this.name = 'SpecError';
    this.errors = errors;
  }
}

// Coordinates may be fractional or negative; sizes, spans and pitches may not.
const LAYOUT_NUMBERS = { originX: FINITE, originY: FINITE, colPitch: POSITIVE, rowPitch: POSITIVE, cell: POSITIVE };
const STYLE_NUMBERS = {
  ...LAYOUT_NUMBERS, nodeWidth: POSITIVE, nodeHeight: POSITIVE, iconSize: POSITIVE,
  captionSize: POSITIVE, captionGap: NON_NEGATIVE, fontFamily: POSITIVE, bodyFontFamily: POSITIVE,
  strokeWidth: POSITIVE, edgeStrokeWidth: POSITIVE, boundaryStrokeWidth: POSITIVE, roughness: NON_NEGATIVE,
};
const BOUNDARY_NUMBERS = {
  col: FINITE, row: FINITE, cols: SPAN, rows: SPAN,
  padLeft: NON_NEGATIVE, padTop: NON_NEGATIVE, padRight: NON_NEGATIVE, padBottom: NON_NEGATIVE,
  fontSize: POSITIVE, strokeWidth: POSITIVE, roughness: NON_NEGATIVE,
};
const NODE_NUMBERS = {
  col: FINITE, row: FINITE, width: POSITIVE, height: POSITIVE, size: POSITIVE,
  fontSize: POSITIVE, fontFamily: POSITIVE, strokeWidth: POSITIVE, roughness: NON_NEGATIVE,
};
const EDGE_NUMBERS = { gap: NON_NEGATIVE, labelSize: POSITIVE, strokeWidth: POSITIVE, roughness: NON_NEGATIVE };

export function validateSpec(spec) {
  const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  if (!isObject(spec)) return ['spec: expected a JSON object'];
  const errors = [];
  const show = (v) => JSON.stringify(v);
  const listOf = (key) => {
    if (spec[key] === undefined) return [];
    if (Array.isArray(spec[key])) return spec[key];
    errors.push(`${key}: expected an array`);
    return [];
  };
  const boundaries = listOf('boundaries');
  const nodes = listOf('nodes');
  const edges = listOf('edges');

  // A spec that draws nothing built an empty scene that validated: Draw.io's
  // `pages`, or a misspelled `nodes`, dropped every component (#433). A spec
  // of boundaries alone still builds: the pattern fragments are some.
  if (['nodes', 'boundaries'].every((key) => spec[key] === undefined || (Array.isArray(spec[key]) && !spec[key].length))) {
    const why = ['pages', 'node'].filter((key) => spec[key] !== undefined);
    errors.push(`nodes: the spec draws nothing; ${why.length
      ? why.map((key) => `\`${key}\` is ${SPEC_HINTS[key]}`).join('; ')
      : 'list each component in `nodes`'}`);
  }

  // One id space: an edge or a parent naming an id must mean exactly one thing.
  const declaredBy = new Map();
  const declare = (field, item) => {
    if (!isObject(item)) { errors.push(`${field}: expected an object`); return; }
    if (typeof item.id !== 'string' || !item.id) { errors.push(`${field}.id: expected a non-empty string`); return; }
    if (declaredBy.has(item.id)) errors.push(`${field}.id: ${show(item.id)} is already used by ${declaredBy.get(item.id)}`);
    else declaredBy.set(item.id, field);
  };
  boundaries.forEach((b, i) => declare(`boundaries[${i}]`, b));
  nodes.forEach((n, i) => declare(`nodes[${i}]`, n));

  const idsOf = (list) => new Set(list.filter(isObject).map((x) => x.id).filter((id) => typeof id === 'string' && id));
  const boundaryIds = idsOf(boundaries);
  const nodeIds = idsOf(nodes);

  // A boundary is sized from its children, so a parent must be a boundary.
  const checkParent = (field, item) => {
    if (item.parent === undefined || item.parent === null) return;
    if (!boundaryIds.has(item.parent)) errors.push(`${field}.parent: ${show(item.parent)} is not a boundary id`);
  };
  boundaries.forEach((b, i) => { if (isObject(b)) checkParent(`boundaries[${i}]`, b); });
  nodes.forEach((n, i) => { if (isObject(n)) checkParent(`nodes[${i}]`, n); });

  const parentOf = new Map(boundaries.filter(isObject).map((b) => [b.id, b.parent]));
  boundaries.forEach((b, i) => {
    if (!isObject(b) || !boundaryIds.has(b.id)) return;
    const chain = [b.id];
    const seen = new Set(chain);
    for (let p = parentOf.get(b.id); boundaryIds.has(p); p = parentOf.get(p)) {
      chain.push(p);
      if (p === b.id) {
        errors.push(`boundaries[${i}].parent: boundary ${show(b.id)} is nested inside itself (${chain.join(' -> ')})`);
        break;
      }
      if (seen.has(p)) break;
      seen.add(p);
    }
  });

  // Arrows bind to a node's shape; a boundary is not something an arrow can end on.
  edges.forEach((e, i) => {
    if (!isObject(e)) { errors.push(`edges[${i}]: expected an object`); return; }
    for (const end of ['from', 'to']) {
      const ref = e[end];
      if (ref === undefined || ref === null || ref === '') errors.push(`edges[${i}].${end}: missing`);
      else if (boundaryIds.has(ref) && !nodeIds.has(ref)) errors.push(`edges[${i}].${end}: ${show(ref)} is a boundary; Excalidraw connects nodes only`);
      else if (!nodeIds.has(ref)) errors.push(`edges[${i}].${end}: ${show(ref)} is not a node id`);
    }
  });
  const loops = new Map();
  edges.forEach((e, i) => {
    if (!isObject(e) || e.from !== e.to || !nodeIds.has(e.from)) return;
    loops.set(e.from, (loops.get(e.from) ?? 0) + 1);
    if (loops.get(e.from) > LOOP_CORNERS.length) {
      errors.push(`edges[${i}]: ${show(e.from)} already loops back to itself ${LOOP_CORNERS.length} times; `
        + 'each loop takes a corner of its node');
    }
  });

  // Geometry and style numbers the builder lays out with; a missing col or row
  // is 0 (#115). The style block's vocabulary is the override validator's job.
  for (const [key, rules] of [['layout', LAYOUT_NUMBERS], ['style', STYLE_NUMBERS]]) {
    if (spec[key] != null && !isObject(spec[key])) errors.push(`${key}: expected an object`);
    else if (spec[key]) errors.push(...numberProblems(key, spec[key], rules));
  }
  errors.push(...numberProblems('spec', spec, { legendX: FINITE, legendY: FINITE }));
  boundaries.forEach((b, i) => { if (isObject(b)) errors.push(...numberProblems(`boundaries[${i}]`, b, BOUNDARY_NUMBERS)); });
  nodes.forEach((n, i) => { if (isObject(n)) errors.push(...numberProblems(`nodes[${i}]`, n, NODE_NUMBERS)); });
  edges.forEach((e, i) => { if (isObject(e)) errors.push(...numberProblems(`edges[${i}]`, e, EDGE_NUMBERS)); });

  // Text a list or an object would draw as nothing or as a scene that fails (#488).
  errors.push(...textProblems('spec', spec, TEXT_FIELDS.spec));
  for (const [key, list] of [['boundaries', boundaries], ['nodes', nodes], ['edges', edges]]) {
    list.forEach((item, i) => { if (isObject(item)) errors.push(...textProblems(`${key}[${i}]`, item, TEXT_FIELDS[key])); });
  }

  return errors;
}

// ---------------------------------------------------------------- build

// `style` is a resolved style: the house style, or this install's override
// merged into it, which only the CLI loads. A spec's own `style`, `layout` and
// per-node values still win over either.
//
// With a `seed` (#119) the same spec, style and assets build the same scene
// byte for byte; without one, ids and stroke seeds are random as before.
export function buildDiagram(spec, { style = resolveStyle(), seed = null } = {}) {
  const problems = validateSpec(spec);
  if (problems.length) throw new SpecError(problems);
  if (seed != null && parseSeed(seed) === null) {
    throw new SpecError([`seed must be a whole number from 0 to 4294967295, got ${seed}`]);
  }
  // Taken before anything reads the spec, so the scene carries it as written.
  const carried = JSON.stringify(spec);
  const drawn = numbersAsText(spec, TEXT_FIELDS);
  return withSeed(seed, () => carry(assemble(drawn, style), spec, carried));
}

// The scene carries its spec, so an edit can print it, change it and rebuild
// instead of hand-writing bound scene JSON (#388). The app writes only an
// element's customData through a save, never a key at the top of the scene
// or one appState does not know, so the spec rides on the first element the
// first spec node drew, and a copy on the title or legend, or else another
// node, so deleting that node keeps it (#408). `arkitectBuilt` is what the
// build wrote: the app moves an element's version whenever it changes one, so
// a scene changed in an editor since no longer matches it. Every label in the
// spec is already in the scene.
const builtPrint = (elements) => {
  const live = elements.filter((el) => el && !el.isDeleted);
  return `${live.length}:${live.reduce((n, el) => n + (Number(el.version) || 0), 0)}`;
};
// What one element looked like when it was built, `customData.arkitect.built`,
// so a rebuild can name an element restyled or moved since (#403). The app
// recomputes some fields on its own when it opens a scene, so they are left
// out: versions and indices, a text's size and place, measured in the
// browser's font, and an arrow's route. A text counts by its words and font,
// an arrow or line by its stroke and heads, anything else by its stroke, fill
// and box too.
const LOOK = ['strokeColor', 'backgroundColor', 'fillStyle', 'strokeWidth', 'strokeStyle', 'roughness', 'opacity'];
const LINEAR = new Set(['arrow', 'line']);
const wordsOf = (el) => el.originalText ?? el.text ?? '';
function elementPrint(el) {
  const round = (n, by = 1) => Math.round((Number(n) || 0) * by) / by;
  const fields = el.type === 'text' ? [el.originalText ?? el.text, el.fontSize, el.fontFamily, el.textAlign, el.strokeColor, el.opacity]
    : LINEAR.has(el.type) ? [...LOOK.map((k) => el[k]), el.startArrowhead, el.endArrowhead]
      : [...LOOK.map((k) => el[k]), round(el.x), round(el.y), round(el.width), round(el.height), round(el.angle, 100), el.roundness?.type, el.fileId, el.name];
  return createHash('sha256').update(JSON.stringify([el.type, ...fields])).digest('base64url').slice(0, 8);
}
const entryOf = (tag) => (tag.node != null ? { id: String(tag.node), label: 'node' }
  : tag.boundary != null ? { id: String(tag.boundary), label: 'boundary' }
    : tag.edge != null ? { id: String(tag.edge), label: 'edge' } : { id: 'title or legend', label: '' });
function carry(built, spec, carried) {
  const { elements } = built.scene;
  for (const el of elements) {
    if (el.customData?.arkitect) el.customData = { ...el.customData, arkitect: { ...el.customData.arkitect, built: elementPrint(el) } };
  }
  const first = (spec.nodes ?? [])[0]?.id;
  const carrier = elements.find((el) => first != null && el.customData?.arkitect?.node === first)
    ?? elements.find((el) => el.customData?.arkitect);
  const entry = (el) => JSON.stringify(entryOf(el.customData.arkitect));
  const other = (el) => el.customData?.arkitect && entry(el) !== entry(carrier);
  const copy = carrier && (elements.find((el) => other(el) && el.customData.arkitect.chrome)
    ?? elements.find((el) => other(el) && el.customData.arkitect.node != null) ?? elements.find(other));
  for (const el of [carrier, copy]) {
    if (el) el.customData = { ...el.customData, [SPEC_KEY]: JSON.parse(carried), arkitectBuilt: builtPrint(elements) };
  }
  return built;
}
// The spec entries whose elements no longer look as the build drew them,
// `{ id, label }`, once each. A scene built before elements recorded what they
// drew names none.
export function changedElements(oldText) {
  const changed = new Map();
  for (const el of JSON.parse(oldText).elements ?? []) {
    const tag = el && typeof el === 'object' && !el.isDeleted ? el.customData?.arkitect : null;
    if (!tag || typeof tag.built !== 'string' || tag.built === elementPrint(el)) continue;
    const e = entryOf(tag);
    changed.set(JSON.stringify(e), e);
  }
  return [...changed.values()];
}
// The same fields without where an element sits, how big it is or what it says,
// which lib/fold-edits.mjs compares by themselves.
const styleOf = (el) => JSON.stringify(el.type === 'text' ? [el.type, el.fontSize, el.fontFamily, el.textAlign, el.strokeColor, el.opacity]
  : [el.type, ...LOOK.map((k) => el[k]), ...(LINEAR.has(el.type) ? [el.startArrowhead, el.endArrowhead] : [Math.round((Number(el.angle) || 0) * 100), el.roundness?.type, el.fileId])]);

const RESIZABLE = new Set(['rectangle', 'ellipse', 'diamond']);
// A scene, the file or a build, as lib/fold-edits.mjs compares them: what each
// entry of `spec` looks like. `like` is the same description of a fresh build,
// which says which of an icon's texts is its label and how many elements an
// entry has: a shape copied in the app keeps its stamp, so more than that means
// one of them is not the spec's.
function describeScene(scene, spec, like = null) {
  const live = (scene.elements ?? []).filter((el) => el && typeof el === 'object' && !el.isDeleted);
  const tagOf = (el) => el.customData?.arkitect;
  const byId = new Map(live.map((el) => [el.id, el]));
  const was = new Map((like?.items ?? []).map((item) => [`${item.kind}:${item.index}`, item]));
  const touched = (els) => els.some((el) => typeof tagOf(el)?.built === 'string' && tagOf(el).built !== elementPrint(el));
  // Typed into a shape or onto a line that had no label: the app's own text, with no stamp.
  const typed = (els) => live.find((el) => el.type === 'text' && !tagOf(el) && els.some((host) => host.id === el.containerId)) ?? null;
  const same = (a, b) => String(a).replace(/\s+/g, ' ').trim() === String(b).replace(/\s+/g, ' ').trim();
  // Which text is the label: in a build, the one that says what the spec says;
  // in the file, the one stamped as that was, or the one in its place.
  const labelIn = (els, label, before) => {
    const texts = els.filter((el) => el.type === 'text');
    if (!like) return label == null ? null : texts.find((el) => same(wordsOf(el), label)) ?? null;
    if (!before?.labelled) return typed(els);
    return texts.find((el) => tagOf(el).built === before.labelled.built) ?? (texts.length === before.labelled.of ? texts[before.labelled.at] : null);
  };

  const entry = (kind, item, index, els) => {
    if (!els.length) return null;
    const before = was.get(`${kind}:${index}`);
    const framed = els.find((el) => el.type === 'frame');
    const label = framed ? null : labelIn(els, item.label, before);
    const rest = els.filter((el) => el !== label);
    const shapes = rest.filter((el) => el.type !== 'text');
    const texts = els.filter((el) => el.type === 'text');
    return {
      kind, id: item.id, index, touched: touched(els),
      // The stamp leaves a text's place out, so a node that is only text always says where it is.
      textOnly: !shapes.length, swept: !shapes.length,
      box: bbox(shapes.length ? shapes : els),
      // One shape is as wide and high as its node says. A mark, a cylinder or an
      // actor is several, or takes `size`, and the app scales its caption with it.
      sized: kind === 'node' && rest.length === 1 && RESIZABLE.has(rest[0].type) ? 'box' : null,
      text: framed ? framed.name : label && wordsOf(label),
      labelled: label && { built: tagOf(label)?.built, at: texts.indexOf(label), of: texts.length },
      look: rest.map(styleOf).join(), textLook: label ? styleOf(label) : null,
      words: rest.filter((el) => el.type === 'text').map(wordsOf).join('\n'),
      count: rest.length, unclear: Boolean(before && touched(els) && before.count !== rest.length),
    };
  };
  const tagged = (key, id) => live.filter((el) => tagOf(el)?.[key] === id);
  const boundaries = (spec.boundaries ?? []).map((b, i) => entry('boundary', b, i, tagged('boundary', b.id)));
  const nodes = (spec.nodes ?? []).map((n, i) => entry('node', n, i, tagged('node', n.id)));
  // A scope holds nothing in the app, so what is inside one is what sits inside it.
  const boxes = new Map(boundaries.filter(Boolean).map((b) => [b.id, b.box]));
  for (const [list, items] of [[spec.boundaries ?? [], boundaries], [spec.nodes ?? [], nodes]]) {
    for (const item of items) {
      const box = item && boxes.get(list[item.index].parent);
      if (!box) continue;
      const [x, y] = [item.box.x + item.box.width / 2, item.box.y + item.box.height / 2];
      item.parent = x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height ? list[item.index].parent : null;
    }
  }

  const nameOf = (e) => String(e.id ?? `${e.from}->${e.to}`);
  const end = (binding) => {
    const tag = tagOf(byId.get(binding?.elementId) ?? {});
    return tag?.node != null ? `node:${tag.node}` : tag?.boundary != null ? `boundary:${tag.boundary}` : 'nothing';
  };
  const edges = (spec.edges ?? []).map((e, index, all) => {
    // Two edges between one pair share a name, and are told apart by their order.
    const twins = all.filter((x) => nameOf(x) === nameOf(e));
    const els = live.filter((el) => String(tagOf(el)?.edge) === nameOf(e));
    const arrows = els.filter((el) => el.type === 'arrow');
    if (!arrows.length) return null;
    const a = arrows[twins.indexOf(e)];
    const names = els.filter((el) => el.type === 'text');
    const named = twins.filter((x) => x.label);
    const base = { kind: 'edge', id: nameOf(e), index, name: `${e.from} -> ${e.to}` };
    if (arrows.length !== twins.length || (twins.length > 1 && names.length !== named.length)) return { ...base, unclear: true };
    const label = names.find((el) => el.containerId === a.id) ?? (e.label ? names[named.indexOf(e)] : null) ?? typed([a]);
    return {
      ...base, touched: touched([a, ...(label ? [label] : [])]) || Boolean(e.label) !== Boolean(label),
      text: label && wordsOf(label), look: styleOf(a), textLook: label ? styleOf(label) : null,
      ends: `${end(a.startBinding)}\n${end(a.endBinding)}`,
    };
  });

  // The title is the first text of the chrome, the legend the rest of it.
  const chrome = live.filter((el) => tagOf(el)?.chrome);
  const before = was.get('title:0');
  const title = !spec.title ? null : like ? chrome.find((el) => before && tagOf(el).built === before.built)
    ?? chrome.find((el) => el.type === 'text' && !was.get('legend:0')?.prints.includes(tagOf(el).built)) : chrome[0];
  const legend = chrome.filter((el) => el !== title);
  return {
    id: '', name: '',
    items: [
      ...boundaries, ...nodes, ...edges,
      title && { kind: 'title', id: 'title', index: 0, touched: touched([title]), built: tagOf(title).built, text: wordsOf(title), textLook: styleOf(title) },
      legend.length && { kind: 'legend', id: 'legend', index: 0, touched: touched(legend), prints: legend.map((el) => tagOf(el).built), look: legend.map((el) => styleOf(el) + wordsOf(el)).join() },
    ].filter(Boolean),
  };
}
const readerOf = (text, spec, style) => ({
  build: (s) => { const { scene, pitch } = buildDiagram(s, { style }); return { scene, pitch, pages: [describeScene(scene, s)] }; },
  file: ({ pages }) => [describeScene(JSON.parse(text), spec, pages[0])],
  added: ({ scene }) => droppedElements(text, scene),
});

// The carried spec with what was moved, resized or relabelled in the app
// folded in (#494), or null when no element records what the build drew.
export const withEdits = (text, { style } = {}) => ((JSON.parse(text).elements ?? []).some((el) => typeof el?.customData?.arkitect?.built === 'string')
  ? foldEdits(specOf(text), readerOf(text, specOf(text), style)) : null);

// The changed entries this build does not draw as the scene has them: an edit
// its spec already holds is not replaced, so there is nothing to say about it.
function replacedElements(oldText, { scene }, spec, style) {
  const changed = changedElements(oldText);
  const before = changed.length ? specOf(oldText) : null;
  if (!before) return changed;
  let edits;
  try { edits = readEdits(before, readerOf(oldText, before, style)); } catch { return changed; }
  const kept = new Set(carriedBy(edits, [describeScene(scene, spec)]));
  return changed.filter((c) => {
    const mine = edits.filter((e) => (c.label ? e.kind === c.label && e.id === c.id : ['title', 'legend'].includes(e.kind)));
    return !mine.length || !mine.every((e) => kept.has(e));
  });
}

// Library icons the replaced scene drew hatched that this build draws solid
// though their node names no fillStyle, as one note with the fill that keeps
// them: a rebuild does not follow the file by itself (#527). Null when none.
function flattenedNote(out, oldText, scene, spec, icons) {
  const nodeOf = (el) => String(el.customData?.arkitect?.node);
  const hatched = (elements) => elements.filter((el) => el && typeof el === 'object' && !el.isDeleted && isHatched(el));
  const was = new Map(hatched(JSON.parse(oldText).elements ?? []).map((el) => [nodeOf(el), el.fillStyle]));
  const still = new Set(hatched(scene.elements).map(nodeOf));
  const asked = new Set((spec.nodes ?? []).filter((n) => n.fillStyle != null).map((n) => String(n.id)));
  const lost = icons.filter((i) => i.kind !== 'embedded').map((i) => String(i.node))
    .filter((id) => was.has(id) && !still.has(id) && !asked.has(id));
  if (!lost.length) return null;
  const named = lost.slice(0, 5).map((id) => `"${id}"`).join(', ') + (lost.length > 5 ? ` and ${lost.length - 5} more` : '');
  return `${out} drew library icons hatched that this build draws solid: ${named}. To keep that look, put "fillStyle": "${was.get(lost[0])}" on each icon node, new ones too, and rebuild`;
}
// What a scene is, for telling whether a README picture holds this one (#480): the spec it
// carries and what each live element looks like, in any order and whatever its id or stroke
// seed, which an unseeded rebuild draws anew while drawing the same diagram.
export const sceneIdentity = (scene) => {
  const live = (scene.elements ?? []).filter((el) => el && typeof el === 'object' && !el.isDeleted);
  return JSON.stringify([live.find((el) => el.customData?.[SPEC_KEY])?.customData[SPEC_KEY] ?? null, live.map(elementPrint).sort()]);
};
const carrierOf = (text) => (JSON.parse(text).elements ?? []).find((el) => el && !el.isDeleted && el.customData?.[SPEC_KEY]);
// The spec a scene was built from, or null when it carries none.
export function specOf(text) {
  const spec = carrierOf(text)?.customData[SPEC_KEY];
  return spec && typeof spec === 'object' ? spec : null;
}
// True when an editor has changed the scene since it was built.
export const changedSince = (text) => {
  const carrier = carrierOf(text);
  return Boolean(carrier) && carrier.customData.arkitectBuilt !== builtPrint(JSON.parse(text).elements ?? []);
};

function assemble(written, style) {
  // A spec that places nothing is placed along its edges (#495).
  const auto = autoPlace(written);
  const spec = auto?.page ?? written;
  const EDGE_KINDS = style.edgeKinds;
  // defaulted, not a plain spread: an explicit null is documented as taking the
  // default, and a spread writes it over the default instead, which is how
  // style.nodeWidth: null drew a node of no width at all (#153).
  const S = { ...style.tokens, ...defaulted(spec.style) };
  const L = {
    originX: S.originX, originY: S.originY, colPitch: S.colPitch, rowPitch: S.rowPitch, cell: S.cell,
    ...defaulted(spec.layout),
  };
  const scene = emptyScene();

  const report = {
    icons: [], iconSources: {}, missingIcons: [], missingNodes: [], opaqueIcons: [], selfCaptioned: [], notes: [], unknownKinds: [], unknownFields: unknownFields(spec, Object.keys(style.tokens)), looksLikeBoundary: [], namesAProduct: [], crossings: [],
    style: { source: style.source, reason: style.reason, file: style.file, overridden: style.overridden, errors: style.errors },
    ...(auto ? { layout: 'auto', grid: auto.grid } : {}),
  };
  // A known field with a value the format has no word for: written and drawn
  // as the default, and said, as Draw.io does for exit and entry (#380).
  const choose = (field, value, valid, fallback) => {
    if (value == null || valid.includes(value)) return value ?? fallback;
    report.unknownKinds.push({ field, value, drawnAs: fallback, valid });
    return fallback;
  };
  // An older name is written as the one the app saves it under, or opening and
  // saving the scene would read as an edit to the arrow (#403).
  const head = (field, value, fallback) => (Object.hasOwn(OLD_ARROWHEADS, value ?? '') ? OLD_ARROWHEADS[value] : choose(field, value, ARROWHEADS, fallback));
  const accentName = (field, value, fallback) => {
    if (value == null || typeof value === 'object' || Object.hasOwn(PALETTE, value) || Object.hasOwn(HOUSE_ACCENTS, value)
      || /^#[0-9a-fA-F]{6}$/.test(value)) return value ?? fallback;
    report.unknownKinds.push({ field, value, drawnAs: fallback ?? 'black', valid: [...Object.keys(PALETTE), ...Object.keys(HOUSE_ACCENTS), '#rrggbb'] });
    return fallback;
  };
  // A colour field the app would have to guess at: `sky-blue` or `#12` was
  // written as given. A palette name draws as that swatch's stroke (its
  // background for a fill); anything else that is not a hex colour is said and
  // drawn as the default (#490).
  const colourOf = (field, value, part, fallback, drawnAs = fallback) => {
    if (value == null) return fallback;
    if (typeof value === 'string') {
      if (HEX_COLOUR.test(value) || value === 'transparent') return value;
      const swatch = Object.hasOwn(PALETTE, value) ? PALETTE[value] : Object.hasOwn(HOUSE_ACCENTS, value) ? HOUSE_ACCENTS[value] : null;
      if (swatch) return swatch[part];
    }
    report.unknownKinds.push({ field, value, drawnAs, valid: [...Object.keys(PALETTE), ...Object.keys(HOUSE_ACCENTS), '#rrggbb', 'transparent'] });
    return fallback;
  };
  const canvas = spec.canvasBackground;
  let canvasColour = Object.hasOwn(CANVAS_BG, canvas) ? CANVAS_BG[canvas] : S.canvasBackground;
  if (canvas != null && !Object.hasOwn(CANVAS_BG, canvas)) {
    if (typeof canvas === 'string' && HEX_COLOUR.test(canvas)) canvasColour = canvas;
    else report.unknownKinds.push({ field: 'canvasBackground', value: canvas, drawnAs: canvasColour, valid: [...Object.keys(CANVAS_BG), '#rrggbb'] });
  }
  scene.appState.viewBackgroundColor = canvasColour;
  L.route = choose('layout.route', L.route, ROUTES, 'auto');
  const colX = (c) => L.originX + c * L.colPitch;
  const rowY = (r) => L.originY + r * L.rowPitch;

  // Finite operands, non-finite product: refused here, naming the field, rather
  // than serialized as the null JSON has to use for a number it cannot hold (#153).
  const grid = gridProblems(spec, { colX, rowY });
  if (grid.length) throw new SpecError(grid);

  const frames = [];      // real Excalidraw frames, drawn first
  const scopes = [];      // dashed group rectangles
  const nodeLayer = [];
  const edgeLayer = [];
  const chrome = [];      // title, legend

  const geom = new Map();          // node id -> box used for routing
  const anchorFor = new Map();     // node id -> element an arrow binds to
  const childrenOf = new Map();    // boundary id -> [boxes]
  const nodeOf = new Map();        // element id -> node id, to name a crossing
  const edgeOf = new Map();        // arrow id -> "from->to"
  // Who produced an element, for frame membership (#158). Every element a node,
  // a boundary or an edge draws is recorded, including the ones that fall
  // outside the box they belong to.
  const boundaryOf = new Map();    // element id -> boundary id
  const edgeEnds = new Map();      // element id -> [from node id, to node id]
  const edgeName = new Map();      // element id -> the edge's id, or "from->to"
  const footprints = [];          // for looksLikeBoundary (#204)
  const dropOf = new Map();        // node id -> height of the caption and sublabel under it
  const extentOf = new Map();      // node id -> box, caption and sublabel together
  const parentOf = new Map((spec.nodes ?? []).map((n) => [n.id, n.parent]));

  const noteChild = (parentId, box) => {
    if (!parentId) return;
    if (!childrenOf.has(parentId)) childrenOf.set(parentId, []);
    childrenOf.get(parentId).push(box);
  };

  const boundaries = spec.boundaries ?? [];
  const byBoundary = new Map(boundaries.map((b) => [b.id, b]));

  // ------------------------------------------------------------ nodes

  for (const [i, node] of (spec.nodes ?? []).entries()) {
    const n = iconKind(node);
    const unused = unusedIcon(node, `nodes[${i}]`, ['icon', 'placeholder']);
    if (unused) report.notes.push(unused);
    if (n.kind != null && !NODE_KINDS.includes(n.kind)) {
      report.unknownKinds.push({ field: `nodes[${i}].kind`, value: n.kind, drawnAs: S.rounded ? 'round' : 'box', valid: NODE_KINDS });
    }
    const accent = accentName(`nodes[${i}].accent`, n.accent, undefined);
    const nodeStroke = choose(`nodes[${i}].strokeStyle`, n.strokeStyle, STROKE_STYLES, 'solid');
    const look = {
      ...accentOf(accent),
      strokeWidth: n.strokeWidth ?? S.strokeWidth,
      roughness: n.roughness ?? S.roughness,
      fillStyle: choose(`nodes[${i}].fillStyle`, n.fillStyle, FILL_STYLES, S.fillStyle),
    };
    const fillBg = n.fill === false ? 'transparent' : colourOf(`nodes[${i}].fill`, n.fill, 'bg', undefined, look.bg);
    if (fillBg !== undefined) look.bg = fillBg;
    const labelTint = colourOf(`nodes[${i}].labelColor`, n.labelColor, 'stroke', look.stroke);

    const w = n.width ?? (n.kind === 'icon' ? (n.size ?? S.iconSize) : S.nodeWidth);
    const h = n.height ?? (n.kind === 'icon' ? (n.size ?? S.iconSize) : S.nodeHeight);
    const x = Math.round(colX(n.col ?? 0) + (L.cell - w) / 2);
    const y = Math.round(rowY(n.row ?? 0) + (L.cell - h) / 2);

    // A label bound inside a box has to fit the box, so it stays at 16. A free
    // caption under an icon has the whole gutter to itself and reads at 20 -
    // the size the reference corpus writes captions at.
    const labelOpts = {
      fontSize: n.fontSize ?? FONT.S,
      fontFamily: n.fontFamily ?? S.fontFamily,
      color: labelTint,
    };
    const captionOpts = { ...labelOpts, fontSize: n.fontSize ?? S.captionSize };
    const produced = [];
    let anchor = null;
    let group = null;                // a composite's own group, which a proxy joins
    // `box` stays the shape itself, so arrows anchor on its centre line. Text
    // stacks underneath it, each piece below the last.
    let box = { x, y, width: w, height: h };
    let restyled = false;            // a hatched library fill took the node's fill style
    let below = null;
    const bottom = () => below ?? box.y + box.height;
    const grow = (extraHeight) => { below = bottom() + extraHeight; };

    if (n.kind === 'icon' || n.kind === 'placeholder') {
      const resolved = n.kind === 'placeholder' ? null : resolveIcon(n.icon ?? n.label);
      if (!resolved) {
        report.missingIcons.push(n.icon ?? n.label);
        report.missingNodes.push(n.id);
        // A slot to be filled in by hand, not a stand-in for the real mark. It
        // has to be impossible to mistake for a finished node, so a plain box
        // in the node's own colour is the wrong answer. Nothing else in the
        // vocabulary is a dotted violet square with a question mark in it.
        const slot = iconPlaceholder(x, y, n.size ?? S.iconSize);
        produced.push(...slot.elements);
        anchor = slot.anchor;
        group = slot.group;
        box = bbox(slot.elements);
      } else if (resolved.kind === 'embedded') {
        const e = resolved.entry;
        const fileId = addFile(scene, e.mime, e.bytes);
        // Draw.io's rule for the same artwork (#76): a wordmark's short side
        // stays at least a third of the footprint, where fitting the long side
        // alone drew `ml-training/metaflow` 100x17 (#254). Centred on the cell in
        // both axes, so it shares its row's centre line with square marks (#255).
        const footprint = n.size ?? S.iconSize;
        const { width: iw, height: ih } = fitCell(e.width || footprint, e.height || footprint, footprint);
        const img = imageEl({ fileId, x: Math.round(colX(n.col ?? 0) + (L.cell - iw) / 2), y: Math.round(y + (footprint - ih) / 2), width: iw, height: ih });
        produced.push(img);
        anchor = img;
        box = elementBox(img);
        // A shared mark's source, licence and hash, once per ref: printed only
        // with --verbose, since the report step asks for the ref and pack (#386).
        const { pack, ...source } = resolved.provenance ?? {};
        report.icons.push({ node: n.id, ref: resolved.source, kind: 'embedded', ...(pack ? { pack } : {}) });
        if (pack) report.iconSources[resolved.source] = source;
        if (e.transparent === false) report.opaqueIcons.push(`${resolved.source} (${e.transparencyNote})`);
      } else {
        group = newId();
        const clone = cloneElements(resolved.elements, { groupId: group });
        const src = bbox(clone);
        const longest = n.size ?? S.iconSize;
        if (src.width > 0 && src.height > 0) {
          scaleElements(clone, longest / Math.max(src.width, src.height), src.x, src.y);
        }
        const after = bbox(clone);
        translate(clone, colX(n.col ?? 0) + (L.cell - after.width) / 2 - after.x, y - after.y);
        box = bbox(clone);
        // Kept only when it is bindable and covers the whole mark; see the proxy below.
        anchor = clone.reduce((best, el) => {
          const b = elementBox(el);
          const bb = elementBox(best);
          return b.width * b.height > bb.width * bb.height ? el : best;
        }, clone[0]);
        const asDrawn = n.fillStyle == null && look.fillStyle === 'solid' && HATCH_IS_DRAWING.has(resolved.source);
        const mark = asDrawn ? { elements: clone, hatched: 0 } : fillMark(clone, look.fillStyle);
        produced.push(...mark.elements);
        restyled = mark.hatched > 0;
        report.icons.push({ node: n.id, ref: resolved.source, kind: resolved.kind, elements: clone.length });
      }

      if (!restyled && n.fillStyle !== 'solid' && FILL_STYLES.includes(n.fillStyle)) {
        report.notes.push(`nodes[${i}].fillStyle "${n.fillStyle}" changes nothing: only a library mark drawn hatched takes it, and ${resolved ? resolved.source : 'a placeholder'} is not one`);
      }

      // Every icon and every placeholder gets its caption underneath. A
      // placeholder needs it most of all: the caption is what says which
      // product's mark belongs in the empty slot.
      //
      // Except when the library item already carries its own name as text -
      // most of the bundled AWS, Azure and data-platform marks do - in which
      // case adding ours prints the product name twice, one under the other.
      const ownCaption = n.label && produced.some((el) => el.type === 'text' && el.text
        && normalizeName(el.text) === normalizeName(n.label));
      if (ownCaption) report.selfCaptioned.push(n.id ?? n.label);
      if (n.label && !ownCaption) {
        const m = measureText(n.label, captionOpts.fontSize, captionOpts.fontFamily);
        produced.push(text({
          text: n.label,
          fontSize: captionOpts.fontSize,
          fontFamily: captionOpts.fontFamily,
          textAlign: 'center',
          strokeColor: resolved ? captionOpts.color : PLACEHOLDER.stroke,
          width: m.width,
          height: m.height,
          x: Math.round(box.x + (box.width - m.width) / 2),
          y: Math.round(bottom() + S.captionGap),
        }));
        grow(S.captionGap + m.height);
      }
    } else if (n.kind === 'text') {
      const t = text({
        text: n.label ?? '',
        fontSize: n.fontSize ?? FONT.M,
        fontFamily: n.fontFamily ?? S.fontFamily,
        textAlign: n.align ?? 'left',
        strokeColor: labelTint,
        x, y,
      });
      produced.push(t);
      anchor = t;
      box = elementBox(t);
    } else if (n.kind === 'note') {
      const look2 = { ...accentOf(accent ?? 'orange') };
      const wrapped = wrapText(n.label ?? '', w - 24, FONT.S, S.fontFamily);
      const m = measureText(wrapped, FONT.S, S.fontFamily);
      const height = n.height ?? Math.max(h, m.height + 28);
      const r = rectangle({
        x, y, width: w, height,
        strokeColor: look2.stroke, backgroundColor: fillBg ?? look2.bg, fillStyle: 'solid',
        strokeWidth: STROKE_WIDTH.thin, roughness: n.roughness ?? S.roughness,
        roundness: S.rounded ? ROUND : null,
      });
      produced.push(r, bindLabel(r, wrapped, { ...labelOpts, color: PALETTE.black.stroke, verticalAlign: 'top', textAlign: 'left', padding: 12 }));
      anchor = r;
      box = elementBox(r);
    } else if (n.kind === 'cylinder') {
      const c = cylinder(x, y, w, h, look);
      produced.push(...c.elements);
      anchor = c.elements[0];
      group = c.group;
      box = bbox(c.elements);
      if (n.label) {
        const m = measureText(n.label, captionOpts.fontSize, captionOpts.fontFamily);
        produced.push(text({
          text: n.label, fontSize: captionOpts.fontSize, fontFamily: captionOpts.fontFamily,
          textAlign: 'center', strokeColor: captionOpts.color,
          width: m.width, height: m.height,
          x: Math.round(box.x + (box.width - m.width) / 2),
          y: Math.round(bottom() + S.captionGap),
          groupIds: [c.group],
        }));
        grow(S.captionGap + m.height);
      }
    } else if (n.kind === 'actor') {
      const a = actor(x, y, w, h, look);
      produced.push(...a.elements);
      anchor = a.elements[0];
      group = a.group;
      box = bbox(a.elements);
      if (n.label) {
        const m = measureText(n.label, captionOpts.fontSize, captionOpts.fontFamily);
        produced.push(text({
          text: n.label, fontSize: captionOpts.fontSize, fontFamily: captionOpts.fontFamily,
          textAlign: 'center', strokeColor: captionOpts.color,
          width: m.width, height: m.height,
          x: Math.round(box.x + (box.width - m.width) / 2),
          y: Math.round(bottom() + S.captionGap),
          groupIds: [a.group],
        }));
        grow(S.captionGap + m.height);
      }
    } else {
      const make = n.kind === 'ellipse' ? ellipse : n.kind === 'diamond' ? diamond : rectangle;
      const shape = make({
        x, y, width: w, height: h,
        strokeColor: look.stroke, backgroundColor: look.bg, fillStyle: look.fillStyle,
        strokeWidth: look.strokeWidth, roughness: look.roughness,
        strokeStyle: nodeStroke,
        roundness: n.kind === 'box' ? null : (n.kind === 'round' || S.rounded) && n.kind !== 'diamond' && n.kind !== 'ellipse' ? ROUND : null,
      });
      produced.push(shape);
      if (n.label) produced.push(bindLabel(shape, n.label, labelOpts));
      anchor = shape;
      box = elementBox(shape);
    }

    if (n.sublabel) {
      const m = measureText(n.sublabel, FONT.S, S.fontFamily);
      produced.push(text({
        text: n.sublabel, fontSize: FONT.S, fontFamily: S.fontFamily,
        textAlign: 'center', strokeColor: PALETTE.grey.stroke,
        width: m.width, height: m.height,
        x: Math.round(box.x + (box.width - m.width) / 2),
        y: Math.round(bottom() + 4),
      }));
      grow(4 + m.height);
    }

    // An arrow binds to one element, and the app moves its ends with that
    // element alone. A cylinder's body is a line, which the app cannot bind at
    // all, so its arrows stayed behind on a drag (#294); an actor's head or a
    // library icon's largest piece is smaller than the node the route was
    // drawn to. Those bind to a transparent rectangle over the whole node,
    // behind it and in its group. It reaches down over the caption and
    // sublabel, so an arrow leaving downward starts below them and the app
    // routes round them on a drag (#314).
    const same = (p, q) => ['x', 'y', 'width', 'height'].every((k) => Math.abs(p[k] - q[k]) < 0.5);
    const covers = { x: box.x, y: box.y, width: box.width, height: bottom() - box.y };
    if (anchor && (!canBind(anchor) || !same(elementBox(anchor), covers))) {
      const proxy = rectangle({
        ...covers,
        strokeColor: 'transparent', backgroundColor: 'transparent', fillStyle: 'solid',
        strokeWidth: STROKE_WIDTH.thin, roughness: look.roughness, roundness: null,
        groupIds: group ? [group] : [],
      });
      produced.unshift(proxy);
      anchor = proxy;
    }

    // A caption or sublabel is free text under its node, so dragging the icon
    // left its name behind (#190). One group round the whole node, outermost,
    // so a library item's own group stays inside it and nothing else joins.
    if (produced.length > 1 && produced.some((el) => el.type === 'text' && !el.containerId)) {
      const outer = newId();
      for (const el of produced) el.groupIds = [...(el.groupIds ?? []), outer];
    }

    for (const el of produced) nodeOf.set(el.id, n.id);
    geom.set(n.id, box);
    footprints.push({
      field: `nodes[${i}]`, id: n.id, width: n.width, height: n.height, box, label: n.label, col: n.col, row: n.row, auto: Boolean(auto),
      plain: !['text', 'note', 'icon', 'placeholder', 'actor'].includes(n.kind),
    });
    if (anchor) anchorFor.set(n.id, anchor);
    // A boundary has to hold everything the node drew, in both axes. Counting
    // only the height let a caption or sublabel wider than its icon hang out
    // of its own scope (#191).
    extentOf.set(n.id, bbox([{ ...box, type: 'rectangle' }, ...produced]));
    noteChild(n.parent, extentOf.get(n.id));
    dropOf.set(n.id, below === null ? 0 : below - (box.y + box.height));
    nodeLayer.push(...produced);
  }

  report.looksLikeBoundary = looksLikeBoundary(footprints);
  // The same verdict an icon node would get, so what is listed would draw (#240).
  // As the spec wrote them: an entry pasted back with a builder's col would
  // leave every other node at 0 (#495).
  const plainShapes = footprints.filter((f) => f.plain).map((f) => (written.nodes ?? []).find((n) => n.id === f.id));
  report.namesAProduct = namedProducts(plainShapes, (text) => {
    const r = unattended(text);
    return r.entry ? r.entry.ref : null;
  });

  // ------------------------------------------------------------ boundaries
  //
  // A boundary is sized from what it actually contains, not from the grid, so a
  // wide box or a long caption cannot poke out of its own scope.

  const INSET = 14;                // an inside label's distance from the left edge
  const HEADING_TOP = 12;          // and from the top edge
  const HEADING_GAP = 9;           // between it and the contents: 46px less one default line
  const FRAME_NAME = 24;           // the strip the app draws a frame's name in, above it
  // Where an `outside` label sits: above the box's top-left corner, at a large
  // size unless the spec names one. Null for any other label.
  const outsideLabel = (b, box) => {
    if (!b.label || b.kind === 'frame' || (b.labelPlacement ?? 'inside') !== 'outside') return null;
    const size = b.fontSize ?? 48;
    const m = measureText(b.label, size, S.fontFamily);
    return { size, x: Math.round(box.x), y: Math.round(box.y - m.height - 10), width: m.width, height: m.height };
  };
  // An inside label's measure, null for any other.
  const insideLabel = (b) => (b.label && b.kind !== 'frame' && (b.labelPlacement ?? 'inside') === 'inside'
    ? measureText(b.label, b.fontSize ?? FONT.M, S.fontFamily) : null);
  // The room a boundary leaves round what it holds. The top holds its inside
  // label at any size and on any number of lines: a fixed 46px held one line
  // at the default size, and a larger one ran into the first row (#428). A
  // larger padTop still stands.
  const padOf = (b) => {
    const name = insideLabel(b);
    return {
      left: b.padLeft ?? 34, right: b.padRight ?? 34,
      top: Math.max(b.padTop ?? 46, name ? HEADING_TOP + Math.ceil(name.height) + HEADING_GAP : 0),
      bottom: b.padBottom ?? 30,
    };
  };
  // What a parent holds of a child boundary. The app draws a frame's name in a
  // strip above its top edge, which is where the parent's own label went: the
  // two names overlapped (#236). A child scope's outside label stands clear of
  // that scope, but it is still inside the parent, and it crossed a parent
  // frame's border (#392).
  const heldOf = (child, box) => {
    const held = [child.kind === 'frame' && child.label ? { ...box, y: box.y - FRAME_NAME, height: box.height + FRAME_NAME } : box];
    const label = outsideLabel(child, box);
    if (label) held.push(label);
    return held;
  };
  const boundaryBox = new Map();
  const resolveBoundary = (b, seen = new Set()) => {
    if (boundaryBox.has(b.id)) return boundaryBox.get(b.id);
    if (seen.has(b.id)) throw new Error(`boundary "${b.id}" is nested inside itself`);
    seen.add(b.id);
    const kids = [...(childrenOf.get(b.id) ?? [])];
    for (const other of boundaries) {
      if (other.parent !== b.id) continue;
      kids.push(...heldOf(other, resolveBoundary(other, seen)));
    }
    const pad = padOf(b);
    let box;
    if (kids.length) {
      const u = bbox(kids.map((k) => ({ ...k, isDeleted: false, type: 'rectangle' })));
      box = {
        x: Math.round(u.x - pad.left), y: Math.round(u.y - pad.top),
        width: Math.round(u.width + pad.left + pad.right), height: Math.round(u.height + pad.top + pad.bottom),
      };
    } else {
      const left = colX(b.col ?? 0) - pad.left;
      const top = rowY(b.row ?? 0) - pad.top;
      box = {
        x: Math.round(left), y: Math.round(top),
        width: Math.round(colX((b.col ?? 0) + (b.cols ?? 1) - 1) + L.cell + pad.right - left),
        height: Math.round(rowY((b.row ?? 0) + (b.rows ?? 1) - 1) + L.cell + pad.bottom - top),
      };
    }
    // Its own name has to fit as well. The box widens about its middle, so the
    // contents stay centred. A frame's name is the app's to draw, and an
    // outside label stands clear of the box on purpose (#191).
    const name = insideLabel(b);
    if (name) {
      const need = Math.ceil(name.width) + 2 * INSET;
      if (box.width < need) {
        box.x = Math.round(box.x - (need - box.width) / 2);
        box.width = need;
      }
    }
    boundaryBox.set(b.id, box);
    return box;
  };

  const frameIdFor = new Map();
  for (const [i, b] of boundaries.entries()) {
    const drawnScopes = scopes.length;
    const box = resolveBoundary(b);
    const look = accentOf(accentName(`boundaries[${i}].${b.color != null ? 'color' : 'accent'}`, b.color ?? b.accent, 'grey'));
    if (b.kind != null && !BOUNDARY_KINDS.includes(b.kind)) {
      report.unknownKinds.push({ field: `boundaries[${i}].kind`, value: b.kind, drawnAs: 'scope', valid: BOUNDARY_KINDS });
    }
    if (b.kind === 'frame') {
      const fr = frame({ name: b.label ?? null, x: box.x, y: box.y, width: box.width, height: box.height });
      frames.push(fr);
      frameIdFor.set(b.id, fr.id);
      continue;
    }
    const group = newId();
    const r = rectangle({
      x: box.x, y: box.y, width: box.width, height: box.height,
      strokeColor: look.stroke,
      backgroundColor: b.fill === false ? 'transparent' : colourOf(`boundaries[${i}].fill`, b.fill, 'bg', 'transparent'),
      fillStyle: 'solid',
      strokeWidth: b.strokeWidth ?? S.boundaryStrokeWidth,
      strokeStyle: b.dashed === false ? 'solid' : choose(`boundaries[${i}].strokeStyle`, b.strokeStyle, STROKE_STYLES, S.boundaryStroke),
      roughness: b.roughness ?? S.roughness,
      roundness: S.rounded ? ROUND : null,
      groupIds: [group],
    });
    scopes.push(r);
    if (b.label) {
      // Two placements, both from the corpus. `inside` tucks a small caption
      // into the top-left corner; `outside` sets a large coloured word clear of
      // the box, the way a CI or CD region gets named. Either way it is free
      // text - a bound label would centre itself over the contents.
      //
      // An outside label goes *above* the top-left corner rather than beside
      // the box. Beside is what the corpus does, but only because the space
      // there happened to be empty; above the top edge is the one strip that
      // is empty by construction, since boundaries are sized from contents.
      const outside = outsideLabel(b, box);
      const size = outside?.size ?? b.fontSize ?? FONT.M;
      const m = outside ?? measureText(b.label, size, S.fontFamily);
      scopes.push(text({
        text: b.label, fontSize: size, fontFamily: S.fontFamily,
        textAlign: 'left', strokeColor: look.stroke,
        width: m.width, height: m.height,
        x: outside ? outside.x : Math.round(box.x + INSET),
        y: outside ? outside.y : Math.round(box.y + HEADING_TOP),
        groupIds: [group],
      }));
    }
    for (const el of scopes.slice(drawnScopes)) boundaryOf.set(el.id, b.id);
  }

  // ------------------------------------------------------------ edges

  const holds = (bid, id) => {
    for (let q = parentOf.get(id); q; q = byBoundary.get(q)?.parent) if (q === bid) return true;
    return false;
  };

  const usedKinds = new Set();
  const legendMismatches = [];
  const loopsOn = new Map();       // node id -> loops drawn on it so far
  const runs = [];                 // every edge's segments so far, for a detour to keep off
  const plans = [];                // each edge's route, drawn once every end is spread
  for (const [i, e] of (spec.edges ?? []).entries()) {
    const from = geom.get(e.from);
    const to = geom.get(e.to);
    // validateSpec has already refused an endpoint that is not a node, so a miss
    // here is a builder bug. Skipping the edge would hide it in a valid scene.
    if (!from || !to) throw new Error(`edge ${e.from} -> ${e.to}: a declared node has no geometry`);
    // Own properties only: `constructor` is Object's, not a connector kind, and
    // used to draw an arrow with no stroke at all (#48).
    const kind = Object.hasOwn(EDGE_KINDS, e.kind ?? 'flow') ? (e.kind ?? 'flow') : 'flow';
    if (kind !== (e.kind ?? 'flow')) {
      report.unknownKinds.push({ field: `edges[${i}].kind`, value: e.kind, drawnAs: 'flow', valid: Object.keys(EDGE_KINDS) });
    }
    usedKinds.add(kind);
    const k = EDGE_KINDS[kind];
    const edgeStyle = {
      labelColor: colourOf(`edges[${i}].labelColor`, e.labelColor, 'stroke', k.color),
      color: colourOf(`edges[${i}].color`, e.color, 'stroke', k.color),
      strokeStyle: choose(`edges[${i}].strokeStyle`, e.strokeStyle, STROKE_STYLES, k.strokeStyle),
      strokeWidth: e.strokeWidth ?? k.width,
    };
    const differing = [
      ['color', edgeStyle.color, k.color],
      ['strokeStyle', edgeStyle.strokeStyle, k.strokeStyle],
      ['strokeWidth', edgeStyle.strokeWidth, k.width],
    ].filter(([, actual, sample]) => actual !== sample).map(([field]) => field);
    if (differing.length) legendMismatches.push({ i, from: e.from, to: e.to, kind, differing });
    const gap = e.gap ?? 8;
    const startAnchor = anchorFor.get(e.from);
    const endAnchor = anchorFor.get(e.to);
    // A loop goes round the node's shape and comes back in from below under
    // its caption; its fixed points are measured off that route like any
    // other edge's.
    const corner = e.from === e.to ? loopsOn.get(e.from) ?? 0 : null;
    if (corner !== null) loopsOn.set(e.from, corner + 1);
    const route = choose(`edges[${i}].route`, e.route, ROUTES, L.route);
    const unders = [e.from, e.to].map((id) => ({ drop: dropOf.get(id), width: extentOf.get(id).width }));
    let pts = corner === null
      ? routePoints(from, to, route === 'avoid' ? 'auto' : route, gap, unders)
      : loopPoints(from, corner, gap, unders[0].drop);
    let avoided = null;
    if (route === 'avoid' && corner === null) {
      const others = [...extentOf].filter(([id]) => id !== e.from && id !== e.to).map(([, x]) => x);
      const names = scopes.filter((el) => el.type === 'text').map(elementBox);
      // A boundary holding neither end is no place for the edge to run
      // through; a frame's name sits in a strip above it.
      const walls = boundaries.filter((b) => boundaryBox.has(b.id) && !holds(b.id, e.from) && !holds(b.id, e.to))
        .map((b) => { const x = boundaryBox.get(b.id); return b.kind === 'frame' ? { ...x, y: x.y - FRAME_NAME, height: x.height + FRAME_NAME } : x; });
      const blocks = [...others, ...names, ...walls];
      const segs = pts.slice(1).map((q, n) => [pts[n], q]);
      if (blocks.some((r) => segs.some((sg) => crosses(sg, r)))) {
        avoided = avoidRoute(from, to, gap, blocks, [...blocks, extentOf.get(e.from), extentOf.get(e.to)], unders, runs);
        if (avoided) pts = avoided.pts;
      }
    }
    runs.push(...pts.slice(1).map((q, n) => [pts[n], q]));
    plans.push({ i, e, k, edgeStyle, gap, from, to, startAnchor, endAnchor, corner, route, pts, avoided });
  }

  spreadEnds(plans, geom);
  const lines = plans.flatMap(({ pts }) => pts.slice(1).map((q, n) => [pts[n], q]));

  for (const { i, e, k, edgeStyle, gap, from, to, startAnchor, endAnchor, corner, route, pts, avoided, jogged } of plans) {
    const ox = pts[0].x;
    const oy = pts[0].y;

    // An elbow arrow hands routing to the app, which keeps the corners square
    // when a box moves. It only works on a bound arrow: without a shape at each
    // end there is nothing to route between, so fall back to fixed points. A
    // loop is elbowed whatever the routing says: the app moves only the two
    // ends of any other arrow, which folds a loop over itself.
    const routing = choose(`edges[${i}].routing`, e.routing, ROUTINGS, S.edgeRouting);
    const elbowed = !!startAnchor && !!endAnchor
      && (corner !== null || (routing === 'elbow' && route !== 'straight'));

    const a = arrow({
      x: Math.round(ox),
      y: Math.round(oy),
      points: pts.map((p) => [Math.round(p.x - ox), Math.round(p.y - oy)]),
      strokeColor: edgeStyle.color,
      strokeWidth: edgeStyle.strokeWidth,
      strokeStyle: edgeStyle.strokeStyle,
      roughness: e.roughness ?? style.tokens.roughness,
      endArrowhead: e.endArrowhead === null ? null : head(`edges[${i}].endArrowhead`, e.endArrowhead, 'arrow'),
      startArrowhead: head(`edges[${i}].startArrowhead`, e.startArrowhead, null),
      elbowed,
    });
    // The app keeps a fixed segment where it is when either end moves, and
    // routes the first and last runs to it; checked in the app (#124).
    if (avoided && elbowed) {
      a.fixedSegments = a.points.slice(2, -1).map((q, n) => ({ index: n + 2, start: a.points[n + 1], end: q }));
    }
    if ((avoided || jogged) && !elbowed) a.roundness = null;
    const last = pts[pts.length - 1];
    bindArrow(a, startAnchor, endAnchor, {
      gap,
      fixedPoints: elbowed
        ? [fixedOn(elementBox(startAnchor), pts[0], sideOf(pts[0], from)), fixedOn(elementBox(endAnchor), last, sideOf(last, to))]
        : null,
    });
    edgeLayer.push(a);
    edgeOf.set(a.id, `${e.from}->${e.to}`);
    edgeEnds.set(a.id, [e.from, e.to]);
    edgeName.set(a.id, e.id ?? `${e.from}->${e.to}`);

    if (e.label) {
      // Free text alongside the line, not a bound label: that is what the
      // corpus does, and an elbow arrow will not carry a bound label at all.
      const bound = e.labelBound ?? (S.edgeLabelBound && !elbowed);
      const size = e.labelSize ?? FONT.S;
      const m = measureText(e.label, size, S.fontFamily);
      // A loop's caption goes on the far side of its outer run, away from the
      // node and its own caption.
      const mid = corner === null ? polylineMidpoint(pts, (d) => Math.abs(m.width * d.x) + Math.abs(m.height * d.y) + 20)
        : { x: (pts[2].x + pts[3].x) / 2, y: pts[2].y, dir: { x: 1, y: 0 } };
      const under = corner !== null && !bound && LOOP_CORNERS[corner].end[1] === 1;
      // Beside the run, so the line stays unbroken instead of being knocked
      // out by the text: 10px above a horizontal run, 14px right of a vertical
      // one. A diagonal run used to get the vertical rule and ran through its
      // own label (#315); the label moves out along the run's normal, upwards,
      // by its box's half-extent that way plus the margin.
      const { x: ux, y: uy } = mid.dir;
      let [nx, ny] = [uy, -ux];
      if (ny > 0 || (ny === 0 && nx < 0)) [nx, ny] = [-nx, -ny];
      const off = bound ? 0
        : Math.abs(m.width / 2 * uy) + Math.abs(m.height / 2 * ux) + 10 * Math.abs(ux) + 14 * Math.abs(uy);
      // The other side of the run instead, when it holds fewer nodes, texts
      // and lines. Shortening a run to clear a caption (#314) moved a label
      // onto another edge's line, which validate now reports (#316).
      const at = (sign, d = 0) => ({
        x: mid.x + ux * d + sign * nx * off - m.width / 2, y: mid.y + uy * d + sign * ny * off - m.height / 2,
        width: m.width, height: m.height,
      });
      let sign = 1;
      let slide = 0;
      if (!bound && corner === null) {
        const taken = [...extentOf.values(), ...[...scopes, ...edgeLayer].filter((el) => el.type === 'text').map(elementBox)];
        const hits = (b) => taken.filter((o) => b.x < o.x + o.width && o.x < b.x + b.width && b.y < o.y + o.height && o.y < b.y + b.height).length
          + lines.filter(([p, q]) => segmentHitsBox(p, q, b)).length;
        if (hits(at(-1)) < hits(at(1))) sign = -1;
        // Both sides taken at the middle: along the run, nearest the middle
        // first, to the first spot clear of boundary strokes as well, the
        // label staying beside its own run. One sat on an icon in the AWS
        // template (#319).
        // A frame that holds both ends grows to hold the label, so its edge is
        // no obstacle here.
        const borders = [
          ...scopes.filter((el) => el.type === 'rectangle'),
          ...boundaries.filter((b) => b.kind === 'frame' && !(holds(b.id, e.from) && holds(b.id, e.to)))
            .map((b) => boundaryBox.get(b.id)),
        ];
        // Judged where it is written, on whole pixels: half a pixel put one label
        // on a border the search had called clear.
        const crosses = (b) => borders.some((r) => crossesBorder({ ...b, x: Math.round(b.x), y: Math.round(b.y) }, r));
        const clear = (b) => !crosses(b) && !hits(b);
        const reach = (margin) => Math.abs(m.width / 2 * ux) + Math.abs(m.height / 2 * uy) + margin;
        // The first clear spot along the run, nearest the middle first.
        const search = (from, step, margin, fits) => {
          const half = reach(margin);
          const room = Math.max(mid.from ?? 0, mid.to ?? 0) - half;
          for (let d = from; d <= room || d === 0; d += step) {
            for (const [s, dd] of [[sign, d], [-sign, d], [sign, -d], [-sign, -d]]) {
              if ((dd === 0 || (dd > 0 ? mid.to : mid.from) - half >= d) && fits(at(s, dd))) {
                [sign, slide] = [s, dd];
                return true;
              }
            }
          }
          return false;
        };
        if (hits(at(sign))) search(16, 16, 12, clear);
        // On a border, or about to touch one: the gap beside it is often a few
        // pixels wider than the label, so look in small steps and closer to the
        // run's ends, for a spot with air round the text, then for any (#475).
        const near = (b) => crosses({ x: b.x - 4, y: b.y - 4, width: b.width + 8, height: b.height + 8 });
        if (near(at(sign, slide)) && !search(0, 2, 4, (b) => !near(b) && !hits(b)) && crosses(at(sign, slide))) {
          search(0, 2, 4, clear);
        }
      }
      const t = text({
        text: e.label, fontSize: size, fontFamily: S.fontFamily,
        textAlign: 'center', verticalAlign: 'middle',
        strokeColor: edgeStyle.labelColor,
        containerId: bound ? a.id : null,
        width: m.width, height: m.height,
        x: Math.round(at(sign, slide).x),
        y: Math.round(under ? mid.y + 10 : at(sign, slide).y),
      });
      if (bound) a.boundElements = [...(a.boundElements ?? []), { id: t.id, type: 'text' }];
      edgeLayer.push(t);
      edgeEnds.set(t.id, [e.from, e.to]);
      edgeName.set(t.id, edgeName.get(a.id));
    }
  }

  // ------------------------------------------------------------ frames
  //
  // A frame clips what belongs to it, and an edge with both ends in one belongs
  // to it. Boundaries are sized before any edge is routed, so a loop or a
  // detour that ran past a frame's edge, or its label, was cut off in the app
  // and validate passed (#427). The frame holds them with the room it leaves
  // round a node, and each boundary round it grows to hold the frame.

  // The nearest frame at or above a boundary. A scope nested in a frame is a
  // member of it, or dragging the frame would leave the scope's own box and
  // caption behind. validateSpec refuses a boundary cycle; the seen set only
  // keeps a malformed call from spinning.
  const parentOfBoundary = new Map(boundaries.map((b) => [b.id, b.parent]));
  const frameAbove = (id) => {
    const seen = new Set();
    for (let at = id; at !== undefined && at !== null && !seen.has(at); at = parentOfBoundary.get(at)) {
      seen.add(at);
      if (frameIdFor.has(at)) return frameIdFor.get(at);
    }
    return null;
  };
  const frameOfNode = new Map((spec.nodes ?? []).map((n) => [n.id, frameAbove(n.parent)]));
  // An edge that leaves the frame is not part of it: dragging the frame would
  // pull one end away from the shape it is bound to.
  const frameOfEdge = (id) => {
    const [from, to] = edgeEnds.get(id);
    const fid = frameOfNode.get(from);
    return fid && fid === frameOfNode.get(to) ? fid : null;
  };
  const redraw = (id) => {
    const b = byBoundary.get(id);
    const box = boundaryBox.get(id);
    if (b.kind === 'frame') {
      Object.assign(frames.find((fr) => fr.id === frameIdFor.get(id)), box);
      return;
    }
    for (const el of scopes) {
      if (boundaryOf.get(el.id) !== id) continue;
      if (el.type === 'rectangle') {
        Object.assign(el, box);
      } else {
        const outside = outsideLabel(b, box);
        el.x = outside ? outside.x : Math.round(box.x + INSET);
        el.y = outside ? outside.y : Math.round(box.y + HEADING_TOP);
      }
    }
  };
  const grow = (id, held) => {
    const box = boundaryBox.get(id);
    const pad = padOf(byBoundary.get(id));
    const u = bbox(held.map((r) => ({ ...r, isDeleted: false, type: 'rectangle' })));
    const x0 = Math.min(box.x, Math.round(u.x - pad.left));
    const y0 = Math.min(box.y, Math.round(u.y - pad.top));
    const x1 = Math.max(box.x + box.width, Math.round(u.x + u.width + pad.right));
    const y1 = Math.max(box.y + box.height, Math.round(u.y + u.height + pad.bottom));
    if (x0 === box.x && y0 === box.y && x1 === box.x + box.width && y1 === box.y + box.height) return;
    Object.assign(box, { x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
    redraw(id);
    const parent = byBoundary.get(id).parent;
    if (parent != null) grow(parent, heldOf(byBoundary.get(id), box));
  };
  for (const b of boundaries) {
    if (b.kind !== 'frame') continue;
    const inner = edgeLayer.filter((el) => frameOfEdge(el.id) === frameIdFor.get(b.id));
    if (inner.length) grow(b.id, inner.map(elementBox));
  }

  // A non-member set between two members is drawn inside the boundary (#378),
  // and a frame grown to hold its edges can take one in.
  const strays = strayMembers([
    ...boundaries.map((b) => ({ id: b.id, parent: b.parent, box: boundaryBox.get(b.id), boundary: true })),
    ...(spec.nodes ?? []).filter((n) => n.kind !== 'text' && geom.has(n.id))
      .map((n) => ({ id: n.id, parent: n.parent, box: geom.get(n.id) })),
  ]);
  for (const stray of strays) report.notes.push(strayNote(stray));

  // ------------------------------------------------------------ chrome

  const contentBox = bbox([...frames, ...scopes, ...nodeLayer, ...edgeLayer]);

  if (spec.title) {
    const m = measureText(spec.title, FONT.L, S.fontFamily);
    chrome.push(text({
      text: spec.title, fontSize: FONT.L, fontFamily: S.fontFamily,
      textAlign: 'left', strokeColor: PALETTE.black.stroke,
      width: m.width, height: m.height,
      x: Math.round(contentBox.x), y: Math.round(contentBox.y - m.height - 34),
    }));
  }

  // Two non-negotiables the builder can see and nothing checked on any host:
  // assumptions on the canvas, and a legend for more than one kind (#384). A
  // sheet of icons with no connector claims no flow.
  const nodes = spec.nodes ?? [];
  if (nodes.length > 3 && spec.edges?.length && !nodes.some((n) => n.kind === 'note')) {
    report.notes.push('no note on the canvas: put the assumptions from your report on it, a `note` node (pattern 10)');
  }
  if (spec.legend === false && usedKinds.size > 1) {
    report.notes.push(`legend: false drew no legend for ${usedKinds.size} connector kinds (${[...usedKinds].join(', ')}): `
      + 'a legend is a non-negotiable with more than one kind (pattern 10); remove the key, or say why in the report');
  }
  if (spec.legend !== false && usedKinds.size > 1) {
    for (const mismatch of legendMismatches) {
      report.notes.push(`edges[${mismatch.i}] ${mismatch.from} -> ${mismatch.to} (${mismatch.kind}) differs from its legend sample: ${mismatch.differing.join(', ')}`);
    }
    const lx = Math.round(spec.legendX ?? contentBox.x + contentBox.width + 90);
    const ly = Math.round(spec.legendY ?? contentBox.y);
    const group = newId();
    const title = measureText('Legend', FONT.M, S.fontFamily);
    chrome.push(text({
      text: 'Legend', fontSize: FONT.M, fontFamily: S.fontFamily, textAlign: 'left',
      strokeColor: PALETTE.black.stroke, width: title.width, height: title.height,
      x: lx, y: ly, groupIds: [group],
    }));
    [...usedKinds].forEach((kind, i) => {
      const k = EDGE_KINDS[kind];
      const y = ly + 44 + i * 40;
      chrome.push(arrow({
        x: lx, y,
        points: [[0, 0], [70, 0]],
        strokeColor: k.color, strokeWidth: k.width, strokeStyle: k.strokeStyle,
        roughness: S.roughness, groupIds: [group],
      }));
      const m = measureText(k.meaning, FONT.S, S.fontFamily);
      chrome.push(text({
        text: k.meaning, fontSize: FONT.S, fontFamily: S.fontFamily, textAlign: 'left',
        strokeColor: PALETTE.black.stroke, width: m.width, height: m.height,
        x: lx + 86, y: Math.round(y - m.height / 2), groupIds: [group],
      }));
    });
  }

  // Frame membership follows ownership, not geometry. It used to be inferred by
  // testing whether an element fitted inside its node's routing box, so a free
  // icon caption or a sublabel - which sit outside that box by construction -
  // lost the frame their node's parent declared, while an unrelated node that
  // merely overlapped the box could gain one (#158).
  if (frameIdFor.size) {
    // Excalidraw has no nested frames. The inner one is still drawn and still
    // owns what is parented to it; it is simply not a member of the outer one.
    for (const b of boundaries) {
      if (b.kind !== 'frame') continue;
      const outer = frameAbove(b.parent);
      if (outer) {
        report.notes.push(`boundary "${b.id}" is a frame inside a frame, which Excalidraw does not support; `
          + 'its contents are members of it and it is not a member of the outer frame');
      }
    }

    for (const el of [...scopes, ...nodeLayer, ...edgeLayer]) {
      if (nodeOf.has(el.id)) {
        const fid = frameOfNode.get(nodeOf.get(el.id));
        if (fid) el.frameId = fid;
      } else if (boundaryOf.has(el.id)) {
        const fid = frameAbove(boundaryOf.get(el.id));
        if (fid) el.frameId = fid;
      } else if (edgeEnds.has(el.id)) {
        const fid = frameOfEdge(el.id);
        if (fid) el.frameId = fid;
      }
    }
  }

  // Scopes behind nodes behind arrows: an arrow drawn under a filled box
  // disappears, and a scope drawn last hides its own contents. Excalidraw also
  // wants each frame straight after its own members, which its renderer relies
  // on to clip them (#192). So: the scopes no frame holds, then each frame's
  // members in those same layers followed by the frame, then the rest.
  const layers = [...scopes, ...nodeLayer, ...edgeLayer];
  const unframed = (list) => list.filter((el) => !el.frameId);
  scene.elements = [
    ...unframed(scopes),
    ...frames.flatMap((fr) => [...layers.filter((el) => el.frameId === fr.id), fr]),
    ...unframed(nodeLayer), ...unframed(edgeLayer), ...chrome,
  ];
  reindex(scene.elements);
  // Each element names the spec entry that drew it, so validate can say node
  // "db" and not only a random id that appears in no spec (#353). The app
  // keeps customData through an edit and a save. A member names its boundary
  // too, so validate can tell a member from a node drawn inside one (#378).
  const frameBoundary = new Map([...frameIdFor].map(([b, fid]) => [fid, b]));
  const memberOf = new Map([...boundaries, ...(spec.nodes ?? [])].filter((x) => x.parent != null).map((x) => [x.id, x.parent]));
  const member = (key, id) => (memberOf.has(id) ? { [key]: id, parent: memberOf.get(id) } : { [key]: id });
  // The title and legend are stamped too, so an element with no stamp is one
  // someone added since, which a rebuild would drop (#376).
  const chromeIds = new Set(chrome.map((el) => el.id));
  for (const el of scene.elements) {
    const tag = nodeOf.has(el.id) ? member('node', nodeOf.get(el.id))
      : boundaryOf.has(el.id) ? member('boundary', boundaryOf.get(el.id))
        : frameBoundary.has(el.id) ? member('boundary', frameBoundary.get(el.id))
          : edgeName.has(el.id) ? { edge: edgeName.get(el.id) }
            : chromeIds.has(el.id) ? { chrome: true } : null;
    if (tag) el.customData = { ...el.customData, arkitect: tag };
  }
  // Reported, not rerouted unless the edge asked for "avoid" (#124): the fix is
  // the spec author's to choose (#125).
  for (const c of connectorCrossings(scene.elements)) {
    const node = c.members.map((id) => nodeOf.get(id)).find(Boolean);
    if (!edgeOf.has(c.arrow) || !node) continue;
    report.crossings.push(`edge ${edgeOf.get(c.arrow)} crosses node ${node}; move ${node} off the line or give the edge "route": "avoid"`);
  }
  // An icon no edge touches claims no relation (#244). Draw.io's validate reads
  // this off the file; a scene cannot tell an icon from a drawn glyph, so here
  // the spec says it. A deliberate shared tier is fine; the note only asks.
  const ended = new Set((spec.edges ?? []).flatMap((e) => [e.from, e.to]));
  const alone = (spec.nodes ?? []).map(iconKind)
    .filter((n) => ['icon', 'placeholder'].includes(n?.kind) && !ended.has(n.id)).map((n) => n.id);
  if (alone.length) report.notes.push(`${alone.length} icon${alone.length > 1 ? 's have' : ' has'} no edge: ${alone.join(', ')}`);
  // The last word before anything is written. main() backs up and writes only
  // after buildDiagram returns, so a throw here leaves the target untouched.
  const nonFinite = nonFiniteBoxes(scene.elements.map((el) => ({
    id: nodeOf.get(el.id) ?? el.id, x: el.x, y: el.y, width: el.width, height: el.height,
  })));
  if (nonFinite.length) throw new SpecError(nonFinite);

  return { scene, report, pitch: { col: L.colPitch, row: L.rowPitch } };
}

// The app writes the same `source` an Arkitect scene does, so the sign is the
// customData.arkitect the builder stamps on what it draws (#353), which the
// app keeps through an edit and a save (#339).
export const isArkitectScene = (text) => (JSON.parse(text).elements ?? []).some((el) => el?.customData?.arkitect);

// The elements of a scene this build replaces that carry no stamp, so someone
// added them since it was built, and this build does not draw them (#376). A
// title or legend drawn before chrome was stamped sits where this build draws
// the same kind of chrome, so it is not counted; anything else is, even where
// it sits on a shape this build draws (#426). A bound label goes with its
// shape, and names it.
export function droppedElements(oldText, scene) {
  const old = (JSON.parse(oldText).elements ?? []).filter((el) => el && typeof el === 'object' && !el.isDeleted);
  const spot = (el) => `${el.type}@${Math.round(el.x)},${Math.round(el.y)}`;
  const drawn = new Set(scene.elements.filter((el) => el.customData?.arkitect?.chrome).map(spot));
  const byId = new Map(old.map((el) => [el.id, el]));
  const textOf = (el) => (el.type === 'text' ? el.text
    : (el.boundElements ?? []).map((b) => byId.get(b?.id)).find((t) => t?.type === 'text')?.text) ?? '';
  return old.filter((el) => !el.customData?.arkitect && !(el.type === 'text' && byId.has(el.containerId)) && !drawn.has(spot(el)))
    .map((el) => ({ id: String(el.id), label: `${el.type}${textOf(el) ? ` "${String(textOf(el)).replace(/\s+/g, ' ').trim().slice(0, 40)}"` : ''}` }));
}

const USAGE = 'usage: build-diagram.mjs <spec.json> --out <file.excalidraw> [--seed N] [--keep-backups N] [--defaults] [--verbose]\n'
  + '       build-diagram.mjs --print-style [--verbose] [--defaults]';

function main(argv) {
  const { options, positionals } = parseCliOrExit(argv, {
    values: { '--out': null, '--keep-backups': null, '--seed': null }, switches: ['--defaults', '--print-style', '--verbose'],
  }, USAGE);
  const defaults = Boolean(options.defaults);
  const verbose = Boolean(options.verbose);
  if (options['print-style']) {
    if (positionals.length || options.out !== undefined || options['keep-backups'] !== undefined || options.seed !== undefined) {
      exitUsage('--print-style builds nothing, so it takes no spec, --out, --seed or --keep-backups', USAGE);
    }
    const style = loadStyleOrWarn(defaults);
    console.log(JSON.stringify(verbose ? { store: engineStore('excalidraw'), ...styleSummary(style, { full: true }) } : printedStyle(style), null, 2));
    return;
  }
  if (positionals.length !== 1) {
    exitUsage(positionals.length ? `expected one spec file, got ${positionals.length}` : 'expected a spec file', USAGE);
  }
  if (!options.out) exitUsage('--out <file.excalidraw> is required', USAGE);
  const [specPath] = positionals;
  const { out } = options;
  const outBad = outProblem(out, { inputs: [specPath], exts: ['.excalidraw', '.json'], install: !defaults });
  if (outBad) exitUsage(outBad, USAGE);
  const keep = options['keep-backups'] ?? String(DEFAULT_KEEP_BACKUPS);
  if (!/^\d+$/.test(keep) || !Number.isSafeInteger(Number(keep))) {
    exitUsage(`--keep-backups expects how many backups to keep, a whole number (0 keeps all), got ${keep}`, USAGE);
  }

  const seed = options.seed === undefined ? null : parseSeed(options.seed);
  if (options.seed !== undefined && seed === null) {
    exitUsage(`--seed expects a whole number from 0 to 4294967295, got ${options.seed}`, USAGE);
  }

  // One line, not a stack trace: the message never quotes the spec's content.
  let spec;
  try {
    spec = readJson(specPath);
  } catch (error) {
    exitUsage(readProblem(specPath, error, 'spec file'));
  }
  const style = loadStyleOrWarn(defaults);
  let built;
  try {
    built = buildDiagram(spec, { style, seed });
  } catch (error) {
    if (!(error instanceof SpecError)) throw error;
    // Refused before the backup and the write, so an existing file is untouched.
    console.error(JSON.stringify({ ok: false, spec: specPath, wrote: null, errors: error.errors }, null, 2));
    process.exit(1);
  }
  const { scene, report } = built;
  // A missing output folder is created, not reported as a stack trace (#113).
  mkdirSync(dirname(out), { recursive: true });
  const foreign = replacesForeign(out, isArkitectScene);
  // A scene someone added to since it was built: name what this build drops,
  // and keep the backup that holds it out of retention (#376). An element
  // restyled or moved there is named the same way (#403).
  let dropped = [];
  let changed = [];
  let flattened = null;
  if (existsSync(out)) {
    try {
      const old = readFileSync(out, 'utf8');
      dropped = droppedElements(old, scene);
      changed = replacedElements(old, built, spec, style);
      flattened = flattenedNote(out, old, scene, spec, report.icons);
    } catch { /* not a scene: it drops nothing it can name */ }
  }
  const backup = backupExisting(out, { kept: dropped.length + changed.length > 0 });
  writeScene(out, scene);
  if (foreign) report.notes.unshift(foreignNote(out, backup));
  else report.notes.unshift(...(dropped.length ? [droppedNote(out, backup, dropped)] : []), ...(changed.length ? [changedNote(out, backup, changed)] : []));
  if (flattened) report.notes.push(flattened);
  // A backup that git would commit, said once and only then (#497).
  const unignored = unignoredBackupNote(out, backup);
  if (unignored) report.notes.push(unignored);
  // A README picture rendered from the scene this build replaced still holds that scene (#480).
  let written;
  report.notes.push(...staleImageNotes(out, 'excalidraw', (bytes) => {
    const held = sceneInImage(bytes);
    return held == null ? null : sceneIdentity(JSON.parse(held)) === (written ??= sceneIdentity(scene));
  }));
  // Only once the new file is written: a failed write keeps every backup (#49).
  const pruned = pruneBackups(out, { keep: Number(keep) });

  const view = bbox(scene.elements);
  const printed = {
    wrote: out,
    backup,
    pruned,
    elements: scene.elements.length,
    embeddedFiles: Object.keys(scene.files).length,
    // Rebuilding with the same seed, spec, style and assets gives the same bytes.
    seed,
    canvas: `${Math.round(view.width)}x${Math.round(view.height)}`,
    // Only where the builder chose the cells (#495).
    ...(report.layout ? { layout: report.layout, grid: report.grid } : {}),
    icons: {
      resolved: report.icons.length,
      embedded: report.icons.filter((icon) => icon.kind === 'embedded').map(({ kind, ...icon }) => icon),
      ...(verbose ? { sources: report.iconSources } : {}),
      opaqueBackground: report.opaqueIcons,
      // Items that already draw their own name, so no caption was added.
      selfCaptioned: report.selfCaptioned,
    },
    // Never quietly swallowed: an unfilled slot is visible in the scene and
    // named here, so it gets mentioned to the user rather than shipped.
    placeholders: report.missingIcons.length ? {
      count: report.missingIcons.length,
      // The node and the search text, as Draw.io's icons.missing has them (#477).
      forComponents: report.missingIcons.map((query, i) => ({ node: report.missingNodes[i], query })),
      drawnAs: 'a dotted violet square with a "?", captioned, grouped',
      resolve: [
        `${command('excalidraw', 'icon', '<component>')}   search the bundled libraries again`,
        `${command('excalidraw', 'libraries', '--unnamed')}   libraries whose items need looking at`,
        'Then set "icon": "<library>:<n>" on the node and rebuild,',
        'or open the scene and drop the mark on top of the slot by hand.',
      ],
    } : null,
    // Drawn, but not as the spec said. Treat it like a placeholder: fix the kind
    // and rebuild, or say why it stays (#48).
    unknownKinds: report.unknownKinds,
    // Written, and not drawn at all: a key this builder has no use for. Same
    // treatment - fix it or report it; do not let it stand as done (#205).
    unknownFields: report.unknownFields,
    // A plain shape laid over nodes it does not own, or sized in grid cells.
    // Drawn as asked; fix it or say why it stays (#204).
    looksLikeBoundary: report.looksLikeBoundary,
    // A plain shape whose label names a product with a bundled mark: drawn as
    // text. Paste an entry's `replace` over its node, or say why it stays text
    // (#240, #287).
    namesAProduct: report.namesAProduct,
    // A connector drawn through a node it does not connect (#125). Ten, and how
    // many more, as validate stops at ten: a big scene's list ran to kilobytes (#477).
    crossings: cap(report.crossings),
    notes: report.notes,
    // Which style drew this: the house style, or this install's override (#90).
    style: styleSummary(style),
  };
  // The scene as written, checked as `validate` checks it, and every line above
  // that needs acting on, in one list (#437).
  const validated = validateFile(out);
  console.log(JSON.stringify({ ...printed, validate: verdict(validated), todo: todoOf(printed, validated, RESTATED) }, null, 2));
}

if (process.argv[1] && process.argv[1].endsWith('build-diagram.mjs')) main(process.argv.slice(2));
