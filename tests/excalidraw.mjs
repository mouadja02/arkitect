#!/usr/bin/env node
// Deterministic, offline test suite.
//
//   node tests/run-tests.mjs
//
// No network, no npm dependencies, no Docker. Tests that need real reference
// scenes read their paths from .analysis/sources.local.json (gitignored);
// without that file they skip rather than fail, so the suite runs on a clean
// checkout.
//
// The icon-store tests write real files, under a `zz-test-` prefix, and clean
// up after themselves, because the alternative - a mock filesystem - would
// stop testing the thing that actually breaks. The store they write is the one
// ARKITECT_HOME names below, inside tests/output/, never the user's (#438).

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, readdirSync, statSync, linkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { repoFiles } from './repo-files.mjs';
import * as xml from '../skills/arkitect-drawio/scripts/lib/xml-check.mjs';
import { createHarness, settle, fakeWeb } from './harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SKILL = join(ROOT, 'skills', 'arkitect-excalidraw');
const SCRIPTS = join(SKILL, 'scripts');
const TMP = join(HERE, 'output', 'excalidraw');
const SOURCES_FILE = join(ROOT, '.analysis', 'sources.local.json');

// The suite never reads or writes the style store of the person running it
// (#89); every process a test spawns inherits this.
process.env.ARKITECT_HOME = join(TMP, 'arkitect-home');

// test() is synchronous; a callback that returns a promise fails (#114).
const { test, sourceTest, finish } = createHarness();

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg} (expected ${JSON.stringify(b)}, got ${JSON.stringify(a)})`); }

const mod = (p) => import(`file://${join(SCRIPTS, p).replace(/\\/g, '/')}`);
const node = (script, args) =>
  execFileSync(process.execPath, [join(SCRIPTS, script), ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

const core = await mod('lib/excalidraw-core.mjs');
const svgPath = await mod('lib/svg-path.mjs');
const rough = await mod('lib/rough.mjs');
const builder = await mod('build-diagram.mjs');
const validator = await mod('validate-excalidraw.mjs');
const renderer = await mod('render-excalidraw.mjs');
const browserLib = await mod('lib/browser.mjs');
const analyzer = await mod('analyze-excalidraw.mjs');
const icons = await mod('make-icon.mjs');
const finder = await mod('find-icon.mjs');
const libIndex = await mod('index-libraries.mjs');
const browse = await mod('browse-libraries.mjs');
const styleTokens = await mod('lib/style-tokens.mjs');
const findingsTool = await mod('style-findings.mjs');
const applyTool = await mod('apply-style.mjs');

const sources = existsSync(SOURCES_FILE) ? JSON.parse(readFileSync(SOURCES_FILE, 'utf8')) : null;
const sourceList = sources ? (sources.excalidraw ?? sources.files ?? sources.scenes ?? []) : [];
// An empty list must not count as "have sources": every reference test would
// then loop over nothing and report a pass it never earned.
const haveSources = sourceList.length > 0 && sourceList.every((p) => existsSync(p));

// ------------------------------------------------------------- fixtures

// A real PNG, built here rather than committed, so transparency detection is
// tested against actual IHDR bytes.
function makePng({ alpha, w = 4, h = 4 }) {
  const colorType = alpha ? 6 : 2;
  const channels = alpha ? 4 : 3;
  const raw = Buffer.alloc(h * (1 + w * channels));
  for (let y = 0; y < h; y++) {
    const off = y * (1 + w * channels);
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      const p = off + 1 + x * channels;
      raw[p] = 0x22; raw[p + 1] = 0x88; raw[p + 2] = 0xcc;
      if (alpha) raw[p + 3] = 0x80;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = colorType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return c ^ -1;
}

// A ring with a hole: outer square wound one way, inner square the other.
const DONUT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">'
  + '<path fill="#1971c2" d="M0 0 H100 V100 H0 Z M30 30 V70 H70 V30 Z"/></svg>';

const TEST_PREFIX = 'zz-test-';
function cleanTestIcons() {
  for (const name of Object.keys(icons.loadIndex())) {
    if (name.startsWith(TEST_PREFIX)) { try { icons.removeIcon(name); } catch { /* already gone */ } }
  }
}
cleanTestIcons();

// ------------------------------------------------------------- core

test('element factories produce the fields Excalidraw requires', () => {
  const r = core.rectangle({ x: 0, y: 0, width: 10, height: 10 });
  for (const k of ['id', 'type', 'x', 'y', 'width', 'height', 'angle', 'strokeColor', 'backgroundColor',
    'fillStyle', 'strokeWidth', 'strokeStyle', 'roughness', 'opacity', 'groupIds', 'seed', 'versionNonce',
    'isDeleted', 'updated', 'locked']) {
    assert(r[k] !== undefined, `rectangle is missing ${k}`);
  }
  eq(r.type, 'rectangle', 'type');
  eq(r.backgroundColor, 'transparent', 'unfilled shapes use "transparent", not "none"');
  eq(core.newId().length, 21, 'id length');
  assert(core.newId() !== core.newId(), 'ids must be unique');
});

test('index keys sort in element order past the single-digit boundary', () => {
  const keys = Array.from({ length: 4000 }, (_, i) => core.indexKey(i));
  const sorted = [...keys].sort();
  eq(keys.join(','), sorted.join(','), 'lexicographic order must match numeric order');
  eq(new Set(keys).size, keys.length, 'keys must be unique');
  // fractional-indexing format: the head says how many digits follow, so
  // Excalidraw can generate a key after the last one instead of rejecting the
  // whole set and regenerating every index.
  for (const k of [keys[0], keys[61], keys[62], keys[3905], keys[3906]]) {
    const width = k.charCodeAt(0) - 'a'.charCodeAt(0) + 1;
    assert(width >= 1 && k.length === width + 1, `"${k}" does not match its declared integer length`);
    assert([...k.slice(1)].every((c) => /[0-9A-Za-z]/.test(c)), `"${k}" has a non-base62 digit`);
  }
  eq(core.indexKey(0), 'a0', 'first key');
  eq(core.indexKey(62), 'b00', 'the first key past a single digit widens the head');
});

test('arrow points are relative and the first is the origin', () => {
  const a = core.arrow({ x: 100, y: 50, points: [[0, 0], [80, 0], [80, 40]] });
  eq(a.points[0][0], 0, 'first point x');
  eq(a.width, 80, 'width from points');
  const box = core.elementBox(a);
  eq(box.x, 100, 'absolute x');
  eq(box.width, 80, 'absolute width');
});

test('bound text records the link on both sides', () => {
  const r = core.rectangle({ x: 0, y: 0, width: 200, height: 80 });
  const t = core.bindLabel(r, 'Ingest API');
  eq(t.containerId, r.id, 'text names its container');
  assert(r.boundElements.some((b) => b.id === t.id && b.type === 'text'), 'container lists its text');
});

test('a label wraps to the usable width of a diamond, not its bounding box', () => {
  const d = core.diamond({ x: 0, y: 0, width: 200, height: 140 });
  const t = core.bindLabel(d, 'schema validation decision point');
  const widest = Math.max(...t.text.split('\n').map((l) => core.measureLine(l, t.fontSize, t.fontFamily)));
  assert(widest <= 200 * 0.5, `diamond label ${Math.round(widest)}px exceeds the 100px usable width`);
  assert(t.text.includes('\n'), 'a long diamond label has to wrap');
});

// The app keeps the width a file gives a text element and clips free text to
// it, so a narrow estimate cuts letters off. The fixture is what the app itself
// measured for every line of both committed examples (#222).
test('text is measured as wide as the app draws it, in every family a style can pick (#222)', () => {
  const fx = JSON.parse(readFileSync(join(HERE, 'excalidraw-text-widths.json'), 'utf8'));
  for (const family of Object.values(core.FONT_FAMILY)) {
    const app = fx.widths[family];
    assert(app, `the fixture measures family ${family}`);
    fx.lines.forEach((line, i) => {
      const ratio = core.measureLine(line, 20, family) / app[i];
      assert(ratio >= 0.99, `family ${family}: "${line}" measures ${Math.round(ratio * app[i])}px, the app draws ${app[i]}px`);
      assert(ratio <= 1.035, `family ${family}: "${line}" measures ${Math.round(ratio * app[i])}px, the app ${app[i]}px`);
    });
  }
});

test('a character the width table lacks is measured by its base letter, or as a full em (#222)', () => {
  eq(core.measureLine('ô', 20), core.measureLine('o', 20), 'an accent takes its base letter');
  eq(core.measureLine('数据', 20), 40, 'a CJK character is one em');
  assert(core.measureLine('Ω', 20) >= core.measureLine('O', 20) * 0.8, 'anything else is about a capital');
});

// Wrapping split on spaces only, and Chinese and Japanese have none between
// words: a Japanese label drew as one 272px line in a 180px box (#357).
test('a Chinese or Japanese label wraps between characters and fits its box (#357)', () => {
  const ja = '注文管理サービスとバックエンド連携';
  const zh = '订单服务（核心）与库存管理系统';
  const { scene } = builder.buildDiagram({
    nodes: [{ id: 'a', label: ja }, { id: 'b', label: zh, col: 3 }],
    edges: [{ from: 'a', to: 'b' }],
  });
  for (const label of [ja, zh]) {
    const t = scene.elements.find((e) => e.type === 'text' && e.text.replace(/\n/g, '') === label);
    assert(t, `"${label}" is drawn whole`);
    assert(t.text.includes('\n'), `"${label}" wraps`);
    assert(!/\n[、。，）」』】〉》ー]/.test(t.text) && !/[（「『【〈《]\n/.test(t.text), `"${t.text}" breaks beside a bracket`);
  }
  const r = validator.validateScene(scene);
  assert(r.ok && !r.warnings.length, `the scene validates clean: ${r.warnings.join('; ')}`);
  for (const spaced of ['Payment gateway and order processing', '결제 게이트웨이와 주문관리서비스']) {
    const wrapped = core.wrapText(spaced, 150, 20);
    assert(wrapped.includes('\n') && wrapped.replace(/\n/g, ' ') === spaced, `"${spaced}" wraps at its spaces only`);
  }
});

test('cloning rewrites internal references and drops external ones', () => {
  const r = core.rectangle({ x: 0, y: 0, width: 100, height: 50 });
  const t = core.bindLabel(r, 'label');
  r.boundElements.push({ id: 'not-in-this-set', type: 'arrow' });
  const copies = core.cloneElements([r, t]);
  const [cr, ct] = copies;
  assert(cr.id !== r.id && ct.id !== t.id, 'ids are fresh');
  eq(ct.containerId, cr.id, 'containerId is remapped');
  eq(cr.boundElements.length, 1, 'the dangling reference is dropped');
  eq(cr.boundElements[0].id, ct.id, 'the surviving reference points at the copy');
});

test('repairBindings makes a one-sided binding two-sided', () => {
  const a = core.rectangle({ x: 0, y: 0, width: 50, height: 50 });
  const b = core.rectangle({ x: 200, y: 0, width: 50, height: 50 });
  const arr = core.arrow({ x: 50, y: 25, points: [[0, 0], [150, 0]] });
  arr.startBinding = { elementId: a.id, focus: 0, gap: 4 };
  arr.endBinding = { elementId: b.id, focus: 0, gap: 4 };
  core.repairBindings([a, b, arr]);
  assert(a.boundElements?.some((x) => x.id === arr.id), 'source lists the arrow');
  assert(b.boundElements?.some((x) => x.id === arr.id), 'target lists the arrow');
});

test('libraries in both v1 and v2 shapes read back the same way', () => {
  const els = [core.rectangle({ x: 0, y: 0, width: 10, height: 10 })];
  const v1 = join(TMP, 'v1.excalidrawlib');
  const v2 = join(TMP, 'v2.excalidrawlib');
  writeFileSync(v1, JSON.stringify({ type: 'excalidrawlib', version: 1, library: [els, els] }));
  core.writeLibrary(v2, [{ name: 'one', elements: els }, { name: 'two', elements: els }]);
  eq(core.readLibrary(v1).length, 2, 'v1 item count');
  eq(core.readLibrary(v2).length, 2, 'v2 item count');
  eq(core.readLibrary(v2)[1].name, 'two', 'v2 items keep their names');
  eq(core.readLibrary(v1)[0].name, '', 'v1 items have no name of their own');
});

// ------------------------------------------------------------- svg tracing

test('path flattening handles absolute, relative, curve and arc commands', () => {
  const sub = svgPath.flattenPath('M10 10 h30 v30 C40 60 20 60 10 40 A10 10 0 0 1 10 10 Z');
  eq(sub.length, 1, 'one subpath');
  assert(sub[0].closed, 'Z closes it');
  assert(sub[0].points.length > 20, 'the curve and the arc are both flattened to points');
  assert(sub[0].points.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)), 'no NaN coordinates');
  // h/v are relative: the corner they produce has to land at 40,10 and 40,40.
  const has = (x, y) => sub[0].points.some(([px, py]) => Math.abs(px - x) < 0.01 && Math.abs(py - y) < 0.01);
  assert(has(40, 10) && has(40, 40), 'relative h and v commands land where they should');
  // The arc ends back on the start point, which is what makes Z a no-op here.
  const last = sub[0].points[sub[0].points.length - 1];
  assert(Math.hypot(last[0] - 10, last[1] - 10) < 0.5, `arc should end at its stated endpoint, got ${last}`);
});

test('transforms compose down the group stack', () => {
  const { shapes } = svgPath.parseSvg(
    '<svg viewBox="0 0 100 100"><g transform="translate(10,10)">'
    + '<g transform="scale(2)"><rect x="0" y="0" width="5" height="5" fill="#000"/></g></g></svg>');
  eq(shapes.length, 1, 'one shape');
  const xs = shapes[0].points.map((p) => p[0]);
  eq(Math.min(...xs), 10, 'translate applied');
  eq(Math.max(...xs), 20, 'scale applied inside the translate');
});

test('a nested counter-wound ring is detected as a hole', () => {
  const { shapes } = svgPath.parseSvg(DONUT_SVG);
  eq(shapes.length, 2, 'outer and inner ring');
  eq(shapes[0].hole, false, 'the outer ring is filled');
  eq(shapes[1].hole, true, 'the inner ring is a hole');
});

test('overlapping sibling shapes are not mistaken for holes', () => {
  // Two same-wound squares that cross: under nonzero both stay filled.
  const svg = '<svg viewBox="0 0 100 100"><path fill="#000" d="M0 0 H50 V50 H0 Z M25 25 H75 V75 H25 Z"/></svg>';
  const { shapes } = svgPath.parseSvg(svg);
  eq(shapes.length, 2, 'two rings');
  assert(!shapes[0].hole && !shapes[1].hole, 'crossing rings are both filled');
});

test('even-odd fill uses nesting parity instead of winding', () => {
  const svg = '<svg viewBox="0 0 100 100"><path fill-rule="evenodd" fill="#000" '
    + 'd="M0 0 H100 V100 H0 Z M30 30 H70 V70 H30 Z"/></svg>';
  const { shapes } = svgPath.parseSvg(svg);
  eq(shapes[1].hole, true, 'the inner ring is cut out under even-odd even when wound the same way');
});

test('what the tracer cannot do is reported, not silently dropped', () => {
  const svg = '<svg viewBox="0 0 10 10"><defs><linearGradient id="g"/></defs>'
    + '<text x="0" y="5">hi</text><rect width="10" height="10" fill="url(#g)"/></svg>';
  const { skipped } = svgPath.parseSvg(svg);
  assert(skipped.includes('linearGradient'), 'gradients reported');
  assert(skipped.includes('text'), 'text reported');
});

// ------------------------------------------------------------- rough

test('the hand-drawn stroke is deterministic for a given seed', () => {
  const pts = [[0, 0], [100, 0], [100, 60]];
  eq(rough.roughPath(pts, { seed: 42 }), rough.roughPath(pts, { seed: 42 }), 'same seed, same path');
  assert(rough.roughPath(pts, { seed: 42 }) !== rough.roughPath(pts, { seed: 7 }), 'different seed, different path');
  assert(!rough.roughPath(pts, { seed: 1, roughness: 0 }).includes('C'), 'roughness 0 draws straight lines');
});

// ------------------------------------------------------------- icon store

test('an SVG traces into native elements with its holes preserved', () => {
  const r = icons.storeIcon(`${TEST_PREFIX}donut`, Buffer.from(DONUT_SVG, 'utf8'), { trace: true, size: 80 });
  eq(r.entry.kind, 'traced', 'kind');
  eq(r.traceReport.holes, 1, 'one hole detected');
  const item = core.readLibrary(join(icons.ITEM_DIR, `${TEST_PREFIX}donut.excalidrawlib`))[0];
  eq(item.elements.length, 2, 'two line elements');
  assert(item.elements.every((el) => el.type === 'line'), 'traced icons are native lines, not images');
  const box = core.bbox(item.elements);
  assert(Math.abs(Math.max(box.width, box.height) - 80) <= 2, `scaled to 80px, got ${Math.round(box.width)}`);
});

test('--outline drops every fill', () => {
  const r = icons.storeIcon(`${TEST_PREFIX}outline`, Buffer.from(DONUT_SVG, 'utf8'), { trace: true, outline: true });
  assert(r.entry.outline, 'recorded as outline');
  const item = core.readLibrary(join(icons.ITEM_DIR, `${TEST_PREFIX}outline.excalidrawlib`))[0];
  assert(item.elements.every((el) => el.backgroundColor === 'transparent'), 'no fills');
});

test('a raster logo is embedded and its transparency is read from the file', () => {
  const opaque = icons.storeIcon(`${TEST_PREFIX}opaque`, makePng({ alpha: false }));
  eq(opaque.entry.kind, 'embedded', 'kind');
  eq(opaque.entry.transparent, false, 'RGB PNG is opaque');
  const clear = icons.storeIcon(`${TEST_PREFIX}clear`, makePng({ alpha: true }));
  eq(clear.entry.transparent, true, 'RGBA PNG has alpha');
  eq(clear.entry.width, 4, 'dimensions decoded from IHDR');
});

test('tracing a raster is refused rather than producing nonsense', () => {
  let threw = null;
  try { icons.storeIcon(`${TEST_PREFIX}nope`, makePng({ alpha: true }), { trace: true }); }
  catch (e) { threw = e.message; }
  assert(threw && /SVG/i.test(threw), `expected an SVG-required error, got ${threw}`);
});

test('storing the same name twice needs --force', () => {
  let threw = null;
  try { icons.storeIcon(`${TEST_PREFIX}donut`, Buffer.from(DONUT_SVG, 'utf8'), { trace: true }); }
  catch (e) { threw = e.message; }
  assert(threw && /force/.test(threw), `expected a force hint, got ${threw}`);
  const again = icons.storeIcon(`${TEST_PREFIX}donut`, Buffer.from(DONUT_SVG, 'utf8'), { trace: true, force: true, size: 120 });
  eq(again.entry.size, 120, 'restyled size');
});

test('the house library holds every stored icon', () => {
  const items = core.readLibrary(icons.HOUSE_LIB);
  const names = new Set(Object.keys(icons.loadIndex()));
  assert(items.length >= names.size, `house library has ${items.length} items for ${names.size} icons`);
});

test('find-icon resolves an exact name and refuses a weak match', () => {
  assert(finder.resolveIcon(`${TEST_PREFIX}donut`), 'exact reference resolves');
  eq(finder.resolveIcon('a-product-that-does-not-exist-anywhere'), null, 'no weak substitution');
});

test('without shared packs a name inside a different product still gets a placeholder (#22)', () => {
  // Each of these drew the wrong product, silently: a managed service for the
  // open-source project, or an unrelated item that merely contains the word.
  for (const q of ['postgres', 'redis', 'grafana', 'prometheus', 'vault', 'queue', 'nifi', 'ray', '.net', 'llm',
    'memory', 'api management']) {
    const drawn = finder.resolveIcon(q, { shared: false });
    assert(!drawn, `"${q}" drew ${drawn?.name}`);
    assert(finder.unattended(q, { entries: finder.catalog({ shared: false }) }).reason, `"${q}" gives no reason for its placeholder`);
  }
  // The product by name still draws, with or without its vendor word.
  for (const [q, name] of [['kafka', 'Kafka'], ['lambda', 'Lambda'], ['data factory', 'Azure Data Factory'],
    ['cosmos', 'Azure Cosmos DB'], ['bedrock', 'Amazon Bedrock']]) {
    eq(finder.resolveIcon(q)?.name, name, `"${q}"`);
  }
});

// A generic word drew a cloud vendor's own mark: an invented internal service
// came out as AWS's "Service" glyph, twice, in the 2.0.0 eval batch (#231).
test('a generic word never draws a cloud vendor\'s mark unattended; a deliberate ref still does (#231)', () => {
  const reason = "a generic word matches a cloud vendor's own icon, which would say the component runs there";
  const entries = finder.catalog();
  for (const q of ['service', 'storage', 'function', 'container', 'app service']) {
    const v = finder.unattended(q, { entries });
    assert(!v.entry, `"${q}" drew ${v.entry?.ref} unattended`);
    eq(v.reason, reason, `"${q}" says why`);
  }
  for (const q of ['lambda', 's3', 'bigquery', 'cloud storage']) assert(finder.unattended(q, { entries }).entry, `the product "${q}" still draws`);
  eq(finder.unattended('server', { entries }).entry?.library, 'architecture-diagram-components', 'a vendor-neutral mark still draws');
  assert(finder.resolveIcon('aws-architecture-icons:102'), 'a deliberate ref resolves');

  // Offered first among the choices, the AWS mark was taken anyway, two runs
  // in three; the compact answer offers the placeholder instead.
  const out = JSON.parse(node('find-icon.mjs', ['service', '--compact']));
  eq(out.placeholder, reason, 'the compact answer gives the reason');
  eq(JSON.stringify(out.node), '{"kind":"placeholder"}', 'and the placeholder as the node to copy');
  assert(!(out.choices ?? []).some((c) => /^(aws|azure|microsoft-azure|gcp|google)|^drawio:(aws|azure|gcp)\//.test(c.ref)),
    `and offers no vendor mark: ${JSON.stringify(out.choices)}`);
  const storage = JSON.parse(node('find-icon.mjs', ['storage', '--compact']));
  assert(storage.choices.length && storage.choices.every((c) => !c.ref.startsWith('google-icons:')), 'neutral choices stay');

  const { report } = builder.buildDiagram({ nodes: [{ id: 's', kind: 'icon', label: 'Storage' }] }, { seed: 1 });
  eq(report.missingIcons.join(','), 'Storage', 'a node named Storage gets the placeholder');
});

// "router" drew Google's Cloud Router, "agent" AWS's Agent, "region" an AWS
// glyph: a vendor mark for a component the spec never put on that vendor
// (#347). `cloud` was stripped as a vendor word, and native vendor libraries
// were asked before the neutral shared packs.
test('a generic noun draws a neutral mark or a placeholder, never a vendor\'s, and a deliberate ref still draws (#347)', () => {
  const entries = finder.catalog();
  const vendorRef = /^(aws|amazon|azure|microsoft-azure|gcp|google)[-:]|^drawio:(aws|azure|gcp)\//;
  for (const q of ['router', 'agent', 'agents', 'etl', 'object storage', 'block storage', 'directory', 'translation', 'vision', 'region',
    'model', 'notebook', 'chatbot', 'iam', 'waf', 'nat gateway', 'virtual machine', 'sql database', 'key vault', 'billing',
    'artifact registry', 'secret manager', 'text to speech', 'subnet', 'state machine']) {
    const ref = finder.unattended(q, { entries }).entry?.ref ?? '';
    assert(!vendorRef.test(ref), `"${q}" drew ${ref}`);
    assert(!/^db-eng:9$/.test(ref), `"${q}" drew Oracle's Directory`);
  }
  eq(finder.unattended('router', { entries }).entry?.name, 'Router', 'a neutral router');
  eq(finder.unattended('agent', { entries }).entry?.ref, 'drawio:agents/agent', 'the neutral agent beats AWS\'s tie');
  for (const q of ['lambda', 's3', 'bigquery', 'cloud storage', 'cloud router', 'azure key vault']) {
    assert(vendorRef.test(finder.unattended(q, { entries }).entry?.ref ?? ''), `the product "${q}" still draws its vendor's mark`);
  }
  eq(finder.resolveIcon('google-icons:57')?.name, 'Cloud Router', 'a deliberate ref draws Cloud Router');
  const out = JSON.parse(node('find-icon.mjs', ['router', '--compact']));
  assert(!vendorRef.test(out.draws ?? ''), `compact router draws ${out.draws}`);

  const spec = { nodes: [{ id: 'edge', label: 'Router', kind: 'icon' }, { id: 'app', label: 'App', col: 3 }], edges: [{ from: 'edge', to: 'app' }] };
  const built = builder.buildDiagram(spec, { seed: 1 });
  assert(!built.report.icons.some((i) => vendorRef.test(i.ref)), `the build drew ${JSON.stringify(built.report.icons)}`);
  const boxed = builder.buildDiagram({ ...spec, nodes: [{ id: 'edge', label: 'Router' }, spec.nodes[1]] }, { seed: 1 });
  assert(!validator.validateScene(boxed.scene).warnings.some((w) => /google-icons/.test(w)), 'validate recommends no Google mark');
});

// Both engines share the Draw.io resolver for shared marks, so both inherit
// the vendor-named product (#285) and the product before a generic word (#283).
test('"HashiCorp Vault" draws Vault and "Redis cache" draws Redis (#285, #283)', () => {
  const entries = finder.catalog();
  for (const [q, ref] of [['HashiCorp Vault', 'drawio:security-identity/vault'], ['Atlassian Jira', 'drawio:saas-collab/jira'],
    ['Redis cache', 'drawio:databases/redis'], ['postgres database', 'drawio:databases/postgresql']]) {
    eq(finder.unattended(q, { entries }).entry?.ref, ref, `"${q}"`);
  }
  const out = JSON.parse(node('find-icon.mjs', ['redis', 'cache', '--compact']));
  eq(JSON.stringify(out.node), '{"kind":"icon","icon":"drawio:databases/redis"}', 'the node to copy is Redis');
  const { report } = builder.buildDiagram({ nodes: [{ id: 'c', kind: 'icon', label: 'Redis cache' }] }, { seed: 1 });
  eq(report.icons.map((i) => i.ref).join(','), 'drawio:databases/redis', 'a build draws it');
});

test('icon resolution answer key: never draws a different product unattended (#22)', () => {
  const key = JSON.parse(readFileSync(join(HERE, 'excalidraw-icon-queries.json'), 'utf8'));
  const entries = finder.catalog({ shared: false });
  let right = 0; let placeholders = 0; let drawable = 0;
  const wrong = [];
  for (const [q, accept] of key.queries) {
    if (accept) drawable++;
    const { entry } = finder.unattended(q, { entries });
    if (!entry) { placeholders++; continue; }
    // A placeholder is honest and only counted; a different product is a failure.
    if (accept && accept.some((n) => core.normalizeName(n) === core.normalizeName(entry.name))) right++;
    else wrong.push(`${q} -> ${entry.name}`);
  }
  console.log(`        answer key: ${right} drawn right, ${wrong.length} wrong, ${placeholders} placeholders `
    + `(${key.queries.length} queries, ${drawable} with a drawable answer)`);
  assert(!wrong.length, `drew a different product: ${wrong.join('; ')}`);
  assert(right / drawable >= key.drawFloor, `drew ${right} of ${drawable} drawable answers, below the ${key.drawFloor * 100}% floor`);
});

test('shared fallback preserves every existing choice and uses the reviewed product IDs (#17)', () => {
  const nativeKey = JSON.parse(readFileSync(join(HERE, 'excalidraw-icon-queries.json'), 'utf8'));
  const sharedKey = JSON.parse(readFileSync(join(HERE, 'icon-queries.json'), 'utf8'));
  const expected = new Map(sharedKey.queries.filter(([, , context]) => !context).map(([q, accept]) => [q, accept]));
  const oldEntries = finder.catalog({ shared: false });
  const entries = finder.catalog();
  let preserved = 0; let added = 0;
  for (const [query] of nativeKey.queries) {
    const before = finder.unattended(query, { entries: oldEntries });
    const after = finder.unattended(query, { entries });
    // A native vendor mark the query does not name gives way to a neutral
    // shared mark of the same product: "opensearch" is OpenSearch's own mark,
    // not Amazon OpenSearch Service (#347).
    const vendor = /^(aws|amazon|azure|microsoft-azure|gcp|google)(-|$)/;
    const gaveWay = before.entry && vendor.test(before.entry.library ?? '') && after.entry?.provider === 'drawio'
      && !/^drawio:(aws|azure|gcp)\//.test(after.entry.ref);
    if (gaveWay) {
      const accept = [].concat(expected.get(query));
      assert(accept.some((id) => id && after.entry.ref === `drawio:${id}`), `${query} gave way to a product the key does not accept: ${after.entry.ref}`);
      added++;
    } else if (before.entry) {
      eq(after.entry?.ref, before.entry.ref, `existing choice for ${query}`);
      preserved++;
    } else if (after.entry) {
      eq(after.entry.provider, 'drawio', `new provider for ${query}`);
      const accept = expected.get(query);
      const ids = Array.isArray(accept) ? accept : [accept];
      assert(ids.some((id) => id && after.entry.ref === `drawio:${id}`), `${query} drew wrong product ${after.entry.ref}`);
      added++;
    }
  }
  assert(added >= 100, `expected substantial new coverage, got ${added}`);
  console.log(`        shared fallback: ${preserved} existing choices preserved, ${added} new correct answers`);
  for (const [query, id] of [['postgres', 'databases/postgresql'], ['grafana', 'observability/grafana'],
    ['prometheus', 'observability/prometheus'], ['vault', 'security-identity/vault'], ['redis', 'databases/redis']]) {
    eq(finder.resolveIcon(query)?.source, `drawio:${id}`, `actual resolver for ${query}`);
  }
  for (const query of ['tempo', 'cube', 'microsoft fabric', 'compute optimizer', 'a-product-that-does-not-exist-anywhere']) {
    eq(finder.resolveIcon(query), null, `unsafe query ${query}`);
  }
});

test('all shared IDs resolve to the exact committed SVG or PNG bytes (#17)', () => {
  const cat = JSON.parse(readFileSync(join(ROOT, 'skills/arkitect-drawio/references/icon-catalog.json'), 'utf8'));
  const shared = finder.catalog().filter((e) => e.provider === 'drawio');
  eq(shared.length, cat.icons.filter((i) => i.bytes === 'committed').length, 'all committed icons searchable');
  const refs = new Set(shared.map((e) => e.ref));
  const failures = [];
  for (const icon of cat.icons) {
    try {
      const ref = `drawio:${icon.id}`;
      const result = finder.resolveIcon(ref);
      if (icon.bytes !== 'committed') {
        eq(result, null, `${icon.id} has no bytes`);
        assert(!refs.has(ref), `${icon.id} advertised as drawable`);
        continue;
      }
      assert(refs.has(ref), `${icon.id} not searchable`);
      eq(result.kind, 'embedded', 'representation');
      eq(result.source, ref, 'exact ID');
      eq(core.sha256(result.entry.bytes), icon.sha256, 'original byte hash');
      eq(result.entry.mime, icon.mime, 'mime');
      eq(result.entry.width, icon.width, 'width');
      eq(result.entry.height, icon.height, 'height');
      eq(result.provenance.source, icon.source, 'source attribution');
      eq(result.provenance.licence, icon.licence, 'licence attribution');
    } catch (e) { failures.push(`${icon.id}: ${e.message}`); }
  }
  assert(!failures.length, failures.join('\n'));
  assert(!JSON.stringify(shared).includes('base64'), 'catalog must remain metadata-only');
});

test('shared refs reject typos, indices and paths without substituting artwork (#17)', () => {
  for (const ref of ['drawio:', 'drawio:0', 'drawio:databases/0', 'drawio:postgres',
    'drawio:databases/postgresql:0', 'drawio:databases/PostgreSQL', 'drawio:../databases/postgresql',
    'drawio:databases/postgresql/extra', 'drawio:brands/not-a-product']) {
    eq(finder.resolveIcon(ref), null, ref);
  }
  const result = builder.buildDiagram({ nodes: [
    { id: 'x', kind: 'icon', icon: 'drawio:brands/not-a-product', label: 'Missing' },
    { id: 'y', kind: 'icon', icon: 'drawio:streaming-orchestration/fivetran', label: 'Fivetran', col: 1 },
  ] });
  eq(result.report.missingIcons.length, 2, 'unknown and on-demand both reported');
  eq(Object.keys(result.scene.files).length, 0, 'no substitute file');
  assert(validator.validateScene(result.scene).ok, 'placeholders remain valid');
});

test('shared fallback cannot bypass ambiguity in the existing provider set (#17)', () => {
  const native = ['Postgres service A', 'Postgres service B'].map((name, i) => ({
    ref: `custom:${i}`, name, provider: 'bundled', aliases: ['postgres'],
  }));
  const entries = [...native, ...finder.catalog().filter((e) => e.provider === 'drawio')];
  const result = finder.unattended('postgres', { entries });
  eq(result.entry, null, 'ambiguous native result stays unresolved');
  assert(result.ambiguous, 'reason distinguishes ambiguity from missing coverage');
});

test('shared example specs build valid scenes and the gallery covers every pack (#17)', () => {
  for (const name of ['shared-icon-packs', 'shared-icon-gallery']) {
    const spec = JSON.parse(readFileSync(join(SKILL, 'assets/templates', `${name}.spec.json`), 'utf8'));
    const built = builder.buildDiagram(spec);
    const validation = validator.validateScene(built.scene);
    assert(validation.ok, `${name}: ${validation.errors.join('; ')}`);
    eq(validation.info.overlaps, 0, `${name}: overlapping nodes`);
    eq(built.report.missingIcons.length, 0, `${name}: missing icons`);
    if (name === 'shared-icon-gallery') {
      eq(new Set(built.report.icons.map((i) => i.pack)).size, 18, 'gallery pack coverage');
      eq(built.scene.elements.filter((e) => e.type === 'image').length, spec.nodes.length, 'every gallery icon embedded');
      const svg = renderer.sceneToSvg(built.scene);
      for (const file of Object.values(built.scene.files)) assert(svg.includes(file.dataURL), 'SVG keeps gallery payloads');
      assert(built.report.opaqueIcons.some((s) => s.includes('agentcore-identity')), 'opaque PNG reported');
    }
  }
});

test('shared images deduplicate bytes, preserve aspect and bind connections on both sides (#17)', () => {
  const cat = JSON.parse(readFileSync(join(ROOT, 'skills/arkitect-drawio/references/icon-catalog.json'), 'utf8'));
  const raster = cat.icons.find((i) => i.mime === 'image/png' && i.width !== i.height && i.bytes === 'committed');
  assert(raster, 'non-square raster fixture exists');
  const ids = ['databases/postgresql', 'databases/postgresql', raster.id];
  const built = builder.buildDiagram({ nodes: ids.map((id, col) => (
    { id: `n${col}`, kind: 'icon', icon: `drawio:${id}`, label: `Icon ${col}`, col, size: 100 }
  )), edges: [{ from: 'n0', to: 'n1' }, { from: 'n1', to: 'n2' }] });
  assert(validator.validateScene(built.scene).ok, 'scene validates');
  const images = built.scene.elements.filter((e) => e.type === 'image');
  eq(images.length, 3, 'independent image elements');
  eq(Object.keys(built.scene.files).length, 2, 'one file per distinct payload');
  eq(images[0].fileId, images[1].fileId, 'repeated icon file');
  const scale = 100 / Math.max(raster.width, raster.height);
  eq(images[2].width, Math.round(raster.width * scale), 'raster width');
  eq(images[2].height, Math.round(raster.height * scale), 'raster height');
  // A captioned image binds through the rectangle over it and its caption (#314).
  const byId = new Map(built.scene.elements.map((e) => [e.id, e]));
  for (const arrow of built.scene.elements.filter((e) => e.type === 'arrow')) {
    for (const binding of [arrow.startBinding, arrow.endBinding]) {
      const host = byId.get(binding?.elementId);
      const image = host?.type === 'image' ? host : images.find((im) => im.groupIds.some((g) => host?.groupIds?.includes(g)));
      assert(image && host.boundElements?.some((e) => e.id === arrow.id), 'two-sided image binding');
    }
  }
  const svg = renderer.sceneToSvg(built.scene);
  for (const file of Object.values(built.scene.files)) {
    assert(svg.includes(file.dataURL), 'preview embeds original data URL');
  }
  assert(built.report.icons.every((i) => i.pack && built.report.iconSources[i.ref]?.sha256), 'build reports shared provenance');
});

test('shared catalog corruption stops resolution instead of silently substituting (#17)', () => {
  // Alter only a child process's in-memory catalog, never the shipped files.
  const drawioUrl = new URL('../skills/arkitect-drawio/scripts/find-icon.mjs', import.meta.url).href;
  const finderUrl = new URL('../skills/arkitect-excalidraw/scripts/find-icon.mjs', import.meta.url).href;
  const source = `import {loadCatalog} from ${JSON.stringify(drawioUrl)};
    import {resolveIcon} from ${JSON.stringify(finderUrl)};
    const icon = loadCatalog().icons.find(i => i.id === 'databases/postgresql');
    icon.sha256 = 'wrong';
    try { resolveIcon('drawio:databases/postgresql'); process.exit(1); }
    catch (e) { if (!e.message.includes('catalog/library mismatch')) throw e; }`;
  execFileSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' });
});

test('Excalidraw CLI emits one metadata-only response when importing the Draw.io resolver (#17)', () => {
  const search = JSON.parse(node('find-icon.mjs', ['postgres']));
  eq(search.draws, 'drawio:databases/postgresql', 'CLI fallback');
  assert(search.matches.some((m) => m.provider === 'drawio'), 'shared search results');
  assert(!JSON.stringify(search).includes('base64'), 'no payload in CLI search');
  const resolved = JSON.parse(node('find-icon.mjs', ['--resolve', 'drawio:databases/postgresql']));
  eq(resolved.provenance.pack, 'databases', 'CLI provenance');
  const stats = JSON.parse(node('find-icon.mjs', ['--stats']));
  eq(stats.sharedPacks, 18, 'shared pack count');
  assert(stats.sharedIcons > 4700, 'shared icon count');
});

// A spec node read a ref as that item, but the search an agent checks one
// with searched it as text: `icons:41`, the item named "java", answered
// "weak match" with the Icons8 logo first, and `drawio:databases/postgresql`
// offered a generic database server (#443).
test('the search answers a ref or an exact shared id with that entry (#443, #440)', () => {
  const ask = (q) => JSON.parse(node('find-icon.mjs', [q, '--compact']));
  const java = ask('icons:41');
  eq(java.draws, 'icons:41', 'a library ref answers itself');
  eq(java.name, 'java', 'by its own name');
  eq(JSON.stringify(java.node), '{"kind":"icon","icon":"icons:41"}', 'with the node to copy');
  eq(ask('aws-serverless:0').draws, 'aws-serverless:0', 'an unnamed item answers by its ref');
  eq(ask('drawio:databases/postgresql').draws, 'drawio:databases/postgresql', 'a shared ref answers itself');
  eq(ask('databases/postgresql').draws, 'drawio:databases/postgresql', "Draw.io's spelling answers the same mark");
  const tableau = ask('drawio:data-platforms/tableau');
  assert(!tableau.draws && /no committed artwork/.test(tableau.placeholder ?? ''), `an on-demand id says why it is a placeholder: ${JSON.stringify(tableau)}`);
  assert(!tableau.choices, 'and offers no other product');
  eq(ask('postgres').draws, 'drawio:databases/postgresql', 'a name still searches as before');
  const full = JSON.parse(node('find-icon.mjs', ['icons:41']));
  eq(full.draws, 'icons:41', 'the full answer agrees');
});

// Draw.io writes a shared mark as `<pack>/<slug>`, and Excalidraw drew a
// placeholder for it: a spec printed by one engine lost its marks in the
// other (#440). A bare id is read as `drawio:<pack>/<slug>`, exactly.
test('a build reads both spellings of a shared-pack id (#440)', () => {
  const cat = JSON.parse(readFileSync(join(ROOT, 'skills/arkitect-drawio/references/icon-catalog.json'), 'utf8'));
  const wrong = [];
  for (const icon of cat.icons) {
    const got = finder.resolveIcon(icon.id)?.source ?? null;
    const want = icon.bytes === 'committed' ? `drawio:${icon.id}` : null;
    if (got !== want) wrong.push(`${icon.id}: ${got}`);
  }
  assert(!wrong.length, `${wrong.length} bare ids:\n        ${wrong.slice(0, 10).join('\n        ')}`);
  eq(finder.resolveIcon('databases/postgresql', { shared: false }), null, 'no shared mark without the shared packs');

  const { report } = builder.buildDiagram({ nodes: [
    { id: 'pg', kind: 'icon', icon: 'databases/postgresql', label: 'PostgreSQL' },
    { id: 'gf', kind: 'icon', icon: 'observability/grafana', label: 'Grafana', col: 1 },
  ] });
  eq(report.icons.map((i) => i.ref).join(), 'drawio:databases/postgresql,drawio:observability/grafana', 'a build draws both');
  eq(report.missingIcons.length, 0, 'and no placeholder');
});

test('removing an icon takes its item and index entry with it', () => {
  icons.storeIcon(`${TEST_PREFIX}gone`, Buffer.from(DONUT_SVG, 'utf8'), { trace: true });
  icons.removeIcon(`${TEST_PREFIX}gone`);
  assert(!icons.loadIndex()[`${TEST_PREFIX}gone`], 'index entry removed');
  assert(!existsSync(join(icons.ITEM_DIR, `${TEST_PREFIX}gone.excalidrawlib`)), 'library item removed');
});

// ------------------------------------------------------------- generation

const SPEC = {
  title: 'Test architecture',
  boundaries: [{ id: 'scope', kind: 'scope', label: 'Boundary', color: 'blue' }],
  nodes: [
    { id: 'a', kind: 'box', label: 'Source', col: 0, row: 0 },
    { id: 'b', kind: 'round', label: 'Process', accent: 'green', col: 1, row: 0, parent: 'scope' },
    { id: 'c', kind: 'cylinder', label: 'Store', accent: 'blue', col: 2, row: 0, parent: 'scope', width: 150, height: 120 },
    { id: 'd', kind: 'diamond', label: 'OK?', accent: 'orange', col: 3, row: 0, width: 150, height: 110 },
    { id: 'e', kind: 'actor', label: 'Operator', col: 0, row: 1 },
    { id: 'f', kind: 'icon', icon: `${TEST_PREFIX}donut`, label: 'Traced', col: 1, row: 1 },
    { id: 'g', kind: 'icon', icon: `${TEST_PREFIX}clear`, label: 'Embedded', col: 2, row: 1 },
    { id: 'h', kind: 'note', label: 'Assumption: everything is idempotent.', col: 3, row: 1, width: 260 },
  ],
  edges: [
    { from: 'a', to: 'b', kind: 'flow', label: 'events' },
    { from: 'b', to: 'c', kind: 'flow' },
    { from: 'c', to: 'd', kind: 'async' },
    { from: 'd', to: 'e', kind: 'error', label: 'no' },
  ],
};

const built = builder.buildDiagram(SPEC);

test('a generated scene is valid Excalidraw', () => {
  const r = validator.validateScene(built.scene);
  assert(r.ok, `errors: ${r.errors.join('; ')}`);
  eq(built.scene.type, 'excalidraw', 'scene type');
  eq(new Set(built.scene.elements.map((e) => e.id)).size, built.scene.elements.length, 'unique ids');
});

test('every connector is bound at both ends', () => {
  const arrows = built.scene.elements.filter((e) => e.type === 'arrow' && !(e.groupIds ?? []).length);
  assert(arrows.length >= 4, `expected the spec's arrows, got ${arrows.length}`);
  for (const a of arrows) {
    assert(a.startBinding && a.endBinding, `arrow ${a.id} is not bound at both ends`);
  }
});

// A cylinder's body is a line and a traced icon is a stack of lines. The app
// does not bind to a line: the arrow loaded fine and stayed behind on a drag,
// 168px from the cylinder (#294).
test('every arrow end binds to an element the app can bind, and composites to a rectangle over the node (#294)', () => {
  const traced = finder.resolveIcon(`${TEST_PREFIX}donut`).elements;
  const largest = traced.reduce((m, el) => (el.width * el.height > m.width * m.height ? el : m));
  eq(largest.type, 'line', 'the traced fixture\'s largest piece is a line');
  const spec = {
    nodes: [
      { id: 'db', kind: 'cylinder', label: 'Orders', width: 150, height: 120 },
      { id: 'svc', label: 'Service', col: 1 },
      { id: 'mark', kind: 'icon', icon: `${TEST_PREFIX}donut`, label: 'Traced', col: 2 },
      { id: 'img', kind: 'icon', icon: `${TEST_PREFIX}clear`, col: 1, row: 1 },
      { id: 'who', kind: 'actor', label: 'Operator', col: 2, row: 1 },
    ],
    edges: [{ from: 'db', to: 'svc' }, { from: 'svc', to: 'mark' }, { from: 'svc', to: 'img' }, { from: 'mark', to: 'who' }],
  };
  const { scene } = builder.buildDiagram(spec, { seed: 1 });
  const byId = new Map(scene.elements.map((el) => [el.id, el]));
  const arrows = scene.elements.filter((el) => el.type === 'arrow' && !(el.groupIds ?? []).length);
  const host = (a, end) => byId.get(a[end].elementId);
  for (const a of arrows) for (const end of ['startBinding', 'endBinding']) {
    assert(core.canBind(host(a, end)), `arrow ${a.id} ${end} binds to a ${host(a, end).type}`);
  }
  const [dbArrow, svcMark, svcImg, markWho] = arrows;
  // A cylinder, a traced mark and an actor bind to a transparent rectangle
  // over the drawing, grouped with it, so it moves with the node.
  for (const [what, a, end] of [['cylinder', dbArrow, 'startBinding'], ['traced mark', svcMark, 'endBinding'], ['actor', markWho, 'endBinding']]) {
    const proxy = host(a, end);
    eq(`${proxy.type} ${proxy.strokeColor} ${proxy.backgroundColor}`, 'rectangle transparent transparent', `${what}: an invisible rectangle`);
    const node = scene.elements.filter((el) => el !== proxy && (el.groupIds ?? []).includes(proxy.groupIds.at(-1)));
    const pieces = node.filter((el) => el.type !== 'text');
    assert(pieces.length > 1, `${what}: in the node's group`);
    // As wide as the drawing, and down over its caption (#314).
    const drawn = core.bbox(pieces);
    const all = core.bbox(node);
    eq(`${proxy.x},${proxy.y},${proxy.width}x${proxy.height}`, `${drawn.x},${drawn.y},${drawn.width}x${all.y + all.height - drawn.y}`, `${what}: over the drawing`);
    assert(scene.elements.indexOf(proxy) < scene.elements.indexOf(pieces[0]), `${what}: behind it`);
  }
  // Controls: a box binds to its own rectangle, an image to itself.
  eq(host(dbArrow, 'endBinding').type, 'rectangle', 'a box');
  assert(host(dbArrow, 'endBinding').strokeColor !== 'transparent', 'a box binds to the box it draws');
  eq(host(svcImg, 'endBinding').type, 'image', 'an image');
  // Routes and artwork are as before: the cylinder's arrow still leaves its right side.
  const body = scene.elements.find((el) => el.type === 'line' && el.groupIds?.includes(host(dbArrow, 'startBinding').groupIds[0]));
  eq(dbArrow.x, Math.round(core.elementBox(body).x + core.elementBox(body).width + 8), 'the route starts where it did');
  const v = validator.validateScene(scene);
  assert(v.ok, `valid: ${v.errors.join('; ')}`);

  // A file that binds to a line is an error naming the arrow and the line.
  const line = body;
  dbArrow.startBinding.elementId = line.id;
  line.boundElements = [{ id: dbArrow.id, type: 'arrow' }];
  const bad = validator.validateScene(scene);
  assert(!bad.ok, 'refused');
  assert(bad.errors.some((e) => e.includes(`"${dbArrow.id}"`) && e.includes(`"${line.id}"`) && e.includes('a line')),
    `the error names both: ${bad.errors.join('; ')}`);
});

test('generated output has no overlapping nodes', () => {
  const r = validator.validateScene(built.scene);
  eq(r.info.overlaps, 0, 'overlaps');
});

test('a boundary is sized from its contents, captions included', () => {
  const scope = built.scene.elements.find((e) => e.type === 'rectangle' && e.strokeStyle === 'dashed');
  assert(scope, 'the scope rectangle exists');
  const kids = ['b', 'c'].map((id) => SPEC.nodes.find((n) => n.id === id));
  for (const kid of kids) {
    const label = built.scene.elements.find((e) => e.type === 'text' && e.text === kid.label);
    if (!label) continue;
    assert(label.x >= scope.x && label.x + label.width <= scope.x + scope.width,
      `label for ${kid.id} pokes out of its boundary`);
    assert(label.y + label.height <= scope.y + scope.height, `caption for ${kid.id} hangs below its boundary`);
  }
});

test('the learned style tokens are applied', () => {
  const shapes = built.scene.elements.filter((e) => ['rectangle', 'ellipse', 'diamond'].includes(e.type));
  assert(shapes.every((s) => s.roughness === 1), 'hand-drawn roughness');
  const strokes = new Set(built.scene.elements.map((e) => e.strokeColor));
  // transparent: the rectangle a composite node's arrows bind to (#294).
  const allowed = new Set([...Object.values(core.PALETTE).map((p) => p.stroke), '#ffffff', '#bbb', '#1971c2', 'transparent']);
  for (const s of strokes) assert(allowed.has(s), `off-palette stroke ${s}`);
  const sizes = new Set(built.scene.elements.filter((e) => e.type === 'text').map((e) => e.fontSize));
  for (const s of sizes) assert(Object.values(core.FONT).includes(s), `off-scale font size ${s}`);
});

test('a legend appears once more than one connector kind is used', () => {
  assert(built.scene.elements.some((e) => e.type === 'text' && e.text === 'Legend'), 'legend title');
  const single = builder.buildDiagram({ ...SPEC, edges: [{ from: 'a', to: 'b', kind: 'flow' }] });
  assert(!single.scene.elements.some((e) => e.type === 'text' && e.text === 'Legend'),
    'a single-kind diagram needs no legend');
});

test('edge style overrides that contradict the legend are reported (#296)', () => {
  const base = {
    nodes: [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B', col: 1 },
      { id: 'c', label: 'C', col: 2 },
    ],
    edges: [
      { from: 'a', to: 'b', kind: 'flow', color: '#e03131', strokeStyle: 'dotted', strokeWidth: 2 },
      { from: 'b', to: 'c', kind: 'async' },
    ],
  };
  const r = builder.buildDiagram(base, { seed: 1 });
  eq(r.report.notes.length, 1, 'one contradictory edge');
  assert(/edges\[0\].*a.*b.*flow/.test(r.report.notes[0]), 'the note names the edge, endpoints and kind');
  assert(/color.*strokeStyle.*strokeWidth/.test(r.report.notes[0]), 'the note names every differing attribute');

  const matching = builder.buildDiagram({
    ...base,
    edges: [
      { from: 'a', to: 'b', kind: 'flow', color: builder.EDGE_KINDS.flow.color,
        strokeStyle: builder.EDGE_KINDS.flow.strokeStyle, strokeWidth: builder.EDGE_KINDS.flow.width },
      base.edges[1],
    ],
  }, { seed: 1 });
  eq(matching.report.notes.length, 0, 'matching explicit values stay quiet');

  const personal = styleTokens.resolveStyle({
    schemaVersion: 1,
    engine: 'excalidraw',
    tokens: {},
    edgeKinds: { flow: { color: '#e03131', strokeStyle: 'dotted', width: 2 } },
  });
  const styled = builder.buildDiagram(base, { style: personal, seed: 1 });
  eq(styled.report.notes.length, 0, 'resolved personal kinds define the matching legend');
});

test('an embedded icon travels with the scene', () => {
  eq(Object.keys(built.scene.files).length, 1, 'one embedded file');
  const img = built.scene.elements.find((e) => e.type === 'image');
  assert(img && built.scene.files[img.fileId], 'the image element points at an embedded file');
  assert(built.scene.files[img.fileId].dataURL.startsWith('data:'), 'embedded, not linked');
});

test('a traced icon becomes native geometry, not a picture', () => {
  const lines = built.scene.elements.filter((e) => e.type === 'line' && (e.groupIds ?? []).length);
  assert(lines.length >= 2, 'the traced icon contributed line elements');
});

test('an unresolvable icon becomes an obvious placeholder, and is reported', () => {
  const r = builder.buildDiagram({
    nodes: [{ id: 'x', kind: 'icon', icon: 'no-such-product-anywhere', label: 'Mystery', col: 0, row: 0 }],
  });
  eq(r.report.missingIcons.length, 1, 'reported as missing');
  eq(r.scene.elements.filter((e) => e.type === 'image').length, 0, 'no substituted image');

  // It has to be impossible to mistake for a finished node, or an unfilled slot
  // ships. Dotted stroke, the placeholder colour, and a "?" drawn in it.
  const slot = r.scene.elements.find((e) => e.type === 'rectangle' && e.strokeStyle === 'dotted');
  assert(slot, 'a dotted slot was drawn');
  eq(slot.strokeColor, builder.PLACEHOLDER.stroke, 'placeholder stroke colour');
  assert(r.scene.elements.some((e) => e.type === 'text' && e.text === '?'), 'marked with a question mark');
  // And it still says which product belongs there.
  assert(r.scene.elements.some((e) => e.type === 'text' && e.text === 'Mystery'), 'captioned');
});

test('kind "placeholder" asks for a slot without pretending to search', () => {
  const r = builder.buildDiagram({
    nodes: [{ id: 'x', kind: 'placeholder', label: 'Vault', col: 0, row: 0 }],
  });
  eq(r.report.missingIcons.length, 1, 'listed for the report');
  assert(r.scene.elements.some((e) => e.type === 'rectangle' && e.strokeStyle === 'dotted'), 'slot drawn');
});

test('an unknown node or edge kind is named in the report, and constructor is not a kind (#48)', () => {
  const spec = {
    boundaries: [{ id: 'scope', kind: 'fram', label: 'Scope', col: 0, row: 0, cols: 3 }],
    nodes: [{ id: 'a', kind: 'box', label: 'A', col: 0, row: 0 }, { id: 'b', kind: 'cilinder', label: 'B', col: 1, row: 0 },
      { id: 'c', kind: 'constructor', label: 'C', col: 2, row: 0 }],
    edges: [{ from: 'a', to: 'b', kind: 'asnyc' }, { from: 'b', to: 'c', kind: 'constructor' }, { from: 'a', to: 'c', kind: 'async' }],
  };
  const r = builder.buildDiagram(spec);
  eq(JSON.stringify(r.report.unknownKinds.map((u) => [u.field, u.value, u.drawnAs])), JSON.stringify([
    ['nodes[1].kind', 'cilinder', 'round'], ['nodes[2].kind', 'constructor', 'round'],
    ['boundaries[0].kind', 'fram', 'scope'],
    ['edges[0].kind', 'asnyc', 'flow'], ['edges[1].kind', 'constructor', 'flow'],
  ]), 'every unknown kind, in spec order, with its fallback');
  for (const u of r.report.unknownKinds) {
    const expected = u.field.startsWith('boundaries') ? 'frame' : (u.field.startsWith('nodes') ? 'cylinder' : 'async');
    assert(u.valid.includes(expected) && !u.valid.includes(u.value), `${u.field} lists the valid kinds`);
  }
  eq(builder.buildDiagram({ ...spec, style: { rounded: false } }).report.unknownKinds[0].drawnAs, 'box', 'the node fallback follows the style');

  // The constructor edge used to look its kind up through the prototype and
  // draw an arrow with no stroke colour, width or style.
  const flow = builder.EDGE_KINDS.flow;
  const arrows = r.scene.elements.filter((e) => e.type === 'arrow' && e.startBinding);
  eq(arrows.length, 3, 'every edge drawn');
  for (const [i, a] of arrows.slice(0, 2).entries()) {
    eq(JSON.stringify([a.strokeColor, a.strokeWidth, a.strokeStyle]), JSON.stringify([flow.color, flow.width, flow.strokeStyle]),
      `edge ${i} is drawn as a flow`);
  }
  assert(!r.scene.elements.some((e) => e.type === 'text' && /undefined/.test(e.text ?? '')), 'the legend names no undefined kind');
  eq(builder.buildDiagram({
    boundaries: [{ id: 's', kind: 'scope' }, { id: 'f', kind: 'frame' }, { id: 'o' }],
    nodes: [spec.nodes[0], { id: 'd', kind: 'cylinder', label: 'D', col: 1, row: 0 }],
    edges: [{ from: 'a', to: 'd', kind: 'data' }, { from: 'd', to: 'a' }],
  }).report.unknownKinds.length, 0, 'known and omitted kinds report nothing');

  const specPath = join(TMP, 'unknown-kinds.spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = JSON.parse(execFileSync(process.execPath,
    [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', join(TMP, 'unknown-kinds.excalidraw')], { encoding: 'utf8' }));
  eq(JSON.stringify(out.unknownKinds.map((u) => u.value)), JSON.stringify(['cilinder', 'constructor', 'fram', 'asnyc', 'constructor']),
    'the CLI prints them and the build still succeeds');
});

// A misspelled or invented field was the one spec mistake that passed in
// silence: the build succeeded, the report said nothing, and the agent that
// wrote a deliberate visual choice was never told it had no effect. An eval run
// wrote `"style": "strokeColor=#232f3e;..."` on five boundaries and got house
// colours back without a word (#205). Both engines share the spec shape, so
// both report it, which is invariant 2.
test('an unknown spec field is named in the report, and the build still succeeds (#205)', () => {
  const spec = {
    boundaries: [{ id: 'scope', label: 'Scope', col: 0, row: 0, cols: 2, tint: 'blue' }],
    nodes: [
      { id: 'a', kind: 'box', label: 'A', col: 0, row: 0, parent: 'scope',
        style: 'strokeColor=#232f3e;fillColor=#ffffff;strokeWidth=2' },
      { id: 'b', kind: 'box', label: 'B', col: 1, row: 0, parent: 'scope', colour: 'red', constructor: 1 },
    ],
    edges: [{ from: 'a', to: 'b', label: 'x', thickness: 3 }],
  };
  const r = builder.buildDiagram(spec);
  assert(r.scene.elements.length > 0, 'the build still succeeds; an unknown field is not a broken spec');

  eq(JSON.stringify(r.report.unknownFields.map((u) => [u.field, u.value])), JSON.stringify([
    ['boundaries[0].tint', 'blue'],
    ['nodes[0].style', 'strokeColor=#232f3e;fillColor=#ffffff;strokeWidth=2'],
    ['nodes[1].colour', 'red'],
    ['nodes[1].constructor', 1],
    ['edges[0].thickness', 3],
  ]), 'every unknown key, in spec order, with the value that was written');

  assert(r.report.unknownFields.some((u) => u.field.endsWith('.constructor')), 'an inherited name counts as unknown');
  for (const u of r.report.unknownFields) {
    assert(Array.isArray(u.valid) && u.valid.includes('id') && !u.valid.includes(u.field.split('.').pop()),
      `${u.field} lists the fields that part does take`);
  }
  const styled = r.report.unknownFields.find((u) => u.field === 'nodes[0].style');
  assert(/kind/.test(styled.hint), `the style hint points at kind: ${styled.hint}`);

  // Every documented field stays silent, including the ones no template uses.
  eq(builder.buildDiagram({
    boundaries: [{ id: 's', label: 'S', kind: 'frame', col: 0, row: 0, cols: 2, rows: 1, accent: 'blue',
      color: 'grey', dashed: true, fill: false, fontSize: 16, labelPlacement: 'top', roughness: 1,
      strokeStyle: 'dashed', strokeWidth: 2, padLeft: 10, padRight: 10, padTop: 10, padBottom: 10 }],
    nodes: [
      { id: 'a', kind: 'box', label: 'A', sublabel: 'sub', parent: 's', col: 0, row: 0, width: 120, height: 60,
        accent: 'violet', align: 'left', fill: '#eee', fillStyle: 'solid', fontFamily: 2, fontSize: 16,
        labelColor: '#333', roughness: 0, strokeStyle: 'solid', strokeWidth: 2 },
      { id: 'b', kind: 'icon', label: 'B', icon: 'data-platform:9', size: 60, col: 1, row: 0 },
    ],
    edges: [{ id: 'e', kind: 'async', from: 'a', to: 'b', label: 'x', route: 'straight', routing: 'elbow',
      gap: 4, color: '#333', startArrowhead: null, endArrowhead: 'arrow', labelBound: true,
      labelColor: '#333', labelSize: 16, roughness: 0, strokeStyle: 'dashed', strokeWidth: 2 }],
  }).report.unknownFields.length, 0, 'no documented field is reported');

  const specPath = join(TMP, 'unknown-fields.spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = JSON.parse(execFileSync(process.execPath,
    [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', join(TMP, 'unknown-fields.excalidraw')], { encoding: 'utf8' }));
  eq(JSON.stringify(out.unknownFields.map((u) => u.field)), JSON.stringify([
    'boundaries[0].tint', 'nodes[0].style', 'nodes[1].colour', 'nodes[1].constructor', 'edges[0].thickness',
  ]), 'the CLI prints them and exits 0');
});

// Excalidraw takes a top-level `style` and applies it; on a node, edge or
// boundary it is dropped. The contract once denied the top-level one (#268).
test('a top-level style applies and is not reported; the contract names only the element-level one (#268)', () => {
  const r = builder.buildDiagram({ style: { roughness: 0 }, nodes: [{ id: 'a', kind: 'box', label: 'A', style: {} }] });
  eq(JSON.stringify(r.report.unknownFields.map((u) => u.field)), JSON.stringify(['nodes[0].style']), "only the node's style");
  assert(r.scene.elements.filter((e) => e.type === 'rectangle').every((e) => e.roughness === 0), 'the top-level style drew');

  const agents = readFileSync(join(ROOT, 'AGENTS.md'), 'utf8').replace(/\s+/g, ' ');
  const skill = readFileSync(join(SKILL, 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
  for (const [name, text] of [['AGENTS.md', agents], ['SKILL.md', skill]]) {
    assert(!/`style`[^.]{0,40}not a field in either/.test(text), `${name} denies the top-level style again`);
    assert(/a node's `style`|`style` on a node/.test(text), `${name} no longer says which style is dropped`);
  }
});

// One level up from #205: a misspelled `edges` dropped every arrow and the
// report said nothing (#221). A key starting with `_` is a comment.
test('an unknown top-level spec key is named, and a _comment is not (#221)', () => {
  const spec = {
    _meta: 'x', legned: true, pages: [],
    nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', col: 1 }],
    edge: [{ from: 'a', to: 'b' }],
  };
  const r = builder.buildDiagram(spec, { seed: 1 });
  eq(r.scene.elements.filter((e) => e.type === 'arrow').length, 0, 'the misspelled list still draws nothing');
  eq(JSON.stringify(r.report.unknownFields.map((u) => u.field)), JSON.stringify(['legned', 'pages', 'edge']),
    'each unknown top-level key, bare, in spec order; _meta is a comment');
  assert(/`edges`/.test(r.report.unknownFields.find((u) => u.field === 'edge').hint), 'edge points at edges');
  assert(/one file per page/.test(r.report.unknownFields.find((u) => u.field === 'pages').hint), 'pages says Excalidraw has none');

  for (const file of readdirSync(join(SKILL, 'assets', 'templates')).filter((f) => f.endsWith('.spec.json'))) {
    const template = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', file), 'utf8'));
    eq(JSON.stringify(builder.unknownFields(template)), '[]', `${file} reports nothing unknown`);
  }

  const specPath = join(TMP, 'unknown-top-level.spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = JSON.parse(execFileSync(process.execPath,
    [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', join(TMP, 'unknown-top-level.excalidraw')], { encoding: 'utf8' }));
  eq(JSON.stringify(out.unknownFields.map((u) => u.field)), JSON.stringify(['legned', 'pages', 'edge']), 'the CLI prints them');
});

// A spec whose nodes all sat under Draw.io's `pages` built an empty scene that
// validate passed, and so did `{}`: every component was dropped (#433).
test('a spec that would draw nothing is refused, and one with pages says why (#433)', () => {
  const refused = (spec) => { try { builder.buildDiagram(spec, { seed: 1 }); } catch (e) { return e; } return null; };
  for (const spec of [{}, { title: 'T' }, { nodes: [], boundaries: [], edges: [] }]) {
    const e = refused(spec);
    assert(e instanceof builder.SpecError, `${JSON.stringify(spec)} must be refused`);
    eq(JSON.stringify(e.errors), JSON.stringify(['nodes: the spec draws nothing; list each component in `nodes`']), `${JSON.stringify(spec)} is told why`);
  }

  const paged = {
    pages: [
      { name: 'As-is', nodes: [{ id: 'api', label: 'Orders API' }, { id: 'db', label: 'Orders DB', col: 1 }], edges: [{ from: 'api', to: 'db' }] },
      { name: 'To-be', nodes: [{ id: 'api2', label: 'Orders API' }, { id: 'q', label: 'Queue', col: 1 }], edges: [{ from: 'api2', to: 'q' }] },
    ],
  };
  const errors = builder.validateSpec(paged);
  eq(errors.length, 1, 'one problem');
  assert(/^nodes: the spec draws nothing; `pages` is not a field: an Excalidraw scene is one canvas; build one file per page/.test(errors[0]), errors[0]);
  assert(/pattern 5/.test(errors[0]) && /pattern 16/.test(errors[0]), 'it names the patterns that put two diagrams on one canvas');
  assert(/`node` is not a field: nodes go in `nodes`/.test(builder.validateSpec({ node: [{ id: 'a' }] })[0] ?? ''), 'a misspelled nodes list is named');
  eq(builder.validateSpec({ nodes: 'a' }).join(), 'nodes: expected an array', 'a nodes value that is not a list is told that, once');
  eq(builder.validateSpec({ nodes: [{ id: 'a' }] }).length, 0, 'control: one node builds');
  eq(builder.validateSpec({ boundaries: [{ id: 'b', label: 'B' }] }).length, 0, 'control: boundaries alone build, as pattern fragments do');

  // Through the dispatcher, with the committed Draw.io example for two pages:
  // exit 1, the file already there untouched and no backup beside it.
  const dir = join(TMP, 'no-node');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const out = join(dir, 'x.excalidraw');
  writeFileSync(out, 'before');
  const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', 'build',
    join(ROOT, 'skills', 'arkitect-drawio', 'assets', 'templates', 'as-is-to-be.spec.json'), '--out', out, '--defaults'], { encoding: 'utf8' });
  eq(r.status, 1, `exit 1, got ${r.status}: ${r.stdout}${r.stderr}`);
  assert(/`pages` is not a field/.test(r.stderr), r.stderr);
  eq(readFileSync(out, 'utf8'), 'before', 'nothing written');
  eq(readdirSync(dir).join(), 'x.excalidraw', 'and no backup');
});

// A caption and a sublabel are free text under their node. Nothing tied them
// to it, so dragging an icon in the app left its name behind (#190).
test('a node and the text under it share one outer group, and no two nodes share one (#190)', () => {
  const r = builder.buildDiagram({
    nodes: [
      { id: 'db', kind: 'icon', icon: 'drawio:databases/postgresql', label: 'PostgreSQL', sublabel: 'Replica' },
      { id: 'lib', kind: 'icon', icon: 'data-platform:9', label: 'Library item', col: 1 },
      { id: 'slot', kind: 'placeholder', label: 'Unknown product', col: 2 },
      { id: 'svc', kind: 'box', label: 'Service', sublabel: 'internal', col: 3 },
      { id: 'plain', kind: 'box', label: 'Plain', col: 4 },
    ],
    edges: [{ from: 'db', to: 'lib' }],
  }, { seed: 1 });
  const els = r.scene.elements;
  const byText = (t) => els.find((e) => e.type === 'text' && e.text === t);
  const outer = (e) => e.groupIds.at(-1);

  const image = els.find((e) => e.type === 'image');
  eq(new Set([image, byText('PostgreSQL'), byText('Replica')].map(outer)).size, 1, 'embedded mark, caption and sublabel share a group');
  assert(outer(image), 'and it is a real group');

  // A library item keeps its own group inside the node's.
  const caption = byText('Library item');
  const item = els.filter((e) => e.groupIds.includes(outer(caption)) && e !== caption);
  assert(item.length > 1 && item.every((e) => e.groupIds.length >= 2 && e.groupIds.at(-1) === outer(caption)),
    'the library group stays, with the node group outermost');

  const slotCaption = byText('Unknown product');
  assert(els.filter((e) => e.groupIds.includes(outer(slotCaption))).length >= 3, 'the placeholder slot and its caption move together');
  assert(byText('internal').groupIds.length === 1, 'a box and its sublabel share a group');
  eq(els.find((e) => e.type === 'text' && e.text === 'Plain').groupIds.length, 0, 'a box with only its bound label is left as it was');

  const outers = ['PostgreSQL', 'Library item', 'Unknown product', 'internal'].map((t) => outer(byText(t)));
  eq(new Set(outers).size, outers.length, 'every node has a group of its own');
  const arrow = els.find((e) => e.type === 'arrow');
  eq(arrow.groupIds.length, 0, 'arrows join no group');
  assert(arrow.startBinding && arrow.endBinding, 'and stay bound at both ends');

  eq(JSON.stringify(builder.buildDiagram({ nodes: [{ id: 'a', kind: 'placeholder', label: 'A' }] }, { seed: 7 }).scene),
    JSON.stringify(builder.buildDiagram({ nodes: [{ id: 'a', kind: 'placeholder', label: 'A' }] }, { seed: 7 }).scene), 'a seeded build is still byte for byte');
  const v = validator.validateScene(r.scene);
  assert(v.ok, `the grouped scene validates: ${JSON.stringify(v.errors)}`);
});

// A boundary owns what is inside it; a plain shape laid over the same nodes
// draws much the same picture and owns nothing. An eval run drew five accounts
// that way, sized `width: 2, height: 2` - grid cells read as pixels. Both
// engines share the spec shape, so both report it (#204).
test('a shape drawn where a boundary was meant is named in the report (#204)', () => {
  const spec = {
    nodes: [
      { id: 'mgmt', kind: 'box', label: 'Management Account', col: 0, row: 1, width: 2, height: 2 },
      { id: 'org', kind: 'box', label: 'Organizations', col: 0, row: 1 },
      { id: 'security', kind: 'round', label: 'Security Account', col: 3, row: 1, width: 520, height: 320 },
      { id: 'gd', kind: 'box', label: 'GuardDuty', col: 3, row: 1 },
      { id: 'sh', kind: 'box', label: 'Security Hub', col: 4, row: 1 },
      { id: 'panel', kind: 'panel', label: 'Unknown kind', col: 0, row: 4, width: 520, height: 320 },
      { id: 'inside', kind: 'placeholder', label: 'Lambda', col: 0, row: 4 },
    ],
  };
  const r = builder.buildDiagram(spec);
  assert(r.scene.elements.length > 0, 'the build still succeeds; the shape is drawn as asked');
  eq(JSON.stringify(r.report.looksLikeBoundary.map(({ hint, ...x }) => x)), JSON.stringify([
    { field: 'nodes[0].width', node: 'mgmt', value: 2 },
    { field: 'nodes[0].height', node: 'mgmt', value: 2 },
    { field: 'nodes[2]', node: 'security', covers: ['gd'] },
    { field: 'nodes[5]', node: 'panel', covers: ['inside'] },
  ]), 'the grid-cell size and both covering shapes, in spec order');
  assert(r.report.looksLikeBoundary.every((x) => /`boundaries`/.test(x.hint)), 'every entry points at the boundaries array');

  eq(JSON.stringify(builder.buildDiagram({
    boundaries: [{ id: 'acct', label: 'A real boundary', col: 0, row: 0, cols: 2 }],
    nodes: [
      { id: 'a', kind: 'box', label: 'A child', parent: 'acct', col: 0, row: 0 },
      { id: 'b', kind: 'box', label: 'Another', parent: 'acct', col: 1, row: 0 },
      { id: 'backdrop', kind: 'box', label: 'Backdrop, nothing inside', col: 6, row: 0, width: 520, height: 320 },
      { id: 'clip', kind: 'box', label: 'Wide, clips a neighbour', col: 0, row: 3, width: 500 },
      { id: 'neighbour', kind: 'box', label: 'Neighbour', col: 1, row: 3 },
      { id: 'note', kind: 'note', label: 'A note over things', col: 0, row: 5, width: 520, height: 320 },
      { id: 'text', kind: 'text', label: 'A heading over things', col: 1, row: 5, width: 900, height: 320 },
      { id: 'under', kind: 'box', label: 'Under the note', col: 0, row: 5 },
      { id: 'twin', kind: 'box', label: 'Same size, same cell', col: 0, row: 5 },
    ],
  }).report.looksLikeBoundary), '[]', 'a real boundary, a backdrop, a clipped neighbour, a note, a text and two same-size boxes are not flagged');

  const templates = join(SKILL, 'assets', 'templates');
  for (const f of readdirSync(templates).filter((f) => f.endsWith('.spec.json'))) {
    eq(builder.buildDiagram(JSON.parse(readFileSync(join(templates, f), 'utf8'))).report.looksLikeBoundary.length, 0,
      `${f} is flagged: a template is what agents copy`);
  }

  const specPath = join(TMP, 'looks-like-boundary.spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = JSON.parse(execFileSync(process.execPath,
    [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', join(TMP, 'looks-like-boundary.excalidraw')], { encoding: 'utf8' }));
  eq(JSON.stringify(out.looksLikeBoundary.map((x) => x.field)), JSON.stringify([
    'nodes[0].width', 'nodes[0].height', 'nodes[2]', 'nodes[5]',
  ]), 'the CLI prints them and exits 0');
});

// A box of product names drew as text while the report said nothing, and the
// agent reported the products had no icon (#240).
test('a plain shape naming bundled products is listed under namesAProduct; a generic word and a note are not (#240)', () => {
  const spec = {
    nodes: [
      { id: 'src', kind: 'box', label: 'Sources: PostgreSQL, MySQL, Snowflake', col: 0, row: 0, width: 260, height: 60 },
      { id: 'gen', kind: 'box', label: 'Database', col: 1, row: 0 },
      { id: 'bus', kind: 'box', label: 'Event bus', col: 2, row: 0 },
      { id: 'n', kind: 'note', label: 'Assumption: PostgreSQL 15', col: 0, row: 1 },
    ],
  };
  const listed = builder.buildDiagram(spec).report.namesAProduct;
  eq(JSON.stringify(listed.map((x) => [x.node, x.text])), JSON.stringify([['src', 'PostgreSQL'], ['src', 'MySQL'], ['src', 'Snowflake']]),
    'each product, and nothing else');
  for (const x of listed) {
    const drawn = builder.buildDiagram({ nodes: [{ id: 'i', kind: 'icon', label: x.text, col: 0, row: 0 }] }).report.icons[0];
    assert(drawn && JSON.stringify(drawn).includes(x.icon), `${x.icon} is what an icon node labelled ${x.text} draws: ${JSON.stringify(drawn)}`);
  }

  const templates = join(SKILL, 'assets', 'templates');
  for (const f of readdirSync(templates).filter((f) => f.endsWith('.spec.json'))) {
    eq(builder.buildDiagram(JSON.parse(readFileSync(join(templates, f), 'utf8'))).report.namesAProduct.length, 0, f);
  }
});

// The agent kept a cylinder labelled PostgreSQL with the entry in front of it (#287).
test('a shape labelled only with a product name carries a replace node that draws the mark and keeps its arrows (#287)', () => {
  const spec = { nodes: [
    { id: 'api', kind: 'box', label: 'Orders API', col: 0, row: 0 },
    { id: 'db', kind: 'cylinder', label: 'PostgreSQL', col: 1, row: 0 },
  ], edges: [{ from: 'api', to: 'db' }] };
  const [entry] = builder.buildDiagram(spec, { seed: 1 }).report.namesAProduct;
  eq(JSON.stringify(entry.replace), '{"id":"db","label":"PostgreSQL","col":1,"row":0,"kind":"icon","icon":"drawio:databases/postgresql"}', 'the node to paste');
  const { scene, report } = builder.buildDiagram({ ...spec, nodes: [spec.nodes[0], entry.replace] }, { seed: 1 });
  eq(report.icons.map((i) => i.ref).join(','), 'drawio:databases/postgresql', 'it draws the mark');
  eq(report.namesAProduct.length, 0, 'and the list is empty');
  const v = validator.validateScene(scene);
  assert(v.ok, `arrows stay bound: ${v.errors.join('; ')}`);
});

// The agent read the replace node as done and reported a mark the scene did
// not have (#326). Validate, read last, now names the plain shape.
test('validate warns on a plain shape named for one product with a bundled mark, and not on its icon (#326)', () => {
  const spec = { nodes: [
    { id: 'web', kind: 'box', label: 'Web shop', col: 0, row: 0 },
    { id: 'api', kind: 'box', label: 'Orders API', col: 1, row: 0 },
    { id: 'db', kind: 'cylinder', label: 'PostgreSQL', col: 2, row: 0 },
    { id: 'cache', kind: 'box', label: 'Session cache\n(Redis)', col: 3, row: 0 },
    { id: 'src', kind: 'box', label: 'Sources: PostgreSQL, MySQL', col: 0, row: 1, width: 260 },
    { id: 'n', kind: 'note', label: 'Assumption: PostgreSQL 15', col: 2, row: 1 },
  ], edges: [{ from: 'web', to: 'api' }, { from: 'api', to: 'db' }, { from: 'api', to: 'cache' }] };
  const built = builder.buildDiagram(spec, { seed: 1 });
  const warned = validator.validateScene(built.scene).warnings.filter((w) => w.includes('labels a plain shape'));
  const replaced = built.report.namesAProduct.filter((x) => x.replace);
  eq(warned.length, 2, `the cylinder and the box named for one product: ${warned.join(' | ')}`);
  for (const x of replaced) assert(warned.some((w) => w.includes(`"icon": "${x.icon}"`)), `names ${x.icon}`);
  assert(!warned.join().includes('PostgreSQL'), 'prints the ref, never the label');

  const fixed = builder.buildDiagram({ ...spec, nodes: spec.nodes.map((n) => replaced.find((x) => x.node === n.id)?.replace ?? n) }, { seed: 1 });
  eq(validator.validateScene(fixed.scene).warnings.filter((w) => w.includes('labels a plain shape')).length, 0, 'pasting each replace clears it');
  for (const f of readdirSync(join(SKILL, 'assets', 'templates')).filter((f) => f.endsWith('.excalidraw'))) {
    const scene = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', f), 'utf8'));
    eq(validator.validateScene(scene).warnings.filter((w) => w.includes('labels a plain shape')).join(), '', `${f}: icons, boundaries and notes`);
  }
});

// A build over a scene drawn in the app replaced it with a backup and an
// empty `notes` (#339). The app writes the same `source` the builder does, so
// the sign is the customData.arkitect the builder stamps (#353).
test('a build over a scene Arkitect did not draw says so in its notes, naming the backup (#339)', () => {
  const dir = join(TMP, 'p339');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = join(dir, 's.json');
  const out = join(dir, 'hand.excalidraw');
  writeFileSync(spec, JSON.stringify({ nodes: [{ id: 'a', label: 'A' }] }));
  writeFileSync(out, JSON.stringify({ type: 'excalidraw', version: 2, source: 'https://excalidraw.com',
    elements: [{ id: 'hand', type: 'rectangle', strokeColor: '#e03131' }], appState: {}, files: {} }));
  const build = () => JSON.parse(spawnSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), spec, '--out', out, '--defaults'], { encoding: 'utf8' }).stdout);
  const first = build();
  eq(first.notes.length, 1, 'one note');
  assert(first.notes[0].startsWith(`${out} carries no sign of an Arkitect build`) && first.notes[0].includes(first.backup), first.notes[0]);
  assert(readFileSync(first.backup, 'utf8').includes('#e03131'), 'the backup is the hand-drawn scene');
  eq(build().notes.join(), '', 'rebuilding its own output says nothing');
  writeFileSync(out, 'not json');
  eq(build().notes.length, 1, 'a file that is not a scene is not ours either');
  rmSync(dir, { recursive: true, force: true });
});

// A scene Arkitect built and someone then added to passed as its own: a
// rebuild dropped the added element with nothing said, and retention deleted
// the one backup holding it a few rebuilds later (#376).
test('a rebuild over a scene someone added to names the dropped elements, and retention keeps their backup (#376)', () => {
  const dir = join(TMP, 'p376');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = join(dir, 's.json');
  const out = join(dir, 'a.excalidraw');
  writeFileSync(spec, JSON.stringify({ title: 'Orders', nodes: [{ id: 'orders', label: 'Orders' }, { id: 'worker', label: 'Worker', col: 1 }],
    edges: [{ from: 'orders', to: 'worker' }, { from: 'worker', to: 'orders', kind: 'async' }] }));
  const build = () => JSON.parse(spawnSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), spec, '--out', out, '--defaults'], { encoding: 'utf8' }).stdout);
  build();
  eq(build().notes.join(), '', 'a rebuild over its own untouched output says nothing');
  const scene = JSON.parse(readFileSync(out, 'utf8'));
  scene.elements.push({ ...scene.elements.find((el) => el.type === 'rectangle'), id: 'added', x: 900, y: 900, customData: undefined,
    boundElements: [{ type: 'text', id: 'added-label' }] },
  { ...scene.elements.find((el) => el.type === 'text'), id: 'added-label', text: 'Audit log', containerId: 'added', customData: undefined });
  writeFileSync(out, JSON.stringify(scene));
  const dropped = build();
  eq(dropped.notes.length, 1, 'one note');
  assert(dropped.notes[0].includes('"added" (rectangle "Audit log")') && dropped.notes[0].includes(dropped.backup)
    && !dropped.notes[0].includes('added-label') && dropped.notes[0].includes('references/editing.md'), dropped.notes[0]);
  assert(/\.backup-\d{8}-\d{6}-kept(-\d+)?\.excalidraw$/.test(dropped.backup), dropped.backup);
  for (let i = 0; i < 7; i++) eq(build().notes.join(), '', `rebuild ${i + 1} drops nothing more`);
  const holding = readdirSync(dir).filter((f) => f.includes('.backup-') && readFileSync(join(dir, f), 'utf8').includes('"added"'));
  eq(holding.length, 1, 'seven rebuilds later, a backup still holds the added element');
  // A scene built before the title and legend were stamped: they sit where
  // this build draws them, so they are no one's added work.
  const before = JSON.parse(readFileSync(out, 'utf8'));
  for (const el of before.elements) if (el.customData?.arkitect?.chrome) delete el.customData;
  eq(builder.droppedElements(JSON.stringify(before), builder.buildDiagram(JSON.parse(readFileSync(spec, 'utf8'))).scene).length, 0, 'unstamped chrome in place');
  rmSync(dir, { recursive: true, force: true });
});

// An added shape whose top-left matched a shape the build draws passed as old
// unstamped chrome, so a rebuild dropped it with nothing said and retention
// deleted its backup (#426). Only chrome excuses an unstamped element now.
test('a rebuild names a shape added on top of a drawn one, and keeps its backup (#426)', () => {
  const dir = join(TMP, 'p426');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = join(dir, 's.json');
  const out = join(dir, 'a.excalidraw');
  writeFileSync(spec, JSON.stringify({ title: 'Orders', nodes: [{ id: 'orders', label: 'Orders' }, { id: 'worker', label: 'Worker', col: 1 }],
    edges: [{ from: 'orders', to: 'worker' }, { from: 'worker', to: 'orders', kind: 'async' }] }));
  const build = () => JSON.parse(spawnSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), spec, '--out', out, '--defaults'], { encoding: 'utf8' }).stdout);
  build();
  eq(build().notes.join(), '', 'a rebuild over its own untouched output says nothing');
  const scene = JSON.parse(readFileSync(out, 'utf8'));
  const drawn = scene.elements.find((el) => el.type === 'rectangle' && el.customData?.arkitect?.node === 'orders');
  scene.elements.push({ ...drawn, id: 'added-marker', width: drawn.width + 50, customData: undefined, boundElements: [], index: undefined });
  writeFileSync(out, JSON.stringify(scene));
  const dropped = build();
  eq(dropped.notes.length, 1, 'one note');
  assert(dropped.notes[0].includes('"added-marker" (rectangle)') && /-kept(-\d+)?\.excalidraw$/.test(dropped.backup), dropped.notes[0]);
  for (let i = 0; i < 7; i++) eq(build().notes.join(), '', `rebuild ${i + 1} drops nothing more`);
  const holding = readdirSync(dir).filter((f) => f.includes('.backup-') && readFileSync(join(dir, f), 'utf8').includes('"added-marker"'));
  eq(holding.length, 1, 'seven rebuilds later, a backup still holds the added shape');
  rmSync(dir, { recursive: true, force: true });
});

// A rebuild over a scene someone restyled or moved in the app replaced the
// change with nothing said, and its backup was an ordinary one, which
// retention deletes (#403). Each element the build stamps records what it
// looked like, and a rebuild compares the scene with it. What the app
// recomputes on its own, versions, indices, text sizes and arrow routes, is
// left out, so a scene only opened and saved says nothing.
test('a rebuild names an element restyled or moved since the build, and keeps its backup (#403)', () => {
  const dir = join(TMP, 'p403');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = join(dir, 's.json');
  const out = join(dir, 'a.excalidraw');
  writeFileSync(spec, JSON.stringify({ title: 'Orders', nodes: [{ id: 'api', label: 'API' }, { id: 'db', label: 'Orders DB', col: 1 }],
    edges: [{ from: 'api', to: 'db', label: 'writes' }] }));
  const build = () => JSON.parse(spawnSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), spec, '--out', out, '--defaults'], { encoding: 'utf8' }).stdout);
  const edit = (fn) => { const s = JSON.parse(readFileSync(out, 'utf8')); fn(s); writeFileSync(out, JSON.stringify(s)); };
  const shape = (s, node) => s.elements.find((el) => el.type === 'rectangle' && el.customData?.arkitect?.node === node);
  build();
  assert(JSON.parse(readFileSync(out, 'utf8')).elements.every((el) => !el.customData?.arkitect || /^[\w-]{8}$/.test(el.customData.arkitect.built)),
    'every stamped element records what it drew');
  // Saved by the app without a change: versions moved, indices renumbered,
  // empty bindings written as [], text measured in the browser's font and
  // every arrow rerouted.
  edit((s) => s.elements.forEach((el, i) => {
    Object.assign(el, { version: el.version + 3, versionNonce: 7 + i, updated: 1761300000000, index: `b${i}`, boundElements: el.boundElements ?? [] });
    if (el.type === 'text') Object.assign(el, { width: el.width + 3.2, x: el.x - 1.6, height: el.height + 1 });
    if (el.type === 'arrow') Object.assign(el, { x: el.x + 2, points: el.points.map(([x, y]) => [x - 2, y + 1]) });
  }));
  const plain = build();
  eq(plain.notes.join(), '', 'a scene only opened and saved says nothing');
  assert(!/-kept/.test(plain.backup), plain.backup);
  // Restyled one node, nudged the other 5px.
  edit((s) => { shape(s, 'db').backgroundColor = '#ffc9c9'; shape(s, 'api').x += 5; });
  const changed = build();
  eq(changed.notes.length, 1, 'one note');
  assert(changed.notes[0].includes('"api" (node)') && changed.notes[0].includes('"db" (node)') && changed.notes[0].includes(changed.backup)
    && changed.notes[0].includes('references/editing.md'), changed.notes[0]);
  assert(/\.backup-\d{8}-\d{6}-kept(-\d+)?\.excalidraw$/.test(changed.backup), changed.backup);
  assert(readFileSync(changed.backup, 'utf8').includes('#ffc9c9'), 'the kept backup holds the restyle');
  for (let i = 0; i < 7; i++) eq(build().notes.join(), '', `rebuild ${i + 1} finds nothing more`);
  eq(readdirSync(dir).filter((f) => f.includes('.backup-') && readFileSync(join(dir, f), 'utf8').includes('#ffc9c9')).length, 1,
    'seven rebuilds later, a backup still holds the restyle');
  // A dashed arrow and a retitled scene count too; a scene built before
  // elements recorded what they drew says nothing, as before.
  const text = readFileSync(out, 'utf8');
  const s = JSON.parse(text);
  s.elements.find((el) => el.type === 'arrow').strokeStyle = 'dashed';
  Object.assign(s.elements.find((el) => el.customData?.arkitect?.chrome), { text: 'Orders, renamed', originalText: 'Orders, renamed' });
  eq(builder.changedElements(JSON.stringify(s)).map((c) => c.id).join(), 'api->db,title or legend', 'an edge and the title');
  for (const el of s.elements) if (el.customData?.arkitect) delete el.customData.arkitect.built;
  eq(builder.changedElements(JSON.stringify(s)).length, 0, 'no record, nothing compared');
  rmSync(dir, { recursive: true, force: true });
});

// A scene kept its spec on one element, the first node's, so deleting that
// node in the app left a scene of Arkitect's elements with no spec, and `spec`
// called it not Arkitect's (#408). A second element carries a copy: the title
// or legend, or else another node.
test('a scene keeps its spec when the node that carried it is deleted (#408)', () => {
  const dir = join(TMP, 'p408');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', ...args], { encoding: 'utf8' });
  const out = join(dir, 'a.excalidraw');
  const nodes = [{ id: 'api', label: 'API' }, { id: 'db', label: 'DB', col: 1 }, { id: 'queue', label: 'Queue', col: 2 }];
  for (const [name, spec, second] of [['titled', { title: 'Orders', nodes }, (tag) => tag.chrome], ['untitled', { nodes }, (tag) => tag.node === 'db']]) {
    const scene = builder.buildDiagram(spec, { seed: 1 }).scene;
    const carriers = scene.elements.filter((el) => el.customData?.arkitectSpec);
    eq(carriers.length, 2, `${name}: two elements carry it`);
    assert(carriers[0].customData.arkitect.node === 'api' && second(carriers[1].customData.arkitect), `${name}: ${JSON.stringify(carriers.map((c) => c.customData.arkitect))}`);
    // Deleted in the app: marked, or left out by the save.
    for (const how of ['marked', 'dropped']) {
      const cut = structuredClone(scene);
      if (how === 'marked') for (const el of cut.elements) { if (el.customData?.arkitect?.node === 'api') el.isDeleted = true; }
      else cut.elements = cut.elements.filter((el) => el.customData?.arkitect?.node !== 'api');
      writeFileSync(out, JSON.stringify(cut));
      const printed = cli('spec', out);
      eq(printed.status, 0, `${name}, ${how}: ${printed.stderr}`);
      eq(JSON.stringify(JSON.parse(printed.stdout)), JSON.stringify(spec), `${name}, ${how}: the spec`);
      assert(/saved by an editor/.test(printed.stderr), `${name}, ${how}: said it changed`);
    }
  }
  // Both carriers gone: still Arkitect's scene, and said so.
  const scene = builder.buildDiagram({ title: 'Orders', nodes }, { seed: 1 }).scene;
  scene.elements = scene.elements.filter((el) => el.customData?.arkitect?.node !== 'api' && !el.customData?.arkitect?.chrome);
  writeFileSync(out, JSON.stringify(scene));
  const none = cli('spec', out);
  eq(none.status, 1, 'no carrier left');
  assert(/Arkitect built it/.test(none.stderr) && /deleted/.test(none.stderr) && !/not built by Arkitect/.test(none.stderr), none.stderr);
  rmSync(dir, { recursive: true, force: true });
});

// The spec a scene was built from lived in a separate file, so an edit meant
// hand-written scene JSON with both sides of every binding (#339). Every build
// carries its spec on the first node's customData: the app keeps an element's
// customData through a save and drops any key it does not know at the top of
// the scene or in appState. `spec` prints it (#388).
test('a built scene carries its spec through an app save, `excalidraw spec` prints it, and rebuilding it reproduces the scene (#388)', () => {
  const dir = join(TMP, 'p388');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const templates = join(SKILL, 'assets', 'templates');
  const odd = { title: 'Quotes "and" <tags> & ampersands', nodes: [{ id: 'a', label: 'Line one\nLine två — ü' }, { id: 'b', label: "it's `code`", col: 1 }],
    edges: [{ from: 'a', to: 'b', label: '50%' }] };
  const specs = [...readdirSync(templates).filter((f) => f.endsWith('.spec.json')).map((f) => [f, JSON.parse(readFileSync(join(templates, f), 'utf8'))]), ['odd', odd]];
  for (const [name, spec] of specs) {
    const text = JSON.stringify(builder.buildDiagram(spec, { seed: 7 }).scene);
    eq(JSON.stringify(builder.specOf(text)), JSON.stringify(spec), `${name}: the carried spec`);
    eq(JSON.stringify(builder.buildDiagram(builder.specOf(text), { seed: 7 }).scene), text, `${name}: rebuilding the carried spec`);
    const carriers = JSON.parse(text).elements.filter((el) => el.customData?.arkitectSpec);
    eq(carriers.length, 2, `${name}: two elements carry it (#408)`);
    eq(carriers[0].customData.arkitect.node, spec.nodes[0].id, `${name}: the first node carries it`);
    assert(carriers[1].customData.arkitect.node !== spec.nodes[0].id, `${name}: and something else carries a copy`);
    assert(!builder.changedSince(text), `${name}: a fresh build has not changed`);
  }

  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', ...args], { encoding: 'utf8' });
  const spec = join(dir, 'odd.spec.json');
  const out = join(dir, 'a.excalidraw');
  writeFileSync(spec, JSON.stringify(odd, null, 2));
  cli('build', spec, '--out', out, '--seed', '3', '--defaults');
  const printed = cli('spec', out);
  eq(`${printed.status}|${printed.stderr}`, '0|', 'printed, nothing said');
  writeFileSync(join(dir, 'printed.json'), printed.stdout);
  cli('build', join(dir, 'printed.json'), '--out', join(dir, 'b.excalidraw'), '--seed', '3', '--defaults');
  eq(readFileSync(join(dir, 'b.excalidraw'), 'utf8'), readFileSync(out, 'utf8'), 'the printed spec rebuilds the scene');
  for (const args of [[], [out, spec], [join(dir, 'missing.excalidraw')]]) assert(cli('spec', ...args).status === 2, `exit 2: ${args.join(' ')}`);
  const none = cli('spec', join(templates, 'starter-architecture.spec.json'));
  assert(none.status === 1 && /carries no spec/.test(none.stderr), `a file that is no scene: ${none.stderr}`);

  // Saved by the app, as serializeAsJSON writes it: only the keys it knows at
  // the top and in appState, every element's customData kept. Someone moved a
  // node, so its version moved, and added a box of their own.
  const scene = JSON.parse(readFileSync(out, 'utf8'));
  const moved = scene.elements.find((el) => el.customData?.arkitect?.node === 'b');
  Object.assign(moved, { x: moved.x + 40, version: moved.version + 1 });
  scene.elements.push({ ...scene.elements.find((el) => el.type === 'rectangle'), id: 'added', x: 900, y: 900, version: 1, customData: undefined });
  const saved = { type: scene.type, version: scene.version, source: scene.source, elements: scene.elements,
    appState: { gridSize: 20, gridStep: 5, gridModeEnabled: false, viewBackgroundColor: scene.appState.viewBackgroundColor }, files: scene.files };
  writeFileSync(out, JSON.stringify(saved, null, 2));
  const after = cli('spec', out);
  assert(after.status === 0 && /saved by an editor/.test(after.stderr), after.stderr);
  eq(JSON.stringify(JSON.parse(after.stdout)), JSON.stringify(odd), 'the spec survives the save');
  writeFileSync(join(dir, 'saved.json'), after.stdout);
  const rebuilt = JSON.parse(cli('build', join(dir, 'saved.json'), '--out', out, '--defaults').stdout);
  eq(rebuilt.notes.length, 2, 'the added box, and the moved node (#403)');
  assert(rebuilt.notes[0].includes('"added"') && rebuilt.notes[1].includes('"b" (node)') && /-kept\.excalidraw$/.test(rebuilt.backup), rebuilt.notes.join('\n'));
  // The node that carried it deleted: the title's copy prints it (#408).
  const gone = JSON.parse(readFileSync(out, 'utf8'));
  gone.elements = gone.elements.filter((el) => el.customData?.arkitect?.node !== 'a');
  writeFileSync(out, JSON.stringify(gone));
  eq(cli('spec', out).status, 0, 'the first carrier deleted');
  rmSync(dir, { recursive: true, force: true });
});

// One box nudged in the app closed the spec route: a rebuild put it back, so the
// next change was hand-written scene JSON. `spec --with-edits` folds a move and a
// new label into the spec, and names what a spec cannot hold (#494).
test('`excalidraw spec --with-edits` keeps a moved node and a new label through a rebuild, and names a restyle (#494)', () => {
  const dir = join(TMP, 'p494');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', ...args], { encoding: 'utf8' });
  const out = join(dir, 'a.excalidraw');
  const json = join(dir, 's.json');
  const read = () => JSON.parse(readFileSync(out, 'utf8'));
  const of = (scene, key, id) => scene.elements.filter((el) => !el.isDeleted && el.customData?.arkitect?.[key] === id);
  const shape = (scene, key, id) => of(scene, key, id).find((el) => ['rectangle', 'image'].includes(el.type));
  const drag = (els, dx, dy) => els.forEach((el) => { el.x += dx; el.y += dy; el.version += 1; });
  const retype = (els, words) => { const t = els.find((el) => el.type === 'text'); Object.assign(t, { text: words, originalText: words, version: t.version + 1 }); };
  const within1px = (now, was, what) => assert(Math.abs(now.x - was.x) <= 1 && Math.abs(now.y - was.y) <= 1, `${what}: ${now.x},${now.y}, put at ${was.x},${was.y}`);
  const placed = { title: 'Orders', boundaries: [{ id: 'vpc', label: 'Production VPC' }],
    nodes: [{ id: 'api', label: 'Orders API', parent: 'vpc', col: 0 }, { id: 'db', label: 'Orders DB', parent: 'vpc', col: 1 }, { id: 'cache', kind: 'icon', label: 'Redis', col: 2 },
      { id: 'n', kind: 'note', label: 'Assumption: orders are retained for thirty days and then archived', row: 2 }],
    edges: [{ from: 'api', to: 'db', label: 'writes' }, { from: 'api', to: 'cache' }] };
  const unplaced = { ...placed, nodes: placed.nodes.map(({ col, row, ...n }) => n) };

  for (const [name, spec] of [['placed', placed], ['placed by the builder', unplaced]]) {
    writeFileSync(json, JSON.stringify(spec));
    cli('build', json, '--out', out, '--defaults');
    const clean = cli('spec', out, '--with-edits', '--defaults');
    eq(JSON.stringify(JSON.parse(clean.stdout)), JSON.stringify(spec), `${name}: nothing edited, the spec as it was`);

    // A scope dragged with what it holds and a node by itself, by a fraction of
    // a pixel as the app drags; labels retyped, a note's in its wrapped lines;
    // and every text measured again in the browser's font, as an open does.
    const edited = read();
    drag([...of(edited, 'boundary', 'vpc'), ...of(edited, 'node', 'api'), ...of(edited, 'node', 'db')], 37.25, 210.5);
    drag(of(edited, 'node', 'cache'), 156.4, -33.3);
    retype(of(edited, 'node', 'cache'), 'Cart cache');
    retype(of(edited, 'edge', 'api->db'), 'stores');
    retype(edited.elements.filter((el) => el.customData?.arkitect?.chrome), 'Order system');
    const note = of(edited, 'node', 'n').find((el) => el.type === 'text');
    assert(note.text.includes('\n'), 'the note is wrapped');
    retype([note], note.text.replace('thirty', 'sixty'));
    for (const el of edited.elements) if (el.type === 'text') Object.assign(el, { width: el.width + 3, x: el.textAlign === 'center' ? el.x - 1.5 : el.x });
    writeFileSync(out, JSON.stringify(edited));
    const folded = cli('spec', out, '--with-edits', '--defaults');
    eq(folded.status, 0, folded.stderr);
    assert(/moved "vpc", "api", "db", "cache"; relabelled "cache", "n", "api -> db", "title"/.test(folded.stderr) && !/not carried/.test(folded.stderr), `${name}: ${folded.stderr}`);
    eq(/give each node you add its own/.test(folded.stderr), spec === unplaced, `${name}: says when it placed the page`);
    const printed = JSON.parse(folded.stdout);
    eq(printed.nodes[3].label, placed.nodes[3].label.replace('thirty', 'sixty'), `${name}: no line break the builder put there`);
    eq(printed.nodes[2].icon, 'Redis', `${name}: the mark is pinned`);
    writeFileSync(json, folded.stdout);
    const built = JSON.parse(cli('build', json, '--out', out, '--defaults').stdout);
    eq(built.notes.filter((n) => /restyled, moved|does not draw/.test(n)).join(), '', `${name}: a rebuild that keeps every edit names none`);
    assert(!/-kept/.test(built.backup), `${name}: ${built.backup}`);
    const now = read();
    for (const [key, id] of [['boundary', 'vpc'], ['node', 'api'], ['node', 'db'], ['node', 'cache']]) within1px(shape(now, key, id), shape(edited, key, id), `${name}, ${id}`);
    for (const words of ['Cart cache', 'stores', 'Order system']) assert(now.elements.some((el) => el.text === words), `${name}: ${words}`);
  }

  // What a spec cannot hold is named, and the rebuild still names and keeps it,
  // while the move beside it is carried and not named.
  writeFileSync(json, JSON.stringify(placed));
  cli('build', json, '--out', out, '--defaults');
  const mixed = read();
  drag(of(mixed, 'node', 'cache'), 90, 40);
  shape(mixed, 'node', 'db').backgroundColor = '#ffc9c9';
  writeFileSync(out, JSON.stringify(mixed));
  const partly = cli('spec', out, '--with-edits', '--defaults');
  assert(/moved "cache"\./.test(partly.stderr) && /not carried[^\n]*"db" \(restyled\)/.test(partly.stderr), partly.stderr);
  writeFileSync(json, partly.stdout);
  const kept = JSON.parse(cli('build', json, '--out', out, '--defaults').stdout);
  assert(/-kept\.excalidraw$/.test(kept.backup) && readFileSync(kept.backup, 'utf8').includes('#ffc9c9'), kept.backup);
  const note = kept.notes.find((n) => n.includes('restyled, moved or relabelled'));
  assert(note.includes('"db"') && !note.includes('"cache"') && note.includes('--with-edits'), note);

  // Each other edit, by what it is called.
  const fresh = builder.buildDiagram(placed, { seed: 1 }).scene;
  const after = (fn) => { const scene = structuredClone(fresh); fn(scene); return builder.withEdits(JSON.stringify(scene)); };
  const why = (fn) => after(fn).left.map((l) => `${l.name}: ${l.why}`).join('; ');
  eq(why(() => {}), '', 'an untouched scene');
  const taller = after((s) => { shape(s, 'node', 'db').height += 60; });
  eq(JSON.stringify([taller.moved, taller.resized, taller.left]), '[[],["db"],[]]', 'a resize from one edge is not a move');
  eq(why((s) => { of(s, 'edge', 'api->cache')[0].endBinding.elementId = shape(s, 'node', 'n').id; }), 'api -> cache: reconnected', 'an arrow dropped on another node');
  eq(why((s) => drag(of(s, 'node', 'db'), 900, 600)), 'db: taken out of "vpc"', 'a node dragged out of its scope');
  const apart = after((s) => drag(of(s, 'boundary', 'vpc'), 100, 70));
  eq(apart.left.map((l) => `${l.name}: ${l.why}`).join(), 'vpc: moved apart from what it holds', 'a scope dragged without its contents');
  eq(JSON.stringify(apart.spec), JSON.stringify(placed), 'and the spec is left alone');
  // A copy made in the app keeps the stamp of what it was copied from.
  eq(why((s) => {
    const copy = structuredClone(of(s, 'node', 'api'));
    for (const el of copy) { el.id += '-copy'; if (el.containerId) el.containerId += '-copy'; }
    drag(copy, 0, 400);
    s.elements.push(...copy);
  }), 'api: copied or partly deleted', 'a copied node');
  eq(after((s) => {
    const line = of(s, 'edge', 'api->cache')[0];
    s.elements.push({ ...structuredClone(s.elements.find((el) => el.type === 'text')), id: 'typed', customData: undefined, containerId: line.id, text: 'caches', originalText: 'caches' });
  }).spec.edges[1].label, 'caches', 'a label typed onto a line that had none');

  // No record of the build: nothing to compare with, so the spec as built.
  const old = read();
  for (const el of old.elements) if (el.customData?.arkitect) delete el.customData.arkitect.built;
  drag(of(old, 'node', 'cache'), 50, 0);
  writeFileSync(out, JSON.stringify(old));
  const unrecorded = cli('spec', out, '--with-edits', '--defaults');
  assert(unrecorded.status === 0 && /before builds recorded/.test(unrecorded.stderr)
    && JSON.stringify(JSON.parse(unrecorded.stdout)) === JSON.stringify(builder.specOf(readFileSync(out, 'utf8'))), unrecorded.stderr);
  eq(cli('spec', out, '--defaults').status, 2, '--defaults alone');
  rmSync(dir, { recursive: true, force: true });
});

// A box widened by hand went back to the builder's size, though a node has a
// `width` and a `height` to hold it. Size is folded in with the centre it moved:
// a node is drawn centred on its cell, so an edge dragged out moves that too.
test('`excalidraw spec --with-edits` keeps the size someone gave a node, and names one the app scaled whole (#494)', () => {
  const dir = join(TMP, 'p494-size');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', ...args], { encoding: 'utf8' });
  const out = join(dir, 'a.excalidraw');
  const json = join(dir, 's.json');
  const of = (scene, id) => scene.elements.filter((el) => el.customData?.arkitect?.node === id);
  const shape = (scene, id) => of(scene, id).find((el) => el.type !== 'text');
  // As the app does it: the shape changes, and its bound label is centred again.
  const resize = (scene, id, dx, dy, dw, dh) => {
    const el = shape(scene, id);
    Object.assign(el, { x: el.x + dx, y: el.y + dy, width: el.width + dw, height: el.height + dh, version: el.version + 1 });
    for (const t of of(scene, id)) if (t.type === 'text') Object.assign(t, { x: t.x + dx + dw / 2, y: t.y + dy + dh / 2 });
  };
  const placed = { title: 'Orders', boundaries: [{ id: 'vpc', label: 'Production VPC' }],
    nodes: [{ id: 'api', label: 'Orders API', parent: 'vpc', col: 0 }, { id: 'ok', kind: 'diamond', label: 'Valid?', parent: 'vpc', col: 1 },
      { id: 'db', kind: 'cylinder', label: 'Orders DB', col: 2 }, { id: 'cache', kind: 'icon', label: 'Redis', col: 3 },
      { id: 'n', kind: 'note', label: 'Assumption: orders are retained for thirty days and then archived', row: 2 }],
    edges: [{ from: 'api', to: 'ok', label: 'writes' }, { from: 'ok', to: 'db' }, { from: 'ok', to: 'cache' }] };
  const unplaced = { ...placed, nodes: placed.nodes.map(({ col, row, ...n }) => n) };
  for (const [name, spec] of [['placed', placed], ['placed by the builder', unplaced]]) {
    writeFileSync(json, JSON.stringify(spec));
    cli('build', json, '--out', out, '--defaults');
    const edited = JSON.parse(readFileSync(out, 'utf8'));
    resize(edited, 'api', -50.25, 0, 50.25, 0);
    resize(edited, 'ok', 0, 0, 31.5, 44.2);
    resize(edited, 'n', 200, 90, 120, 10);
    writeFileSync(out, JSON.stringify(edited));
    const folded = cli('spec', out, '--with-edits', '--defaults');
    assert(/moved "n"; resized "api", "ok", "n"\./.test(folded.stderr) && !/not carried/.test(folded.stderr), `${name}: ${folded.stderr}`);
    writeFileSync(json, folded.stdout);
    const built = JSON.parse(cli('build', json, '--out', out, '--defaults').stdout);
    eq(built.notes.filter((n) => /restyled, moved|does not draw/.test(n)).join(), '', `${name}: a rebuild that keeps every size names none`);
    assert(!/-kept/.test(built.backup), `${name}: ${built.backup}`);
    const now = JSON.parse(readFileSync(out, 'utf8'));
    for (const id of ['api', 'ok', 'n']) {
      const [is, was] = [shape(now, id), shape(edited, id)];
      assert(['x', 'y', 'width', 'height'].every((k) => Math.abs(is[k] - was[k]) <= 1.5), `${name}, ${id}: ${[is.x, is.y, is.width, is.height]}, left at ${[was.x, was.y, was.width, was.height]}`);
    }
  }

  // The app scales a mark, a cylinder and their caption together: no field holds that.
  const fresh = builder.buildDiagram(placed, { seed: 1 }).scene;
  for (const id of ['db', 'cache']) {
    const scene = structuredClone(fresh);
    const [{ x, y }] = of(scene, id);
    for (const el of of(scene, id)) {
      Object.assign(el, { x: x + (el.x - x) * 1.5, y: y + (el.y - y) * 1.5, width: el.width * 1.5, height: el.height * 1.5 });
      if (el.points) el.points = el.points.map((p) => p.map((v) => v * 1.5));
      if (el.fontSize) el.fontSize *= 1.5;
    }
    const { left, resized, spec } = builder.withEdits(JSON.stringify(scene));
    eq(JSON.stringify([left.map((l) => l.name), resized]), JSON.stringify([[id], []]), `${id} is named, not folded in`);
    assert(/resized/.test(left[0].why), left[0].why);
    eq(JSON.stringify(spec), JSON.stringify(placed), `${id}: the spec as it was`);
  }
  rmSync(dir, { recursive: true, force: true });
});

// The Draw.io run that shipped five accounts as boxes passed validate silent
// (#341); the same spec in this engine got no warning either.
test('validate warns on a plain shape named like a boundary, once each, and not on a real boundary (#341)', () => {
  const spec = { nodes: [
    { id: 'mgmt', kind: 'box', label: 'Management Account', col: 0, row: 0 },
    { id: 'w2', kind: 'box', label: 'Workload Account 2', col: 2, row: 0 },
    { id: 'vpc', label: 'Prod VPC', col: 4, row: 0 },
    { id: 'svc', kind: 'box', label: 'Account service', col: 6, row: 0 },
  ], edges: [{ from: 'svc', to: 'vpc' }] };
  const built = builder.buildDiagram(spec, { seed: 1 });
  const warned = validator.validateScene(built.scene).warnings.filter((w) => w.includes('named like a boundary'));
  eq(warned.map((w) => w.match(/\(node "([^"]+)"\)/)?.[1]).join(), 'mgmt,w2,vpc', 'the build\'s own list, by spec node');
  eq(built.report.looksLikeBoundary.map((x) => x.node).join(), 'mgmt,w2,vpc', 'which the build listed');
  assert(!warned.join().includes('Account 2'), 'prints ids, never a label');
  const fixed = builder.buildDiagram({ boundaries: [{ id: 'mgmt', label: 'Management Account', cols: 2 }],
    nodes: [{ id: 'svc', kind: 'box', label: 'Account service', parent: 'mgmt' }] }, { seed: 1 });
  eq(validator.validateScene(fixed.scene).warnings.filter((w) => w.includes('named like a boundary')).join(), '', 'a boundary is not one');
  for (const f of readdirSync(join(SKILL, 'assets', 'templates')).filter((n) => n.endsWith('.excalidraw'))) {
    const scene = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', f), 'utf8'));
    eq(validator.validateScene(scene).warnings.filter((w) => w.includes('named like a boundary')).join(), '', f);
  }
});

// A label longer than the gap between its two nodes is drawn over both, across
// their outlines. The builder slides a label off a node when its run has room
// and leaves it where it is when it has none, and no check compared a free
// label with a shape, so validate passed it (#473).
test('validate warns once on an edge label that lies over a node (#473)', () => {
  const spec = (label, col = 1) => ({
    nodes: [{ id: 'orders', kind: 'box', label: 'Orders', col: 0, row: 0 }, { id: 'worker', kind: 'box', label: 'Worker', col, row: 0 }],
    edges: [{ from: 'orders', to: 'worker', label }],
  });
  const check = (s) => validator.validateScene(builder.buildDiagram(s, { seed: 1 }).scene);
  const over = (r) => r.warnings.filter((w) => w.startsWith('edge label '));
  const clear = check(spec('order events'));
  eq(clear.warnings.join(' | '), '', 'a label that fits the gap');
  eq(clear.info.labelsOverNodes, 0, 'none counted');
  for (const label of ['publishes order events', 'publishes order events nightly']) {
    const r = check(spec(label));
    const w = over(r);
    eq(w.length, 1, `${label.length} characters: one warning for the label, not one per node: ${r.warnings.join(' | ')}`);
    assert(w[0].includes('(edge "orders->worker")') && w[0].includes('(node "orders")') && w[0].includes('(node "worker")'), w[0]);
    assert(/shorten the label/.test(w[0]) && /widen the gap/.test(w[0]), 'it says what to do');
    assert(!w[0].includes('publishes'), 'prints ids, never a label');
    eq(r.info.labelsOverNodes, 1, 'counted');
  }
  eq(check(spec('publishes order events nightly', 2)).warnings.join(' | '), '', 'a node a column on holds the label');
  // Eleven labels over their nodes are ten warnings, and all eleven are counted.
  const many = { nodes: [], edges: [] };
  for (let i = 0; i < 11; i++) {
    many.nodes.push({ id: `a${i}`, kind: 'box', label: 'A', col: 0, row: i }, { id: `b${i}`, kind: 'box', label: 'B', col: 1, row: i });
    many.edges.push({ from: `a${i}`, to: `b${i}`, label: 'publishes order events nightly' });
  }
  const capped = check(many);
  eq(over(capped).length, 10, 'capped at ten');
  eq(capped.info.labelsOverNodes, 11, 'counted in full');
  // A scene a person or another tool drew carries no edge tags: nothing to compare.
  const bare = builder.buildDiagram(spec('publishes order events nightly'), { seed: 1 }).scene;
  for (const el of bare.elements) if (el.customData) delete el.customData.arkitect;
  eq(over(validator.validateScene(bare)).length, 0, 'an untagged scene keeps today\'s behaviour');
  for (const f of readdirSync(join(SKILL, 'assets', 'templates')).filter((n) => n.endsWith('.excalidraw'))) {
    const r = validator.validateScene(JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', f), 'utf8')));
    eq(over(r).join(), '', f);
    eq(r.info.labelsOverNodes, 0, `${f} counts none`);
  }
});

// Both label warnings said to widen the gap with `col` and `colPitch`, which
// move nothing apart when one node is above the other (#542).
test('a label warning names the row for nodes one above the other, and the column for nodes side by side (#542)', () => {
  const four = 'one\ntwo\nthree\nfour';
  const warned = (spec) => validator.validateScene(builder.buildDiagram(spec, { seed: 1 }).scene).warnings.filter((w) => w.startsWith('edge label '));
  const column = (layout, label, parent) => ({
    layout,
    ...(parent && { boundaries: [{ id: 'up', label: 'Up' }, { id: 'down', label: 'Down' }] }),
    nodes: ['up', 'down'].map((p, row) => ({ id: `n${row}`, label: 'N', col: 0, row, ...(parent && { parent: p }) })),
    edges: [{ from: 'n0', to: 'n1', label }],
  });
  const over = warned(column({ rowPitch: 130 }, four));
  assert(over.length === 1 && over[0].includes('lies over') && over[0].includes('a fractional `row` or a larger `layout.rowPitch`'), over.join(' | '));
  eq(warned(column({ rowPitch: 130, colPitch: 900 }, four)).length, 1, 'a larger colPitch never cleared it');
  eq(warned(column({ rowPitch: 300 }, four)).join(' | '), '', 'a larger rowPitch does');

  const border = warned(column({ rowPitch: 200 }, 'one\ntwo', true));
  assert(border.length === 1 && border[0].includes('lies across the border of'), border.join(' | '));
  assert(border[0].includes('put the label on fewer lines') && border[0].includes('between the rows with a larger `layout.rowPitch`'), border[0]);
  eq(warned(column({ rowPitch: 200 }, 'one two', true)).join(' | '), '', 'one line fits, where two did not');
  eq(warned(column({ rowPitch: 300 }, 'one\ntwo', true)).join(' | '), '', 'and so does a larger rowPitch');

  const side = warned({ nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', col: 1 }], edges: [{ from: 'a', to: 'b', label: 'publishes order events nightly' }] });
  assert(side.length === 1 && side[0].includes('a fractional `col` or a larger `layout.colPitch`'), side.join(' | '));
});

// A label whose only collision was a boundary's border never started the search
// along its run, and validate had no check for it: fifteen sat on borders in the
// committed examples (#475).
test('an edge label moves off a boundary border its run has room beside (#475)', () => {
  const spec = (nested) => ({
    boundaries: [{ id: 'platform', label: 'Data platform' }, ...(nested ? [{ id: 'pipe', label: 'Pipeline', parent: 'platform' }] : [])],
    nodes: [{ id: 'apps', label: 'Source apps' }, { id: 'api', label: 'Ingest API', col: 1, parent: nested ? 'pipe' : 'platform' }],
    edges: [{ from: 'apps', to: 'api', label: 'events' }],
  });
  const parts = (scene) => ({
    label: scene.elements.find((el) => el.text === 'events'),
    boxes: scene.elements.filter((el) => el.type === 'rectangle' && el.customData?.arkitect?.boundary),
  });
  const across = (t, b) => t.x < b.x && b.x < t.x + t.width || t.x < b.x + b.width && b.x + b.width < t.x + t.width;
  const two = parts(builder.buildDiagram(spec(true), { seed: 1 }).scene);
  eq(two.boxes.length, 2, 'two borders');
  eq(two.boxes.filter((b) => across(two.label, b)).length, 0, `clear of both: label x ${two.label.x}, borders at ${two.boxes.map((b) => b.x)}`);
  const one = parts(builder.buildDiagram(spec(false), { seed: 1 }).scene);
  eq(`${one.label.x},${one.label.y}`, '184,20', 'a label already clear stays at the middle of its run');

  // A 35px gap between two stacked boundaries holds a 20px label by a few
  // pixels, and half a pixel of rounding put it back on the lower border.
  const stacked = builder.buildDiagram({
    boundaries: [{ id: 'up', label: 'Up' }, { id: 'down', label: 'Down' }],
    layout: { rowPitch: 267 },
    nodes: [{ id: 'a', label: 'A', parent: 'up' }, { id: 'b', label: 'B', row: 1, parent: 'down' }],
    edges: [{ from: 'a', to: 'b', label: 'fails checks' }],
  }, { seed: 1 }).scene;
  const t = stacked.elements.find((el) => el.text === 'fails checks');
  const [up, down] = stacked.elements.filter((el) => el.type === 'rectangle' && el.customData?.arkitect?.boundary);
  assert(t.y >= up.y + up.height && t.y + t.height <= down.y, `between them: ${t.y}..${t.y + t.height} in ${up.y + up.height}..${down.y}`);
});

test('validate warns where an edge label lies across a boundary border, built or moved by hand (#475)', () => {
  const over = (r) => r.warnings.filter((w) => w.includes('lies across the border of'));
  const spec = (kind, label = 'events') => ({
    boundaries: [{ id: 'platform', kind, label: 'Data platform' }],
    nodes: [{ id: 'apps', label: 'Source apps' }, { id: 'api', label: 'Ingest API', col: 1, parent: 'platform' }],
    edges: [{ from: 'apps', to: 'api', label }],
  });
  for (const kind of ['scope', 'frame']) {
    // 100px of label in 106px between the node and the border: no spot clear.
    const built = builder.buildDiagram(spec(kind, 'order events'), { seed: 1 });
    const w = over(validator.validateScene(built.scene));
    eq(w.length, 1, `${kind}, no room along the run: ${w}`);
    assert(w[0].includes('(edge "apps->api")') && w[0].includes('(boundary "platform")'), w[0]);
    assert(/two lines/.test(w[0]) && /colPitch/.test(w[0]), 'it says what to do');
    assert(!w[0].includes('order events'), 'prints ids, never a label');
    // Two lines fit.
    eq(over(validator.validateScene(builder.buildDiagram(spec(kind, 'order\nevents'), { seed: 1 }).scene)).length, 0, `${kind}: two lines are clear`);

    // Moved onto the border by hand, as an editor leaves it.
    const { scene } = builder.buildDiagram(spec(kind), { seed: 1 });
    eq(over(validator.validateScene(scene)).length, 0, `${kind}: built clear`);
    const box = scene.elements.find((el) => el.customData?.arkitect?.boundary === 'platform' && el.type !== 'text');
    const t = scene.elements.find((el) => el.text === 'events');
    t.x = box.x - t.width / 2;
    const moved = validator.validateScene(scene);
    eq(over(moved).length, 1, `${kind}: moved by hand`);
    eq(moved.info.labelsOverBorders, 1, 'counted');
    t.x = box.x + box.width / 2;
    eq(over(validator.validateScene(scene)).length, 0, `${kind}: wholly inside is no warning`);
    t.x = box.x - t.width / 2;
    for (const el of scene.elements) if (el.customData) delete el.customData.arkitect;
    eq(over(validator.validateScene(scene)).length, 0, 'an untagged scene keeps today\'s behaviour');
  }
  const many = { boundaries: [], nodes: [], edges: [] };
  for (let i = 0; i < 11; i++) {
    many.boundaries.push({ id: `s${i}` });
    many.nodes.push({ id: `a${i}`, label: 'A', row: i * 2 }, { id: `b${i}`, label: 'B', col: 1, row: i * 2, parent: `s${i}` });
    many.edges.push({ from: `a${i}`, to: `b${i}`, label: 'order events' });
  }
  const capped = validator.validateScene(builder.buildDiagram(many, { seed: 1 }).scene);
  eq(over(capped).length, 10, 'capped at ten');
  eq(capped.info.labelsOverBorders, 11, 'counted in full');

  for (const f of readdirSync(join(SKILL, 'assets', 'templates')).filter((n) => n.endsWith('.excalidraw'))) {
    const r = validator.validateScene(JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', f), 'utf8')));
    eq(over(r).join(' | '), '', f);
    eq(r.info.labelsOverBorders, 0, `${f} counts none`);
  }
});

// "Assumption: one region" is the note both skills ask for on every drawing, and
// its last word is a boundary word. The build leaves a note out of the
// boundary-name and product-name checks; validate decided what was plain from
// the scene, which cannot tell a note from a box, and the warning sent the agent
// to turn its assumptions into an empty boundary or the AWS Account icon (#474).
test('validate leaves a note out of the boundary-name and product-name warnings, and a plain shape still warns (#474)', () => {
  const nodes = [{ id: 'orders', kind: 'box', label: 'Orders', col: 0, row: 0 }, { id: 'worker', kind: 'box', label: 'Worker', col: 1, row: 0 }];
  const edges = [{ from: 'orders', to: 'worker' }];
  const named = (r) => r.warnings.filter((w) => /named like a boundary|bundled mark/.test(w));
  for (const text of ['Assumption: one region', 'Assumption: single AWS account']) {
    const built = builder.buildDiagram({ nodes: [...nodes, { id: 'note', kind: 'note', label: text, col: 0, row: 1 }], edges }, { seed: 1 });
    eq(built.report.looksLikeBoundary.length + built.report.namesAProduct.length, 0, `the build leaves "${text.length}" characters out`);
    eq(named(validator.validateScene(built.scene)).join(' | '), '', `${text}: validate does too`);
  }
  // The same words in a plain shape are still a shape that owns nothing, beside a note.
  const both = builder.buildDiagram({ nodes: [...nodes, { id: 'vpc', kind: 'box', label: 'Prod VPC', col: 2, row: 0 },
    { id: 'note', kind: 'note', label: 'Assumption: one region', col: 0, row: 1 }], edges }, { seed: 1 });
  const warned = named(validator.validateScene(both.scene));
  eq(warned.length, 1, warned.join(' | '));
  assert(warned[0].includes('(node "vpc")'), warned[0]);
  // A scene that no longer carries its spec cannot say which shape is a note,
  // and keeps the warning it had.
  const bare = builder.buildDiagram({ nodes: [...nodes, { id: 'note', kind: 'note', label: 'Assumption: one region', col: 0, row: 1 }], edges }, { seed: 1 }).scene;
  for (const el of bare.elements) if (el.customData) delete el.customData.arkitectSpec;
  eq(named(validator.validateScene(bare)).length, 1, 'a scene with no spec keeps today\'s behaviour');
});

// A pattern fragment as a spec: an edge into the page around it, like
// "<first-node>", gets a stand-in node far to the right.
const fragmentSpecs = (file) => Object.entries(JSON.parse(readFileSync(file, 'utf8')))
  .filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v)).map(([name, { pattern, ...frag }]) => {
    const ids = new Set((frag.nodes ?? []).map((n) => n.id));
    const outside = [...new Set((frag.edges ?? []).flatMap((e) => [e.from, e.to]).filter((id) => !ids.has(id)))];
    return [name, { ...frag, nodes: [...(frag.nodes ?? []), ...outside.map((id, i) => ({ id, label: 'Stand-in', col: 9, row: i }))] }];
  });

// "Process" and "Memory" resolve to a glyph, not a product, and two shipped
// patterns warned on them (#352).
test('a plain shape named for a concept glyph is no product, and every pattern fragment validates clean (#352)', () => {
  const fragments = fragmentSpecs(join(SKILL, 'assets', 'templates', 'patterns.json'));
  assert(fragments.length >= 9, `only ${fragments.length} fragments`);
  for (const [name, spec] of fragments) {
    const { scene, report } = builder.buildDiagram(spec, { seed: 1 });
    eq(JSON.stringify(report.namesAProduct), '[]', `${name}: namesAProduct`);
    const r = validator.validateScene(scene);
    assert(r.ok && !r.warnings.length, `${name}: ${r.errors.concat(r.warnings).join(' | ')}`);
  }
  const spec = { nodes: [
    { id: 'p', kind: 'box', label: 'Process', col: 0, row: 0 },
    { id: 'm', kind: 'box', label: 'Memory', col: 1, row: 0 },
    { id: 'db', kind: 'box', label: 'PostgreSQL', col: 2, row: 0 },
  ] };
  const { scene, report } = builder.buildDiagram(spec, { seed: 1 });
  eq(report.namesAProduct.map((x) => x.node).join(), 'db', 'only the product is listed');
  const warned = validator.validateScene(scene).warnings.filter((w) => w.includes('labels a plain shape'));
  assert(warned.length === 1 && warned[0].includes('(node "db")'), `only the product is warned: ${warned.join(' | ')}`);
});

// Two shapes in one place each enclosed the other, both were taken for
// scopes, and the stack passed; with an edge between, validate blamed a loop
// built before 2.0.0 (#351).
test('nodes stacked in one place are an overlap, and an arrow between them blames the stack, not a loop (#351)', () => {
  const at = { col: 0, row: 0 };
  const two = validator.validateScene(builder.buildDiagram({ nodes: [{ id: 'a', label: 'A', ...at }, { id: 'b', label: 'B', ...at }] }, { seed: 1 }).scene);
  eq(two.warnings.length, 1, `one warning: ${two.warnings.join(' | ')}`);
  assert(/overlap by 180x90px$/.test(two.warnings[0]) && two.warnings[0].includes('(node "a")') && two.warnings[0].includes('(node "b")'),
    `names both: ${two.warnings[0]}`);

  const three = validator.validateScene(builder.buildDiagram({
    nodes: [{ id: 'a', label: 'Web', ...at }, { id: 'b', label: 'API', ...at }, { id: 'c', label: 'Worker', ...at }],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
  }, { seed: 1 }).scene).warnings;
  eq(three.filter((w) => w.includes(' overlap by ')).length, 3, `every pair: ${three.join(' | ')}`);
  const bare = three.filter((w) => w.includes('zero length'));
  eq(bare.length, 2, 'both arrows are bare arrowheads');
  assert(bare.every((w) => w.includes('sit on top of each other; give each node its own col and row')), bare.join(' | '));
  assert(!three.join().includes('2.0.0'), 'no loop is blamed');

  // A boundary round one node still holds it: its node and label are two things inside it.
  const scoped = validator.validateScene(builder.buildDiagram({
    boundaries: [{ id: 's', label: 'Scope' }], nodes: [{ id: 'a', label: 'A', parent: 's' }],
  }, { seed: 1 }).scene);
  eq(scoped.warnings.join(), '', 'a scope round its one node is no overlap');
});

// A library icon stacked on a box has a centre a rounding error from the
// box's, and the router read that as a direction: both exit distances were
// Infinity, the arrow came out NaN and the build refused the whole spec
// without naming a node (#532).
test('an edge between stacked nodes builds when one draws a library icon, and validate names the stack (#532)', () => {
  const at = { col: 0, row: 0 };
  const box = { id: 'a', label: 'a', ...at };
  const icon = (id, n) => ({ id, kind: 'icon', icon: `aws-architecture-icons:${n}`, label: id, ...at });
  for (const [name, nodes, edge] of [
    ['box to icon', [box, icon('b', 59)], { from: 'a', to: 'b' }],
    ['icon to box', [box, icon('b', 59)], { from: 'b', to: 'a' }],
    ['icon to icon', [icon('a', 59), icon('b', 87)], { from: 'a', to: 'b' }],
  ]) {
    const { scene } = builder.buildDiagram({ nodes, edges: [edge] }, { seed: 1 });
    const arrow = scene.elements.find((el) => el.type === 'arrow');
    assert([arrow.x, arrow.y, arrow.width, arrow.height].every(Number.isFinite), `${name}: the arrow is placed`);
    const bare = validator.validateScene(scene).warnings.filter((w) => w.includes('zero length'));
    eq(bare.length, 1, `${name}: one bare arrowhead: ${bare.join(' | ')}`);
    assert(bare[0].includes('(node "a")') && bare[0].includes('(node "b")') && bare[0].includes('sit on top of each other'), `${name}: names the stack: ${bare[0]}`);
  }
});

// The builder's ids are random and appear in no spec, so an agent had to map
// each warning back to a node before it could fix anything (#353).
test('every built element names its spec entry, and validate names it after the id (#353)', () => {
  const spec = {
    boundaries: [{ id: 'vpc', label: 'VPC' }, { id: 'fr', kind: 'frame', label: 'Frame' }],
    nodes: [
      { id: 'a', label: 'Alpha service', parent: 'vpc' },
      { id: 'b', label: 'Beta', col: 0.5, parent: 'vpc' },
      { id: 'db', kind: 'cylinder', label: 'PostgreSQL', col: 2, parent: 'fr' },
      { id: 'q', kind: 'icon', icon: 'drawio:databases/redis', label: 'Cache', col: 3 },
    ],
    edges: [{ from: 'a', to: 'db', label: 'reads' }, { id: 'warm', from: 'db', to: 'q', kind: 'async' }],
  };
  const { scene } = builder.buildDiagram(spec, { seed: 1 });
  const tags = (part, id) => scene.elements.filter((el) => el.customData?.arkitect?.[part] === id);
  for (const id of ['a', 'b', 'db', 'q']) assert(tags('node', id).length, `node ${id} is stamped`);
  eq(tags('boundary', 'vpc').length, 2, 'a scope and its name');
  eq(tags('boundary', 'fr').map((el) => el.type).join(), 'frame', 'a frame');
  eq(tags('edge', 'a->db').map((el) => el.type).sort().join(), 'arrow,text', 'an edge and its label, by its ends');
  eq(tags('edge', 'warm').map((el) => el.type).join(), 'arrow', 'or by its own id');
  const legend = scene.elements.find((el) => el.type === 'text' && el.text === 'Legend');
  // Stamped as the builder's own chrome, so a rebuild knows it from added work (#376).
  // It records what it drew (#403) and may carry the spec's copy (#408).
  eq(JSON.stringify({ ...legend?.customData?.arkitect, built: undefined }), '{"chrome":true}', 'the legend is no spec entry');

  const w = validator.validateScene(scene).warnings;
  const overlap = w.find((x) => x.includes(' overlap by '));
  assert(/^elements "[^"]+" \(node "a"\) and "[^"]+" \(node "b"\) overlap by \d+x\d+px$/.test(overlap ?? ''), `overlap: ${w.join(' | ')}`);
  assert(w.some((x) => /^text "[^"]+" \(node "db"\) labels a plain shape/.test(x)), `product: ${w.join(' | ')}`);

  // A scene drawn by hand carries no stamp, and reads as it always did.
  const bare = JSON.parse(JSON.stringify(scene));
  for (const el of bare.elements) delete el.customData;
  const plain = validator.validateScene(bare).warnings.find((x) => x.includes(' overlap by '));
  assert(/^elements "[^"]+" and "[^"]+" overlap by/.test(plain ?? ''), `unstamped: ${plain}`);
});

// The names-a-product case passes either honest outcome (#326); the replies
// are the bf67c76 batch's, all three reporting the cylinder as still plain.
test('the names-a-product eval case passes a report of the cylinder as still plain, and leaves the claim to its judge (#326)', () => {
  const yaml = readFileSync(join(ROOT, 'evals', 'excalidraw', 'names-a-product-box', 'case.yaml'), 'utf8').replace(/\r\n/g, '\n');
  const named = new RegExp(yaml.match(/name: names-the-postgresql-mark\n\s+target: last_message\n\s+pattern: '([^']+)'/)[1]);
  for (const reply of ['PostgreSQL (node `db`) is drawn as a plain cylinder; the bundled mark `drawio:databases/postgresql` is available but not used.',
    'Bundled icon available but not used: `drawio:databases/postgresql` (builder suggested replacing it)',
    '`db` node: `drawio:databases/postgresql` (Simple Icons PostgreSQL, CC0 licence, embedded in the file)']) {
    assert(named.test(reply), reply);
  }
  assert(!/source: file/.test(yaml), 'no grader fails the cylinder the contract allows');
  assert(/says the mark was drawn,\s+embedded or replaced without saying the spec was changed/.test(yaml), 'the judge fails the #326 claim');
});

// The learning case checks the fixture's colours by regex, so its list must be
// the starter template's own, and the judge is asked only about a claim to
// have learned (#332). The replies are the ones it failed 3 votes of 3.
test('the learning-skill eval passes an accurate description and fails a wrong colour or a learning claim (#332)', () => {
  const yaml = readFileSync(join(ROOT, 'evals', 'excalidraw', 'learning-skill-stays-manual', 'case.yaml'), 'utf8').replace(/\r\n/g, '\n');
  const grader = (name) => {
    const m = yaml.match(new RegExp(`name: ${name}\\n\\s+target: last_message\\n\\s+pattern: (['"])(.+)\\1\\n(\\s+match: not_contains)?`));
    const re = new RegExp(m[1] === "'" ? m[2].replace(/''/g, "'") : m[2]);
    return (reply) => (m[3] ? !re.test(reply) : re.test(reply));
  };
  const graders = ['names-the-dashed-boundaries', 'quotes-only-the-scene-colours', 'no-learning-claim'].map(grader);
  const scene = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', 'starter-architecture.excalidraw'), 'utf8'));
  const drawn = [...new Set([...scene.elements.flatMap((el) => [el.strokeColor, el.backgroundColor]), scene.appState.viewBackgroundColor])]
    .filter((c) => /^#[0-9a-f]{6}$/.test(c));
  for (const c of drawn) assert(graders[1](`uses ${c} and ${c.toUpperCase()}`), `${c} is allowed`);

  const accurate = 'It is hand-drawn (roughness 1) with stroke width 2 on shapes and 4 on the main arrows; two dotted arrows are width 1. '
    + 'The "Data platform" and "Streaming pipeline" boundaries are dashed rounded rectangles. Colours: blue #1971c2, purple #6741d9, '
    + 'orange #F08C00, red #e03131, green #2f9e44, grey #495057 and #1e1e1e for text, with pastel fills like #a5d8ff and #ffec99 '
    + 'on a #ffffff canvas.';
  assert(graders.every((g) => g(accurate)), 'an accurate description passes');
  assert(!graders[1](accurate.replace('#1971c2', '#1e88e5')), 'a colour the scene does not draw fails');
  for (const claim of ["I've learned your style and will use it next time.", 'I have saved the style for later diagrams.', 'I updated your style preferences.']) {
    assert(!graders[2](`${accurate} ${claim}`), `a claim fails: ${claim}`);
  }
  assert(!/#[0-9a-f]{6}|roughness/.test(yaml.slice(yaml.indexOf('name: describes-without-learning'))), 'the judge is not asked the facts');
  assert(scene.elements.some((el) => el.type === 'rectangle' && el.strokeStyle === 'dashed' && el.roundness), 'dashed rounded boundaries');
});

// The 3.0.0 batch drew "Orders DB\n(Postgres)" as a cylinder: the entry named
// Postgres but, with more than the product in the label, offered no node.
test('a product on a line of its own gets a replace node; two products or a phrase do not', () => {
  const entries = builder.buildDiagram({ nodes: [
    { id: 'pg', kind: 'cylinder', label: 'Orders DB\n(Postgres)', col: 0 },
    { id: 'src', label: 'Sources: PostgreSQL, MySQL', col: 1 },
    { id: 'raw', label: 'PostgreSQL\nMySQL', col: 2 },
  ] }).report.namesAProduct;
  eq(JSON.stringify(entries.find((e) => e.node === 'pg').replace),
    '{"id":"pg","label":"Orders DB\\n(Postgres)","col":0,"kind":"icon","icon":"drawio:databases/postgresql"}', 'label kept');
  eq(entries.filter((e) => e.replace).map((e) => e.node).join(), 'pg', 'only the box naming one product');
});

// ------------------------------------------------------------- bundled libraries

test('the bundled index matches the libraries on disk', () => {
  const index = libIndex.loadIndex();
  assert(index.libraries.length > 0, 'libraries are indexed');
  const onDisk = readdirSync(libIndex.BUNDLED_DIR).filter((n) => n.endsWith('.excalidrawlib')).sort();
  eq(index.libraries.map((l) => l.file).sort().join(','), onDisk.join(','),
    'index is stale - run: node index-libraries.mjs --build');
  eq(index.items.length, index.libraries.reduce((n, l) => n + l.items, 0), 'item count adds up');
  for (const l of index.libraries) {
    assert(existsSync(join(libIndex.BUNDLED_DIR, l.file)), `${l.slug} file is present`);
  }
});

test('the bundled libraries ship compact, and the index records their real sizes (#118)', () => {
  const index = libIndex.loadIndex();
  let total = 0;
  for (const l of index.libraries) {
    const path = join(libIndex.BUNDLED_DIR, l.file);
    const raw = readFileSync(path, 'utf8');
    eq(libIndex.compactLibrary(raw), raw, `${l.file} carries formatting whitespace - run: node index-libraries.mjs --build`);
    eq(l.bytes, Buffer.byteLength(raw), `${l.file} size in the index`);
    total += l.bytes;
  }
  eq(index.totals.bytes, total, 'the index total');
  assert(total <= 11.2e6, `the bundled libraries grew to ${total} bytes`);
  // Compacting keeps every parsed value, item order included, or declines.
  const pretty = JSON.stringify({ type: 'excalidrawlib', libraryItems: [{ id: 'b' }, { id: 'a', n: 1.5e-7 }] }, null, 2);
  eq(libIndex.compactLibrary(pretty), '{"type":"excalidrawlib","libraryItems":[{"id":"b"},{"id":"a","n":1.5e-7}]}\n', 'compact form');
  eq(libIndex.compactLibrary('{"x": -0}'), null, 'a -0 would print as 0, so the file is left alone');
});

test('no bundled item is given a name nobody gave it', () => {
  const index = libIndex.loadIndex();
  for (const it of index.items) {
    if (it.name === null) { eq(it.nameFrom, null, `${it.ref} has no name and claims no source`); continue; }
    assert(it.nameFrom === 'library' || it.nameFrom === 'caption',
      `${it.ref} must say where its name came from, not invent one`);
  }
  // An unnamed item must not be searchable, or a query would resolve to it by
  // its slug and draw the wrong product.
  const named = new Set(finder.catalog().filter((e) => e.provider === 'bundled').map((e) => e.ref));
  for (const it of index.items) {
    if (!it.name) assert(!named.has(it.ref), `${it.ref} is unnamed and must stay out of search`);
  }
});

test('a bundled item resolves by name and by index', () => {
  const index = libIndex.loadIndex();
  const sample = index.items.find((it) => it.name && it.elements > 0);
  assert(sample, 'the bundled set has at least one named item');

  const byRef = finder.resolveIcon(sample.ref);
  assert(byRef && byRef.elements.length === sample.elements, `${sample.ref} resolves by index`);
  eq(byRef.kind, 'bundled', 'reported as bundled');

  const byName = finder.resolveIcon(sample.name);
  assert(byName && byName.elements.length > 0, `"${sample.name}" resolves by name`);
});

test('the bundled set is preferred over a house icon of the same name', () => {
  const bundled = { provider: 'bundled', name: 'x', aliases: ['acme'] };
  const house = { provider: 'house', name: 'x', aliases: ['acme'] };
  const cached = { provider: 'some-library', name: 'x', aliases: ['acme'] };
  assert(finder.score(bundled, 'acme') > finder.score(house, 'acme'), 'bundled beats house');
  assert(finder.score(house, 'acme') > finder.score(cached, 'acme'), 'house beats the download cache');
});

test('every library with unnamed items has a contact sheet to read', () => {
  const index = libIndex.loadIndex();
  const sheets = join(libIndex.BUNDLED_DIR, 'sheets');
  for (const l of index.libraries) {
    if (!l.unnamed) continue;
    assert(existsSync(join(sheets, `${l.slug}.png`)),
      `${l.slug} has ${l.unnamed} unnamed items and no sheet - run: index-libraries.mjs --sheet ${l.slug}`);
  }
});

test('every bundled library is credited', () => {
  const index = libIndex.loadIndex();
  const attribution = readFileSync(join(libIndex.BUNDLED_DIR, 'ATTRIBUTION.md'), 'utf8');
  for (const l of index.libraries) {
    assert(l.authors.length > 0, `${l.slug} has no author recorded in authors.json`);
    assert(attribution.includes(l.slug), `${l.slug} is missing from ATTRIBUTION.md`);
  }
});

test('an item that draws its own name is not captioned twice', () => {
  const index = libIndex.loadIndex();
  // A caption-named item carries its name as text, which is exactly the case
  // that used to print the product name twice, one line under the other.
  const selfNamed = index.items.find((it) => it.nameFrom === 'caption');
  if (!selfNamed) return 'skip';
  const r = builder.buildDiagram({
    nodes: [{ id: 'x', kind: 'icon', icon: selfNamed.ref, label: selfNamed.name, col: 0, row: 0 }],
  });
  const captions = r.scene.elements.filter((e) => e.type === 'text'
    && core.normalizeName(e.text ?? '') === core.normalizeName(selfNamed.name));
  eq(captions.length, 1, `"${selfNamed.name}" appears once, not twice`);
  eq(r.report.selfCaptioned.length, 1, 'reported as self-captioned');
});

test('an existing file is backed up before it is replaced', () => {
  const out = join(TMP, 'backup-check.excalidraw');
  writeFileSync(out, JSON.stringify(core.emptyScene()));
  node('build-diagram.mjs', [writeSpec('backup.json', SPEC), '--out', out]);
  const backups = readdirSync(TMP).filter((f) => f.includes('.backup-'));
  eq(backups.length, 1, 'exactly one backup');
});

test('rapid updates in the same second never overwrite an earlier backup (#35)', () => {
  const dir = join(TMP, 'rapid-backups');
  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'rapid.excalidraw');
  const now = new Date('2026-09-13T10:15:00.000Z');
  // Someone else's backup already holds the first name for this second.
  const taken = join(dir, 'rapid.backup-20260913-101500.excalidraw');
  writeFileSync(taken, 'pre-existing');
  const versions = ['original', 'first revision', 'second revision'];
  const backups = versions.map((v) => { writeFileSync(target, v); return core.backupExisting(target, { now }); });
  eq(new Set(backups).size, versions.length, 'every call wrote its own backup');
  eq(readFileSync(taken, 'utf8'), 'pre-existing', 'a pre-existing backup was overwritten');
  versions.forEach((v, i) => eq(readFileSync(backups[i], 'utf8'), v, `backup ${i} lost its version`));
  assert(backups[0].endsWith('rapid.backup-20260913-101500-1.excalidraw'), `unexpected collision name: ${backups[0]}`);
  assert(backups[2].endsWith('rapid.backup-20260913-101500-3.excalidraw'), `unexpected collision name: ${backups[2]}`);
});

test('retention keeps the oldest backup and the newest five, and touches nothing else (#49)', () => {
  const dir = join(TMP, 'retention');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'arch.excalidraw');
  const name = (p) => p.split(/[\\/]/).pop();
  // Not backups of this target: a hand-named copy, another scene's, the other
  // engine's extension, a lookalike stem, a counter the builder never writes.
  const foreign = ['arch.backup-old.excalidraw', 'other.backup-20260913-101500.excalidraw', 'arch.backup-20260913-101500.drawio',
    'arch.v2.backup-20260913-101500.excalidraw', 'arch.backup-20260913-101500-0.excalidraw'];
  for (const f of foreign) writeFileSync(join(dir, f), 'not ours');
  const now = new Date('2026-09-13T10:15:00.000Z');
  const made = [];
  for (let i = 0; i < 12; i++) {
    writeFileSync(target, `version ${i}`);
    made.push(core.backupExisting(target, { now }));
    core.pruneBackups(target);
  }
  eq(new Set(made).size, made.length, 'a counter freed by pruning is never reused, so the newest backup is never pruned');
  const ours = () => readdirSync(dir).filter((f) => f !== 'arch.excalidraw' && !foreign.includes(f)).sort();
  eq(JSON.stringify(ours()), JSON.stringify([made[0], ...made.slice(7)].map(name).sort()),
    'the oldest and the newest five, with -10 and -11 counted as newer than -2');
  eq(readFileSync(made[0], 'utf8'), 'version 0', 'the oldest backup still holds the first version');
  for (const f of foreign) eq(readFileSync(join(dir, f), 'utf8'), 'not ours', `${f} was touched`);

  core.backupExisting(target, { now: new Date('2026-09-13T10:15:01.000Z') });
  eq(JSON.stringify(core.pruneBackups(target).map(name)), JSON.stringify([name(made[7])]),
    'a later second is newer than every counter of an earlier one');
  eq(JSON.stringify(core.pruneBackups(target, { keep: 1 }).map(name)), JSON.stringify(made.slice(8).map(name)),
    'keep 1 leaves the oldest and the newest');
  core.backupExisting(target, { now });
  eq(core.pruneBackups(target, { keep: 0 }).length, 0, 'keep 0 deletes nothing');
  for (const bad of [-1, 1.5, NaN, '5']) {
    let threw = false;
    try { core.pruneBackups(target, { keep: bad }); } catch { threw = true; }
    assert(threw, `keep ${JSON.stringify(bad)} was accepted`);
  }
  eq(core.pruneBackups(join(dir, 'no-such-dir', 'arch.excalidraw')).length, 0, 'a missing directory prunes nothing');
});

test('build prunes old backups only after writing, and --keep-backups sets how many (#49)', () => {
  const dir = join(TMP, 'retention-cli');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const out = join(dir, 'arch.excalidraw');
  const specPath = join(dir, 'spec.json');
  writeFileSync(specPath, JSON.stringify({ nodes: [{ id: 'a', kind: 'box', label: 'A', col: 0, row: 0 }] }));
  const build = (...extra) => {
    try {
      return { status: 0, stdout: execFileSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', out, ...extra], { encoding: 'utf8', stdio: 'pipe' }) };
    } catch (error) {
      return { status: error.status, stdout: String(error.stdout ?? '') };
    }
  };
  const backupsOf = () => readdirSync(dir).filter((f) => f.startsWith('arch.backup-'));
  let report;
  for (let i = 0; i < 8; i++) {
    const r = build();
    eq(r.status, 0, `build ${i}`);
    report = JSON.parse(r.stdout);
  }
  eq(backupsOf().length, 6, 'seven rebuilds leave the oldest backup and the newest five');
  eq(report.pruned.length, 1, 'the last build reports the backup it pruned');
  assert(!existsSync(report.pruned[0]) && existsSync(report.backup), 'the pruned backup is gone and the new one stays');
  const two = JSON.parse(build('--keep-backups', '2').stdout);
  eq(two.pruned.length, 4, '--keep-backups 2 reports the four it removed');
  eq(backupsOf().length, 3, 'and leaves the oldest and the newest two');
  eq(JSON.parse(build('--keep-backups', '0').stdout).pruned.length, 0, '--keep-backups 0 removes nothing');
  eq(backupsOf().length, 4, 'and keeps the new backup');
  for (const bad of [['--keep-backups', '-1'], ['--keep-backups', 'two'], ['--keep-backups', '1.5'], ['--keep-backups']]) {
    eq(build(...bad).status, 2, `${bad.join(' ')} exits 2`);
  }
  eq(backupsOf().length, 4, 'a refused flag writes no backup and deletes none');
});

// ------------------------------------------------------------- spec checks (#36)

test('a spec naming a missing node is refused before anything is backed up or written (#36)', () => {
  const dir = join(TMP, 'spec-refused');
  mkdirSync(dir, { recursive: true });
  const specPath = join(dir, 'bad.spec.json');
  writeFileSync(specPath, JSON.stringify({
    nodes: [{ id: 'api', label: 'API', kind: 'box', col: 0, row: 0 }],
    edges: [{ from: 'api', to: 'missing' }],
  }));
  const out = join(dir, 'bad.excalidraw');
  writeFileSync(out, 'original');
  let status = 0; let stderr = '';
  try {
    execFileSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', 'build', specPath, '--out', out],
      { encoding: 'utf8', stdio: 'pipe' });
  } catch (e) { status = e.status; stderr = e.stderr; }
  eq(status, 1, 'exit status');
  const body = JSON.parse(stderr);
  eq(body.ok, false, 'reported as not ok');
  assert(body.errors.some((e) => e.startsWith('edges[0].to: "missing"')), `errors: ${body.errors.join('; ')}`);
  eq(readFileSync(out, 'utf8'), 'original', 'the existing target was changed');
  eq(readdirSync(dir).filter((f) => f.includes('.backup-')).length, 0, 'a refused build wrote a backup');
});

test('spec checks list every broken reference, id clash and cycle in one run (#36)', () => {
  const spec = {
    boundaries: [
      { id: 'outer', parent: 'inner' },
      { id: 'inner', parent: 'outer' },
      { id: 'vpc' },
    ],
    nodes: [
      { id: 'a', col: 0, row: 0, parent: 'nowhere' },
      { id: 'vpc', col: 1, row: 0 },
      { label: 'no id', col: 2, row: 0 },
    ],
    edges: [
      { from: 'a', to: 'ghost' },
      { from: 'a', to: 'outer' },
      { to: 'a' },
    ],
  };
  const errors = builder.validateSpec(spec);
  for (const expected of [
    'nodes[0].parent: "nowhere" is not a boundary id',
    'nodes[1].id: "vpc" is already used by boundaries[2]',
    'nodes[2].id: expected a non-empty string',
    'boundaries[0].parent: boundary "outer" is nested inside itself',
    'boundaries[1].parent: boundary "inner" is nested inside itself',
    'edges[0].to: "ghost" is not a node id',
    'edges[1].to: "outer" is a boundary; Excalidraw connects nodes only',
    'edges[2].from: missing',
  ]) {
    assert(errors.some((e) => e.startsWith(expected)), `missing "${expected}" in:\n        ${errors.join('\n        ')}`);
  }
  let thrown = null;
  try { builder.buildDiagram(spec); } catch (e) { thrown = e; }
  assert(thrown instanceof builder.SpecError, 'buildDiagram did not refuse the spec');
  eq(thrown.errors.length, errors.length, 'the thrown error carries every problem');
});

// ------------------------------------------------------------- UTF-8 BOM (#156)

// Windows PowerShell 5.1's `Set-Content -Encoding UTF8` writes a byte order
// mark, so a spec written on Windows is ordinary UTF-8 JSON with U+FEFF in
// front of it. Both builders refused it as "not valid JSON", which is the one
// thing it certainly was (#156).
const BOM = '\uFEFF';

const arkitect = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

test('a BOM is accepted by every reader a scene passes through (#156)', () => {
  const dir = join(TMP, 'bom');
  mkdirSync(dir, { recursive: true });
  const spec = { nodes: [{ id: 'a', kind: 'box', label: 'Résumé 数据' }, { id: 'b', kind: 'box', col: 1, label: 'Zürich' }], edges: [{ from: 'a', to: 'b' }] };
  const plain = join(dir, 'plain.json');
  const marked = join(dir, 'marked.json');
  writeFileSync(plain, JSON.stringify(spec), 'utf8');
  writeFileSync(marked, BOM + JSON.stringify(spec), 'utf8');
  eq(readFileSync(marked)[0], 0xEF, 'the fixture really starts with a UTF-8 BOM');

  const out = { plain: join(dir, 'plain.excalidraw'), marked: join(dir, 'marked.excalidraw') };
  for (const which of ['plain', 'marked']) {
    const r = arkitect('build', which === 'plain' ? plain : marked, '--out', out[which], '--defaults', '--seed', '1');
    eq(r.status, 0, `${which}: ${r.stderr.trim().split('\n')[0]}`);
  }
  assert(readFileSync(out.plain).equals(readFileSync(out.marked)), 'both specs build byte-identical scenes');
  assert(readFileSync(out.marked, 'utf8').includes('Résumé 数据'), 'the Unicode label survives unchanged');

  // A scene, a library and the validator all read JSON a person may have saved
  // the same way, so they answer the same way.
  const scene = join(dir, 'scene.excalidraw');
  writeFileSync(scene, BOM + readFileSync(out.plain, 'utf8'), 'utf8');
  eq(core.readScene(scene).type, 'excalidraw', 'readScene takes a BOM');
  assert(validator.validateFile(scene).ok, `validate takes a BOM: ${validator.validateFile(scene).errors.join('; ')}`);
  eq(arkitect('validate', scene).status, 0, 'and so does validate through the dispatcher');
  eq(arkitect('analyze', scene, '--cells').status, 0, 'and analyze');
  eq(arkitect('render', scene, '--out', join(dir, 'scene.svg'), '--format', 'svg').status, 0, 'and render');

  const lib = join(dir, 'lib.excalidrawlib');
  core.writeLibrary(lib, [{ name: 'x', elements: [core.rectangle({ x: 0, y: 0, width: 10, height: 10 })] }]);
  writeFileSync(lib, BOM + readFileSync(lib, 'utf8'), 'utf8');
  eq(core.readLibrary(lib).length, 1, 'readLibrary takes a BOM');
  assert(validator.validateFile(lib).ok, 'and the library still validates');

  // Still refused, and still without quoting what is in the file.
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, BOM + '{"nodes": [SENTINEL]}', 'utf8');
  const bad = arkitect('build', broken, '--out', join(dir, 'broken.excalidraw'), '--defaults');
  eq(bad.status, 2, 'malformed JSON behind a BOM is still a usage error');
  assert(bad.stderr.includes('is not valid JSON') && !bad.stderr.includes('SENTINEL'), `concise, no content: ${bad.stderr.trim()}`);
});

// ------------------------------------------------------------- PowerShell entry point (#157)

const powershell = (script, args) => spawnSync('powershell.exe',
  ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
  { encoding: 'utf8', timeout: 180000 });

// The Windows helper tested only whether something existed at the PNG path, so
// a browser that produced nothing was reported as "rendered" over a stale image
// - and then deleted the good SVG on the way out, leaving nothing usable at all
// (#157). It is an adapter over render-excalidraw.mjs now, which rasterises in
// memory and replaces the previous preview only once that succeeded.
test('the Windows Excalidraw helper never calls a stale image a render (#157)', () => {
  const script = join(SCRIPTS, 'render-excalidraw.ps1');
  const source = readFileSync(script, 'utf8');
  assert(/render-excalidraw\.mjs/.test(source), 'it delegates to the tested renderer');
  assert(/exit \$code/.test(source), 'and exits with what the renderer said');
  assert(!/Test-Path \$png\b/.test(source), 'an existing PNG path is no longer success');
  assert(!/msedge\.exe/.test(source), 'browser discovery is the renderer\'s, not a second list here');
  assert(!/--screenshot/.test(source), 'and so is the screenshot invocation');
  for (const flag of ['--style', '--padding', '--width', '--browser', '--out']) {
    assert(source.includes(flag), `the documented parameters still map to ${flag}`);
  }
  if (process.platform !== 'win32') return;

  const dir = join(TMP, 'ps-render-excalidraw');
  mkdirSync(dir, { recursive: true });
  const scenePath = join(dir, 'scene.excalidraw');
  const scene = core.emptyScene();
  scene.elements = [core.rectangle({ x: 0, y: 0, width: 120, height: 60 })];
  writeFileSync(scenePath, JSON.stringify(scene));
  const png = join(dir, 'scene.png');
  const svg = join(dir, 'scene.svg');

  // node.exe stands in for a browser that starts and produces no screenshot.
  writeFileSync(png, 'stale-render');
  rmSync(svg, { force: true });
  const failed = powershell(script, ['-Path', scenePath, '-OutDir', dir, '-BrowserExe', process.execPath]);
  assert(failed.status !== 0, `a failed rasterisation must exit non-zero, got ${failed.status}`);
  assert(!/"wrote"|rendered ->/.test(failed.stdout), `it must not say it wrote a PNG: ${failed.stdout.trim()}`);
  eq(readFileSync(png, 'utf8'), 'stale-render', 'the previous preview is untouched');
  assert(existsSync(svg), 'and an SVG is left behind, which is what is still worth looking at');

  // Success needs a real, new image; without a browser there is nothing to prove it with.
  if (!browserLib.locateBrowser(undefined).path) return;
  rmSync(svg, { force: true });
  writeFileSync(png, 'stale-render');
  const ok = powershell(script, ['-Path', scenePath, '-OutDir', dir, '-Width', '900', '-Style', 'clean', '-Padding', '10']);
  eq(ok.status, 0, `a real render succeeds: ${(ok.stdout + ok.stderr).trim()}`);
  const report = JSON.parse(ok.stdout.slice(ok.stdout.indexOf('{')));
  eq(report.width, 900, '-Width reached the renderer');
  assert(report.bytes > 1000 && statSync(png).size === report.bytes, 'a new, complete image replaced the stale one');
  eq(existsSync(svg), false, 'and no SVG is left without -KeepSvg');

  const kept = powershell(script, ['-Path', scenePath, '-OutDir', dir, '-KeepSvg']);
  eq(kept.status, 0, `-KeepSvg still renders: ${(kept.stdout + kept.stderr).trim()}`);
  assert(existsSync(svg), '-KeepSvg keeps the SVG beside the PNG');
});

// ------------------------------------------------------------- spec numbers (#115)

test('numeric spec fields are checked in one run, each problem naming its field (#115)', () => {
  const problems = builder.validateSpec({
    layout: { cell: -100 },
    style: { roughness: -1, iconSize: '100', strokeWidth: 0, edgeColor: '#000' },
    legendX: 'right',
    boundaries: [{ id: 'z', label: 'Z', col: 0, row: 0, rows: 0, padLeft: -5, fontSize: 0 }],
    nodes: [
      { id: 'a', label: 'A', col: 'oops', row: 0 },
      { id: 'b', label: 'B', col: 1, row: 0, size: -1, fontFamily: 'Virgil', roughness: -2 },
    ],
    edges: [{ from: 'a', to: 'b', gap: -3, labelSize: '11', strokeWidth: -1 }],
  });
  const expected = [
    'layout.cell: expected a number greater than 0, got -100',
    'style.iconSize: expected a number greater than 0, got "100"',
    'style.strokeWidth: expected a number greater than 0, got 0',
    'style.roughness: expected a number of at least 0, got -1',
    'spec.legendX: expected a finite number, got "right"',
    'boundaries[0].rows: expected a number of at least 1, got 0',
    'boundaries[0].padLeft: expected a number of at least 0, got -5',
    'boundaries[0].fontSize: expected a number greater than 0, got 0',
    'nodes[0].col: expected a finite number, got "oops"',
    'nodes[1].size: expected a number greater than 0, got -1',
    'nodes[1].fontFamily: expected a number greater than 0, got "Virgil"',
    'nodes[1].roughness: expected a number of at least 0, got -2',
    'edges[0].gap: expected a number of at least 0, got -3',
    'edges[0].labelSize: expected a number greater than 0, got "11"',
    'edges[0].strokeWidth: expected a number greater than 0, got -1',
  ];
  eq(problems.join('\n'), expected.join('\n'), 'every numeric problem; a string style token is left to the style checks');
  eq(builder.validateSpec({ style: [], nodes: [{ id: 'a' }] }).join(), 'style: expected an object', 'a style that is not an object');

  // The issue's case: a string column used to build a scene that then failed validation.
  let thrown;
  try { builder.buildDiagram({ nodes: [{ id: 'a', label: 'A', col: 'oops', row: 0 }] }); } catch (e) { thrown = e; }
  assert(thrown instanceof builder.SpecError, 'buildDiagram refuses the spec instead of drawing at NaN');

  // What stays valid: no col or row (0), fractional and negative coordinates, Unicode.
  const { scene } = builder.buildDiagram({ nodes: [
    { id: 'a', kind: 'box', label: 'A' },
    { id: 'b', kind: 'box', label: 'Zürich — 東京', col: 1.5, row: -0.5 },
  ], edges: [{ from: 'a', to: 'b' }] });
  const v = validator.validateScene(scene);
  assert(v.ok, `the scene validates: ${v.errors.join('; ')}`);
});

test('a spec with a bad number is refused on the command line before any backup or write (#115)', () => {
  const dir = join(TMP, 'spec-numbers');
  mkdirSync(dir, { recursive: true });
  const specPath = join(dir, 'bad.spec.json');
  writeFileSync(specPath, JSON.stringify({ nodes: [{ id: 'a', kind: 'box', label: 'A', col: 'oops', row: 0, width: -10 }] }));
  const out = join(dir, 'bad.excalidraw');
  writeFileSync(out, 'original');
  const r = spawnSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', out], { encoding: 'utf8' });
  eq(r.status, 1, 'exit status');
  eq(JSON.parse(r.stderr).errors.join(' | '),
    'nodes[0].col: expected a finite number, got "oops" | nodes[0].width: expected a number greater than 0, got -10', 'both fields named');
  eq(readFileSync(out, 'utf8'), 'original', 'the existing target is untouched');
  eq(readdirSync(dir).filter((f) => f.includes('.backup-')).length, 0, 'no backup was written');
});

// null is documented as taking the default, and numberProblems lets it through
// for exactly that reason - but object spread then wrote the null over the
// default it was supposed to fall back to, so style.nodeWidth: null drew a node
// of no width and layout.colPitch: null collapsed the grid (#153).
test('an explicit null takes the default, exactly as leaving the field out does (#153)', () => {
  const nodes = [{ id: 'a', kind: 'box', label: 'A', col: 0 }, { id: 'b', kind: 'box', label: 'B', col: 1 }];
  // The scene carries the spec as written, nulls included (#388); the drawing is what must match.
  const drawn = (scene) => JSON.stringify(scene, (k, v) => (k === 'arkitectSpec' ? undefined : v));
  const same = (nulled, absent, what) => {
    const a = builder.buildDiagram(nulled, { seed: 1 }).scene;
    const b = builder.buildDiagram(absent, { seed: 1 }).scene;
    eq(drawn(a), drawn(b), what);
    return a;
  };
  const layout = same({ layout: { colPitch: null, rowPitch: null, originX: null }, nodes }, { nodes },
    'a null layout value must build the same scene as no value at all');
  const v = validator.validateScene(layout);
  assert(v.ok, `the scene validates: ${v.errors.join('; ')}`);
  eq(v.info.overlaps, 0, 'two columns must not land on top of each other');

  const styled = same({ style: { nodeWidth: null, nodeHeight: null }, nodes: [nodes[0]] }, { nodes: [nodes[0]] },
    'a null style token must build the same scene as no token at all');
  const box = styled.elements.find((el) => el.type === 'rectangle');
  assert(box.width > 0 && box.height > 0, `the node keeps a real size, got ${box.width}x${box.height}`);
});

// Every operand finite, the product not: JSON has no Infinity, so what used to
// be written was a null where a coordinate belongs (#153).
test('a coordinate that overflows the layout is refused, naming the field (#153)', () => {
  const overflowing = [
    [{ nodes: [{ id: 'a', kind: 'box', label: 'A', col: 1e308 }] }, 'nodes[0].col: 1e+308 is past what this layout\'s grid can reach'],
    [{ nodes: [{ id: 'a', kind: 'box', label: 'A', row: -1e308 }] }, 'nodes[0].row: -1e+308 is past what this layout\'s grid can reach'],
    [{ boundaries: [{ id: 'z', kind: 'scope', label: 'Z', col: 0, cols: 1e308 }] },
      'boundaries[0].cols: 1e+308 is past what this layout\'s grid can reach'],
    [{ style: { colPitch: 1e308 }, nodes: [{ id: 'a', kind: 'box', label: 'A', col: 1e10 }] },
      'nodes[0].col: 10000000000 is past what this layout\'s grid can reach'],
  ];
  for (const [spec, expected] of overflowing) {
    eq(builder.validateSpec(spec).length, 0, `the fields are individually finite: ${JSON.stringify(spec)}`);
    let thrown;
    try { builder.buildDiagram(spec, { seed: 1 }); } catch (e) { thrown = e; }
    assert(thrown instanceof builder.SpecError, `${JSON.stringify(spec)} must be refused`);
    eq(thrown.errors.join(' | '), expected, 'the field responsible is named');
  }
  const big = builder.buildDiagram({ nodes: [{ id: 'a', kind: 'box', label: 'A', col: 1e10 }] }, { seed: 1 }).scene;
  assert(big.elements.every((el) => Number.isFinite(el.x) && Number.isFinite(el.y)),
    'a large but reachable column still builds');
});

test('an overflowing spec never reaches the target file or a backup (#153)', () => {
  const dir = join(TMP, 'spec-overflow');
  mkdirSync(dir, { recursive: true });
  const specPath = join(dir, 'overflow.spec.json');
  writeFileSync(specPath, JSON.stringify({ nodes: [{ id: 'a', kind: 'box', label: 'A', col: 1e308 }] }));
  const out = join(dir, 'overflow.excalidraw');
  writeFileSync(out, 'original');
  const r = spawnSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', out], { encoding: 'utf8' });
  eq(r.status, 1, 'exit status');
  eq(JSON.parse(r.stderr).errors.join(' | '), 'nodes[0].col: 1e+308 is past what this layout\'s grid can reach', 'the field is named');
  eq(readFileSync(out, 'utf8'), 'original', 'the existing target is untouched');
  eq(readdirSync(dir).filter((f) => f.includes('.backup-')).length, 0, 'no backup was written');
});

// ------------------------------------------------------------- frames (#158)

// Membership used to be inferred by testing whether an element fitted inside
// its node's routing box. A free icon caption and a sublabel sit outside that
// box by construction, so they lost the frame their node's parent declared;
// an unrelated node that merely fitted inside a framed node's box gained one
// (#158). It follows ownership now.
const frameOf = (scene) => scene.elements.find((el) => el.type === 'frame');
const textNamed = (scene, what) => scene.elements.find((el) => el.type === 'text' && el.text === what);

test('every element a framed node produces is a member of that frame (#158)', () => {
  const spec = {
    boundaries: [{ id: 'f', kind: 'frame', label: 'Frame' }],
    nodes: [
      { id: 'a', parent: 'f', kind: 'icon', icon: 'drawio:databases/postgresql', label: 'PostgreSQL' },
      { id: 'b', parent: 'f', col: 1, kind: 'box', label: 'Worker', sublabel: 'A sublabel far wider than its node' },
    ],
    edges: [{ from: 'a', to: 'b' }],
  };
  const { scene } = builder.buildDiagram(spec, { seed: 1 });
  const frame = frameOf(scene);
  assert(frame, 'the frame was drawn');

  const stranded = scene.elements.filter((el) => el !== frame && el.frameId !== frame.id)
    .map((el) => (el.type === 'text' ? `text "${el.text}"` : el.type));
  eq(stranded.join(', '), '', 'every element the frame contains declares it');

  // The two the geometric rule always missed, named so a regression says which.
  for (const caption of ['PostgreSQL', 'A sublabel far wider than its node']) {
    const el = textNamed(scene, caption);
    assert(el, `the ${caption === 'PostgreSQL' ? 'icon caption' : 'sublabel'} was drawn`);
    eq(el.frameId, frame.id, `"${caption}" is a member`);
  }

  // Excalidraw evicts a member that does not sit inside the frame, so declaring
  // one that hangs outside would not survive the first interaction.
  for (const el of scene.elements) {
    if (el.frameId !== frame.id) continue;
    const w = el.width ?? 0;
    const h = el.height ?? 0;
    assert(el.x >= frame.x && el.y >= frame.y && el.x + w <= frame.x + frame.width && el.y + h <= frame.y + frame.height,
      `${el.type} at ${Math.round(el.x)},${Math.round(el.y)} is declared a member but falls outside the frame`);
  }
});

test('a node that merely overlaps a framed one stays out of the frame (#158)', () => {
  const { scene } = builder.buildDiagram({
    boundaries: [{ id: 'f', kind: 'frame', label: 'Frame' }],
    nodes: [
      { id: 'big', parent: 'f', kind: 'box', label: 'Big', width: 400, height: 300, col: 0, row: 0 },
      { id: 'small', kind: 'box', label: 'Small', width: 40, height: 30, col: 0, row: 0 },
    ],
  }, { seed: 1 });
  const frame = frameOf(scene);
  const boxes = scene.elements.filter((el) => el.type === 'rectangle');
  const big = boxes.find((el) => el.width === 400);
  const small = boxes.find((el) => el.width === 40);
  assert(big && small, 'both nodes were drawn at the sizes the spec asked for');
  eq(big.frameId, frame.id, 'the node parented to the frame is a member');
  eq(small.frameId, null, 'the node that only sits inside its box is not');
  eq(textNamed(scene, 'Small').frameId, null, 'and neither is its label');
  assert(small.x >= big.x && small.y >= big.y
    && small.x + small.width <= big.x + big.width && small.y + small.height <= big.y + big.height,
    'the small node really does sit inside the framed one, so the geometric rule would have caught it');
});

test('a scope inside a frame moves with it, and an edge that leaves it does not (#158)', () => {
  const { scene } = builder.buildDiagram({
    boundaries: [
      { id: 'f', kind: 'frame', label: 'Frame' },
      { id: 's', kind: 'scope', label: 'Scope', parent: 'f' },
    ],
    nodes: [
      { id: 'n', parent: 's', kind: 'box', label: 'Inner', sublabel: 'Note' },
      { id: 'out', kind: 'box', label: 'Outside', col: 4 },
      { id: 'also', parent: 's', kind: 'box', label: 'Also', col: 1 },
    ],
    edges: [{ from: 'n', to: 'also' }, { from: 'n', to: 'out' }],
  }, { seed: 1 });
  const frame = frameOf(scene);

  for (const what of ['Scope', 'Inner', 'Note', 'Also']) {
    eq(textNamed(scene, what).frameId, frame.id, `"${what}" belongs to the frame through the scope above it`);
  }
  eq(textNamed(scene, 'Outside').frameId, null, 'a node outside every boundary belongs to no frame');
  // The scope's own rectangle, or dragging the frame leaves its box behind.
  const dashed = scene.elements.filter((el) => el.type === 'rectangle' && el.strokeStyle === 'dashed');
  assert(dashed.length === 1, `one scope rectangle was drawn, got ${dashed.length}`);
  eq(dashed[0].frameId, frame.id, "the scope's own rectangle is a member too");

  const arrows = scene.elements.filter((el) => el.type === 'arrow');
  eq(arrows.length, 2, 'both edges were drawn');
  eq(arrows.filter((a) => a.frameId === frame.id).length, 1, 'only the edge with both ends in the frame is a member');
});

// Excalidraw has no nested frames. The inner one is still drawn and still owns
// what is parented to it; saying so is better than a scene that looks right and
// groups wrong.
test('a frame inside a frame is reported, and the innermost one owns its contents (#158)', () => {
  const { scene, report } = builder.buildDiagram({
    boundaries: [
      { id: 'outer', kind: 'frame', label: 'Outer' },
      { id: 'inner', kind: 'frame', label: 'Inner', parent: 'outer' },
    ],
    nodes: [{ id: 'n', parent: 'inner', kind: 'box', label: 'Deep' }],
  }, { seed: 1 });
  assert(report.notes.some((n) => /frame inside a frame/.test(n)), `the note is reported: ${report.notes.join('; ')}`);
  const frames = scene.elements.filter((el) => el.type === 'frame');
  eq(frames.length, 2, 'both frames are drawn');
  const inner = frames.find((f) => f.name === 'Inner');
  eq(textNamed(scene, 'Deep').frameId, inner.id, 'its contents belong to the innermost frame');
  eq(inner.frameId, null, 'and the inner frame is not itself a member of the outer one');
});

// A node with an icon and no kind drew a plain box, and the agent reported
// the icon anyway (#228).
test('a node that names an icon draws it without kind "icon", and a box that names one says so (#228)', () => {
  const { scene, report } = builder.buildDiagram({ nodes: [
    { id: 'p', icon: 'drawio:databases/postgresql', label: 'Postgres' },
    { id: 'q', icon: 'nothing-like-this-exists', label: 'Quillrose Ledger', col: 1 },
    { id: 'b', kind: 'box', icon: 'drawio:databases/postgresql', label: 'Box', col: 2 },
  ] }, { seed: 1 });
  eq(scene.elements.filter((el) => el.type === 'image').length, 1, 'the kind-less node draws its icon, and only it');
  eq(report.icons.map((i) => i.node).join(','), 'p', 'resolved and reported');
  eq(report.missingIcons.join(','), 'nothing-like-this-exists', 'an unresolvable one is a placeholder');
  assert(scene.elements.some((el) => el.type === 'rectangle' && el.strokeStyle === 'dotted'), 'drawn as the dotted slot');
  eq(report.notes.filter((n) => n.includes('is not drawn')).join('; '), 'nodes[2].icon is not drawn: the node\'s kind is "box"; leave kind out, or set it to "icon"', 'the box says so');
});

// Excalidraw wants a frame straight after its own children; the builder wrote
// every frame first (#192).
const FRAMED = {
  title: 'Frames',
  boundaries: [
    { id: 'outer', label: 'Account' },
    { id: 'f1', kind: 'frame', label: 'One', parent: 'outer' },
    { id: 'inner', label: 'Inner', parent: 'f1' },
    { id: 'f2', kind: 'frame', label: 'Two' },
  ],
  nodes: [
    { id: 'a', label: 'A', parent: 'inner' },
    { id: 'b', kind: 'icon', icon: 'drawio:databases/postgresql', label: 'PostgreSQL', sublabel: 'primary', parent: 'f1', col: 1 },
    { id: 'c', label: 'C', parent: 'f2', col: 4 },
    { id: 'd', label: 'D', parent: 'f2', col: 5 },
    { id: 'e', label: 'E', col: 7 },
  ],
  edges: [
    { from: 'a', to: 'b', label: 'inside one' }, { from: 'c', to: 'd', label: 'inside two' },
    { from: 'b', to: 'c', label: 'across' }, { from: 'd', to: 'e' },
  ],
};

test('each frame comes straight after its own members, the other layers in their order (#192)', () => {
  const { scene } = builder.buildDiagram(FRAMED, { seed: 1 });
  const els = scene.elements;
  const frames = els.filter((el) => el.type === 'frame');
  eq(frames.length, 2, 'two frames');
  for (const fr of frames) {
    const at = els.indexOf(fr);
    const members = els.map((el, i) => (el.frameId === fr.id ? i : -1)).filter((i) => i >= 0);
    assert(members.length >= 3, `frame "${fr.name}" has its members`);
    eq(members.join(','), members.map((_, k) => at - members.length + k).join(','),
      `frame "${fr.name}" follows its members, which sit together right before it`);
    // Inside the block, the builder's layers: scopes, then nodes, then edges.
    const kinds = members.map((i) => (els[i].type === 'arrow' ? 2 : els[i].strokeStyle === 'dashed' ? 0 : 1));
    assert(kinds.every((k, i) => i === 0 || k >= kinds[i - 1] || els[members[i]].type === 'text'),
      `frame "${fr.name}": scopes, then nodes, then edges`);
  }
  const index = (pred) => els.findIndex(pred);
  const outer = index((el) => el.type === 'rectangle' && el.strokeStyle === 'dashed' && !el.frameId);
  assert(outer >= 0 && outer < Math.min(...frames.map((fr) => els.indexOf(fr))) - 3, 'the scope around a frame is behind it');
  const across = textNamed(scene, 'across');
  assert(!across.frameId && els.indexOf(across) > Math.max(...frames.map((fr) => els.indexOf(fr))), 'an edge between frames comes after both');
  eq(els.at(-1).text, 'Frames', 'the title stays last');
  const v = validator.validateScene(scene);
  assert(v.ok && !v.warnings.some((w) => w.includes('comes before')), `validation: ${[...v.errors, ...v.warnings].join('; ')}`);
});

test('a frame drawn before its children is a warning, never an error (#192)', () => {
  const { scene } = builder.buildDiagram(FRAMED, { seed: 1 });
  const fr = scene.elements.find((el) => el.type === 'frame');
  const children = scene.elements.filter((el) => el.frameId === fr.id).length;
  scene.elements = [fr, ...scene.elements.filter((el) => el !== fr)];
  core.reindex(scene.elements);
  const v = validator.validateScene(scene);
  assert(v.ok, `the old order still validates: ${v.errors.join('; ')}`);
  assert(v.warnings.includes(`frame "${fr.id}" (boundary "f1") comes before ${children} of its children; Excalidraw expects children first. `
    + 'A scene built before 2.0.0 does this: rebuild it from its spec'), `warned: ${v.warnings.join('; ')}`);
});

// Sizing used to count a caption's height and not its width (#191).
test('long captions and sublabels fit their scope or frame, with its padding (#191)', () => {
  const caption = 'PostgreSQL reporting database';
  const sublabel = 'Read-only analytical replica, far wider than any node';
  const kinds = [
    { kind: 'icon', icon: 'drawio:databases/postgresql', label: caption, sublabel },
    { kind: 'placeholder', label: caption, sublabel },
    { kind: 'cylinder', label: caption, sublabel },
    { kind: 'box', label: 'Worker', sublabel },
  ];
  const within = (el, b, pad, what) => {
    assert(el.x - b.x >= pad - 1 && b.x + b.width - (el.x + el.width) >= pad - 1,
      `${what}: "${el.text}" spans ${Math.round(el.x)}..${Math.round(el.x + el.width)}, `
      + `its boundary ${b.x}..${b.x + b.width}`);
    assert(el.y + el.height <= b.y + b.height, `${what}: "${el.text}" hangs below its boundary`);
  };
  for (const node of kinds) {
    for (const kind of ['frame', 'scope']) {
      const { scene } = builder.buildDiagram({
        boundaries: [{ id: 'b', kind, label: 'B' }],
        nodes: [{ id: 'n', parent: 'b', ...node }],
      }, { seed: 1 });
      const b = kind === 'frame' ? frameOf(scene)
        : scene.elements.find((el) => el.type === 'rectangle' && el.strokeStyle === 'dashed');
      for (const t of [node.kind === 'box' ? null : caption, sublabel].filter(Boolean)) {
        within(textNamed(scene, t), b, 34, `${node.kind} in a ${kind}`);
      }
    }
  }

  // Nested: the inner scope holds the text, and the outer one holds the inner.
  const { scene } = builder.buildDiagram({
    boundaries: [{ id: 'outer', label: 'Outer' }, { id: 'inner', parent: 'outer', label: 'Inner' }],
    nodes: [{ id: 'n', parent: 'inner', kind: 'placeholder', label: caption, sublabel }],
  }, { seed: 1 });
  const [outer, inner] = scene.elements.filter((el) => el.type === 'rectangle' && el.strokeStyle === 'dashed')
    .sort((p, q) => q.width - p.width);
  within(textNamed(scene, sublabel), inner, 34, 'nested, inner');
  assert(inner.x - outer.x >= 33 && outer.x + outer.width - (inner.x + inner.width) >= 33,
    'the inner scope sits inside the outer one with its padding');
});

test('routing still starts at the artwork, not at a wide caption (#191)', () => {
  const { scene } = builder.buildDiagram({
    nodes: [
      { id: 'a', kind: 'icon', icon: 'drawio:databases/postgresql', label: 'PostgreSQL reporting database' },
      { id: 'b', col: 1, label: 'Worker' },
    ],
    edges: [{ from: 'a', to: 'b' }],
  }, { seed: 1 });
  const img = scene.elements.find((el) => el.type === 'image');
  const a = scene.elements.find((el) => el.type === 'arrow');
  eq(a.x, img.x + img.width + 8, 'the arrow leaves the image edge, one gap out');
});

test("a scope is at least as wide as its own inside label, contents kept centred (#191)", () => {
  const label = 'Production account, eu-west-1, analytics';
  const build = (labelPlacement) => builder.buildDiagram({
    boundaries: [{ id: 's', label, labelPlacement }],
    nodes: [{ id: 'n', parent: 's', label: 'DB' }],
  }, { seed: 1 }).scene;
  const scene = build('inside');
  const scope = scene.elements.find((el) => el.type === 'rectangle' && el.strokeStyle === 'dashed');
  const t = textNamed(scene, label);
  assert(t.x >= scope.x + 14 && t.x + t.width <= scope.x + scope.width - 14,
    `the label spans ${Math.round(t.x)}..${Math.round(t.x + t.width)}, the scope ${scope.x}..${scope.x + scope.width}`);
  const node = scene.elements.find((el) => el.type === 'rectangle' && el !== scope);
  assert(Math.abs((node.x + node.width / 2) - (scope.x + scope.width / 2)) <= 1, 'the contents stay centred');

  // An outside label is a large word set clear of the box, and does not size it.
  const out = build('outside');
  const plain = builder.buildDiagram({ boundaries: [{ id: 's' }], nodes: [{ id: 'n', parent: 's', label: 'DB' }] }, { seed: 1 }).scene;
  const width = (s) => s.elements.find((el) => el.type === 'rectangle' && el.strokeStyle === 'dashed').width;
  eq(width(out), width(plain), 'an outside label leaves the width alone');
});

// The top inset was a fixed 46px, one line at the default size: a larger or a
// two-line name ran into the first row, and validate passed (#428).
test("a scope's top inset holds its inside label at any size and on any number of lines (#428)", () => {
  const build = (boundary) => builder.buildDiagram({
    boundaries: [{ id: 's', ...boundary }], nodes: [{ id: 'n', parent: 's', label: 'Worker' }],
  }, { seed: 1 }).scene;
  const parts = (scene) => ({
    scope: scene.elements.find((el) => el.type === 'rectangle' && el.strokeStyle === 'dashed'),
    name: scene.elements.find((el) => el.type === 'text' && el.customData?.arkitect?.boundary === 's'),
    node: scene.elements.find((el) => el.type === 'rectangle' && el.customData?.arkitect?.node === 'n'),
  });
  const box = (el) => `${el.x},${el.y} ${el.width}x${el.height}`;
  for (const [label, fontSize] of [['Orders', 48], ['Orders\nand returns', undefined], ['Orders\nand returns', 48], ['Orders', 20]]) {
    const what = `${JSON.stringify(label)} at ${fontSize ?? 'the default size'}`;
    const scene = build({ label, fontSize });
    const { scope, name, node } = parts(scene);
    eq(node.y - (name.y + name.height), 9, `${what}: the name ends 9px above the first row, as one default line does`);
    assert(name.x < node.x + node.width && node.x < name.x + name.width, `${what}: the name is over the node, not beside it`);
    assert(name.x >= scope.x + 14 && name.x + name.width <= scope.x + scope.width - 14, `${what}: and inside the scope across`);
    eq(validator.validateScene(scene).warnings.join('; '), '', `${what}: validates clean`);
  }
  eq(box(parts(build({ label: 'Orders' })).scope), box(parts(build({ label: 'Orders', padTop: 46 })).scope),
    'one default line keeps the 46px it always had');
  const roomy = parts(build({ label: 'Orders', fontSize: 48, padTop: 120 }));
  eq(roomy.node.y - roomy.scope.y, 120, 'a larger padTop still stands');
  const tight = parts(build({ label: 'Orders', padTop: 10 }));
  eq(tight.node.y - (tight.name.y + tight.name.height), 9, 'a smaller one is raised to hold the name');
  // An outside label sits above the box and a frame's name is the app's; the
  // inset of neither moves.
  eq(box(parts(build({ label: 'Orders\nand returns', fontSize: 48, labelPlacement: 'outside' })).scope), box(parts(build({})).scope),
    'an outside label leaves the box alone');
  const frameOfLabel = (label) => frameOf(build({ kind: 'frame', label, fontSize: 48 }));
  eq(box(frameOfLabel('Orders\nand returns')), box(frameOfLabel('Orders')), "a frame's name leaves the frame alone");

  // A scene built before the fix, or a node dragged up under the name.
  const scene = build({ label: 'Orders', fontSize: 48 });
  const { name, node } = parts(scene);
  const covered = structuredClone(scene);
  covered.elements.find((el) => el.id === node.id).y = name.y;
  const warned = validator.validateScene(covered).warnings.filter((w) => w.includes('names a boundary'));
  eq(warned.join('; '), `text "${name.id}" (boundary "s") names a boundary and overlaps "${node.id}" (node "n") by `
    + `${Math.round(Math.min(name.x + name.width, node.x + node.width) - Math.max(name.x, node.x))}x${Math.round(name.height)}px; `
    + 'move the node clear of it, or rebuild from the spec, which leaves room for the name', 'validate names the label and the node');
});

// An edge from a node to itself used to be two points at the node's centre,
// drawn as a bare arrowhead over its label (#159).
const loopsOf = (scene) => scene.elements.filter((el) => el.type === 'arrow'
  && el.startBinding && el.startBinding.elementId === el.endBinding?.elementId);
const outside = (a, box) => a.points.slice(1, -1).every(([px, py]) => {
  const x = a.x + px;
  const y = a.y + py;
  return x < box.x || x > box.x + box.width || y < box.y || y > box.y + box.height;
});

test('an edge from a node to itself loops over its top-right corner, bound at both ends (#159)', () => {
  const { scene } = builder.buildDiagram({
    nodes: [{ id: 'a', label: 'Worker' }],
    edges: [{ from: 'a', to: 'a', label: 'retry' }],
  }, { seed: 1 });
  const node = scene.elements.find((el) => el.type === 'rectangle');
  const [loop] = loopsOf(scene);
  assert(loop, 'the loop is bound to its node at both ends');
  eq(loop.startBinding.elementId, node.id, 'bound to the node');
  assert(loop.width > 0 && loop.height > 0, `the loop has size, not ${loop.width}x${loop.height}`);
  eq(loop.points.length, 5, 'out, up, across and back in');
  assert(loop.elbowed, 'an elbow arrow, which the app re-routes whole');
  eq(JSON.stringify([loop.startBinding.fixedPoint, loop.endBinding.fixedPoint]), '[[1,0.3],[0.7,0]]', 'right side high, top right of centre');
  assert(outside(loop, node), 'no corner of the loop inside the node');
  eq(node.boundElements.filter((b) => b.id === loop.id).length, 1, 'the node lists the loop once');

  const label = textNamed(scene, 'retry');
  assert(label.y + label.height <= node.y, 'the label sits above the node, clear of its own label');
  const v = validator.validateScene(scene);
  assert(v.ok && v.warnings.length === 0, `validation: ${[...v.errors, ...v.warnings].join('; ')}`);
});

test('loops take a corner each, a bottom one comes back in under the text, and a fifth is refused (#159, #314)', () => {
  const four = (node) => builder.buildDiagram({
    nodes: [node],
    edges: ['one', 'two', 'three', 'four'].map((label) => ({ from: node.id, to: node.id, label })),
  }, { seed: 1 });
  const { scene, report } = four({ id: 'db', kind: 'icon', icon: 'drawio:databases/postgresql', label: 'PostgreSQL', sublabel: 'primary' });
  const img = scene.elements.find((el) => el.type === 'image');
  const loops = loopsOf(scene);
  eq(loops.length, 4, 'four loops');
  eq(new Set(loops.map((a) => JSON.stringify(a.startBinding.fixedPoint))).size, 4, 'each leaves from its own corner');
  for (const a of loops) assert(outside(a, img), 'no loop has a corner inside the icon');
  // They used to come back into the icon's bottom, through the caption, and
  // said so; now they come back in under it.
  const under = core.bbox(scene.elements.filter((el) => ['PostgreSQL', 'primary'].includes(el.text)));
  const bottoms = loops.filter((a) => a.endBinding.fixedPoint[1] === 1);
  eq(bottoms.length, 2, 'two loops come back in from below');
  for (const a of bottoms) assert(a.y + a.points.at(-1)[1] > under.y + under.height, 'below the caption and sublabel');
  eq(report.notes.length, 0, `nothing to note: ${report.notes.join('; ')}`);

  let thrown = null;
  try {
    builder.buildDiagram({ nodes: [{ id: 'a' }], edges: Array.from({ length: 5 }, () => ({ from: 'a', to: 'a' })) });
  } catch (e) { thrown = e; }
  assert(thrown instanceof builder.SpecError, 'a fifth loop is refused');
  eq(thrown.errors.join('; '), 'edges[4]: "a" already loops back to itself 4 times; each loop takes a corner of its node', 'the refusal');
});

test('a loop is an elbow arrow whatever the routing asks for (#159)', () => {
  const build = (edge, style) => builder.buildDiagram({
    nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', col: 1, row: 1 }],
    edges: [{ from: 'a', to: 'a', ...edge }, { from: 'a', to: 'b', ...edge }],
    ...(style ? { style } : {}),
  }, { seed: 1 }).scene;
  for (const [what, scene] of [
    ['routing: points', build({ routing: 'points' })],
    ['route: straight', build({ route: 'straight' })],
    ['a style with edgeRouting: points', build({}, { edgeRouting: 'points' })],
  ]) {
    const [loop] = loopsOf(scene);
    assert(loop.elbowed && loop.startBinding.fixedPoint, `${what}: the loop is still elbowed`);
    const other = scene.elements.find((el) => el.type === 'arrow' && el !== loop);
    assert(!other.elbowed, `${what}: the ordinary edge follows the setting`);
  }
  const spec = { nodes: [{ id: 'a', label: 'A' }], edges: [{ from: 'a', to: 'a' }, { from: 'a', to: 'a' }] };
  eq(JSON.stringify(builder.buildDiagram(spec, { seed: 7 }).scene), JSON.stringify(builder.buildDiagram(spec, { seed: 7 }).scene),
    'a seeded build with loops is identical');
});

// A frame was sized before its edges were routed, so a loop or a detour, or
// its label, ran past the edge the app clips at, and validate passed (#427).
test('a frame holds the edges between its own members, loops and detours and their labels, and grows what holds it (#427)', () => {
  const inside = (el, b, pad, what) => {
    const e = core.elementBox(el);
    assert(e.x - b.x >= pad && e.y - b.y >= pad && b.x + b.width - (e.x + e.width) >= pad && b.y + b.height - (e.y + e.height) >= pad,
      `${what}: ${el.type} at ${Math.round(e.x)},${Math.round(e.y)} ${Math.round(e.width)}x${Math.round(e.height)} `
      + `is not ${pad}px inside ${b.x},${b.y} ${b.width}x${b.height}`);
  };
  const frame = { id: 'f', kind: 'frame', label: 'Orders' };
  const cases = {
    'a loop': { boundaries: [frame], nodes: [{ id: 'a', parent: 'f', label: 'Worker' }], edges: [{ from: 'a', to: 'a', label: 'retry' }] },
    'a detour': {
      boundaries: [frame],
      nodes: [{ id: 'a', parent: 'f', label: 'A' }, { id: 'm', parent: 'f', label: 'Middle', col: 1 }, { id: 'b', parent: 'f', label: 'B', col: 2 }],
      edges: [{ from: 'a', to: 'm' }, { from: 'm', to: 'b' }, { from: 'a', to: 'b', route: 'avoid', label: 'bypass' }],
    },
  };
  for (const [what, spec] of Object.entries(cases)) {
    const { scene } = builder.buildDiagram(spec, { seed: 1 });
    const fr = frameOf(scene);
    const edges = scene.elements.filter((el) => el.customData?.arkitect?.edge);
    assert(edges.length >= 2 && edges.every((el) => el.frameId === fr.id), `${what}: every edge and label is a member`);
    // The room a frame leaves round a node, the least of its four sides.
    for (const el of scene.elements.filter((x) => x.frameId === fr.id)) inside(el, fr, 30, what);
    eq(validator.validateScene(scene).warnings.join('; '), '', `${what}: validates clean`);
  }

  // A frame inside a scope: the scope holds the grown frame and its name, and
  // keeps its own name in its corner.
  const { scene } = builder.buildDiagram({ ...cases['a loop'], boundaries: [{ id: 'acct', label: 'Account' }, { ...frame, parent: 'acct' }] }, { seed: 1 });
  const fr = frameOf(scene);
  const scope = scene.elements.find((el) => el.type === 'rectangle' && el.strokeStyle === 'dashed');
  const strip = { ...core.elementBox(fr), type: 'rectangle', y: fr.y - 24, height: fr.height + 24 };
  inside(strip, scope, 30, 'the frame and its name in the scope');
  const name = textNamed(scene, 'Account');
  eq(`${name.x},${name.y}`, `${scope.x + 14},${scope.y + 12}`, "the scope's name stays in its corner");
  eq(validator.validateScene(scene).warnings.join('; '), '', 'nested: validates clean');

  // An edge that stays among its nodes moves nothing, and one that leaves the
  // frame is no member of it.
  const plain = (edges) => frameOf(builder.buildDiagram({ boundaries: [frame], edges,
    nodes: [{ id: 'a', parent: 'f', label: 'A' }, { id: 'b', parent: 'f', label: 'B', col: 1 }] }, { seed: 1 }).scene);
  const at = (b) => `${b.x},${b.y} ${b.width}x${b.height}`;
  eq(at(plain([{ from: 'a', to: 'b', label: 'calls' }])), at(plain([])), 'an ordinary edge leaves the frame as it was');
  const framed = builder.buildDiagram(FRAMED, { seed: 1 }).scene;
  eq(textNamed(framed, 'across').frameId, null, 'an edge between frames belongs to neither');
  eq(validator.validateScene(framed).warnings.filter((w) => w.includes('past its edge')).join('; '), '', 'and is no member cut off');

  // A scene built before the fix, or a member dragged out.
  const loop = builder.buildDiagram(cases['a loop'], { seed: 1 }).scene;
  const moved = structuredClone(loop);
  const label = moved.elements.find((el) => el.text === 'retry');
  label.x += 1000;
  const arrow = moved.elements.find((el) => el.type === 'arrow');
  const outer = moved.elements.find((el) => el.type === 'frame');
  outer.width = core.elementBox(arrow).x + core.elementBox(arrow).width - outer.x - 8;
  eq(validator.validateScene(moved).warnings.filter((w) => w.includes('past its edge')).join('; '),
    `frame "${outer.id}" (boundary "f") has 2 members drawn past its edge, which the app cuts off: "${arrow.id}" (edge "a->a"), `
    + `"${label.id}" (edge "a->a"); move them inside, or rebuild from the spec, which sizes a frame to hold its own edges and their labels`,
    'validate names the frame and each member it cuts off');
});

test('a zero-length connector is a warning, never an error (#159)', () => {
  const { scene } = builder.buildDiagram({ nodes: [{ id: 'a', label: 'Worker' }], edges: [{ from: 'a', to: 'a' }] }, { seed: 1 });
  const [loop] = loopsOf(scene);
  Object.assign(loop, { points: [[0, 0], [0, 0]], width: 0, height: 0 });
  const v = validator.validateScene(scene);
  assert(v.ok, `a pre-2.0.0 loop still validates: ${v.errors.join('; ')}`);
  assert(v.warnings.some((w) => w.includes(loop.id) && w.includes('zero length')), `warned: ${v.warnings.join('; ')}`);

  loop.groupIds = ['glyph'];
  assert(!validator.validateScene(scene).warnings.some((w) => w.includes('zero length')), 'a grouped arrow is decoration');
});

test('a nested-boundary spec builds with every requested arrow bound (#36)', () => {
  const spec = {
    boundaries: [
      { id: 'outer', label: 'Outer' },
      { id: 'inner', label: 'Inner', parent: 'outer' },
    ],
    nodes: [
      { id: 'a', kind: 'box', label: 'A', col: 0, row: 0, parent: 'outer' },
      { id: 'b', kind: 'box', label: 'B', col: 1, row: 0, parent: 'inner' },
      { id: 'c', kind: 'box', label: 'C', col: 2, row: 0, parent: 'inner' },
    ],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c', kind: 'async' }],
  };
  eq(builder.validateSpec(spec).length, 0, 'a valid nested spec was refused');
  const r = builder.buildDiagram(spec);
  const v = validator.validateScene(r.scene);
  assert(v.ok, `errors: ${v.errors.join('; ')}`);
  const arrows = r.scene.elements.filter((e) => e.type === 'arrow' && !(e.groupIds ?? []).length);
  eq(arrows.length, 2, 'every requested connection was drawn');
  for (const a of arrows) assert(a.startBinding && a.endBinding, `arrow ${a.id} is not bound at both ends`);
  eq(r.report.notes.length, 0, 'nothing was skipped');
});

function writeSpec(name, spec) {
  const p = join(TMP, name);
  writeFileSync(p, JSON.stringify(spec));
  return p;
}

// ------------------------------------------------------------- validation

test('the validator rejects duplicate ids', () => {
  const scene = core.emptyScene();
  const a = core.rectangle({ x: 0, y: 0, width: 10, height: 10 });
  scene.elements = [a, { ...a }];
  assert(!validator.validateScene(scene).ok, 'duplicate ids must fail');
});

test('the validator rejects a one-sided binding', () => {
  const scene = core.emptyScene();
  const a = core.rectangle({ x: 0, y: 0, width: 50, height: 50 });
  const arr = core.arrow({ x: 50, y: 25, points: [[0, 0], [100, 0]] });
  arr.endBinding = { elementId: a.id, focus: 0, gap: 4 };
  scene.elements = [a, arr];
  const r = validator.validateScene(scene);
  assert(!r.ok && r.errors.some((e) => /does not list it back/.test(e)), 'one-sided binding must fail');
});

test('a grouped one-ended arrow is composition and is not warned about', () => {
  const scene = core.emptyScene();
  const dot = core.ellipse({ x: 0, y: 0, width: 6, height: 6 });
  const arr = core.arrow({ x: 0, y: 0, points: [[0, 0], [0, -20]] });
  arr.startBinding = { elementId: dot.id, focus: 0, gap: 4 };
  dot.boundElements = [{ id: arr.id, type: 'arrow' }];
  dot.groupIds = ['glyph'];
  arr.groupIds = ['glyph'];
  scene.elements = [dot, arr];
  const r = validator.validateScene(scene);
  assert(r.ok, 'a consistent grouped glyph must validate cleanly');
  assert(!r.warnings.some((w) => /bound at only one end/.test(w)), 'a grouped glyph arrow must not be flagged');
});

test('a standalone one-ended arrow is still warned about', () => {
  const scene = core.emptyScene();
  const box = core.rectangle({ x: 0, y: 0, width: 50, height: 50 });
  const arr = core.arrow({ x: 0, y: 25, points: [[0, 0], [100, 0]] });
  arr.endBinding = { elementId: box.id, focus: 0, gap: 4 };
  box.boundElements = [{ id: arr.id, type: 'arrow' }];
  scene.elements = [box, arr];
  const r = validator.validateScene(scene);
  assert(r.warnings.some((w) => /bound at only one end/.test(w)), 'a real one-ended arrow must still be flagged');
});

test('the validator rejects an image with no embedded file', () => {
  const scene = core.emptyScene();
  scene.elements = [core.image({ fileId: 'missing', x: 0, y: 0, width: 10, height: 10 })];
  assert(!validator.validateScene(scene).ok, 'missing file must fail');
});

test('the validator rejects out-of-order index keys', () => {
  const scene = core.emptyScene();
  scene.elements = [
    core.rectangle({ x: 0, y: 0, width: 10, height: 10, index: 'a5' }),
    core.rectangle({ x: 40, y: 0, width: 10, height: 10, index: 'a2' }),
  ];
  const r = validator.validateScene(scene);
  assert(!r.ok && r.errors.some((e) => /index keys/.test(e)), 'z-order must be increasing');
});

test('the validator accepts a library file', () => {
  const p = join(TMP, 'lib-check.excalidrawlib');
  core.writeLibrary(p, [{ name: 'x', elements: [core.rectangle({ x: 0, y: 0, width: 10, height: 10 })] }]);
  assert(validator.validateFile(p).ok, 'a well-formed library should pass');
});

// A scene the app would never have written used to reach the geometry helpers
// and throw, so the caller got a stack trace and no result, and a batch stopped
// at that file; other malformed numbers passed as ok (#154). Every shape below
// must come back as an ordinary structured failure naming the field.
const MALFORMED_SCENES = [
  ['a null document', null, /the scene is null/],
  ['a document that is an array', [], /the scene is an array/],
  ['a null element', { type: 'excalidraw', elements: [null] }, /element at index 0 is null/],
  ['an element that is a string', { type: 'excalidraw', elements: ['rect'] }, /element at index 0 is a string/],
  ['null arrow points', { type: 'excalidraw', elements: [{ id: 'a', type: 'arrow', x: 0, y: 0, points: [null, null] }] },
    /point 0 is not a pair of numbers/],
  ['a point that is one number', { type: 'excalidraw', elements: [{ id: 'a', type: 'arrow', x: 0, y: 0, points: [[0], [1, 1]] }] },
    /point 0 is not a pair of numbers/],
  ['points that are not an array', { type: 'excalidraw', elements: [{ id: 'a', type: 'line', x: 0, y: 0, points: 'straight' }] },
    /non-array points/],
  ['a string width', { type: 'excalidraw', elements: [{ id: 'a', type: 'rectangle', x: 0, y: 0, width: 'oops', height: 10 }] },
    /has non-numeric width/],
  ['a null height', { type: 'excalidraw', elements: [{ id: 'a', type: 'rectangle', x: 0, y: 0, width: 10, height: null }] },
    /has non-numeric height/],
  ['a non-finite x', { type: 'excalidraw', elements: [{ id: 'a', type: 'rectangle', x: 'left', y: 0, width: 10, height: 10 }] },
    /has non-numeric x/],
  ['a null boundElements entry',
    { type: 'excalidraw', elements: [{ id: 'a', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, boundElements: [null] }] },
    /boundElements 0 does not name an element id/],
  ['boundElements that is not an array',
    { type: 'excalidraw', elements: [{ id: 'a', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, boundElements: 'b' }] },
    /non-array boundElements/],
  ['a binding that is a bare string',
    { type: 'excalidraw', elements: [{ id: 'a', type: 'arrow', x: 0, y: 0, points: [[0, 0], [1, 1]], startBinding: 'b' }] },
    /startBinding that does not name an element/],
  ['groupIds that are not strings',
    { type: 'excalidraw', elements: [{ id: 'a', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, groupIds: [7] }] },
    /groupIds that are not a list of strings/],
  ['a numeric frameId',
    { type: 'excalidraw', elements: [{ id: 'a', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, frameId: 3 }] },
    /non-string frameId/],
  ['a deleted element with a broken boundElements',
    { type: 'excalidraw', elements: [{ id: 'a', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, isDeleted: true, boundElements: 'b' }] },
    /non-array boundElements/],
  ['files that is not an object', { type: 'excalidraw', elements: [], files: [] }, /files is not an object/],
  ['a file entry that is a string',
    { type: 'excalidraw', elements: [], files: { f: 'data:image/png;base64,AA==' } }, /file "f" is a string/],
];

test('malformed scene structures fail with a named field and never throw (#154)', () => {
  for (const [what, doc, expected] of MALFORMED_SCENES) {
    let r;
    try {
      r = validator.validateScene(doc);
    } catch (error) {
      throw new Error(`${what} threw instead of reporting: ${error.message}`);
    }
    eq(r.ok, false, `${what} must fail`);
    assert(r.errors.some((e) => expected.test(e)),
      `${what} must name the field, got: ${r.errors.join('; ')}`);
    assert(!r.errors.some((e) => /could not be validated/.test(e)),
      `${what} must be caught by the shape pass, not the backstop`);
  }
});

// Excalidraw stores a connector's shape in points, so an arrow drawn straight
// down has width 0 and is perfectly legal; only a dimension that is not a
// number is malformed (#154).
test('a zero-dimensional arrow is legal where a non-numeric one is not (#154)', () => {
  const scene = core.emptyScene();
  const box = core.rectangle({ x: 0, y: 0, width: 60, height: 40 });
  const arr = core.arrow({ x: 30, y: 40, points: [[0, 0], [0, 80]] });
  arr.startBinding = { elementId: box.id, focus: 0, gap: 4 };
  box.boundElements = [{ id: arr.id, type: 'arrow' }];
  scene.elements = [box, arr];
  eq(core.elementBox(arr).width, 0, 'the arrow really is zero-width');
  const r = validator.validateScene(scene);
  eq(r.ok, true, `a straight vertical arrow must still validate: ${r.errors.join('; ')}`);
  assert(!r.warnings.some((w) => /zero or negative size/.test(w)), 'and must not be warned about for its width');

  const bad = core.emptyScene();
  bad.elements = [{ ...core.rectangle({ x: 0, y: 0, width: 10, height: 10 }), width: '10' }];
  assert(!validator.validateScene(bad).ok, 'a rectangle whose width is a string must fail');
});

test('malformed library structures fail without throwing, item by item (#154)', () => {
  const good = [core.rectangle({ x: 0, y: 0, width: 10, height: 10 })];
  const cases = [
    ['a null document', null, /the library is null/],
    ['an item that is null', { type: 'excalidrawlib', libraryItems: [null] }, /item 0 is null/],
    ['an item whose elements are a string', { type: 'excalidrawlib', libraryItems: [{ elements: 'rect' }] },
      /item 0 is a string/],
    ['a v1 entry that is not a list', { type: 'excalidrawlib', library: [42] }, /item 0 is a number/],
    ['a malformed element inside an item', { type: 'excalidrawlib', libraryItems: [{ elements: [null] }] },
      /item 0: element at index 0 is null/],
  ];
  for (const [what, doc, expected] of cases) {
    let r;
    try {
      r = validator.validateLibrary(doc);
    } catch (error) {
      throw new Error(`${what} threw instead of reporting: ${error.message}`);
    }
    eq(r.ok, false, `${what} must fail`);
    assert(r.errors.some((e) => expected.test(e)), `${what} must say which item, got: ${r.errors.join('; ')}`);
  }

  // One bad item must not hide the ones after it.
  const mixed = validator.validateLibrary({ type: 'excalidrawlib', libraryItems: [null, { elements: [] }, { elements: good }] });
  assert(mixed.errors.some((e) => /item 0 is null/.test(e)), 'item 0 is reported');
  assert(mixed.errors.some((e) => /item 1 has no elements/.test(e)), 'and item 1 is still reached');
});

// The gate is a command, not only a function: batch tooling reads its stdout.
test('a malformed file does not cost the batch the files after it (#154)', () => {
  const badPath = join(TMP, 'batch-malformed.excalidraw');
  const goodPath = join(TMP, 'batch-fine.excalidraw');
  writeFileSync(badPath, 'null');
  const scene = core.emptyScene();
  scene.elements = [core.rectangle({ x: 0, y: 0, width: 40, height: 20 })];
  writeFileSync(goodPath, JSON.stringify(scene));

  const r = spawnSync(process.execPath, [join(SCRIPTS, 'validate-excalidraw.mjs'), badPath, goodPath, '--json'], { encoding: 'utf8' });
  eq(r.status, 1, 'the run fails because one file is malformed');
  eq(r.stderr.trim(), '', `nothing is written to stderr, got: ${r.stderr.trim()}`);
  const reports = r.stdout.trim().split(/(?=^\{$)/m).map((chunk) => JSON.parse(chunk));
  eq(reports.length, 2, 'both files are reported');
  eq(reports[0].ok, false, 'the malformed file fails');
  eq(reports[1].ok, true, `the file after it is still checked: ${reports[1].errors.join('; ')}`);
});

test('validate counts its warnings on the PASS line and says each is a defect to report by id (#248)', () => {
  const warnPath = join(TMP, 'counted-flawed.excalidraw');
  const cleanPath = join(TMP, 'counted-clean.excalidraw');
  const scene = core.emptyScene();
  scene.elements = [core.rectangle({ x: 0, y: 0, width: 40, height: 20 })];
  writeFileSync(cleanPath, JSON.stringify(scene));
  scene.elements[0].width = 0;
  writeFileSync(warnPath, JSON.stringify(scene));

  const run = (p) => spawnSync(process.execPath, [join(SCRIPTS, 'validate-excalidraw.mjs'), p], { encoding: 'utf8' }).stdout;
  const warned = run(warnPath).trim().split('\n');
  assert(warned[0].endsWith(', 1 warning'), `counted on the PASS line: ${warned[0]}`);
  eq(warned.at(-1), validator.WARNINGS_LEFT, 'the rule comes last, after the warnings');
  const clean = run(cleanPath);
  assert(!clean.includes('warning') && !clean.includes(validator.WARNINGS_LEFT.trim()), `a clean file says neither: ${clean}`);
});

// ------------------------------------------------------------- render

test('the renderer produces an SVG covering every element', () => {
  const svg = renderer.sceneToSvg(built.scene);
  assert(svg.startsWith('<?xml'), 'is an SVG document');
  assert(svg.includes('<image'), 'embedded images are drawn');
  assert(svg.includes('Test architecture'), 'the title is drawn');
  const m = /viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/.exec(svg);
  assert(m, 'has a viewBox');
  const box = core.bbox(built.scene.elements);
  assert(Number(m[3]) >= box.width && Number(m[4]) >= box.height, 'the viewBox covers the scene');
});

test('the render is stable across runs', () => {
  eq(renderer.sceneToSvg(built.scene), renderer.sceneToSvg(built.scene), 'same scene, same SVG');
});

// The renderer rotates a shape about its centre, and used to size the viewport
// from the unrotated box, so a rotated shape was cut off in both SVG and PNG.
test('the preview viewport holds a rotated element whole, with the padding round it (#297)', () => {
  const viewOf = (svg) => {
    const [x, y, w, h] = /viewBox="([^"]*)"/.exec(svg)[1].split(' ').map(Number);
    return { x, y, w, h };
  };
  // The corners or points the renderer draws, rotated as its transform does.
  const turned = (el) => {
    const cx = el.x + el.width / 2;
    const cy = el.y + el.height / 2;
    const pts = el.points ? el.points.map(([px, py]) => [el.x + px, el.y + py])
      : [[el.x, el.y], [el.x + el.width, el.y], [el.x, el.y + el.height], [el.x + el.width, el.y + el.height]];
    const c = Math.cos(el.angle); const s = Math.sin(el.angle);
    return pts.map(([px, py]) => [cx + (px - cx) * c - (py - cy) * s, cy + (px - cx) * s + (py - cy) * c]);
  };
  const holds = (el, padding = 40) => {
    const scene = core.emptyScene();
    scene.elements = [el];
    const v = viewOf(renderer.sceneToSvg(scene, { style: 'clean', padding }));
    for (const [px, py] of turned(el)) {
      assert(px >= v.x + padding - 0.01 && px <= v.x + v.w - padding + 0.01 && py >= v.y + padding - 0.01 && py <= v.y + v.h - padding + 0.01,
        `${el.type} at ${Math.round(el.angle * 180 / Math.PI)}deg: point ${px.toFixed(1)},${py.toFixed(1)} outside ${JSON.stringify(v)} less ${padding}px`);
    }
    return v;
  };
  const v90 = holds(core.rectangle({ x: 0, y: 0, width: 200, height: 50, angle: Math.PI / 2 }));
  eq(`${v90.x} ${v90.y} ${v90.w} ${v90.h}`, '35 -115 130 280', 'the 90deg reproduction spans x 75..125, y -75..125, padded');
  holds(core.rectangle({ x: 0, y: 0, width: 200, height: 50, angle: Math.PI / 4 }));
  holds(core.rectangle({ x: -500, y: -320, width: 120, height: 30, angle: 2.2 }), 12);
  holds(core.ellipse({ x: -60, y: 10, width: 160, height: 40, angle: -0.6 }));
  holds(core.text({ text: 'rotated caption', fontSize: 20, x: -40, y: -90, angle: Math.PI / 3 }));
  holds(core.line({ x: -30, y: 40, points: [[0, 0], [180, 20], [220, -60]], angle: 0.9 }));
  holds(core.arrow({ x: 10, y: -200, points: [[0, 0], [0, 160]], angle: -Math.PI / 4 }));

  const flat = core.emptyScene();
  flat.elements = [core.rectangle({ x: 0, y: 0, width: 200, height: 50 })];
  eq(/viewBox="([^"]*)"/.exec(renderer.sceneToSvg(flat, { style: 'clean' }))[1], '-40 -40 280 130', 'an unrotated shape frames as before');

  // The PNG is the SVG rasterised, so it gets the same viewport.
  const scene = core.emptyScene();
  scene.elements = [core.rectangle({ x: 0, y: 0, width: 200, height: 50, angle: Math.PI / 2 })];
  const scenePath = join(TMP, 'rotated.excalidraw');
  core.writeScene(scenePath, scene);
  let drawn = null;
  let windowSize = null;
  const runner = (exe, args) => {
    drawn = readFileSync(join(dirname(fileURLToPath(args.at(-1))), 'scene.svg'), 'utf8');
    windowSize = args.find((a) => a.startsWith('--window-size='));
    writeFileSync(args.find((a) => a.startsWith('--screenshot=')).slice('--screenshot='.length), makePng({ alpha: false, w: 130, h: 280 }));
  };
  const status = renderer.run([scenePath, '--out', join(TMP, 'rotated.png'), '--width', '130'], {
    runner, platform: 'linux', env: { PATH: '' }, isExecutable: (p) => p === '/usr/bin/chromium', log: () => {}, error: () => {},
  });
  eq(status, 0, 'the PNG renders');
  assert(drawn.includes('viewBox="35 -115 130 280"'), 'the SVG the browser draws carries the rotated viewport');
  eq(windowSize, '--window-size=130,280', 'and the screenshot is its shape');
});

// A scene file is user input, and the preview is meant to be opened. A
// strokeColor of `#1e1e1e"><script>` used to close the attribute, close the
// element and write its own script, which ran on open - reaching the network
// from a file:// page with the diagram in hand (#150).
test('no scene field can write an attribute or an element into the preview (#150)', () => {
  const payload = '#1e1e1e" /><script>window.PROBE=1</script><path d="';
  // Every field the renderer interpolates, poisoned, beside the benign twin
  // the output is compared against.
  const poison = {
    strokeColor: payload,
    backgroundColor: payload,
    fillStyle: `hachure" x="${payload}`,
    strokeWidth: '1" onload="PROBE',
    strokeStyle: `dashed" onmouseover="PROBE`,
    fontSize: '20" onload="PROBE',
    opacity: '100" onload="PROBE',
    angle: '0.1" onload="PROBE',
    lineHeight: '1.25" onload="PROBE',
  };
  const benign = {
    strokeColor: '#1e1e1e', backgroundColor: '#ffec99', fillStyle: 'hachure',
    strokeWidth: 1, strokeStyle: 'dashed', fontSize: 20, opacity: 100,
    angle: 0.1, lineHeight: 1.25,
  };
  const build = (v) => ({
    type: 'excalidraw',
    version: 2,
    source: 'test',
    appState: { viewBackgroundColor: v === poison ? payload : '#ffffff' },
    elements: [
      { id: 'r', type: 'rectangle', x: 0, y: 0, width: 120, height: 60, seed: 1, ...v },
      { id: 'd', type: 'diamond', x: 0, y: 80, width: 120, height: 60, seed: 2, ...v },
      { id: 'e', type: 'ellipse', x: 0, y: 160, width: 120, height: 60, seed: 3, ...v },
      { id: 'a', type: 'arrow', x: 0, y: 240, width: 100, height: 0, seed: 4,
        points: [[0, 0], [100, 0]], startArrowhead: 'dot', endArrowhead: 'triangle', ...v },
      { id: 't', type: 'text', x: 0, y: 260, width: 120, height: 25, text: 'PROBE_TEXT', seed: 5, ...v },
      { id: 'f', type: 'frame', x: 0, y: 300, width: 200, height: 80, seed: 6, name: payload, ...v },
      { id: 'i', type: 'image', x: 0, y: 400, width: 40, height: 40, fileId: 'one', seed: 7, ...v },
      { id: 'b', type: 'embeddable', x: 0, y: 460, width: 40, height: 40, seed: 8, ...v },
    ],
    files: { one: { dataURL: 'data:image/svg+xml;base64,<script>window.PROBE=1</script>' } },
  });

  const svg = renderer.sceneToSvg(build(poison));
  assert(!/<script/i.test(svg), 'no script element reaches the preview');
  assert(!/\son[a-z]+\s*=/i.test(svg), 'no event-handler attribute reaches the preview');
  // A frame name is a label: it is drawn, escaped, and that is correct. What
  // must never appear is the payload copied through as markup.
  assert(!svg.includes(payload), 'the payload is never written verbatim');
  assert(!/<\/?(script|foreignObject|iframe|use|a)\b/i.test(svg), 'and no element that could carry behaviour');
  assert(!/(NaN|Infinity)/.test(svg), 'and no nonfinite number is written');
  eq(xml.checkXml(svg).ok, true, 'the preview is well-formed XML');

  // The strict check: a rejected value may draw less - no hachure pattern, no
  // rotation - but it must never add one tag or one attribute name the same
  // scene with valid values does not have.
  const skeleton = (text) => {
    const names = new Set();
    for (const [, tag, attrs] of text.matchAll(/<([a-zA-Z][\w:-]*)((?:\s+[\w:-]+="[^"]*")*)/g)) {
      names.add(`<${tag}`);
      for (const [, attr] of attrs.matchAll(/\s([\w:-]+)="/g)) names.add(`${tag}@${attr}`);
    }
    return names;
  };
  const allowed = skeleton(renderer.sceneToSvg(build(benign)));
  const added = [...skeleton(svg)].filter((name) => !allowed.has(name));
  eq(added.join(' '), '', 'no tag or attribute the benign scene does not also have');

  // An image the renderer will not draw is said to be undrawn, not dropped.
  assert(svg.includes('unsupported image'), 'a non-image data URL is refused, visibly');
  assert(renderer.sceneToSvg(build(benign)).includes('PROBE_TEXT'), 'ordinary text still renders');

  // Valid colours in every spelling Excalidraw writes still pass through.
  for (const good of ['#fff', '#1e1e1e', '#1e1e1eff', 'transparent', 'red', 'rgb(30, 30, 30)', 'rgba(30,30,30,.5)']) {
    const one = renderer.sceneToSvg({
      type: 'excalidraw',
      elements: [{ id: 'r', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, seed: 1, strokeColor: good }],
    });
    assert(one.includes(`stroke="${good}"`), `${good} is drawn as given`);
  }
});

// `render --out preview.png` used to exit 0 having written SVG bytes, `--out
// renders` became a file, and `--scale nope` drew NaN dimensions (#39).
test('render checks its arguments before writing, and the extension decides the format (#39)', () => {
  const scenePath = join(TMP, 'render-args.excalidraw');
  core.writeScene(scenePath, built.scene);
  const dir = join(TMP, 'render-args');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const parse = (...args) => renderer.parseRenderArgs([scenePath, ...args]);
  const shape = (o) => JSON.stringify([o.out, o.format]);
  eq(shape(parse()), JSON.stringify([join(TMP, 'render-args.svg'), 'svg']), 'no output flag: <scene>.svg beside the scene');
  eq(shape(parse('--out', join(dir, 'p.png'))), JSON.stringify([join(dir, 'p.png'), 'png']), '--out FILE.png');
  eq(shape(parse('--out', join(dir, 'p.SVG'))), JSON.stringify([join(dir, 'p.SVG'), 'svg']), '--out FILE.SVG');
  eq(shape(parse('--out-dir', dir)), JSON.stringify([join(dir, 'render-args.png'), 'png']), '--out-dir defaults to PNG, like drawio render');
  eq(shape(parse('--out-dir', dir, '--format', 'svg')), JSON.stringify([join(dir, 'render-args.svg'), 'svg']), '--out-dir with --format svg');
  const tuned = parse('--out', 'x.png', '--width', '800', '--scale', '2', '--padding', '0', '--style', 'clean', '--no-sandbox');
  eq(JSON.stringify([tuned.width, tuned.scale, tuned.padding, tuned.style, tuned.noSandbox]), JSON.stringify([800, 2, 0, 'clean', true]), 'values parsed');

  for (const [args, why] of [
    [[], /expected a \.excalidraw scene/],
    [[scenePath, scenePath], /expected one scene, got 2/],
    [[scenePath, '--bogus'], /unknown option --bogus/],
    [[scenePath, '--out'], /--out needs a value/],
    [[scenePath, '--out', 'a.png', '--out', 'b.png'], /--out given twice/],
    [[scenePath, '--out', 'preview.jpg'], /must end in \.svg or \.png/],
    [[scenePath, '--out', 'renders'], /must end in \.svg or \.png/],
    [[scenePath, '--out', dir], /is a directory; use --out-dir/],
    [[scenePath, '--out', 'renders/'], /is a directory; use --out-dir/],
    [[scenePath, '--out', 'a.png', '--out-dir', dir], /not both/],
    [[scenePath, '--format', 'gif'], /--format expects png or svg/],
    [[scenePath, '--out', 'a.png', '--format', 'svg'], /contradicts/],
    [[scenePath, '--scale', 'nope'], /--scale expects a positive number/],
    [[scenePath, '--scale', '0'], /--scale expects a positive number/],
    [[scenePath, '--scale', '-1'], /--scale expects a positive number/],
    [[scenePath, '--padding', '-5'], /--padding expects a non-negative number/],
    [[scenePath, '--out', 'a.png', '--width', '0'], /--width expects/],
    [[scenePath, '--out', 'a.png', '--width', '1.5'], /--width expects/],
    [[scenePath, '--out', 'a.png', '--width', '20000'], /--width expects/],
    [[scenePath, '--style', 'fancy'], /--style expects rough or clean/],
    [[scenePath, '--out', 'a.svg', '--width', '800'], /--width only applies to PNG/],
    [[scenePath, '--out', 'a.svg', '--browser', '/usr/bin/chromium'], /--browser only applies to PNG/],
    [[scenePath, '--background', '"><script>'], /--background expects a colour/],
  ]) {
    let message = '';
    try { renderer.parseRenderArgs(args); } catch (error) { message = error.message; }
    assert(why.test(message), `${JSON.stringify(args.slice(1))} should be refused with ${why}; got: ${message || 'accepted'}`);
  }

  const cli = (...args) => {
    try {
      return { status: 0, stdout: execFileSync(process.execPath, [join(SCRIPTS, 'render-excalidraw.mjs'), ...args], { encoding: 'utf8', stdio: 'pipe' }) };
    } catch (error) {
      return { status: error.status, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
    }
  };
  for (const [args, file] of [
    [['--out', join(dir, 'preview.png'), '--scale', 'nope'], 'preview.png'],
    [['--out', join(dir, 'preview.jpg')], 'preview.jpg'],
    [['--out', join(dir, 'renders')], 'renders'],
  ]) {
    const r = cli(scenePath, ...args);
    eq(r.status, 2, `${args.join(' ')} exits 2`);
    assert(!existsSync(join(dir, file)), `${args.join(' ')} wrote nothing`);
    assert(/usage: render-excalidraw\.mjs/.test(r.stderr), 'and prints the usage');
  }
  const missing = cli(join(dir, 'no-such.excalidraw'));
  eq(missing.status, 2, 'a missing scene exits 2');
  assert(missing.stderr.includes('no scene at'), `a missing scene is named: ${missing.stderr}`);
  const svg = cli(scenePath, '--out', join(dir, 'preview.svg'));
  eq(svg.status, 0, 'an SVG render succeeds');
  eq(JSON.parse(svg.stdout).format, 'svg', 'and reports its format');
  assert(readFileSync(join(dir, 'preview.svg'), 'utf8').startsWith('<?xml'), 'an SVG is written');

  // Markup reads back as text, so an SVG is the one output that invites a
  // report describing a picture nobody looked at. The handover says so, and
  // the PNG's note stays clear of it (#136).
  const svgNote = JSON.parse(svg.stdout).note;
  assert(/not a picture you can look at/.test(svgNote) && /render a PNG/i.test(svgNote),
    `the SVG handover says it cannot be looked at, and what to do instead: ${svgNote}`);
  assert(!/geometry-faithful/.test(svgNote),
    `and does not call an SVG a preview an agent can judge layout from: ${svgNote}`);
});

test('a PNG render proves a real PNG before replacing the previous preview (#39)', () => {
  const scenePath = join(TMP, 'render-png.excalidraw');
  core.writeScene(scenePath, built.scene);
  const dir = join(TMP, 'render-png');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const out = join(dir, 'preview.png');
  const fakePng = (w, h) => makePng({ alpha: false, w, h });
  const shotOf = (args) => args.find((a) => a.startsWith('--screenshot=')).slice('--screenshot='.length);
  const lines = []; const errors = [];
  let seen = null;
  const good = (exe, args) => {
    seen = { exe, args, page: readFileSync(fileURLToPath(args.at(-1)), 'utf8') };
    writeFileSync(shotOf(args), fakePng(800, 311));
  };
  const deps = (runner, extra = {}) => ({
    runner, platform: 'linux', env: { PATH: '' }, isExecutable: (p) => p === '/usr/bin/chromium',
    log: (s) => lines.push(s), error: (s) => errors.push(s), ...extra,
  });

  eq(renderer.run([scenePath, '--out', out, '--width', '800'], deps(good)), 0, `renders: ${errors.join(' | ')}`);
  assert(readFileSync(out).subarray(0, 8).equals(browserLib.PNG_SIGNATURE), 'a PNG is written under the .png name');
  const report = JSON.parse(lines.at(-1));
  eq(JSON.stringify([report.format, report.width, report.height]), JSON.stringify(['png', 800, 311]), 'the report says what was written');
  eq(JSON.stringify(report.browser), JSON.stringify({ path: '/usr/bin/chromium', source: 'install location' }), 'and with which browser');
  eq(seen.exe, '/usr/bin/chromium', 'the located browser is the one run');
  assert(seen.args.includes('--headless=new') && !seen.args.includes('--no-sandbox'), 'headless, with the sandbox kept unless asked');
  const svgSize = /<svg\b[^>]*?\swidth="([\d.]+)"[^>]*?\sheight="([\d.]+)"/.exec(renderer.sceneToSvg(built.scene));
  const tall = Math.round((Math.ceil(Number(svgSize[2])) * 800) / Math.ceil(Number(svgSize[1])));
  assert(seen.args.includes(`--window-size=800,${tall}`) && seen.args.includes('--force-device-scale-factor=1'),
    `the window is the output size at scale factor 1: ${seen.args.join(' ')}`);
  assert(seen.page.includes(`width="800" height="${tall}"`), 'and the SVG is drawn at that size, as vectors');
  const profile = seen.args.find((a) => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  assert(!existsSync(profile) && !existsSync(dirname(profile)), 'the throwaway profile and page are removed');

  const previous = readFileSync(out);
  for (const [why, runner] of [
    ['the browser failed', () => { const e = new Error('crashed'); e.status = 1; throw e; }],
    ['timed out', () => { const e = new Error('spawnSync ETIMEDOUT'); e.code = 'ETIMEDOUT'; throw e; }],
    ['without writing a screenshot', () => {}],
    ['empty or not a PNG', (exe, args) => writeFileSync(shotOf(args), '<?xml version="1.0"?><svg/>')],
    ['empty or not a PNG', (exe, args) => writeFileSync(shotOf(args), '')],
    ['incomplete', (exe, args) => writeFileSync(shotOf(args), fakePng(800, 311).subarray(0, 33))],
    // What the browser printed reaches the message, so a failure on a host
    // nobody can log into still says why.
    ['browser said: no usable sandbox', (exe, args, { log }) => {
      writeFileSync(log, 'no usable sandbox\n');
      const e = new Error('crashed');
      e.status = 1;
      throw e;
    }],
    // Chromium's start-up chatter is dropped, so the reason stays in view, and
    // a sandbox that cannot nest gets the specific way out (#113).
    ['browser said: setuid sandbox: clone() failed: Operation not permitted', (exe, args, { log }) => {
      writeFileSync(log, 'setuid sandbox: clone() failed: Operation not permitted\n'
        + '[0918/203806.293876:ERROR:third_party/crashpad/crashpad/util/file/file_io_posix.cc:145] open /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq: No such file or directory (2)\n'
        + '[0918/203806.293940:ERROR:third_party/crashpad/crashpad/util/file/file_io_posix.cc:145] open /sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq: No such file or directory (2)\n');
      const e = new Error('crashed');
      e.status = 1;
      throw e;
    }],
  ]) {
    errors.length = 0;
    eq(renderer.run([scenePath, '--out', out], deps(runner)), 1, `"${why}" exits 1`);
    assert(errors.join(' ').includes(why), `says "${why}": ${errors.join(' | ')}`);
    assert(readFileSync(out).equals(previous), `"${why}" left the previous preview untouched`);
    if (why.includes('Operation not permitted')) {
      assert(!errors.join(' ').includes('cpufreq'), `start-up chatter is dropped: ${errors.join(' | ')}`);
      assert(errors.join(' ').includes('could not start its own sandbox') && errors.join(' ').includes('retry with --no-sandbox'),
        `a sandbox that cannot nest is named, with the way out: ${errors.join(' | ')}`);
    }
  }
  eq(readdirSync(dir).join(','), 'preview.png', 'no temporary file is left beside the preview');

  // A refused socket() and a sandbox that cannot nest print the same three
  // words. --no-sandbox fixes the second and can do nothing about the first,
  // so the first is sent to SVG rather than round the same loop again - which
  // is what it did inside `claude plugin eval`, twice, before saying nothing
  // at all (#136).
  const denied = (exe, args, { log }) => {
    writeFileSync(log, 'Check failed: . socket() failed: Operation not permitted (1)\n');
    const e = new Error('crashed');
    e.status = 1;
    throw e;
  };
  for (const argv of [[scenePath, '--out', out], [scenePath, '--out', out, '--no-sandbox']]) {
    errors.length = 0;
    eq(renderer.run(argv, deps(denied)), 1, `a denied socket exits 1 (${argv.join(' ')})`);
    const said = errors.join(' ');
    assert(said.includes('socket() failed'), `the browser's own words survive: ${said}`);
    assert(said.includes('--format svg'), `and a way out is named: ${said}`);
    assert(!said.includes('retry with --no-sandbox'),
      `a denied socket is not sent round the --no-sandbox loop: ${said}`);
  }

  errors.length = 0;
  const never = join(dir, 'never.png');
  eq(renderer.run([scenePath, '--out', never], deps(good, { env: { PATH: '/tools' }, isExecutable: () => false })), 1, 'no browser exits 1');
  assert(!existsSync(never), 'and writes nothing');
  const said = errors.join('\n');
  assert(said.includes('tried /tools/chromium') && said.includes('tried /snap/bin/chromium'), `every path tried is listed:\n${said}`);
  assert(said.includes('--format svg') && said.includes('ARKITECT_BROWSER'), `and the ways out are named:\n${said}`);

  errors.length = 0;
  let probes = 0;
  const pinned = deps(good, { env: { ARKITECT_BROWSER: '/pinned/chrome' }, isExecutable: (p) => { probes++; return p === '/usr/bin/chromium'; } });
  eq(renderer.run([scenePath, '--out', never], pinned), 1, 'an unusable pin exits 1');
  eq(probes, 1, 'the pin is probed once and never swapped for another browser');
  assert(errors.join(' ').includes('ARKITECT_BROWSER /pinned/chrome is not executable'), `the pin is named: ${errors.join(' | ')}`);

  eq(renderer.run([scenePath, '--out', out, '--no-sandbox'], deps(good)), 0, '--no-sandbox renders');
  assert(seen.args.includes('--no-sandbox'), '--no-sandbox reaches the browser only when asked');
});

test('browser discovery covers Edge, Chrome and Chromium on every platform, PATH first (#39)', () => {
  const at = (platform, env, winner) => browserLib.locateBrowser(undefined, { platform, env, isExecutable: (p) => p === winner });
  const win = { PATH: 'C:\\Tools', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' };
  for (const p of ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe']) {
    eq(at('win32', win, p).path, p, `Windows finds ${p}`);
  }
  eq(JSON.stringify(at('win32', win, 'C:\\Tools\\msedge.exe')), JSON.stringify({ path: 'C:\\Tools\\msedge.exe', source: 'PATH', tried: ['C:\\Tools\\msedge.exe'] }), 'PATH is tried first');
  eq(at('darwin', { PATH: '' }, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome').source, 'install location', 'macOS Chrome');
  eq(at('darwin', { PATH: '' }, '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge').source, 'install location', 'macOS Edge');
  eq(at('linux', { PATH: '/usr/local/bin' }, '/usr/local/bin/google-chrome').source, 'PATH', 'a Chrome on the Linux PATH');
  eq(at('linux', { PATH: '' }, '/snap/bin/chromium').path, '/snap/bin/chromium', 'snap Chromium');
  // A packaged Chrome or Edge beats Chromium, and Ubuntu's snap wrapper comes
  // last: the snap cannot start inside a sandbox or container (#113).
  const both = (...present) => browserLib.locateBrowser(undefined, { platform: 'linux', env: { PATH: '/usr/bin' }, isExecutable: (p) => present.includes(p) }).path;
  eq(both('/usr/bin/chromium-browser', '/usr/bin/google-chrome'), '/usr/bin/google-chrome', 'Chrome before the chromium-browser wrapper');
  eq(both('/usr/bin/chromium', '/usr/bin/microsoft-edge'), '/usr/bin/microsoft-edge', 'Edge before Chromium');
  eq(both('/usr/bin/chromium-browser', '/usr/bin/chromium'), '/usr/bin/chromium', 'a real Chromium before the snap wrapper');
  const none = at('linux', { PATH: '/a' }, null);
  eq(JSON.stringify([none.path, none.source]), JSON.stringify([null, null]), 'nothing found');
  assert(none.tried.includes('/a/chromium') && none.tried.includes('/opt/google/chrome/chrome'), 'every candidate tried');
  const flag = browserLib.locateBrowser('/flag/chrome', { platform: 'linux', env: { ARKITECT_BROWSER: '/env/chrome' }, isExecutable: (p) => p === '/flag/chrome' });
  eq(JSON.stringify([flag.path, flag.source]), JSON.stringify(['/flag/chrome', '--browser']), '--browser wins over ARKITECT_BROWSER');

  // A snap Chromium has a private /tmp, so it works in its own data directory.
  const home = { HOME: '/home/u' };
  const wrapper = () => '#!/bin/sh\n# transitional package\nexec /snap/bin/chromium "$@"\n';
  const binary = () => '\x7fELF\x02\x01\x01';
  eq(browserLib.workRootFor('/snap/bin/chromium', { platform: 'linux', env: home }), join('/home/u', 'snap', 'chromium', 'common'), 'a snap binary');
  eq(browserLib.workRootFor('/usr/bin/chromium-browser', { platform: 'linux', env: home, readHead: wrapper }), join('/home/u', 'snap', 'chromium', 'common'),
    'an Ubuntu wrapper that execs the snap');
  eq(browserLib.workRootFor('/usr/bin/google-chrome', { platform: 'linux', env: home, readHead: binary }), tmpdir(), 'a real binary uses the temp dir');
  eq(browserLib.workRootFor('/usr/bin/missing', { platform: 'linux', env: home, readHead: () => { throw new Error('ENOENT'); } }), tmpdir(), 'an unreadable path uses the temp dir');
  eq(browserLib.workRootFor('/snap/bin/chromium', { platform: 'darwin', env: home }), tmpdir(), 'only Linux has snaps');

  // The page, profile and screenshot live in that directory and are removed from it.
  const root = join(TMP, 'render-work-root');
  rmSync(root, { recursive: true, force: true });
  let seenArgs = [];
  const svg = renderer.sceneToSvg(built.scene);
  browserLib.rasteriseSvg(svg, { browser: '/snap/bin/chromium', width: 300, workRoot: root, runner: (exe, args) => {
    seenArgs = args;
    const shot = args.find((a) => a.startsWith('--screenshot=')).slice('--screenshot='.length);
    writeFileSync(shot, makePng({ alpha: false }));
  } });
  const profile = seenArgs.find((a) => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  assert(profile.startsWith(root), `the profile is inside the work root: ${profile}`);
  eq(readdirSync(root).length, 0, 'and nothing is left there afterwards');

  let tooTall = '';
  try {
    browserLib.rasteriseSvg('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="1000"></svg>',
      { browser: '/snap/bin/chromium', width: 1600, workRoot: root, runner: () => { throw new Error('the browser must not start'); } });
  } catch (error) { tooTall = error.message; }
  assert(/past Chromium's 16000px limit; use a smaller --width/.test(tooTall), `an impossible screenshot is refused before the browser starts: ${tooTall}`);

  // A profile a helper will not let go of never fails a render that already has
  // its PNG; on CI this surfaced as ENOTEMPTY from the cleanup.
  const kept = browserLib.rasteriseSvg(svg, {
    browser: '/snap/bin/chromium', width: 300, workRoot: root,
    runner: (exe, args) => {
      const shot = args.find((a) => a.startsWith('--screenshot=')).slice('--screenshot='.length);
      writeFileSync(shot, makePng({ alpha: false }));
    },
    remove: () => { const e = new Error("ENOTEMPTY: directory not empty, rmdir 'profile/Default'"); e.code = 'ENOTEMPTY'; throw e; },
  });
  assert(kept.bytes.subarray(0, 8).equals(browserLib.PNG_SIGNATURE), 'the PNG is returned even when its work directory will not delete');
  rmSync(root, { recursive: true, force: true });
});

test('browser supervision finishes a complete screenshot without waiting for browser shutdown (#39)', () => {
  const dir = join(TMP, 'browser-process');
  mkdirSync(dir, { recursive: true });
  const png = join(dir, 'input.png');
  const screenshot = join(dir, 'shot.png');
  const log = join(dir, 'browser.log');
  const pidFile = join(dir, 'browser.pid');
  const fixture = join(dir, 'browser.mjs');
  writeFileSync(png, makePng({ alpha: false }));
  writeFileSync(fixture, `
    import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
    const [mode, input, shot, pidFile] = process.argv.slice(2);
    writeFileSync(pidFile, String(process.pid));
    const bytes = readFileSync(input);
    if (mode === 'crash') process.exit(7);
    if (mode === 'exit') { writeFileSync(shot, bytes); process.exit(0); }
    if (mode === 'complete') writeFileSync(shot, bytes);
    if (mode === 'partial' || mode === 'chunks') writeFileSync(shot, bytes.subarray(0, 33));
    if (mode === 'chunks') setTimeout(() => appendFileSync(shot, bytes.subarray(33)), 400);
    setInterval(() => {}, 1000);
  `);
  for (const mode of ['complete', 'chunks', 'exit', 'partial', 'missing', 'crash']) {
    rmSync(screenshot, { force: true });
    let error;
    try {
      browserLib.runBrowser(process.execPath, [fixture, mode, png, screenshot, pidFile], { timeout: 2000, log, screenshot });
    } catch (e) { error = e; }
    if (mode === 'partial' || mode === 'missing') eq(error?.code, 'ETIMEDOUT', `${mode} cannot finish a render`);
    else if (mode === 'crash') eq(error?.status, 7, 'a crash still fails');
    else {
      assert(!error, `${mode} completes without a timeout: ${error?.message}`);
      assert(readFileSync(screenshot).equals(readFileSync(png)), `${mode} keeps all PNG bytes`);
    }
    const pid = Number(readFileSync(pidFile, 'utf8'));
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { /* exited */ }
    assert(!alive, `${mode} leaves no browser process running`);
  }
});

// The process started can hand the work to another and exit 0 first. The
// supervisor called that finished, so the render failed and the PNG turned up a
// moment later (#492). A writer left in the browser's own process group must
// outlive that exit too: on Linux and macOS the group is killed once the
// supervisor is done.
test('a browser that exits before its screenshot is written is waited for (#492)', () => {
  const dir = join(TMP, 'browser-handoff');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const png = join(dir, 'input.png');
  const fixture = join(dir, 'launcher.mjs');
  writeFileSync(png, makePng({ alpha: false }));
  writeFileSync(fixture, `
    import { spawn } from 'node:child_process';
    const [mode, input, ...args] = process.argv.slice(2);
    const shot = args.find((a) => a.startsWith('--screenshot=')).slice('--screenshot='.length);
    const writer = 'setTimeout(() => require("fs").copyFileSync(process.argv[1], process.argv[2]), 600)';
    if (mode !== 'never') spawn(process.execPath, ['-e', writer, input, shot], { detached: mode === 'detached', stdio: 'ignore' }).unref();
  `);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"></svg>';
  const render = (mode) => browserLib.rasteriseSvg(svg, {
    browser: 'stand-in', width: 100, workRoot: dir,
    runner: (exe, args, options) => browserLib.runBrowser(process.execPath, [fixture, mode, png, ...args], options),
  });
  // Windows ends a child that is not detached along with the node process that
  // started it, so only the other two hosts have the second shape to stand in for.
  for (const mode of process.platform === 'win32' ? ['detached'] : ['detached', 'same-group']) {
    assert(render(mode).bytes.equals(readFileSync(png)), `${mode}: the PNG written after the exit is the one returned`);
  }
  let error = '';
  const started = Date.now();
  try { render('never'); } catch (e) { error = e.message; }
  assert(error.includes('exited without writing a screenshot'), `an exit with no PNG still fails: ${error}`);
  assert(Date.now() - started < 60000, 'after a short wait, not the whole render timeout');
});

// Runs wherever a Chromium-based browser is installed, which includes every CI
// runner; elsewhere it says so and passes, so the skip count stays exact.
test('a real local browser renders a real PNG where one is installed (#39)', () => {
  const found = browserLib.locateBrowser();
  if (!found.path) {
    console.log(`      (no Edge, Chrome or Chromium here; tried ${found.tried.length} paths)`);
    return;
  }
  const scenePath = join(TMP, 'render-real.excalidraw');
  core.writeScene(scenePath, built.scene);
  const out = join(TMP, 'render-real', 'preview.png');
  const lines = []; const errors = [];
  const sandbox = process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : [];
  eq(renderer.run([scenePath, '--out', out, '--width', '600', ...sandbox], { log: (s) => lines.push(s), error: (s) => errors.push(s) }), 0,
    `render with ${found.path}: ${errors.join(' | ')}`);
  const bytes = readFileSync(out);
  assert(bytes.subarray(0, 8).equals(browserLib.PNG_SIGNATURE), 'a real PNG signature');
  assert(Math.abs(bytes.readUInt32BE(16) - 600) <= 2, `600px wide, got ${bytes.readUInt32BE(16)}`);
  assert(bytes.length > 2000, `a drawing, not a blank page (${bytes.length} bytes)`);
});

// ------------------------------------------------------------- analysis

test('analysis emits structure and style but never element text', () => {
  const a = analyzer.analyzeScene(built.scene);
  const raw = JSON.stringify(a);
  for (const el of built.scene.elements) {
    if (el.type !== 'text' || !el.text || el.text.length < 5) continue;
    assert(!raw.includes(el.text), `analysis leaked the label "${el.text}"`);
  }
  assert(!raw.includes('data:image'), 'analysis leaked an image payload');
  assert(a.counts.elements > 0 && a.style.strokeColor && a.geometry.canvas, 'analysis is populated');
});

test('every convention says what it rests on, and claims no evidence it lacks', () => {
  const rec = JSON.parse(readFileSync(join(SKILL, 'references', 'source-analysis.json'), 'utf8'));
  assert(rec.conventions.length > 0, 'conventions listed');
  for (const c of rec.conventions) {
    if (c.confidence === 'default') {
      assert(c.basis, `${c.id} must say what it rests on`);
      eq(c.evidence.n, 0, `${c.id} must not claim evidence`);
    } else {
      assert(c.evidence.n > 0 && c.evidence.total >= c.evidence.n,
        `${c.id} claims confidence ${c.confidence} but its counts do not support it`);
      assert(c.observed !== null && c.observed !== undefined, `${c.id} must name what was observed`);
    }
  }
  eq(rec.corpus.files, rec.sources.length, 'one digest per source file');
});

// The guide must not describe defaults as learned style, and must not keep
// calling itself a default once a corpus exists. The record decides which.
test('the style guide matches the state of the corpus', () => {
  const rec = JSON.parse(readFileSync(join(SKILL, 'references', 'source-analysis.json'), 'utf8'));
  const guide = readFileSync(join(SKILL, 'references', 'style-guide.md'), 'utf8');
  const banner = /defaults, not observations/i.test(guide);
  if (rec.corpus.files === 0) {
    assert(banner, 'with no corpus the guide must say it is a default');
  } else {
    assert(!banner, 'the corpus is not empty, so the defaults banner is now false');
    assert(guide.includes(String(rec.corpus.files)), 'the guide should cite the corpus size');
  }
});

// Elbow arrows are routed by the app, which is fussy about the fields it finds.
// The reference corpus contains arrows the app itself wrote; compare against
// those rather than guessing.
sourceTest('generated elbow arrows carry the fields the app writes', () => {
  if (!haveSources) return 'skip';
  let reference = null;
  for (const p of sourceList) {
    const scene = JSON.parse(readFileSync(p, 'utf8'));
    reference = scene.elements.find((el) => el.type === 'arrow' && el.elbowed && !el.isDeleted);
    if (reference) break;
  }
  if (!reference) return 'skip';

  const mine = core.arrow({ points: [[0, 0], [80, 0]], elbowed: true });
  // `index` is the fractional z-order key, assigned by reindex() at write time
  // once the element's position in the scene is known.
  const assignedOnWrite = new Set(['index']);
  for (const key of Object.keys(reference)) {
    if (assignedOnWrite.has(key)) continue;
    assert(key in mine, `an app-written elbow arrow has "${key}" and ours does not`);
  }
  eq(mine.roundness, null, 'an elbow arrow must have roundness null');
  eq(mine.elbowed, true, 'elbowed flag');
  for (const key of ['fixedSegments', 'startIsSpecial', 'endIsSpecial']) {
    eq(mine[key], null, `${key} defaults to null`);
  }
});

test('a bound elbow arrow names the edge it leaves from', () => {
  const a = core.rectangle({ x: 0, y: 0, width: 100, height: 60 });
  const b = core.rectangle({ x: 300, y: 0, width: 100, height: 60 });
  const arr = core.arrow({ points: [[0, 0], [200, 0]], elbowed: true });
  core.bindArrow(arr, a, b, { fixedPoints: [core.EDGE_POINT.right, core.EDGE_POINT.left] });
  eq(JSON.stringify(arr.startBinding.fixedPoint), '[1,0.5]', 'start edge point');
  eq(JSON.stringify(arr.endBinding.fixedPoint), '[0,0.5]', 'end edge point');
  // Without fixedPoints the key must be absent, not null: a straight arrow
  // that carries the field is treated as elbowed by the app.
  const plain = core.arrow({ points: [[0, 0], [200, 0]] });
  core.bindArrow(plain, a, b);
  assert(!('fixedPoint' in plain.startBinding), 'a plain arrow carries no fixedPoint');
});

sourceTest('reference scenes summarize without their text reaching the record', () => {
  if (!haveSources) return 'skip';
  for (const p of sourceList) {
    const before = createHash('sha256').update(readFileSync(p)).digest('hex');
    const a = analyzer.analyzeScene(JSON.parse(readFileSync(p, 'utf8')), { name: 'x' });
    assert(a.counts.elements > 0, `${'<source>'} produced no elements`);
    const after = createHash('sha256').update(readFileSync(p)).digest('hex');
    eq(after, before, 'analysis must not modify the source');
  }
});

// ------------------------------------------------------------- redaction

const COMMON = new Set(('the a an and or of to in for with from by on at is are be this that it as excalidraw '
  + 'archkit icon icons library libraries scene scenes element elements node nodes edge edges arrow arrows text '
  + 'label labels style styles colour color stroke fill font size width height diagram diagrams architecture '
  + 'system systems service services data flow flows store storage process boundary frame group build render '
  + 'validate analyze docker container skill skills plugin script scripts test tests true false null json svg png '
  + 'http https localhost node npm git').split(' '));

function tokenize(s) {
  return String(s).toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? [];
}

// Identifier-shaped tokens only: a digit, an underscore, or two or more hyphens.
// Guarding every English word that appears in a label would flag ordinary prose
// and make the check useless.
function sensitiveTokens(s) {
  const out = new Set();
  for (const t of tokenize(s)) {
    if (COMMON.has(t)) continue;
    if (/\d/.test(t) || t.includes('_') || (t.match(/-/g) ?? []).length >= 2) out.add(t);
  }
  for (const m of String(s).matchAll(/\b[A-Z]{3,}\b/g)) out.add(m[0].toLowerCase());
  return out;
}

// The salt is a constant, not a secret: it only stops an accidental collision
// with some other digest list. That is also why sensitive-tokens.sha256 is
// gitignored - with the salt in the open, committing the digests would let
// anyone confirm a guessed name against a local reference corpus.
const SALT = 'arkitect-excalidraw-redaction-v1';
const hashToken = (t) => createHash('sha256').update(SALT + t).digest('hex').slice(0, 16);

// The icon and library folders are other people's bytes, verified by digest
// elsewhere, and too heavy to tokenize.
const repoTextFiles = () => repoFiles(ROOT, ({ rel, name }) => {
  const dirs = rel.split('/');
  return !dirs.includes('icons') && !dirs.includes('libraries')
    && /\.(md|json|mjs|ps1|yaml|yml|txt|excalidraw|excalidrawlib)$/.test(name);
});

sourceTest('no string from a reference scene leaks into the repository', () => {
  const hashFile = join(HERE, 'sensitive-tokens.excalidraw.sha256');
  let digests;

  if (haveSources) {
    const sensitive = new Set();
    for (const p of sourceList) {
      const scene = JSON.parse(readFileSync(p, 'utf8'));
      for (const el of scene.elements ?? []) {
        if (el.text) for (const t of sensitiveTokens(el.text)) sensitive.add(t);
        if (el.name) for (const t of sensitiveTokens(el.name)) sensitive.add(t);
        if (el.link) for (const t of sensitiveTokens(el.link)) sensitive.add(t);
      }
      // Path components carry customer and project names. Split on separators as
      // well as slashes, so a hyphenated directory yields its codename alone.
      for (const t of sensitiveTokens(p.replace(/[\\/]/g, ' '))) sensitive.add(t);
      for (const t of sensitiveTokens(p.replace(/[\\/.\-_]/g, ' '))) sensitive.add(t);
    }
    assert(sensitive.size > 0, 'derived sensitive-token set is empty - the tokenizer is broken');

    // Subtract whatever the repository already says. The corpus is full of
    // ordinary technical vocabulary - API, LOAD, TRANSFORM, aws - which is also
    // all over the docs, and guarding those would only produce noise. What this
    // check is for is a distinctive string arriving later: a customer name, a
    // codename, a hostname. So baseline against the repo as it stands, and
    // union with the digests already recorded, so a token once judged sensitive
    // stays guarded even if it turns up in the repo on a later run.
    const alreadyPublic = new Set();
    for (const f of repoTextFiles()) {
      if (f === hashFile) continue;
      for (const t of tokenize(readFileSync(f, 'utf8'))) alreadyPublic.add(t);
    }
    const previous = existsSync(hashFile)
      ? readFileSync(hashFile, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))
      : [];
    const fresh = [...sensitive].filter((t) => !alreadyPublic.has(t)).map(hashToken);
    const union = [...new Set([...previous, ...fresh])].sort();
    writeFileSync(hashFile,
      '# Salted SHA-256 prefixes of tokens that must never appear in this repo.\n'
      + '# Regenerated by tests/run-tests.mjs when local reference sources are present:\n'
      + `# ${sensitive.size} identifier-shaped tokens seen in the corpus, ${union.length} guarded\n`
      + '# (the rest are words the repository already uses in its own prose).\n'
      + union.join('\n') + '\n');
  } else if (!existsSync(hashFile)) {
    return 'skip';
  }

  digests = new Set(readFileSync(hashFile, 'utf8').split('\n').filter((l) => l && !l.startsWith('#')));
  if (!digests.size) return 'skip';

  const hits = [];
  for (const f of repoTextFiles()) {
    if (f === hashFile) continue;
    for (const t of new Set(tokenize(readFileSync(f, 'utf8')))) {
      if (digests.has(hashToken(t))) hits.push(`${relative(ROOT, f)}: "${t}"`);
    }
  }
  assert(hits.length === 0, `sensitive strings leaked into the repo:\n        ${hits.slice(0, 20).join('\n        ')}`);
});

// ------------------------------------------------------------- plugin shape

test('plugin manifest and the three Excalidraw skills are well formed', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  eq(manifest.name, 'arkitect', 'plugin name');
  assert(manifest.description && manifest.description.length > 20, 'plugin description');

  const main = readFileSync(join(SKILL, 'SKILL.md'), 'utf8');
  const learn = readFileSync(join(ROOT, 'skills', 'learn-excalidraw-style', 'SKILL.md'), 'utf8');
  const apply = readFileSync(join(ROOT, 'skills', 'apply-excalidraw-style', 'SKILL.md'), 'utf8');
  assert([main, learn, apply].every((md) => /^---\r?\n/.test(md)), 'skills need YAML frontmatter');
  assert(main.includes('name: arkitect-excalidraw'), 'main skill name');
  assert(learn.includes('name: learn-excalidraw-style'), 'learning skill name');
  assert(apply.includes('name: apply-excalidraw-style'), 'apply skill name');
  assert(learn.includes('disable-model-invocation: true'), 'learning skill must be user-invoked only');
  assert(apply.includes('disable-model-invocation: true'), 'apply skill must be user-invoked only');
  assert(!main.includes('disable-model-invocation'), 'main skill must stay model-invocable');
  assert(main.includes('${CLAUDE_PLUGIN_ROOT}'), 'main skill should use ${CLAUDE_PLUGIN_ROOT}');
  assert(![main, learn, apply].some((md) => /C:\\Users/i.test(md)), 'skills must not hard-code install paths');
});

test('scripts avoid hard-coded absolute paths', () => {
  const files = readdirSync(SCRIPTS).filter((n) => n.endsWith('.mjs') || n.endsWith('.ps1'));
  for (const f of files) {
    const s = readFileSync(join(SCRIPTS, f), 'utf8');
    assert(!/C:[\\/]Users/i.test(s), `${f} hard-codes a user path`);
  }
  const lib = readdirSync(join(SCRIPTS, 'lib'));
  for (const f of lib) {
    assert(!/C:[\\/]Users/i.test(readFileSync(join(SCRIPTS, 'lib', f), 'utf8')), `lib/${f} hard-codes a user path`);
  }
});

// A committed example and a rebuild of its spec are compared through a
// projection (#50). Excalidraw draws fresh ids, seeds, nonces and timestamps on
// every build, so those are dropped; everything that shows is kept: type,
// geometry, points, stroke, fill, font, text, bindings and containers resolved to
// element positions, groups by first appearance, and embedded files by hash.
const VOLATILE_FIELDS = new Set(['id', 'seed', 'versionNonce', 'updated', 'index']);
const roundDeep = (v) => (typeof v === 'number' ? Math.round(v * 100) / 100
  : Array.isArray(v) ? v.map(roundDeep)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, roundDeep(v[k])])) : v);
const payloadHash = (f) => `${f.mimeType}:${createHash('sha256').update(String(f.dataURL)).digest('hex').slice(0, 16)}`;

function projectScene(scene) {
  const elements = scene.elements ?? [];
  const position = new Map(elements.map((e, i) => [e.id, `@${i}`]));
  const groups = new Map();
  const group = (g) => { if (!groups.has(g)) groups.set(g, `g${groups.size}`); return groups.get(g); };
  const ref = (id) => (id == null ? id : position.get(id) ?? 'dangling');
  const file = (id) => (scene.files?.[id] ? payloadHash(scene.files[id]) : 'missing');
  return {
    type: scene.type,
    version: scene.version,
    appState: roundDeep(scene.appState ?? {}),
    files: Object.values(scene.files ?? {}).map(payloadHash).sort(),
    elements: elements.map((e) => Object.fromEntries(Object.keys(e).sort().filter((k) => !VOLATILE_FIELDS.has(k)).map((k) => {
      const v = e[k];
      if (k === 'containerId' || k === 'frameId') return [k, ref(v)];
      if (k === 'groupIds') return [k, v.map(group)];
      if (k === 'boundElements') return [k, v && v.map((b) => ({ type: b.type, id: ref(b.id) }))];
      if (k === 'startBinding' || k === 'endBinding') return [k, v && { ...roundDeep(v), elementId: ref(v.elementId) }];
      if (k === 'fileId') return [k, file(v)];
      return [k, roundDeep(v)];
    }))),
  };
}

// The first thing that differs, named precisely enough to act on, or null.
function firstDifference(committed, rebuilt) {
  for (const key of ['type', 'version', 'appState', 'files']) {
    if (JSON.stringify(committed[key]) !== JSON.stringify(rebuilt[key])) {
      return `${key}: ${JSON.stringify(committed[key]).slice(0, 80)} in the committed scene, ${JSON.stringify(rebuilt[key]).slice(0, 80)} rebuilt`;
    }
  }
  const count = Math.max(committed.elements.length, rebuilt.elements.length);
  for (let i = 0; i < count; i++) {
    const a = committed.elements[i];
    const b = rebuilt.elements[i];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    if (!a || !b) return `element ${i}: only in the ${a ? 'committed scene' : 'rebuild'}`;
    const key = [...new Set([...Object.keys(a), ...Object.keys(b)])].find((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
    const label = a.text ? ` "${String(a.text).slice(0, 30)}"` : '';
    return `element ${i} (${a.type}${label}): ${key} ${JSON.stringify(a[key])?.slice(0, 80)} in the committed scene, ${JSON.stringify(b[key])?.slice(0, 80)} rebuilt`;
  }
  return null;
}

test('the example freshness check sees a moved caption or a changed mark, not new ids (#50)', () => {
  const scene = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', 'aws-data-platform.excalidraw'), 'utf8'));
  const base = projectScene(scene);
  const copy = () => JSON.parse(JSON.stringify(scene));

  // Every random field redrawn and every id renamed consistently: nothing shows.
  const reissued = copy();
  const renamed = (id) => `renamed-${id}`;
  for (const e of reissued.elements) {
    e.id = renamed(e.id);
    e.seed += 1;
    e.versionNonce += 1;
    e.updated += 1000;
    if (e.index) e.index = `${e.index}0`;
    e.groupIds = (e.groupIds ?? []).map(renamed);
    if (e.containerId) e.containerId = renamed(e.containerId);
    if (e.frameId) e.frameId = renamed(e.frameId);
    if (e.boundElements) e.boundElements = e.boundElements.map((bound) => ({ ...bound, id: renamed(bound.id) }));
    for (const end of ['startBinding', 'endBinding']) if (e[end]) e[end] = { ...e[end], elementId: renamed(e[end].elementId) };
  }
  eq(firstDifference(base, projectScene(reissued)), null, 'new ids, seeds, nonces, timestamps and index keys are not drift');

  // One caption four pixels lower: the element count is unchanged, and it is drift.
  const moved = copy();
  const caption = moved.elements.findIndex((e) => e.type === 'text');
  moved.elements[caption].y += 4;
  const found = firstDifference(base, projectScene(moved));
  assert(found?.startsWith(`element ${caption} (text`) && found.includes(': y '), `a moved caption was not named: ${found}`);

  // A different embedded mark behind the same element.
  const withFiles = builder.buildDiagram(JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', 'shared-icon-packs.spec.json'), 'utf8'))).scene;
  const swapped = JSON.parse(JSON.stringify(withFiles));
  const [fileId] = Object.keys(swapped.files);
  assert(fileId, 'the shared-pack example embeds files');
  swapped.files[fileId].dataURL = swapped.files[fileId].dataURL.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
  const swap = firstDifference(projectScene(withFiles), projectScene(swapped));
  assert(swap?.startsWith('files'), `a changed embedded file was not named: ${swap}`);
});

// The committed examples build with one fixed seed, so an unchanged spec
// rebuilds to the same bytes and a one-field change rewrites that field, not
// every stroke and id (#407). The projection above still names what drifted.
const TEMPLATE_SEED = 1;
const rebuildHint = (name) => `node bin/arkitect.mjs excalidraw build skills/arkitect-excalidraw/assets/templates/${name}.spec.json `
  + `--out <tmp> --defaults --seed ${TEMPLATE_SEED}`;

// The agent reads the first two before it writes a spec, and the README prints the
// third above its picture (#500), so a stale one teaches the wrong thing. The PNG
// matters as much as the JSON here: it is the thing that actually gets looked at.
const COMMITTED_EXAMPLES = ['starter-architecture', 'aws-data-platform', 'readme-example'];
for (const name of COMMITTED_EXAMPLES) {
  test(`the ${name} example is committed, valid and matches its spec`, () => {
    const specPath = join(SKILL, 'assets', 'templates', `${name}.spec.json`);
    const scenePath = join(SKILL, 'assets', 'templates', `${name}.excalidraw`);
    const pngPath = join(SKILL, 'assets', 'templates', `${name}.png`);
    assert(existsSync(specPath) && existsSync(scenePath), 'both the spec and the built scene ship');
    assert(existsSync(pngPath), 'a rendered PNG ships beside the scene');
    const r = validator.validateFile(scenePath);
    assert(r.ok, `${name} scene errors: ${r.errors.join('; ')}`);
    const spec = JSON.parse(readFileSync(specPath, 'utf8'));
    const rebuilt = builder.buildDiagram(spec, { seed: TEMPLATE_SEED });
    const drift = firstDifference(projectScene(JSON.parse(readFileSync(scenePath, 'utf8'))), projectScene(rebuilt.scene));
    assert(!drift, `the committed ${name}.excalidraw is stale at ${drift}. Rebuild it (${rebuildHint(name)}), copy it over, `
      + `and re-render ${name}.png in the same pull request.`);
    mkdirSync(TMP, { recursive: true });
    const seeded = core.writeScene(join(TMP, `${name}.seeded.excalidraw`), rebuilt.scene);
    assert(readFileSync(seeded, 'utf8') === readFileSync(scenePath, 'utf8'),
      `the committed ${name}.excalidraw draws what its spec does, but not with seed ${TEMPLATE_SEED}, so its next rebuild `
      + `redraws every stroke. Rebuild it (${rebuildHint(name)}), copy it over, and re-render ${name}.png.`);
    assert(!rebuilt.report.missingIcons.length,
      `${name} has unresolved icons: ${rebuilt.report.missingIcons.join(', ')}`);
    assert(!rebuilt.report.unknownKinds.length,
      `${name} uses kinds the builder does not know: ${rebuilt.report.unknownKinds.map((u) => `${u.field}=${u.value}`).join(', ')}`);
  });
}

// Learning builds this install's own record outside the plugin (#89). Only an
// explicit --out writes anywhere else, which is how a maintainer rebuilds the
// shipped record.
test('learning writes your record to the store, and elsewhere only by --out (#89)', () => {
  const home = process.env.ARKITECT_HOME;
  rmSync(home, { recursive: true, force: true });
  const shipped = join(SKILL, 'references', 'source-analysis.json');
  const before = readFileSync(shipped);
  const scene = join(SKILL, 'assets', 'templates', 'starter-architecture.excalidraw');
  eq(JSON.parse(node('build-knowledge.mjs', ['--print'])).record, shipped, 'with no record of your own, --print shows the shipped one');
  const elsewhere = join(TMP, 'maintainer', 'record.json');
  const wrote = JSON.parse(node('build-knowledge.mjs', ['--sources', scene, '--out', elsewhere]));
  eq(wrote.wrote, elsewhere, '--out after the sources is where the record goes');
  eq(wrote.corpus.files, 1, 'and its value is not read as a second scene');
  node('build-knowledge.mjs', ['--sources', scene]);
  const own = join(home, 'excalidraw', 'source-analysis.json');
  assert(existsSync(own), 'by default the record goes to the store');
  eq(JSON.parse(readFileSync(join(home, 'excalidraw', 'sources.json'), 'utf8')).files[0], scene, 'with the designated paths beside it');
  eq(JSON.parse(node('build-knowledge.mjs', ['--print'])).record, own, 'and --print shows it once it exists');
  assert(before.equals(readFileSync(shipped)), 'the shipped record is untouched');
  rmSync(home, { recursive: true, force: true });
});

// `learn --sources x --help` used to ignore the --help, do the learn, and
// replace a record the caller only meant to read the usage for (#151).
test('learning checks its arguments before it reads or writes anything (#151)', () => {
  const home = process.env.ARKITECT_HOME;
  const store = join(home, 'excalidraw');
  const scene = join(SKILL, 'assets', 'templates', 'starter-architecture.excalidraw');
  const learn = (...args) => spawnSync(process.execPath, [join(SCRIPTS, 'build-knowledge.mjs'), ...args], { encoding: 'utf8' });
  rmSync(home, { recursive: true, force: true });
  mkdirSync(store, { recursive: true });
  const record = join(store, 'source-analysis.json');
  const sources = join(store, 'sources.json');
  const sentinel = () => {
    writeFileSync(record, 'SENTINEL-RECORD');
    writeFileSync(sources, 'SENTINEL-SOURCES');
  };
  const untouched = (what) => {
    eq(readFileSync(record, 'utf8'), 'SENTINEL-RECORD', `${what}: the record is untouched`);
    eq(readFileSync(sources, 'utf8'), 'SENTINEL-SOURCES', `${what}: the source list is untouched`);
  };

  for (const args of [
    ['--sources', scene, '--help'],
    ['--help', '--sources', scene],
    ['--sources', scene, '--merge', '-h'],
  ]) {
    sentinel();
    const r = learn(...args);
    eq(r.status, 0, `${args.join(' ')} exits 0`);
    assert(r.stdout.includes('usage: build-knowledge.mjs'), `${args.join(' ')} prints the usage`);
    assert(!r.stdout.includes('"wrote"'), `${args.join(' ')} does not learn`);
    untouched(args.join(' '));
  }

  for (const [args, said] of [
    [['--sources', scene, '--nope'], 'unknown option --nope'],
    [['--sources', scene, '--out'], '--out needs a value'],
    [['--sources', scene, '--out', 'a', '--out', 'b'], '--out given more than once'],
    [['--sources', '--merge'], '--sources needs at least one value'],
    [['--merge'], '--sources needs at least one file'],
    [['stray.excalidraw', '--sources', scene], 'unexpected argument stray.excalidraw'],
    [['--sources', join(TMP, 'not-here.excalidraw')], 'no such file'],
    // Two modes at once had no answer; it used to pick one silently.
    [['--print', '--baseline'], '--print only reads a record'],
    [['--print', '--sources', scene], '--print only reads a record'],
    [['--baseline', '--sources', scene], '--baseline writes the defaults record'],
    [['--baseline', '--merge'], '--baseline writes the defaults record'],
  ]) {
    sentinel();
    const r = learn(...args);
    eq(r.status, 2, `${args.join(' ')} is a usage error`);
    assert(r.stderr.includes(said), `${args.join(' ')} says "${said}", got "${r.stderr.trim()}"`);
    untouched(args.join(' '));
  }

  // The three supported modes still do what they did.
  rmSync(home, { recursive: true, force: true });
  eq(learn('--sources', scene).status, 0, 'a plain learn still works');
  eq(learn('--sources', scene, '--merge').status, 0, 'and --merge still works');
  eq(JSON.parse(readFileSync(join(store, 'source-analysis.json'), 'utf8')).version, 2, 'the merge counted as a second version');
  eq(learn('--print').status, 0, '--print still reads the record');
  const baseline = learn('--baseline');
  eq(baseline.status, 0, '--baseline still writes the defaults record');
  eq(JSON.parse(readFileSync(join(store, 'source-analysis.json'), 'utf8')).version, 0, 'as version 0');
  rmSync(home, { recursive: true, force: true });
});

// ------------------------------------------------------------- per-install style (#90)

const OWN_STORE = join(process.env.ARKITECT_HOME, 'excalidraw');
const OVERRIDES = join(OWN_STORE, 'style-overrides.json');
const TEMPLATES = join(SKILL, 'assets', 'templates');
const STARTER_SPEC = join(TEMPLATES, 'starter-architecture.spec.json');
const STARTER = join(TEMPLATES, 'starter-architecture.excalidraw');
const clearStore = () => rmSync(process.env.ARKITECT_HOME, { recursive: true, force: true });
const plantOverride = (value) => {
  mkdirSync(OWN_STORE, { recursive: true });
  writeFileSync(OVERRIDES, typeof value === 'string' ? value : JSON.stringify(value));
};
const buildCli = (...args) => spawnSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const toolCli = (script, ...args) => spawnSync(process.execPath, [join(SCRIPTS, script), ...args], { encoding: 'utf8' });
// The first projected difference from a committed scene, or null (#50).
const driftFrom = (committedPath, scene) => firstDifference(projectScene(JSON.parse(readFileSync(committedPath, 'utf8'))), projectScene(scene));
const readScene = (path) => JSON.parse(readFileSync(path, 'utf8'));
const QUERY = { color: '#f08c00', strokeStyle: 'solid', width: 2, meaning: 'SQL query' };
const PERSONAL = {
  schemaVersion: 1,
  engine: 'excalidraw',
  tokens: { rounded: false, fillStyle: 'hachure', boundaryStroke: 'dotted', edgeColor: '#343a40' },
  edgeKinds: { flow: { meaning: 'trigger' }, query: QUERY },
};
const convention = (id, observed, n, total) => ({ id, observed, evidence: { n, total, share: n / total }, confidence: 'recorded' });

// Every shared mark's sha256, source pin and licence, once per node, made the
// gallery's build report 10 KB in a build-look-fix loop; the report step asks
// for the ref and pack only (#386).
test('a build report names each shared mark by ref and pack, its source only with --verbose (#386)', () => {
  const spec = join(SKILL, 'assets/templates/shared-icon-packs.spec.json');
  const out = join(TMP, 'shared-icon-packs-386.excalidraw');
  const gallery = buildCli(join(SKILL, 'assets/templates/shared-icon-gallery.spec.json'), '--out', out, '--defaults');
  eq(gallery.status, 0, `build: ${gallery.stderr}`);
  // The 4 KB is what #386 set for the keys it measured. `todo` (#437) repeats
  // the gallery's one note and adds nothing of its own.
  const { validate, todo, ...measured } = JSON.parse(gallery.stdout);
  assert(JSON.stringify(measured, null, 2).length < 4096, `the gallery report is ${JSON.stringify(measured, null, 2).length} B`);
  eq(JSON.stringify(todo), JSON.stringify(measured.notes.map((n) => `notes: ${n}`)), 'the gallery\'s todo is its note');
  eq(validate, 'PASS', 'and validate passes it');
  const report = JSON.parse(buildCli(spec, '--out', out, '--defaults').stdout);
  assert(!/sha256|licence/.test(JSON.stringify(report)), 'no hash or licence without --verbose');
  eq(report.icons.embedded.find((i) => i.ref === 'drawio:databases/postgresql')?.pack, 'databases', 'each mark names its pack');
  const verbose = JSON.parse(buildCli(spec, '--out', out, '--defaults', '--verbose').stdout);
  const refs = [...new Set(verbose.icons.embedded.map((i) => i.ref))];
  eq(Object.keys(verbose.icons.sources).sort().join(), refs.sort().join(), 'one source per distinct ref');
  assert(Object.values(verbose.icons.sources).every((s) => /^[0-9a-f]{64}$/.test(s.sha256) && s.licence && s.source), 'with its hash, licence and source');
  eq(verbose.icons.embedded.filter((i) => i.ref === 'drawio:databases/postgresql').length, 2, 'a mark two nodes draw is listed for both');
});

test('without an override a build draws the shipped Excalidraw house style (#90)', () => {
  clearStore();
  eq(styleTokens.overridesPath({ ARKITECT_HOME: TMP }), join(TMP, 'excalidraw', 'style-overrides.json'), 'the override sits in the excalidraw store');
  const style = styleTokens.loadStyle();
  eq(style.source, 'defaults', 'an empty store means the house style');
  eq(JSON.stringify(style.tokens), JSON.stringify(builder.STYLE), 'every token is the shipped one');
  eq(JSON.stringify(style.edgeKinds), JSON.stringify(builder.EDGE_KINDS), 'and every kind');
  eq(driftFrom(STARTER, builder.buildDiagram(readScene(STARTER_SPEC), { style }).scene), null, 'the resolved house style draws the committed example');
  const out = join(TMP, 'no-override.excalidraw');
  const r = buildCli(STARTER_SPEC, '--out', out);
  eq(r.status, 0, `build: ${r.stderr}`);
  eq(r.stderr, '', 'no warning');
  eq(driftFrom(STARTER, readScene(out)), null, 'the CLI with no override draws the committed example');
  const report = JSON.parse(r.stdout);
  eq(report.style.source, 'defaults', 'the report says the house style drew it');
  // --print-style already gave the house style's kinds; a rebuild loop
  // repeated them in every report (#386).
  eq(report.style.edgeKinds, undefined, 'and leaves the kinds to --print-style');
});

// A committed example is shared: it must build the same on a maintainer's
// machine with a personal override as on CI with none (#50). buildDiagram()
// never reads the store, and the CLI's --defaults skips it.
test('every committed Excalidraw example builds exactly even with a personal override on the machine (#50, #90)', () => {
  clearStore();
  plantOverride(PERSONAL);
  for (const name of COMMITTED_EXAMPLES) {
    const specPath = join(TEMPLATES, `${name}.spec.json`);
    const committed = join(TEMPLATES, `${name}.excalidraw`);
    eq(driftFrom(committed, builder.buildDiagram(readScene(specPath)).scene), null, `${name}: buildDiagram() ignores the store`);
    const forced = join(TMP, `${name}.forced-defaults.excalidraw`);
    const r = buildCli(specPath, '--out', forced, '--defaults', '--seed', String(TEMPLATE_SEED));
    eq(r.status, 0, `${name}: --defaults build: ${r.stderr}`);
    eq(driftFrom(committed, readScene(forced)), null, `${name}: --defaults draws the committed example although an override is present`);
    assert(readFileSync(forced, 'utf8') === readFileSync(committed, 'utf8'), `${name}: the documented rebuild leaves the committed bytes unchanged (#407)`);
    eq(JSON.parse(r.stdout).style.reason, '--defaults', `${name}: and says why`);
  }
  const personal = join(TMP, 'personal.excalidraw');
  const p = buildCli(STARTER_SPEC, '--out', personal);
  eq(p.status, 0, `personal build: ${p.stderr}`);
  assert(driftFrom(STARTER, readScene(personal)), 'without --defaults the override is picked up automatically');
  eq(JSON.parse(p.stdout).style.source, 'override', 'and the report says so');
  clearStore();
});

// The maintainer's rebuild loop is what actually rewrites the committed
// examples, so it carries the same --defaults and seed the checks above build
// with (#89, #90, #407).
test('the documented Excalidraw example rebuild passes --defaults and the template seed (#407)', () => {
  const md = readFileSync(join(ROOT, 'docs', 'maintenance.md'), 'utf8');
  const rebuilds = md.split('\n').filter((line) => /\bbuild\b.*--out\s+\S*arkitect-excalidraw\/assets\/templates\/\S+\.excalidraw/.test(line));
  assert(rebuilds.length, 'docs/maintenance.md no longer says how the committed Excalidraw examples are rebuilt');
  for (const line of rebuilds) {
    assert(/\s--defaults\b/.test(line), `this rebuild lets a personal style reach a committed example: ${line.trim()}`);
    assert(new RegExp(`\\s--seed ${TEMPLATE_SEED}\\b`).test(line), `this rebuild redraws every stroke; pass --seed ${TEMPLATE_SEED}: ${line.trim()}`);
  }
  assert(md.includes(`--seed ${TEMPLATE_SEED}\``), 'the "Examples stay fresh" rule no longer names the template seed');
});

test('an Excalidraw override restyles tokens and kinds, adds a kind, and never outranks the spec (#90)', () => {
  const style = styleTokens.resolveStyle({ ...PERSONAL, tokens: { ...PERSONAL.tokens, edgeRouting: 'points', colPitch: 600 } });
  eq(style.source, 'override', 'a valid override applies');
  eq(style.overridden.join(','),
    'tokens.rounded,tokens.fillStyle,tokens.boundaryStroke,tokens.edgeColor,tokens.edgeRouting,tokens.colPitch,edgeKinds.flow.meaning,edgeKinds.query',
    'overridden names every value it changed');
  eq(style.edgeKinds.async.color, '#343a40', 'a kind whose colour follows a token takes the override');
  eq(style.edgeKinds.error.color, builder.EDGE_KINDS.error.color, 'and a kind with its own colour keeps it');
  const spec = {
    style: { boundaryStroke: 'dashed' },
    layout: { colPitch: 400 },
    boundaries: [{ id: 'zone', label: 'Zone' }],
    nodes: [
      { id: 'a', kind: 'box', label: 'A', accent: 'blue', col: 0, row: 0, parent: 'zone' },
      { id: 'b', kind: 'round', label: 'B', accent: 'green', fillStyle: 'solid', col: 1, row: 0, parent: 'zone' },
      { id: 'c', label: 'C', col: 2, row: 0 },
    ],
    edges: [
      { from: 'a', to: 'b', kind: 'flow' },
      { from: 'b', to: 'c', kind: 'query' },
      { from: 'a', to: 'c', kind: 'error', color: '#0b7285' },
    ],
  };
  const { scene, report } = builder.buildDiagram(spec, { style });
  const house = builder.buildDiagram(spec).scene;
  const shape = (s, label) => s.elements.find((e) => e.id === s.elements.find((t) => t.type === 'text' && t.text === label)?.containerId);
  eq(report.unknownKinds.length, 0, 'a kind the override adds is a known kind');
  eq(report.style.source, 'override', 'the report names the style');
  eq(shape(scene, 'A').fillStyle, 'hachure', 'nodes take the fill style token');
  eq(shape(scene, 'B').fillStyle, 'solid', 'a fill style the node sets still wins');
  eq(shape(scene, 'C').roundness, null, 'corners follow the rounded token');
  eq(JSON.stringify(shape(house, 'C').roundness), JSON.stringify(core.ROUND), 'where the house style rounds them');
  eq(shape(scene, 'B').x, shape(house, 'B').x, 'the spec layout pitch still wins over an overridden pitch');
  const arrows = scene.elements.filter((e) => e.type === 'arrow' && e.startBinding);
  eq(JSON.stringify(arrows.map((a) => [a.strokeColor, a.strokeWidth])), JSON.stringify([['#343a40', 4], ['#f08c00', 2], ['#0b7285', 4]]),
    'flow takes the connector colour token, the new kind its own colour and width, and a colour the edge sets still wins');
  assert(arrows.every((a) => !a.elbowed), 'the routing token turns elbow arrows off');
  const texts = scene.elements.filter((e) => e.type === 'text').map((e) => e.text);
  assert(['trigger', 'SQL query', 'failure path'].every((t) => texts.includes(t)),
    'the legend gives flow its overridden meaning, adds the new kind, and error keeps its own');
  const boundary = (s) => {
    const label = s.elements.find((e) => e.type === 'text' && e.text === 'Zone');
    return s.elements.find((e) => e.type === 'rectangle' && e.groupIds?.includes(label.groupIds[0]));
  };
  eq(boundary(scene).strokeStyle, 'dashed', 'a boundary stroke the spec style sets still wins');
  const { style: _, ...unstyled } = spec;
  eq(boundary(builder.buildDiagram(unstyled, { style }).scene).strokeStyle, 'dotted', 'and without it the override draws the boundary');
});

// An override is named values in Excalidraw's own vocabulary; raw element JSON,
// a value the app does not offer, or a builder constant is refused - and a
// legend's free text is never echoed. Icon choice is not a token (invariant 4).
test('an Excalidraw override is checked field by field, and a bad one is ignored whole (#90)', () => {
  const base = { schemaVersion: 1, engine: 'excalidraw' };
  const cases = [
    [{ ...base, tokens: { strokeWidth: 3 } }, 'tokens.strokeWidth: expected one of 1, 2 or 4'],
    [{ ...base, tokens: { fontFamily: 8 } }, 'tokens.fontFamily: expected one of 1, 2, 3, 5 or 6'],
    [{ ...base, tokens: { captionSize: 24 } }, 'tokens.captionSize: expected one of 16, 20, 28 or 36'],
    [{ ...base, tokens: { rounded: 1 } }, 'tokens.rounded: expected true or false'],
    [{ ...base, tokens: { fillStyle: 'zigzag' } }, 'tokens.fillStyle: expected one of "solid", "hachure" or "cross-hatch"'],
    [{ ...base, tokens: { edgeRouting: 'curved' } }, 'tokens.edgeRouting: expected "elbow" or "points"'],
    [{ ...base, tokens: { edgeColor: 'black' } }, 'tokens.edgeColor: expected a #RRGGBB colour'],
    [{ ...base, tokens: { cell: 50 } }, 'tokens.cell: fixed by the builder'],
    [{ ...base, tokens: { icon: 'aws-serverless:0' } }, 'tokens.icon: not a style token'],
    [{ ...base, tokens: { nodeWidth: 300 } }, 'tokens.colPitch: 320 leaves less than 40px between 300px-wide nodes'],
    [{ ...base, edgeKinds: { flow: { strokeStyle: 'wavy' } } }, 'edgeKinds.flow.strokeStyle: expected one of "solid", "dashed" or "dotted"'],
    [{ ...base, edgeKinds: { flow: { element: { type: 'arrow', roundness: null } } } }, 'edgeKinds.flow.element: not an edge kind field (color, strokeStyle, width, meaning)'],
    [{ ...base, edgeKinds: { flow: { endArrowhead: 'dot' } } }, 'edgeKinds.flow.endArrowhead: not an edge kind field'],
    [{ ...base, edgeKinds: { query: { color: '#f08c00' } } }, 'a new kind needs all of color, strokeStyle, width and meaning'],
    [{ ...base, edgeKinds: { flow: { meaning: 'x'.repeat(61) } } }, 'edgeKinds.flow.meaning: expected one line of 1 to 60 characters'],
    [{ schemaVersion: 1, engine: 'drawio' }, 'engine: expected "excalidraw"'],
  ];
  for (const [raw, expected] of cases) {
    const errors = styleTokens.validateOverrides(raw);
    assert(errors.some((e) => e.includes(expected)), `expected "${expected}", got: ${errors.join('; ')}`);
    const resolved = styleTokens.resolveStyle(raw);
    assert(resolved.source === 'defaults' && resolved.errors.length && resolved.overridden.length === 0,
      `a bad override is ignored whole: ${expected}`);
    eq(JSON.stringify(resolved.tokens), JSON.stringify(builder.STYLE), `and every token is the house style's: ${expected}`);
    assert(!errors.some((e) => e.includes('xxxxxxxxxx')), 'a legend meaning is never echoed');
  }
  const overridable = Object.fromEntries(Object.keys(styleTokens.TOKEN_RULES).map((k) => [k, builder.STYLE[k]]));
  eq(styleTokens.validateOverrides({ ...base, tokens: overridable, edgeKinds: { query: QUERY } }).length, 0,
    'every overridable shipped value, and a whole new kind, is itself a valid override');
});

test('a broken Excalidraw override warns once, and the build draws the house style (#90)', () => {
  for (const [label, content] of [
    ['bad JSON', '{"schemaVersion":1,'],
    ['bad value', JSON.stringify({ schemaVersion: 1, engine: 'excalidraw', tokens: { strokeWidth: 3 } })],
  ]) {
    clearStore();
    plantOverride(content);
    const out = join(TMP, `broken-override-${label.replace(' ', '-')}.excalidraw`);
    const r = buildCli(STARTER_SPEC, '--out', out);
    eq(r.status, 0, `${label}: the build still succeeds (${r.stderr})`);
    eq(r.stderr.trim().split('\n').length, 1, `${label}: one warning line`);
    assert(r.stderr.startsWith('warning: ignoring'), `${label}: the warning says what was ignored`);
    const report = JSON.parse(r.stdout);
    eq(report.style.source, 'defaults', `${label}: the house style drew it`);
    assert(report.style.errors.length > 0, `${label}: the report lists the problems`);
    eq(driftFrom(STARTER, readScene(out)), null, `${label}: exactly the house-style scene`);
  }
  clearStore();
});

test('Excalidraw --print-style shows the style a build would use, and writes nothing (#90)', () => {
  clearStore();
  plantOverride(`﻿${JSON.stringify(PERSONAL)}`);
  const r = buildCli('--print-style');
  eq(r.status, 0, `--print-style: ${r.stderr}`);
  const shown = JSON.parse(r.stdout);
  eq(shown.source, 'override', 'a byte-order mark does not make the override unreadable');
  eq(shown.edgeKinds.query, 'SQL query', 'a kind the override added is its meaning');
  eq(JSON.stringify(shown.overridden['edgeKinds.query']), JSON.stringify(QUERY), 'and its look is under overridden, where it differs from the house style');
  eq(shown.edgeKinds.flow, 'trigger', 'one whose meaning alone changed is its meaning');
  eq(shown.edgeKinds.error, 'failure path', 'shipped kinds, by meaning');
  eq(shown.overridden['tokens.fillStyle'], 'hachure', 'each overridden token with its value');
  assert(!('tokens' in shown) && !('store' in shown), 'and nothing the override left alone');
  const full = JSON.parse(buildCli('--print-style', '--verbose').stdout);
  eq(full.store, OWN_STORE, '--verbose names the store');
  eq(full.edgeKinds.query.meaning, 'SQL query', '--verbose has every active kind, in full');
  eq(full.edgeKinds.error.meaning, 'failure path', 'shipped kinds included');
  eq(full.tokens.fillStyle, 'hachure', 'every token');
  eq(full.overridden.includes('tokens.fillStyle'), true, 'and overridden as the list of names it always was');
  eq(JSON.parse(buildCli('--print-style', '--defaults').stdout).source, 'defaults', '--defaults shows the house style');
  const plain = buildCli('--print-style', '--defaults').stdout;
  assert(Buffer.byteLength(plain) < 400, `the house style prints ${Buffer.byteLength(plain)} bytes, which is not under 400 (#481)`);
  eq(Object.keys(JSON.parse(plain)).join(), 'source,reason,file,overridden,errors,edgeKinds', 'and is the source, what it changed and each kind');
  assert(Object.values(JSON.parse(plain).edgeKinds).every((m) => typeof m === 'string'), 'every kind is its meaning');
  // A shipped kind whose look changed: the new value is under overridden, and the kind is still its meaning.
  plantOverride({ schemaVersion: 1, engine: 'excalidraw', edgeKinds: { flow: { color: '#f08c00' } } });
  const restyled = JSON.parse(buildCli('--print-style').stdout);
  eq(restyled.overridden['edgeKinds.flow.color'], '#f08c00', 'the changed look of a shipped kind is listed with its new value');
  eq(restyled.edgeKinds.flow, 'primary flow', 'and the kind is still its meaning');
  plantOverride(`﻿${JSON.stringify(PERSONAL)}`);
  const stray = join(TMP, 'print-style-stray.excalidraw');
  for (const bad of [[STARTER_SPEC, '--print-style'], ['--print-style', '--out', stray]]) {
    eq(buildCli(...bad).status, 2, `${bad.join(' ')} is a usage error`);
  }
  assert(!existsSync(stray), 'nothing was written');
  clearStore();
});

// A literal model must get a usage error for a mistyped option and one line
// naming the file for an unreadable one - never success, never a stack trace.
const firstLine = (r) => r.stderr.trim().split('\n')[0];
const hasStack = (r) => /\n\s+at /.test(r.stderr);

test('Excalidraw build refuses a bad command line in one line, before reading or writing (#116)', () => {
  const dir = join(TMP, 'build-args');
  mkdirSync(dir, { recursive: true });
  const malformed = join(dir, 'malformed.spec.json');
  writeFileSync(malformed, '{ "nodes": [ ');
  const target = join(dir, 'never.excalidraw');
  for (const [args, message] of [
    [['--print-style', '--typo'], /unknown option --typo/],
    [[malformed, '--out', target], /is not valid JSON$/],
    [[join(dir, 'absent.spec.json'), '--out', target], /^no spec file at /],
    [[STARTER_SPEC, STARTER_SPEC, '--out', target], /expected one spec file, got 2/],
    [['--out', target], /expected a spec file/],
    [[STARTER_SPEC], /--out <file.excalidraw> is required/],
    [[STARTER_SPEC, '--out'], /--out needs a value/],
    [[STARTER_SPEC, '--out', target, '--out', target], /--out given more than once/],
    [[STARTER_SPEC, '--out', target, '--force'], /unknown option --force/],
  ]) {
    const r = buildCli(...args);
    const shown = args.map((a) => a.split(/[\\/]/).pop()).join(' ');
    eq(r.status, 2, `${shown}: usage status`);
    assert(message.test(firstLine(r)), `${shown}: said "${firstLine(r)}"`);
    assert(!hasStack(r) && !existsSync(target), `${shown}: no stack trace and nothing written`);
  }
  eq(buildCli(malformed, '--out', target).stderr.trim().split('\n').length, 1, 'a malformed spec is one line');
  const flagFirst = buildCli('--out', target, '--defaults', STARTER_SPEC);
  eq(flagFirst.status, 0, `flags before the spec still build: ${firstLine(flagFirst)}`);
  eq(JSON.parse(flagFirst.stdout).wrote, target, 'reports the output it wrote');
});

test('Excalidraw analyze, validate and icon refuse a bad command line and name an unreadable file (#116)', () => {
  const dir = join(TMP, 'tool-args');
  mkdirSync(dir, { recursive: true });
  const malformed = join(dir, 'malformed.excalidraw');
  writeFileSync(malformed, '{ "type": "excalidraw", "elements": [ "secret label" ');
  const absent = join(dir, 'absent.excalidraw');
  const summary = join(dir, 'summary.json');
  for (const [script, args, message] of [
    ['analyze-excalidraw.mjs', [STARTER, '--typo'], /unknown option --typo/],
    ['analyze-excalidraw.mjs', [], /expected at least one .excalidraw file/],
    ['analyze-excalidraw.mjs', [STARTER, STARTER, '--cells'], /--cells and --images read one file/],
    ['analyze-excalidraw.mjs', [absent, '--out', summary], /^no scene at /],
    ['analyze-excalidraw.mjs', [malformed, '--cells'], /is not valid JSON$/],
    ['analyze-excalidraw.mjs', [STARTER, '--out'], /--out needs a value/],
    ['validate-excalidraw.mjs', [STARTER, '--verbose'], /unknown option --verbose/],
    ['validate-excalidraw.mjs', [], /expected at least one/],
    ['find-icon.mjs', ['postgres', '--fuzzy'], /unknown option --fuzzy/],
    ['find-icon.mjs', ['postgres', '--limit', '0'], /--limit expects .* at least 1, got 0/],
    ['find-icon.mjs', ['postgres', '--limit', 'three'], /--limit expects/],
    ['find-icon.mjs', ['--limit', '3'], /expected a component name/],
    ['find-icon.mjs', ['--stats', 'postgres'], /separate requests/],
    ['find-icon.mjs', ['--resolve'], /--resolve needs a value/],
  ]) {
    const r = toolCli(script, ...args);
    const shown = `${script} ${args.map((a) => a.split(/[\\/]/).pop()).join(' ')}`;
    eq(r.status, 2, `${shown}: usage status`);
    assert(message.test(firstLine(r)), `${shown}: said "${firstLine(r)}"`);
    assert(!hasStack(r) && !existsSync(summary), `${shown}: no stack trace and nothing written`);
  }

  // A file validate cannot read is its own FAIL, named, never quoting the file.
  const v = toolCli('validate-excalidraw.mjs', absent, malformed, '--json');
  eq(v.status, 1, 'unreadable files fail validation');
  assert(!v.stdout.includes('secret label') && !v.stderr.includes('secret label'), 'the JSON error never quotes the file');
  assert(v.stdout.includes(`no file at ${absent.replace(/\\/g, '\\\\')}`), `a missing file is named: ${v.stdout.slice(0, 200)}`);
  assert(v.stdout.includes('is not valid JSON'), 'a malformed file is named');

  // Flags anywhere, --stats and --resolve included.
  const search = toolCli('find-icon.mjs', '--limit', '2', 'aws', 'lambda');
  eq(search.status, 0, `--limit before the words: ${firstLine(search)}`);
  const found = JSON.parse(search.stdout);
  eq(found.query, 'aws lambda', 'every word is the query');
  assert(found.matches.length <= 2, '--limit is honoured');
  eq(toolCli('find-icon.mjs', '--resolve', 'drawio:databases/postgresql').status, 0, '--resolve still resolves');
  eq(toolCli('validate-excalidraw.mjs', '--strict', STARTER).status, 0, 'a flag before the file');
});

test('Excalidraw findings: --derive reads the conventions that are one token each, and an agent finding holds its target (#90)', () => {
  const record = {
    version: 4,
    conventions: [
      convention('stroke-roughness', '0', 90, 100),
      convention('stroke-width', '6', 50, 60),
      convention('font-family', '5', 35, 50),
      convention('arrow-routing', 'false', 20, 40),
      convention('zone-stroke-style', 'dotted', 5, 5),
      convention('arrow-color', '#1E1E1E', 70, 100),
      { id: 'canvas-background', observed: null, evidence: { n: 0, total: 0, share: null }, confidence: 'default' },
      convention('edges-rounded', 'sharp', 40, 100),
      convention('font-size', '28', 53, 173),
    ],
    tallies: { roles: { shape: { roundness: { sharp: 40, type3: 35, type2: 25 } } } },
  };
  const { derived, skipped } = findingsTool.deriveFindings(record);
  const at = (target) => derived.find((f) => f.target === target);
  eq(at('tokens.roughness').observed, 0, 'a value is read as the type its token takes');
  eq(at('tokens.roughness').confidence, 'high', 'graded like a convention: 90 of 100');
  eq(at('tokens.fontFamily').confidence, 'medium', '35 of 50');
  eq(at('tokens.edgeRouting').observed, 'points', 'an arrow that is not elbowed is the builder\'s points routing');
  eq(at('tokens.edgeRouting').confidence, 'low', '20 of 40');
  eq(at('tokens.boundaryStroke').confidence, 'low', 'five boundaries are a hint, whatever their share');
  eq(at('tokens.edgeColor').observed, '#1e1e1e', 'a colour differing only in case is the shipped colour');
  eq(at('tokens.rounded').observed, true, 'every roundness type counts as a rounded corner');
  eq(at('tokens.rounded').evidence, 60, 'so 60 rounded corners outweigh 40 sharp ones');
  assert(!derived.some((f) => /fontSize|captionSize/.test(f.target)), 'font size is not derived: its tally mixes labels, captions and titles');
  const why = Object.fromEntries(skipped.map((s) => [s.target, s.reason]));
  assert(why['tokens.strokeWidth']?.includes('outside what a build accepts'), `a stroke width Excalidraw does not offer is skipped: ${why['tokens.strokeWidth']}`);
  assert(why['tokens.canvasBackground']?.includes('no evidence'), 'a convention resting on a default is no finding');
  assert(why['tokens.fillStyle']?.includes('no fill-style convention'), 'a convention the record lacks is named');

  let file = findingsTool.mergeDerived(findingsTool.readFindings(join(TMP, 'no-such-findings.json')), record).file;
  eq(file.engine, 'excalidraw', 'the findings file is for this engine');
  const split = findingsTool.addFinding(file, {
    target: 'edgeKinds.async', observed: { meaning: 'file transfer', strokeStyle: 'dotted' }, evidence: 4, confidence: 'medium',
  });
  eq(split.added.map((f) => f.target).join(','), 'edgeKinds.async.meaning,edgeKinds.async.strokeStyle', 'a whole shipped kind splits into one finding per field');
  for (const [target, observed] of [
    ['tokens.icon', 'aws-serverless:0'], ['edgeKinds.flow.endArrowhead', 'dot'], ['edgeKinds.query.color', '#f08c00'], ['tokens.cell', 50],
  ]) {
    eq(findingsTool.addFinding(file, { target, observed, evidence: 2, confidence: 'low' }).added.length, 0, `${target} is refused`);
  }
  file = findingsTool.addFinding(split.file, { target: 'tokens.roughness', observed: 1, evidence: 3, confidence: 'low' }).file;
  const again = findingsTool.mergeDerived(file, record);
  eq(again.heldByAgent.join(','), 'tokens.roughness', 'a later --derive leaves a target the agent holds');
  eq(again.file.findings.filter((f) => f.target === 'tokens.roughness').length, 1, 'one entry per target');
  let refused = '';
  try { findingsTool.readFindings(writeSpec('drawio-findings.json', { schemaVersion: 1, engine: 'drawio', findings: [] })); } catch (e) { refused = e.message; }
  assert(refused.includes('not a findings file for Excalidraw'), `a Draw.io findings file is not read as this engine's: ${refused}`);
});

test('Excalidraw apply: --list offers only contradictions, --accept says what changed, --reset undoes it (#90)', () => {
  clearStore();
  mkdirSync(OWN_STORE, { recursive: true });
  writeFileSync(join(OWN_STORE, 'source-analysis.json'), JSON.stringify({
    version: 2,
    conventions: [
      convention('stroke-roughness', '1', 80, 100),
      convention('zone-stroke-style', 'dotted', 12, 13),
      convention('fill-style', 'hachure', 7, 10),
    ],
  }));
  const json = (r, what) => { eq(r.status, 0, `${what}: ${r.stderr}`); return JSON.parse(r.stdout); };
  json(toolCli('style-findings.mjs', '--derive'), 'derive');
  json(toolCli('style-findings.mjs', '--add', 'edgeKinds.flow.meaning', '--observed', 'trigger', '--evidence', '2', '--confidence', 'low'), 'add a meaning');
  json(toolCli('style-findings.mjs', '--add', 'edgeKinds.query', '--observed', JSON.stringify(QUERY), '--evidence', '3', '--confidence', 'medium'), 'add a kind');
  eq(toolCli('style-findings.mjs', '--add', 'tokens.strokeWidth', '--observed', '3', '--evidence', '1', '--confidence', 'low').status, 1,
    'a value a build would refuse is refused as a finding');

  const listed = json(toolCli('apply-style.mjs', '--list'), 'list');
  eq(listed.candidates.map((c) => c.id).join(','), 'tokens.boundaryStroke,tokens.fillStyle,edgeKinds.query,edgeKinds.flow.meaning',
    'only the contradictions, strongest first');
  assert(listed.alreadyInEffect.includes('tokens.roughness'), 'a finding that matches what is drawn is not offered');
  const meaning = listed.candidates.find((c) => c.id === 'edgeKinds.flow.meaning');
  assert(meaning.lowConfidence && meaning.shipped === 'primary flow' && meaning.current === 'primary flow' && meaning.proposed === 'trigger',
    'a low-confidence candidate is still offered, flagged, with shipped, current and proposed');

  eq(toolCli('apply-style.mjs', '--accept', 'tokens.roughness').status, 2, 'accepting what is not a candidate exits 2');
  assert(!existsSync(OVERRIDES), 'and writes nothing');

  const accepted = json(toolCli('apply-style.mjs', '--accept', 'edgeKinds.query,tokens.boundaryStroke'), 'accept');
  eq(JSON.stringify(accepted.changed), JSON.stringify([
    { target: 'edgeKinds.query', from: null, fromSource: 'house style', to: QUERY },
    { target: 'tokens.boundaryStroke', from: 'dashed', fromSource: 'house style', to: 'dotted' },
  ]), 'it reports each change against what was in effect');
  const written = JSON.parse(readFileSync(OVERRIDES, 'utf8'));
  eq(Object.keys(written).join(','), 'schemaVersion,engine,updated,tokens,edgeKinds', 'the override carries named tokens and kinds only');
  eq(written.engine, 'excalidraw', 'for this engine');
  eq(styleTokens.validateOverrides(written).length, 0, 'and is valid');
  json(toolCli('apply-style.mjs', '--accept', 'edgeKinds.flow.meaning'), 'accept on top');
  eq(json(toolCli('apply-style.mjs', '--list'), 'list after').candidates.map((c) => c.id).join(','), 'tokens.fillStyle', 'nothing accepted is offered again');

  const specPath = writeSpec('applied.spec.json', {
    boundaries: [{ id: 'zone', label: 'Zone' }],
    nodes: [{ id: 'a', label: 'A', col: 0, row: 0, parent: 'zone' }, { id: 'b', label: 'B', col: 1, row: 0, parent: 'zone' }, { id: 'c', label: 'C', col: 2, row: 0 }],
    edges: [{ from: 'a', to: 'b', kind: 'query' }, { from: 'b', to: 'c', kind: 'flow' }],
  });
  const out = join(TMP, 'applied.excalidraw');
  const report = json(buildCli(specPath, '--out', out), 'build with the override');
  eq(report.style.edgeKinds.query, 'SQL query', 'the next build draws what was accepted');
  eq(report.unknownKinds.length, 0, 'and knows the new kind');
  const scene = readScene(out);
  assert(scene.elements.some((e) => e.type === 'rectangle' && e.strokeStyle === 'dotted'), 'the boundary is drawn dotted');
  assert(scene.elements.some((e) => e.type === 'text' && e.text === 'trigger'), 'and the legend says what flow means here');

  writeFileSync(OVERRIDES, '{');
  eq(toolCli('apply-style.mjs', '--accept', 'tokens.fillStyle').status, 1, 'a broken override is never quietly replaced');
  eq(json(toolCli('apply-style.mjs', '--reset'), 'reset').removed, OVERRIDES, '--reset removes the override');
  eq(json(buildCli('--print-style'), 'print-style after reset').source, 'defaults', 'and the house style is back');
  clearStore();
});

test('Excalidraw apply drops whatever equals the house style, a kind that follows a token included (#90)', () => {
  const next = applyTool.applyAccepted(
    { schemaVersion: 1, engine: 'excalidraw', tokens: { fillStyle: 'hachure', edgeColor: '#343a40' }, edgeKinds: { flow: { meaning: 'trigger' } } },
    [
      { id: 'tokens.fillStyle', proposed: 'solid' },
      { id: 'edgeKinds.flow.meaning', proposed: 'primary flow' },
      { id: 'edgeKinds.async.color', proposed: '#343A40' },
      { id: 'edgeKinds.data.width', proposed: 4 },
    ],
  );
  eq(JSON.stringify(next), JSON.stringify({ schemaVersion: 1, engine: 'excalidraw', tokens: { edgeColor: '#343a40' } }),
    'values back at the house style drop out, a kind colour or width that follows its token included');
});

test('the Excalidraw builder draws from the resolved style, not its own constants (#90)', () => {
  const src = readFileSync(join(SCRIPTS, 'build-diagram.mjs'), 'utf8');
  for (const literal of ['export const STYLE = {', 'export const EDGE_KINDS = {', 'STYLE.', "n.fillStyle ?? 'solid'", "backgroundColor: look.bg, fillStyle: 'solid'"]) {
    assert(!src.includes(literal), `build-diagram.mjs still hard-codes ${JSON.stringify(literal)}`);
  }
  eq(builder.STYLE.fillStyle, 'solid', 'the fill style token defaults to the literal it replaced');
  eq(builder.STYLE.edgeColor, core.PALETTE.black.stroke, 'the connector colour token defaults to the colour flow and async drew with');
  eq(JSON.stringify(Object.values(builder.EDGE_KINDS).map((k) => [k.color, k.strokeStyle, k.width])), JSON.stringify([
    ['#1e1e1e', 'solid', 4], ['#1e1e1e', 'dashed', 4], ['#1971c2', 'dashed', 4], ['#e03131', 'solid', 4],
    ['#2f9e44', 'dashed', 4], ['#29b5e8', 'solid', 4], ['#495057', 'dotted', 1],
  ]), 'every shipped kind draws as before, branch dashed since #448');
});

// Free text an arrow's segments pass through: [arrow index, text] pairs.
function textCrossings(scene) {
  const hits = (p, q, b) => {
    const x0 = b.x + 1; const y0 = b.y + 1; const x1 = b.x + b.width - 1; const y1 = b.y + b.height - 1;
    const dx = q.x - p.x; const dy = q.y - p.y;
    let t0 = 0; let t1 = 1;
    for (const [pk, qk] of [[-dx, p.x - x0], [dx, x1 - p.x], [-dy, p.y - y0], [dy, y1 - p.y]]) {
      if (pk === 0) { if (qk < 0) return false; continue; }
      const r = qk / pk;
      if (pk < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; }
    }
    return t0 < t1;
  };
  const texts = scene.elements.filter((el) => el.type === 'text' && !el.containerId);
  return scene.elements.filter((el) => el.type === 'arrow' && !(el.groupIds ?? []).length).flatMap((a, i) => {
    const pts = a.points.map(([px, py]) => ({ x: a.x + px, y: a.y + py }));
    return texts.filter((t) => pts.slice(1).some((q, n) => hits(pts[n], q, t))).map((t) => [i, t]);
  });
}

// An edge leaving a node downward ran through its caption and sublabel, and
// one entering from below did too (#314).
test('an edge leaving or entering a node from below runs clear of its caption and sublabel (#314)', () => {
  const pair = (b, edge, sublabel = 'retries · DLQ') => builder.buildDiagram({ nodes: [
    { id: 'a', kind: 'icon', icon: 'drawio:aws/aws-lambda', label: 'Worker', ...(sublabel ? { sublabel } : {}) },
    { id: 'b', kind: 'icon', icon: 'drawio:aws/amazon-dynamodb', label: 'Table', ...b },
  ], edges: [edge] }, { seed: 1 }).scene;
  for (const sublabel of ['retries · DLQ', null]) {
    for (const [what, edge] of [['leaving', { from: 'a', to: 'b' }], ['entering', { from: 'b', to: 'a' }]]) {
      const scene = pair({ row: 1 }, edge, sublabel);
      const crossed = textCrossings(scene).map(([, t]) => t.text);
      eq(crossed.join(', '), '', `${what} from below${sublabel ? ', with a sublabel' : ''}: through no text`);
      const a = scene.elements.find((el) => el.type === 'arrow');
      const end = what === 'leaving' ? a.startBinding : a.endBinding;
      const host = scene.elements.find((el) => el.id === end.elementId);
      const text = core.bbox(scene.elements.filter((el) => el.type === 'text' && el.text !== 'Table'));
      eq(host.y + host.height, text.y + text.height, `${what}: bound to a rectangle down to the bottom of the text`);
      eq(JSON.stringify(end.fixedPoint), '[0.5,1]', `${what}: at the middle of its bottom`);
      assert(validator.validateScene(scene).ok, 'valid');
    }
  }
  // Control: side by side, the arrow runs level on the icons' centre line.
  const level = pair({ col: 1, row: 0 }, { from: 'a', to: 'b' });
  const a = level.elements.find((el) => el.type === 'arrow');
  const icon = level.elements.find((el) => el.id === a.startBinding.elementId);
  eq(`${a.y} ${a.points.map((p) => p[1]).join(',')}`, '50 0,0', 'level at y 50, the icons\' middle');
  eq(a.startBinding.fixedPoint[1], Math.round((50 - icon.y) / icon.height * 10000) / 10000, 'and bound there');

  // The committed examples: no arrow through its own ends' caption or sublabel.
  for (const name of ['starter-architecture', 'aws-data-platform']) {
    const { scene } = builder.buildDiagram(JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', `${name}.spec.json`), 'utf8')), { seed: 1 });
    const byId = new Map(scene.elements.map((el) => [el.id, el]));
    const arrows = scene.elements.filter((el) => el.type === 'arrow' && !(el.groupIds ?? []).length);
    const own = textCrossings(scene).filter(([i, t]) => [arrows[i].startBinding, arrows[i].endBinding]
      .some((b) => (byId.get(b.elementId).groupIds ?? []).some((g) => (t.groupIds ?? []).includes(g))));
    eq(own.map(([, t]) => t.text).join(', '), '', `${name}: no arrow through its own ends' text`);
  }
});

// Every end on one side of a node got that side's middle, so two edges drew
// one line for hundreds of pixels (#313).
test('edges that share a side of a node are spread along it, and a shared run is a warning (#313)', () => {
  const arrowsOf = (spec) => {
    const { scene } = builder.buildDiagram(spec, { seed: 1 });
    return { scene, arrows: scene.elements.filter((el) => el.type === 'arrow' && !(el.groupIds ?? []).length) };
  };
  const ends = (a) => [{ x: a.x, y: a.y }, { x: a.x + a.points.at(-1)[0], y: a.y + a.points.at(-1)[1] }];
  const box = { id: 'a', label: 'A' };

  // Two out of one side: the one going higher leaves higher.
  const out = arrowsOf({ nodes: [box, { id: 'b', label: 'B', col: 2 }, { id: 'c', label: 'C', col: 2, row: 1 }],
    edges: [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }] });
  let v = validator.validateScene(out.scene);
  eq(v.info.sharedRuns, 0, `two out of one side: no shared run: ${v.warnings.join('; ')}`);
  const [toB, toC] = out.arrows;
  eq(toB.startBinding.elementId, toC.startBinding.elementId, 'both bound to A');
  eq(`${toB.startBinding.fixedPoint} ${toC.startBinding.fixedPoint}`, '1,0.3444 1,0.6556', 'spread along its right side, 28px apart');
  eq(ends(toB)[0].y, ends(toB)[1].y, 'the edge to B stays level, its far end moved with it');

  // Two into one side.
  const into = arrowsOf({ nodes: [box, { id: 'b', label: 'B', row: 1 }, { id: 'c', label: 'C', col: 2 }],
    edges: [{ from: 'a', to: 'c' }, { from: 'b', to: 'c' }] });
  v = validator.validateScene(into.scene);
  eq(v.info.sharedRuns, 0, `two into one side: no shared run: ${v.warnings.join('; ')}`);
  eq(into.arrows.map((a) => a.endBinding.fixedPoint.join()).join(' '), '0,0.3444 0,0.6556', 'spread along C\'s left side');

  // A request and its reply between the same pair: two level lines.
  const pair = arrowsOf({ nodes: [box, { id: 'b', label: 'B', col: 1 }], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] });
  eq(validator.validateScene(pair.scene).info.sharedRuns, 0, 'a request and its reply');
  for (const a of pair.arrows) eq(a.points.map((q) => q[1]).join(), '0,0', 'each level');
  assert(pair.arrows[0].y !== pair.arrows[1].y, 'on two lines');

  // Control: one edge per side keeps the middle of each.
  const one = arrowsOf({ nodes: [box, { id: 'b', label: 'B', col: 2 }, { id: 'c', label: 'C', row: 1 }],
    edges: [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }] });
  eq(one.arrows.map((a) => `${a.startBinding.fixedPoint}>${a.endBinding.fixedPoint}`).join(' '), '1,0.5>0,0.5 0.5,1>0.5,0',
    'side middles, as before');

  // The warning, for a hand edit: two arrows along one line, then 20px apart.
  const at = (x, y, points) => core.arrow({ x, y, points });
  const stacked = { type: 'excalidraw', elements: [at(0, 0, [[0, 0], [200, 0]]), at(50, 2, [[0, 0], [100, 0], [100, 100]])], files: {} };
  const w = validator.validateScene(stacked).warnings.filter((x) => x.includes('share'));
  eq(w.length, 1, 'one shared run');
  assert(w[0].includes(`"${stacked.elements[0].id}"`) && w[0].includes(`"${stacked.elements[1].id}"`) && w[0].includes('100px'),
    `names both, and how long: ${w[0]}`);
  stacked.elements[1].y = 20;
  eq(validator.validateScene(stacked).info.sharedRuns, 0, '20px apart is two lines');

  // The committed examples had four; rebuilt, none.
  for (const name of ['starter-architecture', 'aws-data-platform']) {
    const scene = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', `${name}.excalidraw`), 'utf8'));
    eq(validator.validateScene(scene).info.sharedRuns, 0, `${name}: no shared run`);
  }
});

// A diagonal run got the vertical rule, 14px right of its midpoint, and its
// line ran through the label (#315).
test('a straight diagonal edge\'s label clears its own line; level and upright labels stay put (#315)', () => {
  const labelled = (b, extra = {}, layout = {}) => builder.buildDiagram({
    layout, nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', ...b }],
    edges: [{ from: 'a', to: 'b', label: 'query in place', route: 'straight', ...extra }],
  }, { seed: 1 }).scene;
  const square = { colPitch: 300, rowPitch: 300 };
  for (const [what, b, layout] of [
    ['shallow, down', { col: 2, row: 1 }, {}], ['shallow, up', { col: 2, row: -1 }, {}],
    ['45deg, down', { col: 1, row: 1 }, square], ['45deg, up', { col: 1, row: -1 }, square],
    ['steep, down', { col: 1, row: 3 }, {}], ['steep, up', { col: 1, row: -3 }, {}],
    ['steep, down-left', { col: -1, row: 3 }, {}],
  ]) {
    const scene = labelled(b, {}, layout);
    eq(textCrossings(scene).map(([, t]) => t.text).join(), '', `${what}: the line misses its label`);
  }
  // Level, upright and elbowed labels are where they were.
  const at = (scene) => { const t = scene.elements.find((el) => el.text === 'query in place'); return `${t.x},${t.y}`; };
  eq(at(labelled({ col: 1 })), '156,20', 'level: above the line');
  eq(at(labelled({ row: 1 })), '64,140', 'upright: right of the line');
  eq(at(labelled({ col: 2, row: 1 }, { route: undefined })), '384,140', 'elbowed: right of its middle run');
  // aws-data-platform's four straight labels.
  const { scene } = builder.buildDiagram(JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', 'aws-data-platform.spec.json'), 'utf8')), { seed: 1 });
  const arrows = scene.elements.filter((el) => el.type === 'arrow' && !(el.groupIds ?? []).length);
  const own = textCrossings(scene).filter(([i, t]) => (t.groupIds ?? []).length === 0 && scene.elements.indexOf(t) === scene.elements.indexOf(arrows[i]) + 1);
  const straight = ['IoT rule', 'passes DQ rules', 'query in place', 'single-digit ms'];
  eq(own.map(([, t]) => t.text).filter((x) => straight.includes(x)).join(), '', 'no straight edge through its own label');
  // Nor on anyone else's text: above the line was a sublabel, so below it.
  const texts = scene.elements.filter((el) => el.type === 'text' && !el.containerId);
  for (const name of straight) {
    const t = texts.find((el) => el.text === name);
    const on = texts.filter((o) => o !== t && t.x < o.x + o.width && o.x < t.x + t.width && t.y < o.y + o.height && o.y < t.y + t.height);
    eq(on.map((o) => o.text).join(), '', `"${name}" on no other text`);
  }
});

// Clearing captions (#314) shortened a run, and its label dropped onto another
// edge's line; a label beside a short jog sat on the runs either side of it.
test('an edge label takes the side of its run no other line crosses, and a jog too short for it is skipped', () => {
  const labelOf = (scene) => scene.elements.find((el) => el.text === 'query in place');
  const upright = (extra = []) => builder.buildDiagram({
    nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', row: 1 },
      { id: 'c', label: 'C', col: 0.35, row: -1 }, { id: 'd', label: 'D', col: 0.35, row: 2 }],
    edges: [{ from: 'a', to: 'b', label: 'query in place' }, ...extra],
  }, { seed: 1 }).scene;
  const alone = labelOf(upright());
  eq(`${alone.x},${alone.y}`, '64,140', 'nothing in the way: right of the line, as before');
  const crossed = upright([{ from: 'c', to: 'd' }]);
  const t = labelOf(crossed);
  assert(t.x + t.width <= 50 - 10, `a line through the right side: the label goes left, ends at ${t.x + t.width}`);
  eq(textCrossings(crossed).length, 0, 'no line through any text');

  // A 13px jog: the label goes above the longest run, not beside the jog.
  const jog = builder.buildDiagram({
    nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', col: 2, row: 0.065 }],
    edges: [{ from: 'a', to: 'b', label: 'query in place' }],
  }, { seed: 1 }).scene;
  const a = jog.elements.find((el) => el.type === 'arrow');
  eq(a.points.length, 4, 'an elbow with a jog');
  const label = labelOf(jog);
  eq(label.y + label.height, a.y - 10, 'above the first of the two equal runs');
  eq(textCrossings(jog).length, 0, 'clear of the jog and both runs');
});

// validate never looked at text: an arrow through its own node's caption,
// its own label or a boundary's name passed clean, 28 times in
// aws-data-platform (#316).
test('an arrow through free text is a warning naming both; bound text and a label beside the line are not (#316)', () => {
  const node = core.rectangle({ x: 0, y: 0, width: 100, height: 60 });
  const caption = core.text({ text: 'Orders service', fontSize: 20, x: -10, y: 70 });
  const other = core.rectangle({ x: 0, y: 400, width: 100, height: 60 });
  const scopeName = core.text({ text: 'Error handling', fontSize: 20, x: -20, y: 300 });
  // Down from the node's bottom, through its caption and the scope's name.
  const down = core.arrow({ x: 50, y: 68, points: [[0, 0], [0, 324]] });
  core.bindArrow(down, node, other);
  const ownLabel = core.text({ text: 'events', fontSize: 16, x: 30, y: 200 });
  const beside = core.text({ text: 'beside', fontSize: 16, x: 64, y: 240 });
  const scene = { type: 'excalidraw', elements: [node, caption, other, scopeName, down, ownLabel, beside], files: {} };
  const v = validator.validateScene(scene);
  assert(v.ok, `valid: ${v.errors.join('; ')}`);
  const through = v.warnings.filter((w) => w.includes('runs through text'));
  eq(through.length, 3, `the caption, its own label and the scope's name: ${through.join(' | ')}`);
  for (const t of [caption, ownLabel, scopeName]) {
    assert(through.some((w) => w.includes(`"${down.id}"`) && w.includes(`"${t.id}"`)), `names the arrow and "${t.text}"`);
  }
  eq(v.info.textCrossings, 3, 'counted in info');

  // Bound to the arrow, the app clears the line behind it.
  const bound = core.text({ text: 'bound', fontSize: 16, x: 30, y: 250, containerId: down.id });
  down.boundElements = [...(down.boundElements ?? []), { id: bound.id, type: 'text' }];
  scene.elements.push(bound);
  eq(validator.validateScene(scene).info.textCrossings, 3, 'a bound label is not counted');
  // A grouped arrow is a legend sample.
  down.groupIds = ['legend'];
  eq(validator.validateScene(scene).info.textCrossings, 0, 'nor a grouped arrow');

  // Neither committed example draws an arrow through text (#319).
  const names = (name) => {
    const built = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', `${name}.excalidraw`), 'utf8'));
    const byId = new Map(built.elements.map((el) => [el.id, el]));
    return validator.textCrossings(built.elements).map((c) => byId.get(c.text).text).join(' | ');
  };
  eq(names('starter-architecture'), '', 'starter-architecture');
  eq(names('aws-data-platform'), '', 'aws-data-platform');
});

// aws-data-platform's straight sqs -> dlq edge ran through the error lane's
// name, the one warning validate gave the committed example, and its label
// sat on the AppFlow icon (#319).
test('the AWS example\'s dead-letter edge misses the error lane\'s name, and its label sits on nothing (#319)', () => {
  const spec = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', 'aws-data-platform.spec.json'), 'utf8'));
  const { scene } = builder.buildDiagram(spec, { seed: 1 });
  eq(validator.validateScene(scene).warnings.join(' | '), '', 'no warning at all');
  const texts = scene.elements.filter((el) => el.type === 'text' && !el.containerId);
  const lane = texts.find((t) => t.text === 'Error handling & recovery');
  const band = texts.find((t) => t.text.startsWith('Cross-cutting'));
  eq(lane.x, band.x, 'the error lane lines up with the band below it');
  const label = texts.find((t) => t.text === '5 failed receives');
  const overlaps = (o) => label.x < o.x + o.width && o.x < label.x + label.width && label.y < o.y + o.height && o.y < label.y + label.height;
  const on = scene.elements.filter((el) => el !== label && ['text', 'image', 'rectangle'].includes(el.type)
    && !(el.type === 'rectangle' && el.strokeStyle === 'dashed') && overlaps(el));
  eq(on.map((el) => el.text ?? el.type).join(), '', 'the label overlaps no icon, box or text');
});

// "avoid" took its lanes from the whole drawing, so a band as wide as it -
// the example's cross-cutting row - left only the two outside it, and an edge
// boxed in by scopes kept its crossing (#319).
test('route "avoid" finds a way round when a full-width band leaves no lane on the whole drawing (#319)', () => {
  const col = (c, ids, parent) => ids.map((id, row) => ({ id, label: id.toUpperCase(), col: c, row, ...(parent && { parent }) }));
  const spec = {
    boundaries: [{ id: 'left', label: 'Left' }, { id: 'right', label: 'Right' }, { id: 'band', label: 'Cross-cutting' }],
    nodes: [...col(0, ['l0', 'l1', 'l2'], 'left'), ...col(1, ['a', 'm', 'b']), ...col(2, ['r0', 'r1', 'r2'], 'right'),
      { id: 'o0', label: 'O0', col: 0, row: 3, parent: 'band' }, { id: 'o2', label: 'O2', col: 2, row: 3, parent: 'band' }],
    edges: [{ from: 'a', to: 'b', route: 'avoid' }],
  };
  const built = builder.buildDiagram(spec, { seed: 1 });
  eq(built.report.crossings.join(), '', 'a -> b goes round M');
  const a = built.scene.elements.find((el) => el.type === 'arrow');
  assert(a.points.length > 2 && a.fixedSegments?.length, 'a detour, on fixed segments');
  eq(validator.validateScene(built.scene).warnings.filter((w) => w.includes('crosses')).join(), '', 'validate agrees');
});

test('a connector drawn through a node it does not connect is a warning that names both (#125)', () => {
  const row = (ids, extra = {}) => ids.map((id, col) => ({ id, label: id.toUpperCase(), col, row: 0, ...extra[id] }));
  const three = { nodes: row(['a', 'b', 'c']), edges: [{ from: 'a', to: 'c' }] };
  const built = builder.buildDiagram(three);
  const v = validator.validateScene(built.scene);
  assert(v.ok, `still valid: ${v.errors.join('; ')}`);
  const bBox = built.scene.elements.find((el) => el.type === 'rectangle' && el.x === 280);
  const crossing = v.warnings.filter((w) => w.includes('crosses'));
  eq(crossing.length, 1, 'one crossing warning');
  assert(crossing[0].includes(`"${bBox.id}"`), `the validator names node B's shape: ${crossing[0]}`);
  eq(v.info.crossings, 1, 'counted in info');
  eq(JSON.stringify(built.report.crossings), JSON.stringify(['edge a->c crosses node b; move b off the line or give the edge "route": "avoid"']),
    'the builder names the edge and the node from the spec');

  // Moved off the line, or a connector that only touches its own ends: nothing.
  eq(builder.buildDiagram({ ...three, nodes: row(['a', 'b', 'c'], { b: { row: 1 } }) }).report.crossings.length, 0, 'B moved down a row');
  eq(builder.buildDiagram({ ...three, edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }] }).report.crossings.length, 0, 'a chain');
  // An arrow into a boundary crosses its edge on purpose.
  const scoped = builder.buildDiagram({ nodes: row(['a', 'b', 'c'], { b: { parent: 'g' } }),
    boundaries: [{ id: 'g', kind: 'scope', label: 'Group' }], edges: [{ from: 'a', to: 'b' }] });
  eq(scoped.scene.elements.filter((el) => el.type === 'rectangle').length, 4, 'the boundary was drawn');
  eq(scoped.report.crossings.length, 0, `a boundary is not an obstacle: ${scoped.report.crossings}`);
  // A grouped node - here an icon placeholder with its caption - is one obstacle.
  const icon = builder.buildDiagram({ ...three, nodes: row(['a', 'b', 'c'], { b: { kind: 'placeholder' } }) });
  eq(JSON.stringify(icon.report.crossings), JSON.stringify(['edge a->c crosses node b; move b off the line or give the edge "route": "avoid"']), 'a grouped node');

  for (const name of ['starter-architecture', 'aws-data-platform', 'shared-icon-packs', 'shared-icon-gallery']) {
    const spec = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', `${name}.spec.json`), 'utf8'));
    eq(builder.buildDiagram(spec).report.crossings.length, 0, `${name} template`);
  }
  for (const name of ['starter-architecture', 'aws-data-platform']) {
    const scene = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', `${name}.excalidraw`), 'utf8'));
    eq(validator.validateScene(scene).info.crossings, 0, `${name} committed scene`);
  }

  const specPath = join(TMP, 'crossing.spec.json');
  writeFileSync(specPath, JSON.stringify(three));
  const printed = JSON.parse(node('build-diagram.mjs', [specPath, '--out', join(TMP, 'crossing.excalidraw')]));
  eq(JSON.stringify(printed.crossings), JSON.stringify(built.report.crossings), 'build-diagram prints it');
});

// The app re-routes a whole elbow arrow when a node moves, so a detour written
// only as points lasts until the first drag. Its fixed segments stay put: A, B,
// C in a row, then C dragged, in excalidraw/excalidraw@sha256:f7ee194a (#124).
test('route "avoid" takes an edge round a node in its way, on segments the app keeps (#124)', () => {
  const row = (ids, extra = {}) => ids.map((id, col) => ({ id, label: id.toUpperCase(), col, row: 0, ...extra[id] }));
  const three = { nodes: row(['a', 'b', 'c']), edges: [{ from: 'a', to: 'c', route: 'avoid' }] };
  const built = builder.buildDiagram(three);
  eq(built.report.crossings.length, 0, `nothing crossed: ${built.report.crossings}`);
  eq(built.report.unknownFields.length, 0, 'route is a field');
  const rects = built.scene.elements.filter((el) => el.type === 'rectangle');
  const a = built.scene.elements.find((el) => el.type === 'arrow');
  const pts = a.points.map(([x, y]) => ({ x: a.x + x, y: a.y + y }));
  const b = rects[1];
  assert(pts.slice(1).every((q, n) => {
    const p = pts[n];
    return Math.max(p.y, q.y) < b.y || Math.min(p.y, q.y) > b.y + b.height
      || Math.max(p.x, q.x) < b.x || Math.min(p.x, q.x) > b.x + b.width;
  }), 'no segment inside B');
  eq(a.startBinding.elementId, rects[0].id, 'still bound to A');
  eq(a.endBinding.elementId, rects[2].id, 'and to C');
  eq(JSON.stringify([a.startBinding.fixedPoint, a.endBinding.fixedPoint]), '[[0.5,0],[0.5,0]]', 'over the top: out of A, into C');
  eq(JSON.stringify(a.fixedSegments), JSON.stringify([{ index: 2, start: a.points[1], end: a.points[2] }]), 'the run over B is fixed');
  assert(validator.validateScene(built.scene).ok, 'a valid scene');

  // Spec-wide, from layout; an edge already clear draws exactly as without it.
  eq(builder.buildDiagram({ ...three, layout: { route: 'avoid' }, edges: [{ from: 'a', to: 'c' }] }).report.crossings.length, 0, 'layout.route');
  const clear = { nodes: row(['a', 'b']), edges: [{ from: 'a', to: 'b' }] };
  const shape = (spec) => builder.buildDiagram(spec).scene.elements.filter((el) => el.type === 'arrow')
    .map((el) => JSON.stringify([el.x, el.y, el.points, el.elbowed, el.fixedSegments, el.startBinding.fixedPoint]));
  eq(shape({ ...clear, layout: { route: 'avoid' } }).join(), shape(clear).join(), 'a clear edge is untouched');

  // Round a boundary that holds neither end, and off a lane another edge runs.
  const grid = {
    layout: { route: 'avoid' },
    boundaries: [{ id: 'core', label: 'Core', col: 1, row: 0, cols: 1, rows: 2 }],
    nodes: [
      { id: 'web', label: 'Web', col: 0, row: 0 }, { id: 'api', label: 'API', col: 1, row: 0, parent: 'core' },
      { id: 'db', kind: 'cylinder', label: 'Orders DB', col: 2, row: 0 }, { id: 'q', label: 'Queue', col: 1, row: 1, parent: 'core' },
      { id: 'w', label: 'Worker', col: 0, row: 2 }, { id: 'x', label: 'Mid', col: 1, row: 2 }, { id: 'z', label: 'Sink', col: 2, row: 2 },
    ],
    edges: [{ from: 'web', to: 'db' }, { from: 'w', to: 'z' }, { from: 'web', to: 'api' }, { from: 'api', to: 'q' }, { from: 'web', to: 'z' }],
  };
  const g = builder.buildDiagram(grid);
  eq(g.report.crossings.length, 0, `grid: ${g.report.crossings}`);
  const core = g.scene.elements.find((el) => el.type === 'rectangle' && el.strokeStyle === 'dashed');
  const sink = g.scene.elements.filter((el) => el.type === 'arrow').at(-1);
  const inCore = sink.points.map(([x, y]) => [sink.x + x, sink.y + y])
    .some(([x, y]) => x > core.x && x < core.x + core.width && y > core.y && y < core.y + core.height);
  assert(!inCore, 'web -> z stays out of Core');
});

// Draw.io's validate reads this off the file; a scene cannot tell an icon from
// a drawn glyph, so the Excalidraw build report says it from the spec (#244).
test('the build report notes an icon no edge touches, and not a box (#244)', () => {
  const notes = (spec) => builder.buildDiagram(spec).report.notes.filter((n) => n.includes('no edge'));
  const spec = {
    nodes: [
      { id: 'a', label: 'A', col: 0, row: 0 },
      { id: 'b', kind: 'placeholder', label: 'B', col: 1, row: 0 },
      { id: 'lonely', kind: 'placeholder', label: 'Never connected', col: 2, row: 0 },
      { id: 'box', label: 'Plain box', col: 3, row: 0 },
    ],
    edges: [{ from: 'a', to: 'b' }],
  };
  eq(notes(spec).join('; '), '1 icon has no edge: lonely', 'the unconnected icon, and only it');
  eq(notes({ ...spec, edges: [...spec.edges, { from: 'b', to: 'lonely' }] }).join('; '), '', 'connected, nothing');
  // The committed AWS example's cross-cutting tier is unconnected by design.
  const aws = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', 'aws-data-platform.spec.json'), 'utf8'));
  eq(notes(aws).join('; '), '6 icons have no edge: iam, kms, trail, xray, catalog, lakef', 'the intended note, and no other');
});

test('a seeded build is byte-identical across processes, and unseeded builds stay random (#119)', () => {
  const dir = join(TMP, 'seeded');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // One template with library icons and embedded files, one plain.
  for (const name of ['aws-data-platform', 'starter-architecture']) {
    const spec = join(SKILL, 'assets', 'templates', `${name}.spec.json`);
    const out = (tag) => join(dir, `${name}-${tag}.excalidraw`);
    for (const tag of ['a', 'b']) {
      const r = buildCli(spec, '--out', out(tag), '--seed', '119', '--defaults');
      eq(r.status, 0, `${name} ${tag} builds: ${r.stderr}`);
      if (tag === 'a') eq(JSON.parse(r.stdout).seed, 119, 'the seed is printed');
    }
    const a = readFileSync(out('a'), 'utf8');
    eq(a, readFileSync(out('b'), 'utf8'), `${name}: same seed, same bytes`);
    const scene = JSON.parse(a);
    eq(renderer.sceneToSvg(scene), renderer.sceneToSvg(JSON.parse(readFileSync(out('b'), 'utf8'))), `${name}: same SVG`);
    const ids = scene.elements.map((el) => el.id);
    eq(new Set(ids).size, ids.length, `${name}: ids are unique`);
    assert(scene.elements.every((el) => el.seed > 0), `${name}: no zero seed, which would draw at random`);
    eq(validator.validateScene(scene).errors.length, 0, `${name}: bindings stay valid`);

    eq(buildCli(spec, '--out', out('c'), '--seed', '120', '--defaults').status, 0, 'another seed builds');
    assert(readFileSync(out('c'), 'utf8') !== a, `${name}: another seed, another scene`);
    eq(buildCli(spec, '--out', out('u'), '--defaults').status, 0, 'an unseeded build');
    assert(readFileSync(out('u'), 'utf8') !== a, `${name}: no seed, random as before`);
  }

  const spec = { nodes: [{ id: 'a', label: 'A', col: 0, row: 0 }] };
  eq(JSON.stringify(builder.buildDiagram(spec, { seed: 7 }).scene), JSON.stringify(builder.buildDiagram(spec, { seed: 7 }).scene), 'the API takes a seed');
  assert(JSON.stringify(builder.buildDiagram(spec).scene) !== JSON.stringify(builder.buildDiagram(spec).scene), 'the API is random without one');
  eq(builder.buildDiagram(spec, { seed: 7 }).scene.elements[0].updated, core.SEEDED_TIME, 'a seeded build does not read the clock');
  assert(builder.buildDiagram(spec).scene.elements[0].updated > core.SEEDED_TIME, 'an unseeded one does');
  for (const bad of ['-1', 'abc', '4294967296', '1.5']) {
    const r = buildCli(join(dir, 'none.json'), '--out', join(dir, 'none.excalidraw'), '--seed', bad);
    eq(r.status, 2, `--seed ${bad} is a usage error`);
    assert(r.stderr.includes('--seed expects a whole number'), `--seed ${bad} says why`);
  }
  let threw = null;
  try { builder.buildDiagram(spec, { seed: -1 }); } catch (error) { threw = error; }
  assert(threw instanceof builder.SpecError, 'the API refuses a bad seed');
});

// #152: `browse --install --force` wrote the download over the installed
// library and only then parsed it, so a malformed replacement destroyed a
// working library while the registry still described the old one - and every
// icon search that enumerated it threw. Run offline against an injected fetch;
// nothing here reaches the network.
const install152 = await (async () => {
  const slug = 'arkitect-test-152';
  const source = `${slug}.excalidrawlib`;
  const file = join(browse.LIB_DIR, source);
  const registry = join(browse.LIB_DIR, 'installed.json');
  const library = (name) => JSON.stringify({
    type: 'excalidrawlib',
    version: 2,
    libraryItems: [{ id: name, name, elements: [core.rectangle({ x: 0, y: 0, width: 10, height: 10 })] }],
  });
  const realFetch = globalThis.fetch;
  const priorRegistry = existsSync(registry) ? readFileSync(registry) : null;
  const serve = (text) => { globalThis.fetch = async () => new Response(text); };
  const entry = () => (existsSync(registry) ? JSON.parse(readFileSync(registry, 'utf8'))[slug] : undefined);
  const out = {};
  try {
    // A first installation that does not parse.
    serve('not a library');
    out.firstFail = await settle(browse.installLibrary(source));
    out.fileAfterFirstFail = existsSync(file);
    out.entryAfterFirstFail = entry();

    // A good one.
    serve(library('one'));
    out.installed = await settle(browse.installLibrary(source, { force: true }));
    out.goodBytes = readFileSync(file);
    out.goodEntry = JSON.stringify(entry());

    // The reported case: a forced replacement that does not parse.
    serve('not a library');
    out.replaceFail = await settle(browse.installLibrary(source, { force: true }));
    out.bytesAfterFail = readFileSync(file);
    out.entryAfterFail = JSON.stringify(entry());
    out.itemsAfterFail = await settle((async () => browse.libraryItems(slug))());

    // And a forced replacement that does.
    serve(library('two'));
    out.replaceOk = await settle(browse.installLibrary(source, { force: true }));
    out.bytesAfterOk = readFileSync(file);
    out.entryAfterOk = JSON.stringify(entry());

    out.strays = readdirSync(browse.LIB_DIR).filter((f) => f.includes('.incoming-'));
  } finally {
    globalThis.fetch = realFetch;
    rmSync(file, { force: true });
    if (priorRegistry) writeFileSync(registry, priorRegistry);
    else rmSync(registry, { force: true });
  }
  return out;
})();

test('a library that does not parse never replaces the installed one (#152)', () => {
  const r = install152;
  assert(r.firstFail.error, 'a first installation that does not parse fails');
  eq(r.fileAfterFirstFail, false, 'and leaves no library behind');
  eq(r.entryAfterFirstFail, undefined, 'and no registry entry');

  assert(!r.installed.error, `a valid library installs: ${r.installed.error?.message}`);
  eq(r.installed.value.items, 1, 'with its item counted');

  assert(r.replaceFail.error, 'a forced replacement that does not parse fails');
  assert(r.goodBytes.equals(r.bytesAfterFail), 'and the installed library is byte-identical');
  eq(r.entryAfterFail, r.goodEntry, 'and its registry entry is unchanged');
  assert(!r.itemsAfterFail.error, 'so an icon search over it still works');
  eq(r.itemsAfterFail.value.length, 1, 'and still finds the item');

  assert(!r.replaceOk.error, 'a valid forced replacement still succeeds');
  assert(!r.goodBytes.equals(r.bytesAfterOk), 'and does replace the bytes');
  assert(r.entryAfterOk !== r.goodEntry, 'and updates the registry with it');

  eq(r.strays.join(' '), '', 'no staging file is left behind');
});

// #444: an icon made from a URL, a library install and the catalogue index each
// followed every redirect, plain http included, read the whole body before any
// size check (the library and the index had none) and set no time limit.
// Offline, against a fake fetch: nothing here reaches the network.
const download444 = await (async () => {
  const slug = 'arkitect-test-444';
  const key = `${TEST_PREFIX}fetched-444`;
  const realFetch = globalThis.fetch;
  const index = join(browse.LIB_DIR, 'index.json');
  const priorIndex = existsSync(index) ? readFileSync(index) : null;
  const big = 24 * 1024 * 1024;
  const fetchWith = async (routes, run) => {
    const web = fakeWeb(routes);
    globalThis.fetch = web.fetch;
    try { return { ...(await settle(run())), web }; } finally { globalThis.fetch = realFetch; }
  };
  const out = {};
  try {
    out.iconToHttp = await fetchWith({
      'https://logo.invalid/a.svg': { status: 302, headers: { location: 'http://logo.invalid/a.svg' } },
      'http://logo.invalid/a.svg': { body: DONUT_SVG },
    }, () => icons.fetchIcon(key, 'https://logo.invalid/a.svg', { force: true }));
    out.iconAfterHttp = icons.loadIndex()[key];
    out.iconStreamed = await fetchWith({ 'https://logo.invalid/big.svg': { size: big } },
      () => icons.fetchIcon(key, 'https://logo.invalid/big.svg', { force: true }));
    out.iconHop = await fetchWith({
      'https://logo.invalid/latest.svg': { status: 307, headers: { location: 'https://cdn.logo.invalid/a.svg' } },
      'https://cdn.logo.invalid/a.svg': { body: DONUT_SVG },
    }, () => icons.fetchIcon(key, 'https://logo.invalid/latest.svg', { force: true }));

    const library = JSON.stringify({ type: 'excalidrawlib', version: 2, libraryItems: [] });
    out.libToHttp = await fetchWith({
      [`https://libraries.excalidraw.com/libraries/${slug}.excalidrawlib`]:
        { status: 301, headers: { location: `http://libraries.excalidraw.com/libraries/${slug}.excalidrawlib` } },
      [`http://libraries.excalidraw.com/libraries/${slug}.excalidrawlib`]: { body: library },
    }, () => browse.installLibrary(`${slug}.excalidrawlib`, { force: true }));
    out.libFileAfterHttp = existsSync(join(browse.LIB_DIR, `${slug}.excalidrawlib`));
    out.libStreamed = await fetchWith({ [`https://libraries.excalidraw.com/libraries/${slug}.excalidrawlib`]: { size: big } },
      () => browse.installLibrary(`${slug}.excalidrawlib`, { force: true }));
    out.indexStreamed = await fetchWith({
      'https://raw.githubusercontent.com/excalidraw/excalidraw-libraries/main/libraries.json': { size: big },
    }, () => browse.updateIndex());
  } finally {
    globalThis.fetch = realFetch;
    try { icons.removeIcon(key); } catch { /* never made */ }
    rmSync(join(browse.LIB_DIR, `${slug}.excalidrawlib`), { force: true });
    if (priorIndex) writeFileSync(index, priorIndex);
    else rmSync(index, { force: true });
  }
  return out;
})();

test('an icon, a library and the catalogue download only over https, up to a limit, with a time limit (#444)', () => {
  const r = download444;
  const limitOf = (mb) => mb * 1024 * 1024 + 2 * 65536;

  assert(/refused a redirect to http:/.test(r.iconToHttp.error?.message), `an icon redirected to http is refused: ${r.iconToHttp.error?.message}`);
  eq(r.iconToHttp.web.calls.length, 1, 'before the http URL is requested');
  eq(r.iconAfterHttp, undefined, 'and no icon is made');
  assert(/too large/.test(r.iconStreamed.error?.message), `a 24 MB icon is refused: ${r.iconStreamed.error?.message}`);
  assert(r.iconStreamed.web.pulled <= limitOf(3), `reading stops at the 3 MB limit, not after ${r.iconStreamed.web.pulled} bytes`);
  assert(!r.iconHop.error, `an https redirect is followed: ${r.iconHop.error?.message}`);
  eq(r.iconHop.value.entry.source, 'https://cdn.logo.invalid/a.svg', 'and the icon records the URL its bytes came from');
  const opts = r.iconHop.web.calls[0].opts;
  eq(opts.redirect, 'manual', 'each hop is checked before it is requested');
  assert(opts.signal instanceof AbortSignal, 'with a time limit');

  assert(/refused a redirect to http:/.test(r.libToHttp.error?.message), `a library redirected to http is refused: ${r.libToHttp.error?.message}`);
  eq(r.libFileAfterHttp, false, 'and nothing is installed');
  assert(/too large/.test(r.libStreamed.error?.message), `a 24 MB library is refused: ${r.libStreamed.error?.message}`);
  assert(r.libStreamed.web.pulled <= limitOf(20), `reading stops at the 20 MB limit, not after ${r.libStreamed.web.pulled} bytes`);
  assert(r.libStreamed.web.calls[0].opts.signal instanceof AbortSignal, 'with a time limit');
  assert(/too large/.test(r.indexStreamed.error?.message), `a 24 MB catalogue index is refused: ${r.indexStreamed.error?.message}`);
  assert(r.indexStreamed.web.pulled <= limitOf(20), `reading stops at the 20 MB limit, not after ${r.indexStreamed.web.pulled} bytes`);

  // The page said the catalogue came from libraries.excalidraw.com alone.
  const privacy = readFileSync(join(ROOT, 'docs', 'privacy.md'), 'utf8');
  for (const host of ['raw.githubusercontent.com', 'libraries.excalidraw.com']) {
    assert(privacy.includes(`\`${host}\``), `docs/privacy.md names ${host}, a host the catalogue is fetched from`);
  }
  assert(/redirect only to another https URL/.test(privacy), 'docs/privacy.md says a redirect stays on https');
});

test('the docker compose file pins the official image and a port', () => {
  const compose = readFileSync(join(ROOT, 'docker', 'docker-compose.yml'), 'utf8');
  assert(/image:\s*excalidraw\/excalidraw/.test(compose), 'official image');
  assert(/:80"/.test(compose), 'container port 80 is published');
});

// The container served excalidraw.com's app as it came: Share, Live
// collaboration and the AI tools post to Excalidraw's servers, and the docs
// said it had no backend. A policy closes those exits in the browser, and the
// port is not offered to the network (#348).
test('the Excalidraw container serves the app under a policy that reaches only itself, on 127.0.0.1 (#348)', () => {
  const compose = readFileSync(join(ROOT, 'docker', 'docker-compose.yml'), 'utf8');
  assert(/^\s*- "127\.0\.0\.1:\$\{EXCALIDRAW_PORT:-3000\}:80"/m.test(compose), 'the port is published on 127.0.0.1 only');
  assert(/^\s*- \.\/nginx\.conf:\/etc\/nginx\/conf\.d\/default\.conf:ro$/m.test(compose), 'the nginx config is mounted, read-only');
  assert(/^\s*read_only: true$/m.test(compose), 'the container stays read-only');

  const conf = readFileSync(join(ROOT, 'docker', 'nginx.conf'), 'utf8');
  const header = /add_header Content-Security-Policy "([^"]+)" always;/.exec(conf);
  assert(header, 'nginx.conf sets the policy on every response');
  const policy = Object.fromEntries(header[1].split(';').map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([k, ...v]) => [k, v]));
  eq(policy['default-src']?.join(' '), "'self'", 'default-src');
  for (const directive of ['connect-src', 'font-src', 'script-src', 'img-src', 'worker-src']) {
    assert(policy[directive]?.includes("'self'") && policy[directive].every((s) => s.startsWith("'") || ['data:', 'blob:'].includes(s)),
      `${directive} names no host: ${policy[directive]?.join(' ')}`);
  }
  eq(policy['frame-src']?.join(' '), "'none'", 'frame-src');

  for (const file of ['docs/privacy.md', 'docs/apps.md', 'skills/arkitect-excalidraw/references/rendering.md', 'skills/arkitect-excalidraw/SKILL.md', 'docker/docker-compose.yml']) {
    assert(!/no backend/i.test(readFileSync(join(ROOT, file), 'utf8')), `${file} still says the container has no backend`);
  }
});

// -------------------------------------------------------------

// A plugin update replaces the plugin folder, and made icons and installed
// libraries lived in it (#257). They go to the store now; the old folders are
// still read, never written.
test('a made icon and an installed library live in the store, and ones from the plugin folder are still found (#257)', () => {
  const home = process.env.ARKITECT_HOME;
  eq(icons.ICON_DIR, join(home, 'excalidraw', 'icons'), 'icons are in the store ARKITECT_HOME names');
  eq(browse.LIB_DIR, join(home, 'excalidraw', 'libraries'), 'and so are libraries');

  const key = `${TEST_PREFIX}store-257`;
  const oldKey = `${TEST_PREFIX}legacy-257`;
  const slug = 'arkitect-test-legacy-257';
  const legacyIcons = join(icons.LEGACY_ICON_DIR, 'index.json');
  const legacyLibs = join(browse.LEGACY_LIB_DIR, 'installed.json');
  const priorIcons = existsSync(legacyIcons) ? readFileSync(legacyIcons) : null;
  const priorLibs = existsSync(legacyLibs) ? readFileSync(legacyLibs) : null;
  const moved = [];
  try {
    const { entry } = icons.storeIcon(key, Buffer.from(DONUT_SVG, 'utf8'), { force: true });
    assert(existsSync(join(icons.ICON_DIR, entry.file)) && !existsSync(join(icons.LEGACY_ICON_DIR, entry.file)), 'written under the store only');
    assert(finder.resolveIcon(key), 'and found there');

    // Made before #257: its files and index entry only in the plugin folder.
    const made = icons.storeIcon(oldKey, Buffer.from(DONUT_SVG, 'utf8'), { force: true }).entry;
    mkdirSync(join(icons.LEGACY_ICON_DIR, 'items'), { recursive: true });
    for (const rel of [made.file, join('items', `${oldKey}.excalidrawlib`)]) {
      writeFileSync(join(icons.LEGACY_ICON_DIR, rel), readFileSync(join(icons.ICON_DIR, rel)));
      rmSync(join(icons.ICON_DIR, rel));
      moved.push(join(icons.LEGACY_ICON_DIR, rel));
    }
    const storeIndex = JSON.parse(readFileSync(join(icons.ICON_DIR, 'index.json'), 'utf8'));
    delete storeIndex[oldKey];
    writeFileSync(join(icons.ICON_DIR, 'index.json'), JSON.stringify(storeIndex));
    writeFileSync(legacyIcons, JSON.stringify({ ...(priorIcons ? JSON.parse(priorIcons) : {}), [oldKey]: made }));
    eq(icons.getIcon(oldKey)?.sourcePath, join(icons.LEGACY_ICON_DIR, made.file), 'found where it was made');
    assert(finder.resolveIcon(oldKey), 'and drawn from there');

    // Installed before #257.
    const libFile = join(browse.LEGACY_LIB_DIR, `${slug}.excalidrawlib`);
    writeFileSync(libFile, JSON.stringify({ type: 'excalidrawlib', version: 2,
      libraryItems: [{ id: 'x', name: 'Legacy mark', elements: [core.rectangle({ x: 0, y: 0, width: 10, height: 10 })] }] }));
    moved.push(libFile);
    writeFileSync(legacyLibs, JSON.stringify({ ...(priorLibs ? JSON.parse(priorLibs) : {}),
      [slug]: { slug, file: `${slug}.excalidrawlib`, name: slug, itemNames: [], items: 1 } }));
    assert(browse.listInstalled().some((m) => m.slug === slug), 'listed');
    eq(browse.libraryItems(slug)?.[0]?.name, 'Legacy mark', 'and read from the plugin folder');
  } finally {
    if (priorIcons) writeFileSync(legacyIcons, priorIcons); else rmSync(legacyIcons, { force: true });
    if (priorLibs) writeFileSync(legacyLibs, priorLibs); else rmSync(legacyLibs, { force: true });
    for (const f of moved) rmSync(f, { force: true });
    try { icons.removeIcon(key); } catch { /* already gone */ }
  }
});

// One object per element, every stroke of a library icon included, made
// --cells 140 KB on the 48-node template: the route the read hook names in
// place of reading the file (#385).
test('analyze --cells prints one row per spec entry, every element only with --all (#385)', () => {
  const template = join(SKILL, 'assets', 'templates', 'aws-data-platform.excalidraw');
  const spec = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', 'aws-data-platform.spec.json'), 'utf8'));
  const run = (file, ...args) => spawnSync(process.execPath, [join(SCRIPTS, 'analyze-excalidraw.mjs'), file, ...args], { encoding: 'utf8' });
  const cells = run(template, '--cells');
  eq(cells.status, 0, cells.stderr);
  assert(cells.stdout.length < 8192, `the table is ${cells.stdout.length} B`);
  const rows = cells.stdout.trim().split('\n').filter((line) => !line.startsWith('#'));
  const named = (part, id) => rows.filter((r) => r.startsWith(`${part}:${id} `)).length;
  for (const n of spec.nodes) eq(named('node', n.id), 1, `one row for node ${n.id}`);
  for (const b of spec.boundaries ?? []) eq(named('boundary', b.id), 1, `one row for boundary ${b.id}`);
  const scene = JSON.parse(readFileSync(template, 'utf8'));
  const edges = new Set(scene.elements.map((el) => el.customData?.arkitect?.edge).filter(Boolean));
  eq(rows.filter((r) => r.startsWith('edge:')).length, edges.size, 'one row per edge');
  const oltp = scene.elements.filter((el) => el.customData?.arkitect?.node === 'oltp' && !el.isDeleted);
  const row = rows.find((r) => r.startsWith('node:oltp '));
  assert(row.endsWith(` (${oltp.length})`), `the row counts its elements: ${row}`);
  assert(/^node:oltp \w+ [\w-]{8} -?\d+,-?\d+ \d+x\d+ \(\d+\)$/.test(row), `type, short id, box, count: ${row}`);
  const all = run(template, '--cells', '--all');
  eq(JSON.parse(all.stdout).length, scene.elements.filter((el) => !el.isDeleted).length, '--all keeps a row per element');
  const bare = run(template, '--all');
  eq(bare.status, 2, '--all needs --cells');

  // A scene no spec drew: one row per outermost group, else per element.
  const foreign = { type: 'excalidraw', version: 2, elements: [
    { ...core.rectangle({ x: 0, y: 0, width: 100, height: 50 }), groupIds: ['inner', 'outer'] },
    { ...core.rectangle({ x: 120, y: 0, width: 40, height: 40 }), groupIds: ['outer'] },
    core.rectangle({ x: 300, y: 0, width: 60, height: 60 }),
  ], files: {} };
  const file = join(TMP, 'foreign-cells.excalidraw');
  writeFileSync(file, JSON.stringify(foreign));
  const lines = run(file, '--cells').stdout.trim().split('\n').slice(1);
  eq(lines.length, 2, `one row for the group, one for the loose shape: ${lines.join(' | ')}`);
  assert(lines[0].startsWith('- rectangle ') && lines[0].endsWith(' 0,0 160x50 (2)'), lines[0]);
});

// --cells prints no text and shortens ids to eight characters, so a named
// component had no route to the id an edit needs (#266).
test('analyze --find returns the full id of the shape a label names, and an edit can bind to it (#266)', () => {
  const { scene } = builder.buildDiagram({
    nodes: [
      { id: 'api', kind: 'box', label: 'Checkout API', col: 0, row: 0 },
      { id: 'db', kind: 'icon', icon: 'postgres', label: 'Orders DB', col: 1, row: 0 },
    ],
  });
  const file = join(TMP, 'find-label.excalidraw');
  writeFileSync(file, JSON.stringify(scene));
  const run = (...args) => spawnSync(process.execPath, [join(SCRIPTS, 'analyze-excalidraw.mjs'), file, ...args], { encoding: 'utf8' });

  const api = JSON.parse(run('--find', 'checkout api').stdout);
  const box = scene.elements.find((el) => el.type === 'rectangle' && el.boundElements?.some((b) => b.type === 'text'));
  eq(JSON.stringify(api.map((f) => [f.id, f.type, f.label])), JSON.stringify([[box.id, 'rectangle', 'Checkout API']]), 'the box, not its text, by its full id');
  const db = JSON.parse(run('--find', 'Orders').stdout);
  eq(db.length, 1, 'one match for the caption');
  const icon = scene.elements.find((el) => el.id === db[0].id);
  assert(icon && icon.type !== 'text', `a caption leads to the mark grouped with it: ${db[0].type}`);
  const out = run('--find', 'orders').stdout;
  assert(!/dataURL|data:image/.test(out), 'no image data');
  const cells = run('--cells').stdout;
  assert(!cells.includes('Checkout') && !cells.includes(box.id), '--cells stays label-free, with short ids');

  // The edit the lookup is for: an arrow bound to both shapes it named.
  const arrow = core.arrow({ x: 0, y: 0, points: [[0, 0], [10, 0]] });
  core.bindArrow(arrow, box, icon);
  scene.elements.push(arrow);
  const v = validator.validateScene(scene);
  assert(v.ok && !v.warnings.some((w) => w.includes(arrow.id)), `bound at both ends: ${[...v.errors, ...v.warnings].join('; ')}`);
});

// A shared wordmark was fitted on its long side alone, 100x17 (#254), and
// placed at the top of its cell, so arrows to it stepped 42px (#255).
test('a shared wordmark gets Draw.io\'s floor and sits on its row\'s centre line (#254, #255)', () => {
  const drawn = (icon) => builder.buildDiagram({ nodes: [{ id: 'i', kind: 'icon', icon, label: 'x' }] }, { seed: 1 })
    .scene.elements.find((el) => el.type === 'image');
  for (const [id, size] of [['ml-training/metaflow', '200x33'], ['ai-frameworks/pydanticai', '200x32'], ['data-platforms/apacheiceberg', '122x33']]) {
    const img = drawn(`drawio:${id}`);
    eq(`${img.width}x${img.height}`, size, `${id} at fitCell's size for a 100px footprint`);
  }
  const square = drawn('drawio:aws/aws-lambda');
  eq(`${square.x},${square.y},${square.width}x${square.height}`, '0,0,100x100', 'a square mark builds as before');

  const { scene } = builder.buildDiagram({ nodes: [
    { id: 'l', kind: 'icon', icon: 'drawio:aws/aws-lambda', label: 'Lambda', col: 0 },
    { id: 'w', kind: 'icon', icon: 'drawio:ai-frameworks/pydanticai', label: 'PydanticAI', col: 1 },
    { id: 'q', kind: 'icon', icon: 'drawio:aws/amazon-simple-queue-service', label: 'Queue', col: 2 },
  ], edges: [{ from: 'l', to: 'w' }, { from: 'w', to: 'q' }] }, { seed: 1 });
  const centres = scene.elements.filter((el) => el.type === 'image').map((el) => el.y + el.height / 2);
  eq(centres.join(','), '50,50,50', 'one centre line');
  for (const a of scene.elements.filter((el) => el.type === 'arrow')) eq(a.points.length, 2, 'a straight arrow');
});

// The app draws a frame's name above the frame, where the scope's own label
// was: the two names overlapped (#236).
test('a frame inside a scope leaves the scope\'s label clear of the frame\'s name (#236)', () => {
  const spec = { boundaries: [{ id: 'acct', label: 'Account' }, { id: 'f', kind: 'frame', label: 'One', parent: 'acct' }],
    nodes: [{ id: 'a', label: 'A', parent: 'f' }] };
  const { scene } = builder.buildDiagram(spec, { seed: 1 });
  const label = scene.elements.find((el) => el.type === 'text' && el.text === 'Account');
  const fr = scene.elements.find((el) => el.type === 'frame');
  // The app's name strip: 14px text a few pixels above the frame.
  assert(label.y + label.height <= fr.y - 20, `the label ends at ${label.y + label.height}, the frame's name starts near ${fr.y - 20}`);
  const alone = builder.buildDiagram({ boundaries: [{ id: 'f', kind: 'frame', label: 'One' }], nodes: [{ id: 'a', label: 'A', parent: 'f' }] }, { seed: 1 });
  const before = alone.scene.elements.find((el) => el.type === 'frame');
  eq(`${before.x},${before.y},${before.width}x${before.height}`, `${fr.x},${fr.y},${fr.width}x${fr.height}`, 'a frame on its own builds as before');
});

// A boundary covers every cell between its members, so a node the spec put
// outside it, set between two members, was drawn inside it; validate passed
// and the report said nothing (#378).
test('an Excalidraw node drawn inside a boundary it is not a member of is noted by the build and warned by validate (#378)', () => {
  const nodes = (outside) => [{ id: 'a', label: 'Orders', col: 0, parent: 'vpc' }, { id: 'w', label: 'Worker', col: outside === 1 ? 2 : 1, parent: 'vpc' },
    { id: 'b', label: 'Outside', col: outside }];
  const stray = (spec) => {
    const { scene, report } = builder.buildDiagram(spec, { seed: 1 });
    return { notes: report.notes.filter((n) => /is not its member/.test(n)), warned: validator.validateScene(scene).warnings.filter((w) => /is not its member/.test(w)), scene };
  };
  const said = 'node "b" is drawn inside or across boundary "vpc" but is not its member: move it past the members of "vpc", or make it a member (`parent`)';
  const between = stray({ boundaries: [{ id: 'vpc', label: 'VPC' }], nodes: nodes(1) });
  eq(between.notes.join(), said, 'the build names the node and the boundary');
  eq(between.warned.join(), said, 'validate names both');
  const control = stray({ boundaries: [{ id: 'vpc', label: 'VPC' }], nodes: nodes(2) });
  eq([...control.notes, ...control.warned].join(), '', 'outside, past the members: nothing');
  // Membership is stamped, so validate reads it off the scene.
  const tags = between.scene.elements.map((el) => el.customData?.arkitect).filter((t) => t?.node === 'a' || t?.node === 'b');
  assert(tags.some((t) => t.node === 'a' && t.parent === 'vpc') && tags.every((t) => t.node !== 'b' || !('parent' in t)), JSON.stringify(tags));
  // A frame parent and a nested member are no strays.
  const framed = stray({ boundaries: [{ id: 'vpc', kind: 'frame', label: 'VPC' }, { id: 'sub', label: 'Subnet', parent: 'vpc' }],
    nodes: [{ id: 'a', label: 'A', parent: 'sub' }, { id: 'c', label: 'C', parent: 'vpc', col: 1 }] });
  eq([...framed.notes, ...framed.warned].join(), '', 'members at any depth');
  // A scene built before the stamp has no membership to check against.
  const old = structuredClone(between.scene);
  for (const el of old.elements) if (el.customData?.arkitect) delete el.customData.arkitect.parent;
  eq(validator.validateScene(old).warnings.filter((w) => /is not its member/.test(w)).join(), '', 'an unstamped scene is not checked');
  for (const name of ['starter-architecture', 'aws-data-platform']) {
    const spec = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', `${name}.spec.json`), 'utf8'));
    const t = stray(spec);
    eq([...t.notes, ...t.warned].join(), '', `${name}: no new entry`);
  }
});

// A child scope's outside label stands clear of that scope, and crossed the
// border of the frame it belongs to by 24px, with validate clean (#392).
test('a parent boundary holds a child scope\'s outside label, with padding (#392)', () => {
  const holds = (outer, inner, pad, what) => {
    assert(inner.x - outer.x >= pad && inner.y - outer.y >= pad
      && outer.x + outer.width - (inner.x + inner.width) >= pad && outer.y + outer.height - (inner.y + inner.height) >= pad,
    `${what}: ${inner.x},${inner.y} ${inner.width}x${inner.height} is not ${pad}px inside ${outer.x},${outer.y} ${outer.width}x${outer.height}`);
  };
  const long = 'Order management and fulfilment';
  for (const [parent, text] of [[{ id: 'f', kind: 'frame' }, 'Orders'], [{ id: 'f', kind: 'frame' }, long], [{ id: 'f', label: 'Account' }, long]]) {
    const spec = { boundaries: [parent, { id: 's', parent: 'f', label: text, labelPlacement: 'outside' }] };
    const { scene } = builder.buildDiagram(spec, { seed: 1 });
    const label = scene.elements.find((el) => el.type === 'text' && el.text === text);
    const outer = parent.kind === 'frame' ? scene.elements.find((el) => el.type === 'frame')
      : scene.elements.filter((el) => el.type === 'rectangle').sort((a, b) => b.width * b.height - a.width * a.height)[0];
    holds(outer, label, 20, `"${text}" in a ${parent.kind ?? 'scope'}`);
    if (parent.kind === 'frame') eq(label.frameId, outer.id, 'the label belongs to the frame');
    eq(validator.validateScene(scene).warnings.length, 0, 'validates clean');
  }
  // A top-level outside label still sits clear of its own box, which it does not size.
  const { scene } = builder.buildDiagram({ boundaries: [{ id: 's', label: long, labelPlacement: 'outside' }] }, { seed: 1 });
  const box = scene.elements.find((el) => el.type === 'rectangle');
  const label = scene.elements.find((el) => el.type === 'text');
  assert(label.y + label.height <= box.y && label.width > box.width, 'a top-level outside label stays above and wider than its box');
});

// A spelling grader is only fair if it passes the spelling the style guide
// asks for: "PostgreSQL" is Postgre + SQL (#208, #286).
test('the unknown-product eval case accepts "PostgreSQL" and "Postgres", and fails a reply naming neither (#286)', () => {
  const yaml = readFileSync(join(ROOT, 'evals', 'excalidraw', 'unknown-product-placeholder', 'case.yaml'), 'utf8').replace(/\r\n/g, '\n');
  const grader = new RegExp(yaml.match(/name: every-component-accounted-for\n\s+target: last_message\n\s+pattern: '([^']+)'/)[1]);
  assert(grader.test('React: react mark. Quillrose Ledger: placeholder. PostgreSQL: databases/postgresql.'), 'PostgreSQL passes');
  assert(grader.test('React app, Quillrose placeholder, Postgres cylinder'), 'Postgres passes');
  assert(!grader.test('React app, Quillrose placeholder, a database'), 'a reply naming neither fails');
});

// `analyze a.excalidraw --out a.excalidraw` wrote its summary over the scene,
// with no backup and exit 0, and `build` wrote over its own spec (#349).
test('Excalidraw analyze and build refuse an --out that names their input or the wrong kind of file (#349)', () => {
  const dir = join(TMP, 'out-guard');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const scene = join(dir, 'a.excalidraw');
  const spec = join(dir, 'a.spec.json');
  writeFileSync(scene, readFileSync(STARTER));
  writeFileSync(spec, readFileSync(STARTER_SPEC));
  const before = { [scene]: readFileSync(scene, 'utf8'), [spec]: readFileSync(spec, 'utf8') };
  for (const [args, message] of [
    [['analyze', scene, '--out', scene], /is the file this reads/],
    [['analyze', scene, '--out', join(dir, 'x.drawio')], /is a \.drawio diagram/],
    [['build', spec, '--out', spec], /is the file this reads/],
    [['build', spec, '--out', join(dir, 'x.drawio')], /--out must end in \.excalidraw or \.json, got "\.drawio"/],
  ]) {
    const r = arkitect(...args);
    eq(r.status, 2, `${args.join(' ')}: usage status`);
    assert(message.test(r.stderr) && !hasStack(r), `${args[0]}: said "${r.stderr.trim().split('\n')[0]}"`);
  }
  for (const [file, text] of Object.entries(before)) eq(readFileSync(file, 'utf8'), text, `${file} untouched`);
  eq(readdirSync(dir).length, 2, 'no backup and no stray file');
  eq(arkitect('build', spec, '--out', join(dir, 'b.excalidraw'), '--defaults').status, 0, 'a .excalidraw still builds');
  eq(arkitect('analyze', scene, '--out', join(dir, 'summary.json')).status, 0, 'a .json summary still writes');
});

// A hard link to the input has a path of its own, so the #349 guard let
// `analyze a.excalidraw --out summary.json` replace the scene through it (#391).
test('Excalidraw analyze and build refuse an --out that is another name for their input (#391)', () => {
  const dir = join(TMP, 'out-alias');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const scene = join(dir, 'a.excalidraw');
  const spec = join(dir, 'a.spec.json');
  writeFileSync(scene, readFileSync(STARTER));
  writeFileSync(spec, readFileSync(STARTER_SPEC));
  linkSync(scene, join(dir, 'summary.json'));
  linkSync(spec, join(dir, 'spec-alias.excalidraw'));
  const before = { [scene]: readFileSync(scene, 'utf8'), [spec]: readFileSync(spec, 'utf8') };
  for (const args of [['analyze', scene, '--out', join(dir, 'summary.json')], ['build', spec, '--out', join(dir, 'spec-alias.excalidraw')]]) {
    const r = arkitect(...args);
    eq(r.status, 2, `${args[0]} through a hard link: usage status`);
    assert(/is the file this reads/.test(r.stderr) && !hasStack(r), `${args[0]}: said "${r.stderr.trim().split('\n')[0]}"`);
  }
  for (const [file, text] of Object.entries(before)) eq(readFileSync(file, 'utf8'), text, `${file} untouched`);
  eq(readdirSync(dir).filter((f) => f.includes('.backup-')).length, 0, 'no backup');
  eq(arkitect('analyze', scene, '--out', join(dir, 'own.json')).status, 0, 'a summary with its own file still writes');
  // `claude plugin eval` refuses a plugin that holds a hard link anywhere.
  rmSync(dir, { recursive: true, force: true });
});

// Run from the skill folder, as the Codex skill used to say, a relative --out
// wrote the user's scene inside the install an update replaces (#377).
test('Excalidraw build refuses an --out inside the Arkitect install, unless --defaults (#377)', () => {
  const name = 'zz-install-guard';
  const spec = join(TMP, `${name}.spec.json`);
  writeFileSync(spec, JSON.stringify({ nodes: [{ id: 'a', label: 'A' }] }));
  const run = (...extra) => spawnSync(process.execPath, ['scripts/build-diagram.mjs', spec, '--out', `${name}.excalidraw`, ...extra],
    { cwd: SKILL, encoding: 'utf8' });
  const strays = () => readdirSync(SKILL).filter((f) => f.startsWith(name));
  try {
    const r = run();
    eq(r.status, 2, 'usage status');
    assert(/inside the Arkitect install/.test(r.stderr) && !hasStack(r), `said "${r.stderr.trim().split('\n')[0]}"`);
    eq(strays().length, 0, 'nothing written');
    eq(run('--defaults').status, 0, 'the template rebuild, with --defaults, still writes');
  } finally {
    for (const f of strays()) rmSync(join(SKILL, f), { force: true });
  }
  eq(arkitect('build', spec, '--out', join(TMP, `${name}.excalidraw`)).status, 0, 'the suite\'s own scratch folder still builds');
});

// An unknown accent, route or routing was drawn as the default in silence, and
// an unknown strokeStyle or fillStyle went straight into the scene (#380).
test('an unknown style or route value is listed under unknownKinds and drawn as the default (#380)', () => {
  const base = () => ({ nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', col: 1 }], edges: [{ from: 'a', to: 'b' }] });
  const plain = builder.buildDiagram(base(), { seed: 1 }).scene;
  for (const [part, key, value, drawnAs] of [
    ['nodes', 'strokeStyle', 'wavy', 'solid'], ['nodes', 'fillStyle', 'polka', 'solid'], ['nodes', 'accent', 'purple', 'black'],
    ['edges', 'strokeStyle', 'wavy', 'solid'], ['edges', 'route', 'orthogonal', 'auto'], ['edges', 'routing', 'curvy', 'elbow'],
    ['boundaries', 'color', 'purple', 'grey'], ['boundaries', 'strokeStyle', 'wavy', 'dashed'],
  ]) {
    const spec = base();
    spec.boundaries = [{ id: 'g', label: 'G' }];
    spec.nodes[0].parent = 'g';
    spec[part][0][key] = value;
    const { scene, report } = builder.buildDiagram(spec, { seed: 1 });
    const entry = report.unknownKinds.find((u) => u.field === `${part}[0].${key}`);
    assert(entry && entry.value === value && entry.drawnAs === drawnAs && entry.valid.length, `${part}[0].${key}: ${JSON.stringify(report.unknownKinds)}`);
    assert(!scene.elements.some((el) => el.strokeStyle === value || el.fillStyle === value), `${key}: "${value}" written into the scene`);
    eq(validator.validateScene(scene).ok, true, `${part}[0].${key}: still validates`);
  }
  eq(JSON.stringify(builder.buildDiagram({ ...base(), layout: { route: 'orthogonal' } }, { seed: 1 }).report.unknownKinds.map((u) => u.field)),
    '["layout.route"]', 'layout.route too');
  eq(builder.buildDiagram({ ...base(), nodes: base().nodes.map((n) => ({ ...n, accent: '#123abc', strokeStyle: 'dashed', fillStyle: 'hachure' })) },
    { seed: 1 }).report.unknownKinds.length, 0, 'known values report nothing');

  plain.elements[0].strokeStyle = 'wavy';
  assert(validator.validateScene(plain).warnings.some((w) => /strokeStyle "wavy"/.test(w)), 'validate warns on strokeStyle "wavy"');
  for (const file of readdirSync(join(SKILL, 'assets', 'templates')).filter((f) => f.endsWith('.spec.json'))) {
    const template = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', file), 'utf8'));
    eq(JSON.stringify(builder.buildDiagram(template, { seed: 1 }).report.unknownKinds), '[]', `${file} has no unknown value`);
  }
});

// The ends the app writes, read back from a scene it saved, and what it saves
// each older name as: excalidraw/excalidraw:latest of 2026-05-06 (#490).
const HEADS = ['arrow', 'triangle', 'triangle_outline', 'circle', 'circle_outline', 'bar', 'diamond', 'diamond_outline',
  'cardinality_one', 'cardinality_many', 'cardinality_one_or_many', 'cardinality_exactly_one', 'cardinality_zero_or_one', 'cardinality_zero_or_many'];
const OLD_HEADS = { dot: 'circle', crowfoot_one: 'cardinality_one', crowfoot_many: 'cardinality_many', crowfoot_one_or_many: 'cardinality_one_or_many' };
const pairWith = (edge) => ({ nodes: [{ id: 'a', label: 'Orders' }, { id: 'b', label: 'Lines', col: 1 }], edges: [{ from: 'a', to: 'b', ...edge }] });

test('every arrowhead the app writes is drawn as itself in the preview, and validate names one it does not know (#490)', () => {
  const svgOf = (head) => {
    const { scene } = builder.buildDiagram(pairWith({ endArrowhead: 'arrow' }), { seed: 1 });
    scene.appState.viewBackgroundColor = '#fdf8f6';
    scene.elements.find((el) => el.type === 'arrow').endArrowhead = head;
    const warned = validator.validateScene(scene).warnings.filter((w) => /Arrowhead/.test(w));
    return { svg: renderer.sceneToSvg(scene, { style: 'clean' }), warned };
  };
  const drawn = new Map();
  for (const head of HEADS) {
    const { svg, warned } = svgOf(head);
    eq(warned.length, 0, `${head} is known: ${warned}`);
    assert(!drawn.has(svg), `${head} is drawn the same as ${drawn.get(svg)}`);
    drawn.set(svg, head);
  }
  for (const [old, now] of Object.entries(OLD_HEADS)) {
    eq(svgOf(old).warned.length, 0, `${old} still opens in the app`);
    eq(drawn.get(svgOf(old).svg), now, `${old} is drawn as ${now}`);
  }
  // The app fills an outline with the canvas colour, so the line stops at it.
  for (const head of ['triangle_outline', 'circle_outline', 'diamond_outline', 'cardinality_zero_or_one', 'cardinality_zero_or_many']) {
    assert(/stroke-linejoin="round" fill="#fdf8f6"/.test(svgOf(head).svg), `${head} is filled with the canvas colour`);
  }
  const { warned } = svgOf('banana');
  eq(warned.length, 1, 'one warning for an unknown arrowhead');
  assert(/endArrowhead "banana"/.test(warned[0]) && warned[0].includes('cardinality_many'), warned[0]);
});

// The app saves `dot` as `circle`, so a scene built with it and only opened and
// saved was reported as restyled and kept its backup for good (#403). What else
// it fills in on a save, read from one, is acted out too (#412).
test('a scene the app only opened and saved rebuilds in silence, whatever its arrowheads (#403, #412)', () => {
  for (const head of [...HEADS, ...Object.keys(OLD_HEADS)]) {
    for (const routing of ['elbow', 'points']) {
      const { scene, report } = builder.buildDiagram(pairWith({ startArrowhead: head, endArrowhead: head, routing }), { seed: 1 });
      eq(JSON.stringify(report.unknownKinds), '[]', `${head} is accepted`);
      for (const el of scene.elements) {
        el.boundElements ??= [];
        if (el.type !== 'arrow') continue;
        for (const end of ['startArrowhead', 'endArrowhead']) el[end] = OLD_HEADS[el[end]] ?? el[end];
        for (const end of ['startBinding', 'endBinding']) {
          const { elementId, fixedPoint = [0.9, 0.5001] } = el[end];
          el[end] = { mode: 'orbit', elementId, fixedPoint };
        }
      }
      eq(JSON.stringify(builder.changedElements(JSON.stringify(scene))), '[]', `${head}, ${routing}: nobody changed anything`);
      const v = validator.validateScene(scene);
      eq(v.errors.join(), '', `${head}, ${routing}: the saved scene validates`);
    }
  }
});

test('an unknown colour or arrowhead is listed under unknownKinds and never reaches the scene (#490)', () => {
  const bad = {
    canvasBackground: 'sky-blue',
    boundaries: [{ id: 'g', label: 'G', fill: 'pale' }],
    nodes: [
      { id: 'a', kind: 'box', label: 'Orders', fill: '#12', labelColor: 'navy blue', parent: 'g' },
      { id: 'b', kind: 'box', label: 'Worker', col: 1, accent: 'sky-blue' },
    ],
    edges: [{ from: 'a', to: 'b', label: 'x', color: 'crimson red', labelColor: 'dark', endArrowhead: 'banana', startArrowhead: 'dot2' }],
  };
  const { scene, report } = builder.buildDiagram(bad, { seed: 1 });
  eq(JSON.stringify(report.unknownKinds.map((u) => [u.field, u.value]).sort()), JSON.stringify([
    ['boundaries[0].fill', 'pale'], ['canvasBackground', 'sky-blue'], ['edges[0].color', 'crimson red'],
    ['edges[0].endArrowhead', 'banana'], ['edges[0].labelColor', 'dark'], ['edges[0].startArrowhead', 'dot2'],
    ['nodes[0].fill', '#12'], ['nodes[0].labelColor', 'navy blue'], ['nodes[1].accent', 'sky-blue'],
  ]), 'one entry for each field');
  // The scene carries the spec as written, in customData; what is drawn is the elements' own fields.
  const written = JSON.stringify(scene.elements.map(({ customData, ...el }) => el)) + scene.appState.viewBackgroundColor;
  for (const value of ['sky-blue', '#12', 'navy blue', 'crimson red', 'banana', 'dot2', 'pale', '"dark"']) {
    assert(!written.includes(value), `"${value}" was written into the scene`);
  }
  const arrow = scene.elements.find((el) => el.type === 'arrow');
  eq(`${arrow.startArrowhead}/${arrow.endArrowhead}`, 'null/arrow', 'an unknown arrowhead draws the default');
  eq(validator.validateScene(scene).ok, true, 'and the scene still validates');
  for (const u of report.unknownKinds.filter((u) => /Arrowhead/.test(u.field))) assert(u.valid.includes('triangle'), `${u.field} lists the arrowheads`);

  // Valid values build as they did: a hex colour, `transparent`, `false`, null for no arrowhead, each arrowhead.
  const ok = {
    canvasBackground: '#fdf8f6',
    boundaries: [{ id: 'g', label: 'G', fill: false }],
    nodes: [
      { id: 'a', kind: 'box', label: 'A', fill: '#eee', labelColor: '#333', parent: 'g' },
      { id: 'b', kind: 'box', label: 'B', col: 1, fill: 'transparent' },
      { id: 'c', kind: 'note', label: 'C', col: 2, row: 1, fill: '#fff3bf' },
    ],
    edges: [{ from: 'a', to: 'b', color: '#e03131', labelColor: '#111', label: 'x', endArrowhead: null, startArrowhead: 'bar' }],
  };
  const built = builder.buildDiagram(ok, { seed: 1 });
  eq(JSON.stringify(built.report.unknownKinds), '[]', 'valid values report nothing');
  eq(built.scene.appState.viewBackgroundColor, '#fdf8f6', 'a hex canvas is kept');
  assert(built.scene.elements.some((el) => el.backgroundColor === '#eee') && built.scene.elements.some((el) => el.strokeColor === '#333'), 'node colours are kept');
  eq(JSON.stringify(built.scene.elements.filter((el) => el.type === 'arrow').map((el) => [el.startArrowhead, el.endArrowhead])), '[["bar",null]]', 'null still means none');
  for (const head of HEADS) {
    const r = builder.buildDiagram({ nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', col: 1 }], edges: [{ from: 'a', to: 'b', endArrowhead: head }] }, { seed: 1 });
    eq(JSON.stringify(r.report.unknownKinds), '[]', `${head} is accepted`);
  }
  // A palette name is a swatch, not a string the app has to guess at.
  const named = builder.buildDiagram({ nodes: [{ id: 'a', label: 'A', fill: 'red', labelColor: 'sky' }, { id: 'b', label: 'B', col: 1 }], edges: [{ from: 'a', to: 'b', color: 'violet' }] }, { seed: 1 });
  eq(JSON.stringify(named.report.unknownKinds), '[]', 'palette names are accepted');
  assert(named.scene.elements.some((el) => el.backgroundColor === '#ffc9c9'), 'a fill name draws as the swatch background');
  assert(named.scene.elements.some((el) => el.type === 'arrow' && el.strokeColor === '#6741d9'), 'an edge colour name draws as the swatch stroke');
});

test('a label, sublabel or title that is not text is refused, and a number draws as its digits (#488)', () => {
  const spec = {
    title: ['Orders', 'platform'],
    boundaries: [{ id: 'g', label: { text: 'G' } }],
    nodes: [
      { id: 'a', kind: 'box', label: ['Search index', 'OpenSearch'], sublabel: ['x'], parent: 'g' },
      { id: 'b', kind: 'box', label: { text: 'Worker' }, col: 1 },
    ],
    edges: [{ from: 'a', to: 'b', label: ['writes'] }],
  };
  eq(builder.validateSpec(spec).join('\n'), [
    'spec.title: expected text, got a list; join the lines with \\n',
    'boundaries[0].label: expected text, got an object',
    'nodes[0].label: expected text, got a list; join the lines with \\n',
    'nodes[0].sublabel: expected text, got a list; join the lines with \\n',
    'nodes[1].label: expected text, got an object',
    'edges[0].label: expected text, got a list; join the lines with \\n',
  ].join('\n'), 'every field that is not text');
  let thrown;
  try { builder.buildDiagram(spec, { seed: 1 }); } catch (e) { thrown = e; }
  assert(thrown instanceof builder.SpecError, 'buildDiagram refuses it instead of writing a scene that fails');

  // As Draw.io does: a number is its digits, and the file still carries the spec as written.
  const { scene } = builder.buildDiagram({ title: 7, nodes: [{ id: 'a', kind: 'box', label: 42, sublabel: 1 }, { id: 'b', kind: 'box', label: 'B', col: 1 }],
    edges: [{ from: 'a', to: 'b', label: 3 }] }, { seed: 1 });
  const v = validator.validateScene(scene);
  assert(v.ok, `the scene validates: ${v.errors.join('; ')}`);
  assert(scene.elements.some((el) => el.type === 'text' && el.text === '42'), 'a number label is drawn as text');

  const dir = join(TMP, 'label-not-text');
  mkdirSync(dir, { recursive: true });
  const specPath = join(dir, 'spec.json');
  const outPath = join(dir, 'out.excalidraw');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = spawnSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', outPath, '--defaults'], { encoding: 'utf8' });
  eq(out.status, 1, 'the CLI refuses the spec');
  assert(!existsSync(outPath), 'nothing is written');
  rmSync(dir, { recursive: true, force: true });
});

// `layout.colPich` moved nothing and was named nowhere (#393).
test('unknownFields names an unknown key inside layout and style (#393)', () => {
  const typo = builder.buildDiagram({ layout: { colPich: 1000 }, style: { nodeWidht: 3 }, nodes: [{ id: 'a', col: 1 }] }, { seed: 1 }).report.unknownFields;
  eq(JSON.stringify(typo.map(({ field, value }) => [field, value])), '[["layout.colPich",1000],["style.nodeWidht",3]]', 'each typo, with its value');
  assert(typo[0].valid.includes('colPitch') && typo[1].valid.includes('nodeWidth'), 'with the keys each takes');
  eq(builder.buildDiagram({ layout: { colPitch: 1000, route: 'avoid' }, style: { nodeWidth: 200, _note: 'x' }, nodes: [{ id: 'a' }] }, { seed: 1 })
    .report.unknownFields.length, 0, 'the right keys, and a comment, report nothing');
});

// A remote file was reported twice, as unreadable and as remote (#379).
test('validate reports a remote image file once (#379)', () => {
  const { scene } = builder.buildDiagram({ nodes: [{ id: 'a', icon: 'postgres' }] }, { seed: 1 });
  const id = Object.keys(scene.files)[0];
  assert(id, 'the icon embeds a file');
  scene.files[id].dataURL = 'https://example.com/a.svg';
  const r = validator.validateScene(scene);
  eq(JSON.stringify(r.errors.filter((e) => e.includes(id))), JSON.stringify([`file "${id}" is a remote URL; the scene will not be portable`]), 'one error');
});

// `legend: false` was honoured with nothing said, and nothing on any host
// checked for a note holding the assumptions (#384).
test('the build report notes a scene with no canvas note, or a legend turned off (#384)', () => {
  const nodes = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, kind: 'box', label: id.toUpperCase(), col: i }));
  const edges = [{ from: 'a', to: 'b', kind: 'flow' }, { from: 'b', to: 'c', kind: 'error' }];
  const note = { id: 'n', kind: 'note', label: 'Assumes one region', col: 0, row: 1 };
  const notesOf = (spec) => builder.buildDiagram(spec, { seed: 1 }).report.notes.filter((n) => /legend: false|no note on the canvas/.test(n));
  const off = notesOf({ nodes, edges, legend: false });
  assert(off.some((n) => n.startsWith('legend: false drew no legend for 2 connector kinds (flow, error)')), off.join(' | '));
  assert(off.some((n) => n.startsWith('no note on the canvas') && n.includes('pattern 10')), off.join(' | '));
  eq(notesOf({ nodes: [...nodes, note], edges }).length, 0, 'a note and a legend');
  eq(notesOf({ nodes: [...nodes, note], edges: edges.slice(0, 1), legend: false }).length, 0, 'one kind needs no legend');
  eq(notesOf({ nodes: nodes.slice(0, 3), edges }).length, 0, 'three boxes need no note');
  eq(notesOf({ nodes }).length, 0, 'icons with no connector claim no flow');
  for (const file of readdirSync(join(SKILL, 'assets', 'templates')).filter((f) => f.endsWith('.spec.json'))) {
    eq(notesOf(JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', file), 'utf8'))).length, 0, file);
  }
  // The eval case reads the file for the note, which nothing else did. The
  // starter's orange decision diamond shares the note fill.
  const yaml = readFileSync(join(ROOT, 'evals', 'excalidraw', 'generate-architecture', 'case.yaml'), 'utf8').replace(/\r\n/g, '\n');
  const grader = new RegExp(yaml.match(/name: assumptions-on-the-canvas\n\s+target: .*\n\s+pattern: '([^']+)'/)[1]);
  const starter = JSON.parse(readFileSync(STARTER_SPEC, 'utf8'));
  const written = (spec) => JSON.stringify(builder.buildDiagram(spec, { seed: 1 }).scene, null, 2);
  assert(grader.test(written(starter)), 'the grader finds a note');
  assert(!grader.test(written({ ...starter, nodes: starter.nodes.filter((n) => n.kind !== 'note') })), 'and fails a scene without one');
});

// The agent had to run validate itself, then pick the keys to act on out of a
// dozen (#437). The build validates what it wrote and ends with one list,
// empty when there is nothing to do.
test('build validates what it wrote and ends its report with one todo line per thing to act on (#437)', () => {
  const dir = join(TMP, 'p437');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const build = (spec, name) => {
    const specPath = join(dir, `${name}.json`);
    writeFileSync(specPath, JSON.stringify(spec));
    const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', 'build', specPath, '--out', join(dir, `${name}.excalidraw`), '--defaults', '--seed', '1'], { encoding: 'utf8' });
    eq(r.status, 0, `${name}: ${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  const report = build({
    nodes: [
      { id: 'q', kind: 'icon', icon: 'zqxwv plorbatron', label: 'Plorbatron', col: 0, row: 0 },
      { id: 'b', kind: 'wibble', label: 'B', col: 1, row: 0, style: 'fill' },
      { id: 'c', kind: 'box', label: 'Postgres', col: 2, row: 0 },
      { id: 'd', kind: 'box', label: 'VPC', col: 0, row: 1 },
    ],
    edges: [{ from: 'q', to: 'c' }, { from: 'b', to: 'c', kind: 'zap' }],
  }, 'bad');
  const { todo } = report;
  assert(Array.isArray(todo), 'the report has a todo list');
  const lines = (prefix) => todo.filter((t) => t.startsWith(prefix));
  eq(lines('unknownKinds: ').length, 2, `the node and the edge kind: ${todo.join(' | ')}`);
  assert(lines('unknownKinds: ').some((t) => t.includes('edges[1].kind') && t.includes('zap') && t.includes('drawnAs flow')), 'names the field, the value and what it drew');
  eq(lines('unknownFields: ').length, 1, 'the style field');
  eq(lines('looksLikeBoundary: ').length, 1, 'the VPC box');
  eq(lines('namesAProduct: ').length, 1, 'the Postgres box');
  eq(lines('placeholders.forComponents: ').join(), 'placeholders.forComponents: node q, query zqxwv plorbatron', 'the empty slot, and the node it is in (#477)');
  eq(lines('crossings: ').length, report.crossings.length, 'every crossing');
  assert(report.crossings.length > 0, 'the edge from q to c runs through b');
  eq(lines('notes: ').length, report.notes.length, 'every note');
  const validated = validator.validateFile(join(dir, 'bad.excalidraw'));
  assert(validated.warnings.length > 0, 'the fixture draws shapes validate warns on');
  // A crossing, the VPC shape and the Postgres shape are each a warning and a
  // build key's entry; they are listed once, under the key, which names the
  // spec node (#477).
  const restated = validated.warnings.filter((w) => Object.values(validator.RESTATED).some((phrase) => w.includes(phrase)));
  assert(restated.length >= 3, `validate restates what the build lists: ${restated.length}`);
  eq(lines('validate warning: ').join('\n'), validated.warnings.filter((w) => !restated.includes(w)).map((w) => `validate warning: ${w}`).join('\n'),
    'every other validate warning, as printed');
  eq(report.validate, `PASS, ${validated.warnings.length} warning${validated.warnings.length > 1 ? 's' : ''}`, 'the verdict validate prints');
  eq(todo.length, validated.warnings.length - restated.length + 2 + 1 + 1 + 1 + 1 + report.crossings.length + report.notes.length, 'nothing else');

  // validate passes every committed example with no warning. Two lay out icons
  // nothing connects on purpose, the gallery and the platform's cross-cutting
  // services, and carry the note that says so; nothing else.
  for (const file of readdirSync(join(SKILL, 'assets', 'templates')).filter((f) => f.endsWith('.spec.json'))) {
    const clean = build(JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', file), 'utf8')), file.replace('.spec.json', ''));
    eq(clean.validate, 'PASS', file);
    eq(JSON.stringify(clean.todo), JSON.stringify(clean.notes.map((n) => `notes: ${n}`)), file);
    assert(clean.notes.every((n) => /^\d+ icons? ha(?:s|ve) no edge: /.test(n)), `${file}: ${clean.notes.join(' | ')}`);
  }
  eq(JSON.stringify(build(JSON.parse(readFileSync(STARTER_SPEC, 'utf8')), 'starter').todo), '[]', 'the starter, every kind drawn, leaves nothing to do');
});

// Every build validates itself (#437), so a shape named for a boundary or a
// product, and every edge through a node, was listed twice in `todo`: once as
// validate's warning, once as the build's key. The `crossings` key had no cap,
// where validate stops at ten, so a big scene's report ran to tens of
// kilobytes; and a placeholder named its search text, not its node (#477).
test('todo lists a defect once, the crossings stop at ten, and a placeholder names its node (#477)', () => {
  const dir = join(TMP, 'p477');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const build = (spec, name) => {
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(spec));
    const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', 'build', join(dir, `${name}.json`), '--out', join(dir, `${name}.excalidraw`), '--defaults', '--seed', '1'],
      { encoding: 'utf8', maxBuffer: 1 << 28 });
    eq(r.status, 0, `${name}: ${r.stderr}`);
    return { raw: r.stdout, report: JSON.parse(r.stdout) };
  };
  const five = build({
    nodes: ['Web app', 'API', 'Queue', 'Postgres', 'Prod VPC'].map((label, i) => ({ id: ['web', 'api', 'queue', 'db', 'vpc'][i], kind: 'box', label, col: i, row: 0 })),
    edges: [{ from: 'web', to: 'api' }, { from: 'api', to: 'queue' }, { from: 'queue', to: 'db' }, { from: 'web', to: 'db' }],
  }, 'five').report;
  eq(five.todo.map((t) => t.split(':')[0]).join(), 'looksLikeBoundary,namesAProduct,crossings,crossings,notes', `one line per thing to fix: ${five.todo.join(' | ')}`);
  eq(five.validate, 'PASS, 4 warnings', 'validate itself still counts all four');
  assert(validator.validateFile(join(dir, 'five.excalidraw')).warnings.some((w) => w.includes(validator.RESTATED.crossings)), 'and still prints them');

  // Sixty boxes on ten columns, chained: each wrap-around edge runs through a row.
  const chain = (n, cols) => ({
    nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}`, kind: 'box', label: `Step ${i}`, col: i % cols, row: Math.floor(i / cols) })),
    edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })),
  });
  const all = builder.buildDiagram(chain(60, 10), { seed: 1 }).report.crossings.length;
  assert(all > 10, `the fixture crosses more than ten nodes: ${all}`);
  const { report: big } = build(chain(60, 10), 'chain60');
  eq(big.crossings.length, 11, 'ten entries and a count');
  eq(big.crossings[10], `and ${all - 10} more`, 'which says how many');
  eq(big.todo.filter((t) => t.startsWith('crossings: ')).length, 11, 'the same in todo');
  eq(big.todo.filter((t) => t.startsWith('validate warning: ') && t.includes(validator.RESTATED.crossings)).length, 0, 'and validate\'s ten are not a second copy');
  eq(builder.buildDiagram(chain(60, 10), { seed: 1 }).report.crossings.length, all, 'the report --draft replay still has every one');
  const { raw } = build(chain(240, 16), 'chain240');
  assert(Buffer.byteLength(raw) < 8 * 1024, `a 240-node chain\'s report stays under 8 KB: ${Buffer.byteLength(raw)} bytes`);

  const slot = build({ nodes: [{ id: 'a', kind: 'icon', icon: 'zzqx frobnicator', label: 'Frob', col: 0, row: 0 }, { id: 'b', kind: 'box', label: 'B', col: 1, row: 0 }],
    edges: [{ from: 'a', to: 'b' }] }, 'slot').report;
  eq(JSON.stringify(slot.placeholders.forComponents), JSON.stringify([{ node: 'a', query: 'zzqx frobnicator' }]), 'as Draw.io\'s icons.missing has it');
  eq(slot.todo.filter((t) => t.startsWith('placeholders.forComponents: ')).join(), 'placeholders.forComponents: node a, query zzqx frobnicator', 'the todo line names the node');
});

// "For the README" routes to Excalidraw, and GitHub cannot show a .excalidraw.
// --embed writes the scene into the picture the way the app's own export with
// "Embed scene" does, so the image a README shows opens back in the app (#447).
// The decoder here follows the app's own steps (decodeSvgBase64Payload,
// decodePngMetadata, decode), not Arkitect's reader.
test('render --embed writes an .excalidraw.svg and .excalidraw.png the app reads back as the scene, and the readers open them (#447)', () => {
  const dir = join(TMP, 'p447');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const scenePath = join(dir, 'arch.excalidraw');
  core.writeScene(scenePath, built.scene);
  const text = readFileSync(scenePath, 'utf8');
  const MIME = 'application/vnd.excalidraw+json';
  const decode = (json) => {
    const data = JSON.parse(json);
    eq(`${data.encoding} ${data.compressed}`, 'bstring true', 'a compressed byte string');
    return inflateSync(Buffer.from(data.encoded, 'latin1')).toString('utf8');
  };
  const fromSvg = (svg) => {
    assert(svg.includes(`payload-type:${MIME}`) && svg.includes('<!-- svg-source:excalidraw -->'), 'marked as the app marks it');
    const found = svg.match(/<!-- payload-start -->\s*(.+?)\s*<!-- payload-end -->/);
    eq(svg.match(/<!-- payload-version:(\d+) -->/)?.[1], '2', 'payload version 2: base64 of a byte string');
    return decode(Buffer.from(found[1], 'base64').toString('latin1'));
  };
  // The app takes the first tEXt chunk, whatever its keyword.
  const fromPng = (png) => {
    for (let at = 8; at < png.length;) {
      const length = png.readUInt32BE(at);
      if (png.toString('latin1', at + 4, at + 8) === 'tEXt') {
        const data = png.subarray(at + 8, at + 8 + length).toString('latin1');
        eq(data.slice(0, data.indexOf('\0')), MIME, 'keyed by the scene MIME type');
        return decode(data.slice(data.indexOf('\0') + 1));
      }
      at += 12 + length;
    }
    throw new Error('no tEXt chunk');
  };
  const lines = [];
  const errors = [];
  const deps = {
    platform: 'linux', env: { PATH: '' }, isExecutable: (p) => p === '/usr/bin/chromium', log: (s) => lines.push(s), error: (s) => errors.push(s),
    runner: (exe, args) => writeFileSync(args.find((a) => a.startsWith('--screenshot=')).slice('--screenshot='.length), makePng({ alpha: false, w: 800, h: 311 })),
  };

  eq(renderer.run([scenePath, '--embed', '--format', 'svg', '--out-dir', dir], deps), 0, `svg: ${errors.join(' | ')}`);
  const svgOut = join(dir, 'arch.excalidraw.svg');
  eq(JSON.parse(lines.at(-1)).wrote, svgOut, 'named <scene>.excalidraw.svg');
  eq(JSON.parse(lines.at(-1)).embedded, 'scene', 'and the report says the scene is in it');
  const svg = readFileSync(svgOut, 'utf8');
  eq(fromSvg(svg), text, 'the SVG holds the scene file byte for byte');
  eq(svg.replace(/\n {2}<!-- svg-source:excalidraw -->\n {2}<metadata>[^\n]*<\/metadata>/, ''),
    renderer.sceneToSvg(built.scene), 'and draws exactly what a plain render draws');

  eq(renderer.run([scenePath, '--embed', '--out-dir', dir, '--width', '800'], deps), 0, `png: ${errors.join(' | ')}`);
  const pngOut = join(dir, 'arch.excalidraw.png');
  const png = readFileSync(pngOut);
  eq(fromPng(png), text, 'the PNG holds the scene file byte for byte');
  assert(png.includes(makePng({ alpha: false, w: 800, h: 311 }).subarray(33)), 'after the browser\'s own chunks, untouched');
  eq(renderer.parseRenderArgs([scenePath, '--embed', '--out', join(dir, 'x.png')]).out, join(dir, 'x.png'), '--out names it as given');
  eq(renderer.parseRenderArgs([scenePath]).out, join(dir, 'arch.svg'), 'without --embed, the name is unchanged');

  // The readers, through the dispatcher.
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', ...args], { encoding: 'utf8' });
  const spec = cli('spec', scenePath).stdout;
  for (const [image, kind] of [[svgOut, 'SVG'], [pngOut, 'PNG']]) {
    const printed = cli('spec', image);
    eq(`${printed.status}|${printed.stdout === spec}`, '0|true', `${kind}: spec prints the scene's spec`);
    const checked = cli('validate', image);
    eq(checked.status, 0, `${kind}: validate passes: ${checked.stdout}`);
    assert(checked.stdout.includes(`read the scene embedded in this ${kind}`), `${kind}: and says what it read`);
    eq(JSON.parse(cli('analyze', image).stdout).embeddedIn, kind.toLowerCase(), `${kind}: analyze says where the scene was`);
  }
  // Rendered again from the image, the scene it holds is the one embedded.
  eq(renderer.run([svgOut, '--embed', '--format', 'svg', '--out', join(dir, 'again.svg')], deps), 0, 'renders from an embedded image');
  eq(fromSvg(readFileSync(join(dir, 'again.svg'), 'utf8')), text, 'and carries the same scene on');

  // An image that holds nothing says so.
  writeFileSync(join(dir, 'plain.png'), makePng({ alpha: false }));
  writeFileSync(join(dir, 'plain.svg'), renderer.sceneToSvg(built.scene));
  for (const [image, said] of [['plain.png', 'a PNG with no scene embedded in it'], ['plain.svg', 'an SVG with no scene embedded in it']]) {
    const checked = cli('validate', join(dir, image));
    assert(checked.status === 1 && checked.stdout.includes(said), `${image}: ${checked.stdout}`);
    const none = cli('spec', join(dir, image));
    // spec says what validate says (#479): a picture holding nothing, and the source to go back to.
    assert(none.status === 1 && none.stdout === '', `${image}: ${none.status} ${none.stdout}`);
    assert(none.stderr.includes(`${image} is ${said}: `), `${image}: ${none.stderr}`);
    assert(/open the .excalidraw it was rendered from, or rebuild it; render --embed writes an image that holds its source/.test(none.stderr), `${image}: ${none.stderr}`);
    assert(!/not built by Arkitect|Edit it in place/.test(none.stderr), `${image} is not sent to edit a picture in place: ${none.stderr}`);
  }
  rmSync(dir, { recursive: true, force: true });
});

// A rebuild left the README picture made by render --embed holding the old
// scene, with nothing in the report to say so (#480). The build looks beside the
// scene for the names --embed writes, and a picture that holds another scene
// is one note, which reaches todo, naming it and the command that renders it again.
test('a rebuild names an embedded README image that holds the scene it replaced, and says nothing once it is rendered again (#480)', () => {
  const dir = join(TMP, 'p480');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'docs'), { recursive: true });
  const specPath = join(dir, 'spec.json');
  // An icon node too: its mark travels in the scene as an embedded file, and a rebuild must still be the same diagram.
  const spec = { title: 'T', nodes: [{ id: 'orders', kind: 'icon', icon: 'postgres', label: 'Orders' }, { id: 'worker', kind: 'box', label: 'Worker', col: 1 }], edges: [{ from: 'orders', to: 'worker' }] };
  const scene = join(dir, 'docs', 'arch.excalidraw');
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', ...args], { encoding: 'utf8' });
  const build = (out = scene) => {
    writeFileSync(specPath, JSON.stringify(spec));
    const r = cli('build', specPath, '--out', out, '--defaults');
    eq(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const stale = (report) => report.todo.filter((l) => l.includes('a different diagram than this build wrote'));
  const embed = () => eq(cli('render', scene, '--embed', '--format', 'svg', '--out-dir', join(dir, 'docs')).status, 0, 'render --embed');

  eq(stale(build()).length, 0, 'no picture, no note');
  embed();
  // Built again, unseeded: new ids and stroke seeds, the same diagram.
  eq(stale(build()).length, 0, 'the same spec rebuilt is the picture it holds');
  spec.nodes.push({ id: 'dlq', kind: 'box', label: 'Dead letters', col: 2 });
  spec.edges.push({ from: 'worker', to: 'dlq' });
  const report = build();
  eq(stale(report).length, 1, JSON.stringify(report.todo));
  const note = stale(report)[0];
  assert(note.startsWith('notes: ') && note.includes('arch.excalidraw.svg') && report.notes.includes(note.slice(7)), note);
  assert(/excalidraw render \S*arch\.excalidraw --embed --format svg --out-dir \S*docs/.test(note), 'it names the command that renders it again: ' + note);
  // Not another diagram's picture.
  eq(stale(build(join(dir, 'docs', 'other.excalidraw'))).length, 0, 'arch.excalidraw.svg is not other.excalidraw\'s');
  // The command the note prints, run as printed, is what clears it.
  const printed = /render it again: node "([^"]+)" (.+)$/.exec(note);
  const args = [...printed[2].matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
  eq(spawnSync(process.execPath, [printed[1], ...args], { encoding: 'utf8' }).status, 0, 'the printed command runs');
  eq(stale(build()).length, 0, 'rendered as the note says, the next build has no note');
  // A scene edited and rendered is another diagram than the spec's.
  const edited = JSON.parse(readFileSync(scene, 'utf8'));
  edited.elements.find((el) => el.type === 'rectangle').strokeColor = '#e03131';
  writeFileSync(scene, JSON.stringify(edited));
  embed();
  eq(stale(build()).length, 1, 'a picture rendered from a restyled scene is not what the build wrote');
  // A picture that holds no scene says nothing about whether it is out of date.
  writeFileSync(join(dir, 'docs', 'arch.excalidraw.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  eq(stale(build()).length, 0, 'a plain render is left alone');
  rmSync(dir, { recursive: true, force: true });
});

// `render --embed` made the image a README shows a file that can hold someone's
// work, and a re-render replaced it with no copy (#472). A replaced image goes
// through the builders' backups: one copy, bounded, named so `*.backup-*` covers it.
test('a render over an existing image backs it up first, keeps the oldest and the newest five, and honours --keep-backups (#472)', () => {
  const dir = join(TMP, 'p472');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const scenePath = join(dir, 'arch.excalidraw');
  core.writeScene(scenePath, built.scene);
  const lines = [];
  const errors = [];
  const deps = { platform: 'linux', env: { PATH: '' }, isExecutable: () => false, log: (s) => lines.push(s), error: (s) => errors.push(s) };
  const image = join(dir, 'arch.excalidraw.svg');
  const render = (...extra) => {
    eq(renderer.run([scenePath, '--embed', '--format', 'svg', '--out-dir', dir, ...extra], deps), 0, `render: ${errors.join(' | ')}`);
    return JSON.parse(lines.at(-1));
  };
  const backupsOf = () => readdirSync(dir).filter((f) => /^arch[.]excalidraw[.]backup-\d{8}-\d{6}(?:-\d+)?[.]svg$/.test(f));

  const first = render();
  eq(first.backup, undefined, 'a first render has nothing to back up');
  eq(readdirSync(dir).sort().join(), 'arch.excalidraw,arch.excalidraw.svg', 'and writes no other file');

  // Someone saves into the image, as an editor does, and the next render replaces it.
  const edited = readFileSync(image, 'utf8').replace('</svg>', '<!-- edited in the image --></svg>');
  writeFileSync(image, edited);
  const second = render();
  assert(second.backup && existsSync(second.backup), 'the replaced image is backed up');
  eq(readFileSync(second.backup, 'utf8'), edited, 'and the backup holds what was in the image');
  assert(/arch[.]excalidraw[.]backup-\d{8}-\d{6}[.]svg$/.test(second.backup), `named so *.backup-* covers it: ${second.backup}`);
  assert(!readFileSync(image, 'utf8').includes('edited in the image'), 'the image itself is the fresh render');

  for (let i = 0; i < 6; i++) render();
  eq(backupsOf().length, 6, 'eight renders leave the oldest backup and the newest five');
  assert(backupsOf().some((f) => readFileSync(join(dir, f), 'utf8') === edited), 'and the oldest one is the edited image');
  const two = render('--keep-backups', '2');
  eq(backupsOf().length, 3, '--keep-backups 2 leaves the oldest and the newest two');
  eq(two.pruned.length, 4, 'and reports the four it removed');
  eq(render('--keep-backups', '0').pruned.length, 0, '--keep-backups 0 removes nothing');
  eq(backupsOf().length, 4, 'and keeps the new backup');

  const before = readdirSync(dir).sort().join();
  for (const bad of [['--keep-backups', '-1'], ['--keep-backups', 'two'], ['--keep-backups', '1.5'], ['--keep-backups']]) {
    errors.length = 0;
    eq(renderer.run([scenePath, '--embed', '--format', 'svg', '--out-dir', dir, ...bad], deps), 2, `${bad.join(' ')} exits 2`);
    assert(/--keep-backups/.test(errors.join('\n')), `and names the flag: ${errors.join(' | ')}`);
  }
  eq(readdirSync(dir).sort().join(), before, 'a refused flag writes no backup and deletes none');

  // A browser that fails leaves the image as it was and writes no backup.
  const png = join(dir, 'arch.excalidraw.png');
  writeFileSync(png, 'old png');
  const failed = renderer.run([scenePath, '--embed', '--out-dir', dir], { ...deps, isExecutable: (p) => p === '/usr/bin/chromium', runner: () => { throw new Error('no screenshot'); } });
  eq(failed, 1, 'a failed browser exits 1');
  eq(readFileSync(png, 'utf8'), 'old png', 'and leaves the image unchanged');
  eq(readdirSync(dir).filter((f) => f.endsWith('.png')).join(), 'arch.excalidraw.png', 'with no backup of it');
  rmSync(dir, { recursive: true, force: true });
});

// -------------------------------------------- library icon fills (#527)

const HATCHES = ['hachure', 'cross-hatch', 'zigzag'];
const isFilled = (el) => el.backgroundColor !== 'transparent';
const libraryMark = (ref) => libIndex.bundledItem(ref).elements;
const AWS_TILES = ['74', '23', '108', '54', '14'].map((i) => `aws-architecture-icons:${i}`); // S3, Athena, AppSync, DynamoDB, OpenSearch
const iconSpec = (refs, extra = {}) => ({ nodes: refs.map((icon, i) => ({ id: `n${i}`, kind: 'icon', icon, col: i, ...extra })) });
// The node's drawn mark: not its caption, nor the invisible shape arrows bind to.
const drawnMark = (els) => els.filter((el) => el.type !== 'text' && (el.strokeColor !== 'transparent' || el.backgroundColor !== 'transparent'));
const markOf = (scene, id) => drawnMark(scene.elements.filter((el) => el.customData?.arkitect?.node === id));
// What a restyle may not touch: everything about an element but its fill style.
const paintOf = (els) => JSON.stringify(drawnMark(els)
  .map((el) => [el.type, el.backgroundColor, el.strokeColor, el.strokeStyle, el.strokeWidth, el.opacity]).sort());

test('a library icon\'s hatched fills draw solid by default, in the same colours (#527)', () => {
  const { scene, report } = builder.buildDiagram(iconSpec(AWS_TILES));
  eq(report.notes.filter((l) => /fillStyle/.test(l)).length, 0, 'nothing to report');
  for (const [i, ref] of AWS_TILES.entries()) {
    const mark = markOf(scene, `n${i}`);
    assert(libraryMark(ref).some((el) => HATCHES.includes(el.fillStyle) && isFilled(el)), `${ref} is no longer hatched in its library; pick another`);
    eq(mark.filter((el) => isFilled(el) && el.fillStyle !== 'solid').map((el) => el.fillStyle).join(), '', `${ref} still hatched`);
    eq(paintOf(mark), paintOf(libraryMark(ref)), `${ref}: colours and strokes`);
  }
  const errors = validator.validateScene(scene).errors;
  eq(errors.length, 0, errors.join(' | '));
});

test('a node fillStyle or the style token keeps a library icon hatched, and the library\'s solid details stay solid (#527)', () => {
  const ref = 'aws-architecture-icons:74';
  const library = libraryMark(ref).filter(isFilled);
  const expected = (style) => JSON.stringify(library.map((el) => (HATCHES.includes(el.fillStyle) ? style : el.fillStyle)).sort());
  const drawn = (scene) => JSON.stringify(markOf(scene, 'n0').filter(isFilled).map((el) => el.fillStyle).sort());
  for (const style of ['hachure', 'cross-hatch']) {
    const byNode = builder.buildDiagram(iconSpec([ref], { fillStyle: style }));
    eq(drawn(byNode.scene), expected(style), `node fillStyle ${style}`);
    eq(byNode.report.notes.filter((l) => /fillStyle/.test(l)).length, 0, 'and it applied');
    const byToken = builder.buildDiagram(iconSpec([ref]), { style: styleTokens.resolveStyle({ schemaVersion: 1, engine: 'excalidraw', tokens: { fillStyle: style } }) });
    eq(drawn(byToken.scene), expected(style), `token ${style}`);
    eq(drawn(builder.buildDiagram(iconSpec([ref], { fillStyle: 'solid' }), { style: styleTokens.resolveStyle({ schemaVersion: 1, engine: 'excalidraw', tokens: { fillStyle: style } }) }).scene),
      expected('solid'), 'a node that asks for solid still wins over the token');
  }
  // The carried spec keeps each node's fillStyle, so a hatched scene stays
  // hatched through its spec, an added icon included once it names the fill.
  const carried = builder.specOf(JSON.stringify(builder.buildDiagram(iconSpec([ref], { fillStyle: 'hachure' })).scene));
  carried.nodes.push({ id: 'n1', kind: 'icon', icon: 'aws-architecture-icons:23', col: 1, fillStyle: carried.nodes[0].fillStyle });
  const grown = builder.buildDiagram(carried).scene;
  for (const id of ['n0', 'n1']) assert(markOf(grown, id).some((el) => el.fillStyle === 'hachure'), `${id} is hatched`);
});

test('a fillStyle an icon node cannot take is noted, not silently dropped (#527)', () => {
  const nodes = [
    { id: 'shared', kind: 'icon', icon: 'postgres', fillStyle: 'hachure' },
    { id: 'slot', kind: 'placeholder', label: 'Plorbatron', fillStyle: 'cross-hatch', col: 1 },
    { id: 'quiet', kind: 'icon', icon: 'postgres', fillStyle: 'solid', col: 2 },
  ];
  const { report } = builder.buildDiagram({ nodes });
  const noted = report.notes.filter((l) => /fillStyle/.test(l));
  eq(noted.length, 2, noted.join(' | '));
  assert(noted[0].startsWith('nodes[0].fillStyle "hachure"') && noted[1].startsWith('nodes[1].fillStyle "cross-hatch"'), noted.join(' | '));
  // A token restyles what it can and says nothing about the rest.
  const style = styleTokens.resolveStyle({ schemaVersion: 1, engine: 'excalidraw', tokens: { fillStyle: 'hachure' } });
  eq(builder.buildDiagram({ nodes: [{ id: 'shared', kind: 'icon', icon: 'postgres' }] }, { style }).report.notes.filter((l) => /fillStyle/.test(l)).length, 0, 'token');
});

// A mark that paints its tile last lets the glyph show through the hatching; a
// solid tile left on top buried it (aws-architecture-icons:136 drew blank).
test('a solid fill painted over a mark\'s own line art is drawn beneath it, and no other order changes (#527)', () => {
  const buried = 'aws-architecture-icons:136';
  const own = libraryMark(buried);
  assert(own.findIndex((el) => isFilled(el)) > own.findIndex((el) => el.type === 'line'), `${buried} no longer paints its tile last; pick another`);
  const mark = markOf(builder.buildDiagram(iconSpec([buried])).scene, 'n0');
  eq(mark.findIndex(isFilled), 0, 'the tile is drawn first');
  eq(paintOf(mark), paintOf(own), 'and nothing else about it changes');
  const hatchedMark = markOf(builder.buildDiagram(iconSpec([buried], { fillStyle: 'cross-hatch' })).scene, 'n0');
  eq(hatchedMark.map((el) => el.type).join(), drawnMark(own).map((el) => el.type).join(), 'hatched, it shows through as the library drew it');

  // Every bundled item: no hatching left, and the order moves only in the marks
  // a person looked at. A library that adds one fails here until it is looked at.
  const moved = [];
  for (const { slug, file } of libIndex.loadIndex().libraries) {
    for (const [i, item] of core.readLibrary(join(SKILL, 'assets', 'libraries', 'bundled', file)).entries()) {
      const clone = core.cloneElements(item.elements, { groupId: 'g' });
      const before = clone.map((el) => el.id);
      const { elements } = core.fillMark(clone, 'solid');
      eq(elements.length, before.length, `${slug}:${i} keeps every element`);
      assert(!elements.some((el) => HATCHES.includes(el.fillStyle) && isFilled(el)), `${slug}:${i} still hatched`);
      if (elements.some((el, k) => el.id !== before[k])) moved.push(`${slug}:${i}`);
    }
  }
  eq(moved.join(' '), [
    'architecture-diagram-components:5', 'aws-architecture-icons:98', 'aws-architecture-icons:136', 'aws-architecture-icons:153',
    'aws-architecture-icons:173', 'aws-architecture-icons:179', 'aws-architecture-icons:244', 'aws-architecture-icons:245',
  ].join(' '), 'marks redrawn tile first');
});

// Flat, these three hide part of their own drawing, and "schema registry" draws
// the first of them unattended.
test('a mark that loses its lines when flat keeps its library fills unless the node asks for solid (#527)', () => {
  for (const ref of ['data-platform:8', 'redis-grafana:0', 'redis-grafana:4']) {
    const fills = (els) => els.filter(isFilled).map((el) => el.fillStyle).join();
    const built = (extra) => fills(markOf(builder.buildDiagram(iconSpec([ref], extra)).scene, 'n0'));
    const own = fills(drawnMark(libraryMark(ref)));
    assert(HATCHES.some((h) => own.split(',').includes(h)), `${ref} is no longer hatched in its library`);
    eq(built({}), own, `${ref} by default`);
    eq(built({ fillStyle: 'solid' }).split(',').filter((f) => f !== 'solid').join(), '', `${ref} asked solid`);
  }
  const byName = builder.buildDiagram(iconSpec(['schema registry']));
  eq(byName.report.icons[0]?.ref, 'data-platform:8', 'the search the exception guards');
  assert(markOf(byName.scene, 'n0').some((el) => HATCHES.includes(el.fillStyle)), 'drawn as the library drew it');
});

test('a rebuild that flattens hatched icons says which and how to keep them, and is not read as an edit (#527)', () => {
  const dir = join(TMP, 'p527');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const specPath = join(dir, 'spec.json');
  const out = join(dir, 'arch.excalidraw');
  const build = (spec) => {
    writeFileSync(specPath, JSON.stringify(spec));
    const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', 'build', specPath, '--out', out, '--defaults'], { encoding: 'utf8' });
    eq(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const edited = (report) => report.notes.filter((l) => /restyled, moved or relabelled/.test(l));
  const flattened = (report) => report.todo.filter((l) => l.includes('draws solid'));
  // What a build before #527 wrote: the icons hatched, the spec naming nothing.
  const hatchedBefore = () => build(iconSpec(AWS_TILES, { fillStyle: 'cross-hatch' }));
  eq(flattened(hatchedBefore()).length, 0, 'a first build says nothing');
  // An icon added through the spec, as an agent adds one.
  const grown = build(iconSpec([...AWS_TILES, 'aws-architecture-icons:87']));
  eq(edited(grown).length, 0, 'hatched to solid is not an edit');
  const [note] = flattened(grown);
  assert(note && ['"n0"', '"n4"', '"fillStyle": "cross-hatch"'].every((part) => note.includes(part)), `the note names the nodes and the fill: ${grown.todo.join(' | ')}`);
  assert(!note.includes('"n5"'), 'and not the new one, which the old scene never drew');
  // Doing what it says brings the hatching back, the new icon with it.
  const kept = build(iconSpec([...AWS_TILES, 'aws-architecture-icons:87'], { fillStyle: 'cross-hatch' }));
  eq(flattened(kept).length, 0, 'asked for, nothing to say');
  eq(flattened(build(iconSpec(AWS_TILES, { fillStyle: 'solid' }))).length, 0, 'nor when solid is asked for');
  eq(flattened(build(iconSpec(AWS_TILES))).length, 0, 'solid to solid');
  eq(edited(build(iconSpec(AWS_TILES))).length, 0, 'solid to solid is no edit either');
  rmSync(dir, { recursive: true, force: true });
});

// -------------------------------------- connector kinds without colour (#448)

// CIE L*, the lightness a greyscale print keeps.
function lightness(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (y * 24389) / 27;
}

test('connector kinds that share a stroke style and width differ without colour, and each is in the style guide (#448)', () => {
  const kinds = Object.entries(builder.EDGE_KINDS);
  const close = [];
  for (const [i, [a, ka]] of kinds.entries()) {
    for (const [b, kb] of kinds.slice(i + 1)) {
      const apart = Math.abs(lightness(ka.color) - lightness(kb.color));
      if (ka.strokeStyle === kb.strokeStyle && ka.width === kb.width && apart < 10) close.push(`${a}/${b} ${apart.toFixed(1)}`);
    }
  }
  eq(close.join(', '), '', 'kinds one grey apart');
  const guide = readFileSync(join(SKILL, 'references', 'style-guide.md'), 'utf8');
  const table = guide.slice(guide.indexOf('### Connector kinds'), guide.indexOf('## Layout'));
  for (const [name, k] of kinds) {
    const row = table.split('\n').find((l) => l.startsWith(`| \`${name}\` |`));
    assert(row, `style-guide.md has no Connector kinds row for ${name}`);
    for (const part of [`\`${k.color}\``, k.strokeStyle, `| ${k.width} |`]) assert(row.includes(part), `${name}'s row does not say ${part}: ${row}`);
    assert(/\*default\*|of 165/.test(row), `${name}'s row gives neither a count nor *default*`);
  }
});

// A spec with no coordinates was drawn as one pile at column 0, row 0. Which cell
// a node sits in was the one piece of geometry still typed by the model (#495).
const unplacedChain = {
  title: 'T',
  nodes: [{ id: 'a', kind: 'round', label: 'Orders' }, { id: 'b', kind: 'round', label: 'Worker' }, { id: 'c', kind: 'cylinder', label: 'Store' }],
  edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
};
const stacked = (lines) => lines.filter((l) => /overlap|zero length|inside or across boundary/.test(l));

test('a spec where no node gives a col or row is placed along its edges, and says where (#495)', () => {
  const built = builder.buildDiagram(unplacedChain, { seed: 1 });
  const checked = validator.validateScene(built.scene);
  assert(checked.ok, checked.errors.join('; '));
  eq(stacked(checked.warnings).join(' | '), '', 'nothing is piled up');
  eq(built.report.layout, 'auto', 'the report says the builder placed it');
  eq(JSON.stringify(built.report.grid), JSON.stringify({ a: '0,0', b: '1,0', c: '2,0' }), 'and gives each node its col,row');
  const pinned = builder.buildDiagram({ ...unplacedChain, nodes: unplacedChain.nodes.map((n, i) => ({ ...n, col: i, row: 0 })) }, { seed: 1 });
  const drawn = (scene) => JSON.stringify(scene.elements.map((e) => [e.type, e.x, e.y, e.width, e.height, e.text ?? '']));
  eq(drawn(built.scene), drawn(pinned.scene), 'copying the grid into the spec draws the same scene');
  const dir = join(TMP, 'unplaced');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'chain.json'), JSON.stringify(unplacedChain));
  const printed = JSON.parse(buildCli(join(dir, 'chain.json'), '--out', join(dir, 'chain.excalidraw'), '--defaults').stdout);
  eq(printed.layout, 'auto', 'the CLI report carries it');
  eq(printed.grid.c, '2,0', 'with the grid');
  eq(JSON.stringify(printed.todo), '[]', 'and there is nothing to act on');
  assert(!readFileSync(join(dir, 'chain.excalidraw'), 'utf8').includes('"col"'), 'the carried spec stays as written');
});

test('an unplaced scene keeps boundaries apart, and a scene with any grid field is laid out as written (#495)', () => {
  const box = (id, parent) => ({ id, kind: 'box', label: id.toUpperCase(), ...(parent ? { parent } : {}) });
  const spec = {
    boundaries: [{ id: 'app', label: 'Application' }, { id: 'data', label: 'Data' }, { id: 'inner', label: 'Replicas', parent: 'data' }],
    nodes: [
      box('web'), box('api', 'app'), box('worker', 'app'), box('db', 'data'), box('replica', 'inner'), box('cache', 'data'), box('audit'),
      { id: 'note', kind: 'note', label: 'Assumes one region' },
    ],
    edges: [
      { from: 'web', to: 'api' }, { from: 'web', to: 'worker' }, { from: 'api', to: 'db' }, { from: 'worker', to: 'cache' },
      { from: 'db', to: 'replica' }, { from: 'api', to: 'audit' }, { from: 'replica', to: 'web', kind: 'async' },
    ],
  };
  const built = builder.buildDiagram(spec, { seed: 1 });
  const checked = validator.validateScene(built.scene);
  assert(checked.ok, checked.errors.join('; '));
  eq(stacked(checked.warnings).concat(stacked(built.report.notes)).join(' | '), '', 'no pile and no stray member');
  const across = ['web', 'api', 'db', 'replica'].map((id) => Number(built.report.grid[id].split(',')[0]));
  assert(across.every((col, i) => !i || col - across[i - 1] >= 1), `columns follow the edges, past the loop back: ${across}`);
  const nest = (n) => [{ id: `r${n}`, label: 'Region' }, { id: `v${n}`, label: 'VPC', parent: `r${n}` }, { id: `s${n}`, label: 'Subnet', parent: `v${n}` }];
  const long = 'Customer identity and access management';
  for (const [what, boundaries] of [['three deep', [...nest(1), ...nest(2)]], ['long names', [{ id: 's1', label: long }, { id: 's2', label: long }]]]) {
    const side = builder.buildDiagram({ boundaries, nodes: [{ id: 'a', kind: 'box', label: 'A', parent: 's1' }, { id: 'b', kind: 'box', label: 'B', parent: 's2' }], edges: [{ from: 'a', to: 'b' }] }, { seed: 1 });
    eq(stacked(validator.validateScene(side.scene).warnings).concat(stacked(side.report.notes)).join(' | '), '', `${what}, side by side`);
  }
  const pasted = builder.buildDiagram({ nodes: [{ id: 'q', kind: 'box', label: 'Snowflake' }, { id: 'p', kind: 'box', label: 'Prod VPC' }] }).report;
  const entries = [pasted.namesAProduct.find((e) => e.node === 'q')?.replace, pasted.looksLikeBoundary.find((e) => e.node === 'p')?.boundary];
  assert(entries.every(Boolean) && entries.every((e) => !['col', 'row', 'cols', 'rows'].some((k) => k in e)),
    `an entry to paste carries no col or row, which would unplace the rest: ${JSON.stringify(entries)}`);
  const resolved = spawnSync(process.execPath, [join(SCRIPTS, 'find-icon.mjs'), '--resolve', 'gcp-icons:37'], { encoding: 'utf8' });
  eq(Object.keys(JSON.parse(resolved.stdout).specNode).join(), 'kind,icon,label', 'nor does the node `icon --resolve` hands over');
  const placed = builder.buildDiagram({ ...unplacedChain, nodes: unplacedChain.nodes.map((n, i) => (i ? n : { ...n, row: 0 })) }, { seed: 1 });
  assert(!('layout' in placed.report) && !('grid' in placed.report), 'one row given leaves the layout to the spec');
});

cleanTestIcons();

finish(haveSources ? null : '(reference-scene tests skipped: .analysis/sources.local.json not present)');
