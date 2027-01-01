// What someone changed in an editor, folded back into the spec the file carries
// (#494). One hand edit used to close the spec route: a rebuild put every box
// back, so the next change was hand-written XML or scene JSON. Three kinds of edit
// have a place in a spec, where a shape sits, how big a node is and what it says,
// and they are read here; anything else is named, never dropped quietly.
//
// The carried spec is built again in memory and the file compared with that, so
// neither engine needs the inverse of its own layout: a shape's place is linear
// in `col` and `row`, and a move of d is d / pitch of a cell.
//
// Each engine describes a diagram, the file or a build, as one list a page:
//   { kind, id, index, box, text, look, ends, parent, sized, touched, swept, ... }
// `kind` is node, boundary, edge, title, subtitle or legend; `index` the entry's
// place in the spec; `sized` how a node takes a size: 'box' by its `width` and
// `height`, 'mark' by a `width` its artwork is fitted to, null when neither;
// `touched` whether the file no longer matches what the build recorded (#403),
// so a difference that is only another version's drawing, with nobody's edit
// behind it, is never taken for one; `swept` whether it may have moved without
// that, inside a container someone dragged.

import { autoPlace } from './auto-place.mjs';
import { iconKind } from './icon-kind.mjs';

// Coordinates are written as whole pixels, a child's from its parent's corner.
const NEAR = 1.5;
const near = (a, b, by = NEAR) => Math.abs(a - b) <= by;

// How far a box moved on one axis. One edge still in place is a resize, or text
// measured again in another font, not a move; else its middle says.
const slid = (at, size, was, wasSize) => (near(at, was, 0.5) || near(at + size, was + wasSize, 0.5) ? 0
  : at + size / 2 - (was + wasSize / 2));
const shiftOf = (now, was) => ({ dx: slid(now.x, now.width, was.x, was.width), dy: slid(now.y, now.height, was.y, was.height) });
const far = ({ dx, dy }, by = 0.5) => Math.abs(dx) > by || Math.abs(dy) > by;
const offCentre = (now, was) => ({ dx: now.x + now.width / 2 - (was.x + was.width / 2), dy: now.y + now.height / 2 - (was.y + was.height / 2) });
const sameSize = (a, b) => near(a.width, b.width) && near(a.height, b.height);

// The size someone gave a node, as its spec fields take it, or null: a mark
// keeps its proportions, so one that was stretched has no size to write.
function sizeFor(was, box) {
  if (was.sized === 'box') return { width: Math.max(1, Math.round(box.width)), height: Math.max(1, Math.round(box.height)) };
  const scale = box.width / was.box.width;
  return was.sized === 'mark' && scale > 0 && near(was.box.height * scale, box.height) ? { scale } : null;
}

// A label typed or deleted is new text, not a new look: only what both have counts.
const differ = (a, b, key) => a[key] != null && b[key] != null && a[key] !== b[key];

const keyOf = (item) => `${item.kind}:${item.index}`;
const byKey = (page) => new Map(page.items.map((item) => [keyOf(item), item]));

// What was done to each entry of one page: `move`, `size`, `text` (undefined when
// it reads as built) and `left`, what no spec field can take. A node is drawn
// centred on its cell, so one resized from an edge, which did not move, still
// has a new `centre`.
function editsOf(file, built) {
  const now = byKey(file);
  const edits = [];
  for (const was of built.items) {
    const item = now.get(keyOf(was));
    const edit = { kind: was.kind, id: was.id, index: was.index, name: was.name ?? was.id, was, item, move: null, size: null, text: undefined, left: [] };
    if (!item) edit.left.push('deleted');
    else if (item.unclear) edit.left.push('copied or partly deleted');
    else {
      const shift = (item.touched || item.swept) && item.box && was.box ? shiftOf(item.box, was.box) : null;
      if (shift && far(shift)) {
        if (was.kind === 'node' || was.kind === 'boundary') edit.move = shift;
        else edit.left.push('moved');
      }
      if (item.ends !== was.ends) edit.left.push('reconnected');
      if ((item.parent ?? null) !== (was.parent ?? null) && (edit.move || item.touched)) edit.left.push(was.parent ? `taken out of "${was.parent}"` : `put in "${item.parent}"`);
    }
    if (item?.touched && !item.unclear) {
      if (item.box && was.box && !was.textOnly && !sameSize(item.box, was.box)) {
        edit.size = sizeFor(was, item.box);
        if (edit.size) edit.centre = offCentre(item.box, was.box);
        else edit.left.push('resized');
      }
      if ((item.text ?? '') !== (was.text ?? '')) edit.text = item.text ?? '';
      if (item.formatted) edit.left.push('text formatting');
      if (differ(item, was, 'look') || differ(item, was, 'textLook')) edit.left.push(was.kind === 'legend' ? 'changed' : 'restyled');
      if (differ(item, was, 'words')) edit.left.push('its other text changed');
      edit.route = differ(item, was, 'route') || differ(item, was, 'textAt');
    }
    if (edit.move || edit.size || edit.text !== undefined || edit.left.length || edit.route) edits.push(edit);
  }
  // A connector follows the shapes it joins, so its route is an edit of its own
  // only where neither of them went anywhere.
  const moved = new Set(edits.filter((e) => e.move).map((e) => `${e.kind}:${e.id}`));
  for (const e of edits) {
    if (e.route && !(e.was.ends ?? '').split('\n').some((end) => moved.has(end))) e.left.push('rerouted');
  }
  return edits.filter((e) => e.move || e.size || e.text !== undefined || e.left.length);
}

// A label the builder wrapped holds line breaks the spec does not. Where the
// drawn text is the spec's with some spaces turned into breaks, only the part
// that was retyped is taken from the file.
function retyped(label, drawn, text) {
  const written = String(label ?? '');
  if (written.length !== drawn.length || written.replace(/\s/g, ' ') !== drawn.replace(/\s/g, ' ')) return text;
  let head = 0;
  while (head < Math.min(drawn.length, text.length) && drawn[head] === text[head]) head += 1;
  let tail = 0;
  while (tail < Math.min(drawn.length, text.length) - head && drawn.at(-1 - tail) === text.at(-1 - tail)) tail += 1;
  return written.slice(0, head) + text.slice(head, text.length - tail) + written.slice(written.length - tail);
}

const LISTS = { node: 'nodes', boundary: 'boundaries', edge: 'edges' };
const cellNumber = (n) => Number(n.toFixed(4)) + 0;

// One page of the spec with its moves, new sizes and new text in it.
function foldPage(written, edits, pitch) {
  const moves = edits.filter((e) => (e.centre ? far(e.centre) : e.move));
  // A page that places nothing is laid out from its edges and the names of its
  // boundaries, so one place given would send every other node to 0,0 (#495).
  const replaced = moves.length || edits.some((e) => e.kind === 'boundary' && e.text !== undefined);
  const auto = replaced ? autoPlace(written) : null;
  const page = { ...(auto?.page ?? written) };
  for (const list of Object.values(LISTS)) if (Array.isArray(page[list])) page[list] = page[list].map((item) => ({ ...item }));

  for (const e of moves) {
    const item = page[LISTS[e.kind]][e.index];
    // A boundary is as big as what it holds, and goes where that goes; only a
    // span of its own, or an empty one's place, has to be moved with it.
    if (e.kind === 'boundary') {
      const holds = ['nodes', 'boundaries'].some((list) => (page[list] ?? []).some((x) => x.parent === item.id));
      if (holds && ['col', 'row', 'cols', 'rows'].every((key) => item[key] == null)) continue;
      if (e.left.includes('resized')) continue;
    }
    const { dx, dy } = e.centre ?? e.move;
    if (far({ dx, dy: 0 })) item.col = cellNumber((item.col ?? 0) + dx / pitch.col);
    if (far({ dx: 0, dy })) item.row = cellNumber((item.row ?? 0) + dy / pitch.row);
  }
  for (const { size, index } of edits.filter((e) => e.size)) {
    const item = page.nodes[index];
    if (size.scale) item.width = Math.max(1, Math.round((item.width ?? pitch.mark) * size.scale));
    else Object.assign(item, size);
  }
  for (const e of edits) {
    if (e.text === undefined) continue;
    const [item, field] = LISTS[e.kind] ? [page[LISTS[e.kind]][e.index], 'label'] : [page, e.kind];
    // An icon or a logo with no name of its own is found by its label: a new
    // label would have drawn another product's mark.
    const { kind } = iconKind(item);
    if (e.kind === 'node' && ['icon', 'logo'].includes(kind) && item[kind] == null && item.label != null) item[kind] = String(item.label);
    if (e.text) item[field] = retyped(item[field], e.was.text ?? '', e.text);
    else delete item[field];
  }
  return { page, auto: Boolean(auto) };
}

const sameBox = (a, b, by) => near(a.x, b.x, by) && near(a.y, b.y, by) && near(a.width, b.width, by) && near(a.height, b.height, by);

// Fold a file's edits into `spec`. `build(spec)` draws it, `{ pages, pitch }`;
// `file(pages)` describes the file, given the build it came from; `added` names
// what someone drew, given the same build. Returns the spec to print, what went
// in it, what did not (`{ name, why }`), the pages it had to place by hand, and
// how many untouched shapes this install draws somewhere else.
export function foldEdits(spec, { build, file, added }) {
  const built = build(spec);
  const pages = file(built);
  const edits = built.pages.map((page, n) => editsOf(pages[n], page));
  let placed;
  const foldAll = () => {
    placed = [];
    const fold = (written, n) => {
      const { page, auto } = foldPage(written, edits[n], built.pitch);
      if (auto) placed.push(built.pages[n].name);
      return page;
    };
    return Array.isArray(spec.pages) ? { ...spec, pages: spec.pages.map(fold) } : fold(spec, 0);
  };
  let folded = foldAll();

  // Checked against a build of what will be printed, not assumed: whatever still
  // lands elsewhere is said.
  let again = build(folded);
  // A note as tall as its text hangs from where a shorter one starts, so giving
  // it a height moves it. What the size alone moved is taken off, once.
  const hung = again.pages.flatMap((page, n) => {
    const drawn = byKey(page);
    return edits[n].filter((e) => e.size && drawn.has(keyOf(e)))
      .map((e) => ({ e, off: offCentre(e.item.box, drawn.get(keyOf(e)).box) })).filter(({ off }) => far(off, NEAR));
  });
  if (hung.length) {
    for (const { e, off } of hung) e.centre = { dx: e.centre.dx + off.dx, dy: e.centre.dy + off.dy };
    folded = foldAll();
    again = build(folded);
  }
  let elsewhere = 0;
  again.pages.forEach((page, n) => {
    const now = byKey(pages[n]);
    const edited = new Map(edits[n].map((e) => [keyOf(e), e]));
    for (const drawn of page.items) {
      const item = now.get(keyOf(drawn));
      if (!item?.box || !drawn.box || item.unclear) continue;
      const edit = edited.get(keyOf(drawn));
      if (drawn.kind === 'node') {
        if (edit?.size) {
          if (!sameBox(item.box, drawn.box, NEAR)) edit.left.push('resized, but drawn another size');
          continue;
        }
        if (!far(shiftOf(item.box, drawn.box), NEAR)) continue;
        if (edit?.move) edit.left.push('moved, but drawn elsewhere');
        else if (!item.touched) elsewhere += 1;
      } else if (drawn.kind === 'boundary' && edit?.move && !edit.left.includes('resized') && !sameBox(item.box, drawn.box, 2 * NEAR)) {
        edit.left.push('moved apart from what it holds');
      }
    }
  });

  const all = edits.flat();
  const went = (e, how) => !e.left.some((why) => why.startsWith(how));
  const moved = all.filter((e) => e.move && went(e, 'moved')).map((e) => e.name);
  const resized = all.filter((e) => e.size && went(e, 'resized')).map((e) => e.name);
  const relabelled = all.filter((e) => e.text !== undefined).map((e) => e.name);
  const took = moved.length + resized.length + relabelled.length > 0;
  return {
    // With nothing to take, the spec as the file carries it, placing nothing it did not place.
    spec: took ? folded : spec, placed: took ? placed : [], elsewhere, moved, resized, relabelled,
    left: [...all.filter((e) => e.left.length).map((e) => ({ name: e.name, why: e.left.join(', ') })),
      ...pages.filter((p) => p.renamed).map((p) => ({ name: p.renamed, why: 'page renamed' })),
      ...added(built).map((d) => ({ name: d.label || d.id, why: 'added' }))],
  };
}

// The entries a build over an edited file draws as the file has them, because
// their edits are in its spec: a rebuild has nothing to say about those (#403).
// `pages` is what the new build draws, matched by kind and id, since the spec
// may have gained entries.
export function carriedBy(edits, pages) {
  const now = new Map(pages.flatMap((page) => page.items.map((item) => [`${page.id}\n${item.kind}:${item.id}`, item])));
  return edits.filter((e) => {
    const drawn = now.get(`${e.page}\n${e.kind}:${e.id}`);
    if (!drawn || e.left.length) return false;
    if (e.text !== undefined && (drawn.text ?? '').replace(/\s+/g, ' ') !== e.text.replace(/\s+/g, ' ')) return false;
    if (e.size) return sameBox(e.item.box, drawn.box, NEAR);
    return !e.move || (e.kind === 'boundary' ? sameBox(e.item.box, drawn.box, 2 * NEAR) : !far(shiftOf(e.item.box, drawn.box), NEAR));
  });
}

// Every edit of a file, for carriedBy(): the same reading, each with its page.
export function readEdits(spec, { build, file }) {
  const built = build(spec);
  const pages = file(built);
  return built.pages.flatMap((page, n) => editsOf(pages[n], page).map((e) => ({ ...e, page: page.id })));
}

const MOST = 10;
const some = (list, show) => list.slice(0, MOST).map(show).join(', ') + (list.length > MOST ? ` and ${list.length - MOST} more` : '');
const quoted = (name) => JSON.stringify(name);

// What `spec --with-edits` says on stderr, one line each.
export function foldReport(path, { moved, resized, relabelled, left, placed, elsewhere }) {
  const lines = [];
  const took = [['moved', moved], ['resized', resized], ['relabelled', relabelled]].filter(([, names]) => names.length)
    .map(([how, names]) => `${how} ${some(names, quoted)}`);
  lines.push(took.length ? `folded into this spec from ${path}: ${took.join('; ')}. A rebuild keeps them, and routes connectors and sizes boundaries again around them`
    : `no move, new size or new label to fold in from ${path}`);
  if (left.length) {
    lines.push(`not carried, so a rebuild draws the spec's or nothing: ${some(left, (l) => `${quoted(l.name)} (${l.why})`)}. `
      + 'Put an added shape or a new parent in the spec; for the rest edit the file in place, as references/editing.md says, or tell the user');
  }
  if (placed.length) lines.push('this spec placed nothing itself, and now gives every node its col and row: give each node you add its own');
  if (elsewhere) lines.push(`${elsewhere} shape${elsewhere > 1 ? 's' : ''} nobody moved would be drawn elsewhere: the file was built with another style, so add --defaults here and to the build if it was built with it`);
  return lines;
}
