#!/usr/bin/env node
// Deterministic, offline test suite.
//
//   node tests/run-tests.mjs        (runs this suite and the Excalidraw one)
//   node tests/drawio.mjs
//
// Tests that need your own reference diagrams (when you supply them) read their paths from
// .analysis/sources.local.json (gitignored). Without that file those tests
// skip rather than fail, so the suite still runs on a clean checkout.

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, readdirSync, statSync, linkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import { deflateRawSync, deflateSync, inflateSync } from 'node:zlib';
import { repoFiles } from './repo-files.mjs';
import * as readJsonLib from '../skills/arkitect-drawio/scripts/lib/read-json.mjs';
import { command } from '../skills/arkitect-drawio/scripts/lib/command.mjs';
import { createHarness, settle, fakeWeb } from './harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SKILL = join(ROOT, 'skills', 'arkitect-drawio');
const SCRIPTS = join(SKILL, 'scripts');
const TMP = join(HERE, 'output', 'drawio');
const SOURCES_FILE = join(ROOT, '.analysis', 'sources.local.json');

// The suite never reads or writes the style store of the person running it
// (#89). Every process a test spawns inherits this, so a personal override on
// the machine cannot change what a build here draws.
process.env.ARKITECT_HOME = join(TMP, 'arkitect-home');

// test() is synchronous; a callback that returns a promise fails (#114).
const { test, sourceTest, finish } = createHarness();

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg} (expected ${b}, got ${a})`); }

const node = (script, args, opts = {}) =>
  execFileSync(process.execPath, [join(SCRIPTS, script), ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });

const sources = existsSync(SOURCES_FILE) ? JSON.parse(readFileSync(SOURCES_FILE, 'utf8')) : null;
// One source list serves both suites; this one reads the `drawio` key.
const sourceList = sources ? (sources.drawio ?? sources.diagrams ?? []) : [];
const haveSources = sourceList.length > 0 && sourceList.every((p) => existsSync(p));

if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

const core = await import(`file://${join(SCRIPTS, 'lib', 'drawio-core.mjs').replace(/\\/g, '/')}`);
const finder = await import(`file://${join(SCRIPTS, 'find-icon.mjs').replace(/\\/g, '/')}`);
const builder = await import(`file://${join(SCRIPTS, 'build-diagram.mjs').replace(/\\/g, '/')}`);
const logos = await import(`file://${join(SCRIPTS, 'fetch-logo.mjs').replace(/\\/g, '/')}`);
const pngChunks = await import(`file://${join(SCRIPTS, 'lib', 'png-chunks.mjs').replace(/\\/g, '/')}`);
const todoLib = await import(`file://${join(SCRIPTS, 'lib', 'todo.mjs').replace(/\\/g, '/')}`);
const validator = await import(`file://${join(SCRIPTS, 'validate-drawio.mjs').replace(/\\/g, '/')}`);
const styleTokens = await import(`file://${join(SCRIPTS, 'lib', 'style-tokens.mjs').replace(/\\/g, '/')}`);
const store = await import(`file://${join(SCRIPTS, 'lib', 'store.mjs').replace(/\\/g, '/')}`);
// The Excalidraw icon builder, for one assertion only: both engines must read
// an SVG's size the same way, and this suite owns the implementation (#96).
const makeIcon = await import(`file://${join(ROOT, 'skills', 'arkitect-excalidraw', 'scripts', 'make-icon.mjs').replace(/\\/g, '/')}`);
const findingsTool = await import(`file://${join(SCRIPTS, 'style-findings.mjs').replace(/\\/g, '/')}`);
const applyTool = await import(`file://${join(SCRIPTS, 'apply-style.mjs').replace(/\\/g, '/')}`);
const osHome = (await import('node:os')).homedir();

const LIB_DIR = join(SKILL, 'assets', 'libraries');

test('mxfile preserves raw decoded/compressed pages and wrapper bytes while ignoring fake tags', () => {
  const file = join(TMP, 'raw-pages.drawio');
  const inner = '\r\n<mxGraphModel><root><mxCell id="0" value="é &amp; x"/></root></mxGraphModel>\r\n';
  const packed = deflateRawSync(Buffer.from(encodeURIComponent(inner), 'binary')).toString('base64');
  const raw = [`<diagram id="a" name="A > B">${inner}</diagram>`, `<diagram id="b">\r\n${packed}\r\n</diagram>`, '<diagram id="c"/>'];
  const opening = '<mxfile host="local > desktop"\r\n agent=\'test\' compressed="true">';
  writeFileSync(file, opening + '<!-- <diagram>fake</diagram> -->'
    + '<![CDATA[ > <diagram>fake</diagram><diagram/> ]]>'
    + '<diagram-extra>fake</diagram-extra>' + raw.join('\r\n') + '</mxfile>');
  const mx = core.readMxfile(file);
  eq(mx.pages.length, 3, 'real page count including self closing');
  eq(mx.opening, opening, 'verbatim wrapper opening');
  raw.forEach((page, i) => eq(mx.pages[i].raw, page, `raw page ${i}`));
  eq(mx.pages[0].xml, inner, 'uncompressed XML API');
  eq(mx.pages[1].xml, inner, 'decoded compressed XML API');
  eq(mx.pages[1].compressed, true, 'compressed metadata');
  eq(mx.pages[2].xml, '', 'empty page XML');
});

// #445: a compressed page was inflated with no limit, so a few KB that expand
// to hundreds of MB took validate and analyze down with them. The file here is
// synthetic: one page of nothing but the letter a.
const BOMB = join(TMP, 'inflates-past-the-cap.drawio');
writeFileSync(BOMB, '<mxfile host="test"><diagram id="p" name="P">'
  + deflateRawSync(Buffer.alloc(64 * 1024 * 1024 + 1, 0x61)).toString('base64') + '</diagram></mxfile>');

test('a page that inflates past the cap is refused in one line, not read (#445)', () => {
  const packed = readFileSync(BOMB, 'utf8').match(/name="P">([^<]+)</)[1];
  let threw = null;
  try { core.decompressPage(packed); } catch (error) { threw = error; }
  assert(threw, 'a page that inflates past the cap is read');
  eq(threw.code, 'ARKITECT_PAGE_TOO_LARGE', 'the refusal says what it is');
  assert(/inflates past 64 MB/.test(threw.message), `the message names the cap: ${threw.message}`);

  const validate = spawnSync(process.execPath, [join(SCRIPTS, 'validate-drawio.mjs'), BOMB], { encoding: 'utf8' });
  eq(validate.status, 1, 'validate fails the file');
  assert(/page 0: cannot decode page \(inflates past 64 MB/.test(validate.stdout + validate.stderr),
    `validate names the page: ${validate.stdout}${validate.stderr}`);

  const analyze = spawnSync(process.execPath, [join(SCRIPTS, 'analyze-drawio.mjs'), BOMB], { encoding: 'utf8' });
  eq(analyze.status, 1, 'analyze fails the file');
  eq(analyze.stdout, '', 'and prints no summary of a page it did not read');
  eq(analyze.stderr.trim().split('\n').length, 1, `in one line, not a stack trace: ${analyze.stderr}`);
  assert(/page 0 inflates past 64 MB/.test(analyze.stderr), `analyze names the page: ${analyze.stderr}`);

  const small = deflateRawSync(Buffer.from(encodeURIComponent('<mxGraphModel><root/></mxGraphModel>'), 'binary')).toString('base64');
  eq(core.decompressPage(small), '<mxGraphModel><root/></mxGraphModel>', 'a page under the cap still reads');
});

// ------------------------------------------------------------- portable rendering

const rendererPath = join(SCRIPTS, 'render-drawio.mjs');
const renderer = existsSync(rendererPath) ? await import(new URL('../skills/arkitect-drawio/scripts/render-drawio.mjs', import.meta.url)) : {};
function rejects(fn, pattern) {
  let error;
  try { fn(); } catch (e) { error = e; }
  assert(error && pattern.test(error.message), `expected ${pattern}, got ${error?.message ?? 'no error'}`);
}

test('renderer parses defaults, explicit options and rejects invalid CLI input', () => {
  assert(typeof renderer.parseArgs === 'function', 'renderer parseArgs is missing');
  const defaults = renderer.parseArgs(['a.drawio']);
  eq(JSON.stringify(defaults), JSON.stringify({ file: 'a.drawio', pageIndex: 0, all: false, width: 2200, padding: 20, outDir: '.', format: 'png', drawioExe: undefined, disableGpu: false, noSandbox: false, pageIndexPassthrough: false, embed: false, keepBackups: 5 }), 'defaults');
  const opts = renderer.parseArgs(['--all', 'a.drawio', '--page-index', '2', '--width', '800', '--out-dir', 'with spaces', '--format', 'svg', '--drawio-exe', '/custom app', '--disable-gpu', '--no-sandbox']);
  eq(opts.pageIndex, 2, 'page index'); eq(opts.width, 800, 'width');
  eq(opts.outDir, 'with spaces', 'directory'); eq(opts.format, 'svg', 'format');
  eq(opts.drawioExe, '/custom app', 'override'); assert(opts.all && opts.disableGpu && opts.noSandbox, 'switches');
  for (const args of [[], ['a', 'b'], ['a', '--unknown'], ['a', '--width'], ['a', '--width', '0'], ['a', '--width', '1.5'], ['a', '--page-index', '-1'], ['a', '--padding', '-1'], ['a', '--padding', 'x'], ['a', '--page-index', 'NaN'], ['a', '--page-index', '9007199254740992'], ['a', '--out-dir'], ['a', '--format', '../png'], ['a', '--drawio-exe']]) {
    rejects(() => renderer.parseArgs(args), /usage|unknown|expected|positive|non-negative|format/i);
  }
  assert(renderer.parseArgs(['--help']).help, 'help without file');
});

test('renderer discovers auto-discovery candidates in priority order and reports all misses', () => {
  assert(typeof renderer.discoverDrawio === 'function', 'discoverDrawio missing');
  for (const platform of ['linux', 'darwin', 'win32']) {
    const onWindows = platform === 'win32';
    const env = { PATH: onWindows ? 'C:\\Tools;D:\\Apps' : '/tools:/apps' };
    const candidates = [
      ...(onWindows ? ['C:\\Tools\\drawio.exe', 'D:\\Apps\\drawio.exe'] : ['/tools/drawio', '/apps/drawio']),
      '/opt/drawio/drawio', '/usr/bin/drawio', '/Applications/draw.io.app/Contents/MacOS/draw.io',
      'C:\\Program Files\\draw.io\\draw.io.exe', 'C:\\Program Files (x86)\\draw.io\\draw.io.exe'];
    for (let i = 0; i < candidates.length; i++) {
      const tried = [];
      eq(renderer.discoverDrawio(undefined, { platform, env, isExecutable: p => { tried.push(p); return p === candidates[i]; } }), candidates[i], 'chosen candidate');
      eq(JSON.stringify(tried), JSON.stringify(candidates.slice(0, i + 1)), 'probe order');
    }
    let message = '';
    try { renderer.discoverDrawio(undefined, { platform, env, isExecutable: () => false }); } catch (e) { message = e.message; }
    for (const path of candidates) assert(message.includes(path), `error omits ${path}`);
  }
});

test('renderer pins an explicit override and never falls through to auto-discovery', () => {
  assert(typeof renderer.discoverDrawio === 'function', 'discoverDrawio missing');
  for (const platform of ['linux', 'darwin', 'win32']) {
    let probes = 0; let message = '';
    try { renderer.discoverDrawio('/override/drawio', { platform, env: {}, isExecutable: p => { probes++; return false; } }); } catch (e) { message = e.message; }
    assert(message.includes('--drawio-exe'), 'names --drawio-exe');
    assert(message.includes('/override/drawio'), 'names the override path');
    eq(probes, 1, 'override probes exactly once and never falls through');

    probes = 0; message = '';
    try { renderer.discoverDrawio(undefined, { platform, env: { DRAWIO_EXE: '/environment/drawio' }, isExecutable: p => { probes++; return false; } }); } catch (e) { message = e.message; }
    assert(message.includes('DRAWIO_EXE'), 'names DRAWIO_EXE');
    assert(message.includes('/environment/drawio'), 'names the env path');
    eq(probes, 1, 'env pin probes exactly once and never falls through');

    probes = 0;
    eq(renderer.discoverDrawio('/override/drawio', { platform, env: { DRAWIO_EXE: '/environment/drawio' }, isExecutable: p => { probes++; return p === '/override/drawio'; } }), '/override/drawio', 'executable override wins over env');
    eq(probes, 1, 'executable override probes once');
  }
});

test('locateDrawio reports the path, the source that won and every path tried (#46)', () => {
  const linux = { platform: 'linux', env: { PATH: '/tools:/apps' } };
  const at = (winner, deps = linux) => renderer.locateDrawio(undefined, { ...deps, isExecutable: p => p === winner });
  const shape = r => JSON.stringify([r.path, r.source, r.tried]);
  eq(shape(at('/apps/drawio')), JSON.stringify(['/apps/drawio', 'PATH', ['/tools/drawio', '/apps/drawio']]), 'found on PATH');
  eq(shape(at('/opt/drawio/drawio')), JSON.stringify(['/opt/drawio/drawio', 'install location', ['/tools/drawio', '/apps/drawio', '/opt/drawio/drawio']]),
    'the official .deb location');
  eq(shape(at('/usr/bin/drawio', { platform: 'linux', env: { PATH: '/usr/bin' } })), JSON.stringify(['/usr/bin/drawio', 'PATH', ['/usr/bin/drawio']]),
    'a PATH entry that is also an install location is probed once, as PATH');
  eq(shape(renderer.locateDrawio(undefined, { platform: 'linux', env: { PATH: '/tools', DRAWIO_EXE: '/pin/drawio' }, isExecutable: p => p === '/pin/drawio' })),
    JSON.stringify(['/pin/drawio', 'DRAWIO_EXE', ['/pin/drawio']]), 'DRAWIO_EXE');
  const flag = renderer.locateDrawio('/flag/drawio', { platform: 'linux', env: {}, isExecutable: () => false });
  eq(shape(flag), JSON.stringify([null, '--drawio-exe', ['/flag/drawio']]), 'an unusable --drawio-exe never falls through');
  assert(flag.error.includes('--drawio-exe /flag/drawio is not executable'), flag.error);
  const none = at('nowhere');
  eq(JSON.stringify([none.path, none.source, none.tried.length]), JSON.stringify([null, null, 7]), 'two PATH entries and five install locations tried');
  eq(JSON.stringify(none.onPath), JSON.stringify(['/tools/drawio', '/apps/drawio']), 'the PATH candidates are told apart');
  eq(JSON.stringify(renderer.locateDrawio(undefined, { platform: 'linux', env: { PATH: '/a:/a' }, isExecutable: () => false }).onPath),
    JSON.stringify(['/a/drawio']), 'a repeated PATH entry is probed once');
  assert(none.error.startsWith('Draw.io Desktop not found.'), none.error);
  eq(renderer.discoverDrawio(undefined, { ...linux, isExecutable: p => p === '/opt/drawio/drawio' }), '/opt/drawio/drawio', 'discoverDrawio answers with the same path');
});

test('renderer splits zero-based pages on all platforms and preserves opt-in Electron flags', () => {
  assert(typeof renderer.render === 'function', 'render missing');
  const file = join(TMP, 'two pages.drawio');
  const opening = '<mxfile host="desktop > local"\r\n compressed="true" agent=\'test\'>';
  const packed = deflateRawSync(Buffer.from(encodeURIComponent('<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>'))).toString('base64');
  const raw = ['<diagram id="a">\r\n<mxGraphModel/>\r\n</diagram>', `<diagram id="b">\r\n${packed}\r\n</diagram>`];
  writeFileSync(file, opening + raw.join('\r\n') + '</mxfile>');
  for (const platform of ['linux', 'win32', 'darwin']) {
    const lines = []; const calls = [];
    const outDir = join(TMP, `render-${platform}`);
    const options = renderer.parseArgs([file, '--all', '--width', '600', '--out-dir', outDir, '--format', 'svg', '--drawio-exe', '/custom app', '--disable-gpu', '--no-sandbox']);
    const result = renderer.render(options, { platform, env: { DISPLAY: ':1' }, isExecutable: p => p === '/custom app', log: s => lines.push(s), runner: (exe, args, opts) => {
      const input = args[args.indexOf('-o') + 2];
      calls.push({ exe, args, opts, input, bytes: readFileSync(input), count: core.readMxfile(input).pages.length, mode: statSync(dirname(input)).mode & 0o777 });
      writeFileSync(args[args.indexOf('-o') + 1], '<svg/>');
      return { status: 9, stderr: 'Chromium cache noise' };
    } });
    assert(result.ok, 'fresh nonempty output must win over noisy nonzero exit');
    eq(calls.length, 2, 'all diagram elements'); eq(lines.length, 2, 'one report per page');
    calls.forEach(({ exe, args, opts, input, bytes, count, mode }, i) => {
      eq(exe, '/custom app', 'no shell splitting');
      eq(JSON.stringify(args), JSON.stringify(['-x', '-f', 'svg', '--width', '600', '-b', '20', '-o', join(outDir, `two pages.p${i}.svg`), input, '--disable-gpu', '--no-sandbox']), 'argv without Desktop index');
      assert(input !== file && input.endsWith('.drawio'), 'private split input');
      eq(count, 1, 'exactly one page per input');
      assert(bytes.equals(Buffer.from(opening + raw[i] + '</mxfile>')), 'wrapper and payload bytes preserved');
      if (process.platform !== 'win32') eq(mode, 0o700, 'private temporary directory');
      assert(!existsSync(input) && !existsSync(dirname(input)), 'temporary input and directory removed after success');
      assert(!opts.shell, 'must not use a shell');
      assert(lines[i].includes(`rendered page ${i}`) && lines[i].includes('(6 bytes)'), 'report includes index and size');
    });
  }
  const calls = [];
  const result = renderer.render(renderer.parseArgs([file, '--page-index', '1', '--out-dir', join(TMP, 'single')]), {
    platform: 'linux', env: { PATH: '/tools' }, isExecutable: p => p === '/tools/drawio', log: () => {},
    runner: (exe, args) => { calls.push(args); writeFileSync(args[args.indexOf('-o') + 1], 'png'); return { status: 0 }; },
  });
  assert(result.ok, 'single page succeeds'); eq(calls.length, 1, 'one selected page');
  assert(!calls[0].includes('--disable-gpu') && !calls[0].includes('--no-sandbox'), 'flags never enabled implicitly');
  assert(!calls[0].includes('--page-index'), 'selected page also omits Desktop index');
});

// Desktop's border defaults to 0, so every export was cropped flush to the
// drawing and the legend touched the image edge (#249). --padding 0 is the
// one way back to exactly the arguments Desktop used to get.
test('renderer pads the export by 20px, and --padding 0 sends Desktop what it got before (#249)', () => {
  const file = join(TMP, 'padding.drawio');
  writeFileSync(file, '<mxfile><diagram id="a"><mxGraphModel/></diagram></mxfile>');
  const argsFor = (extra) => {
    let seen;
    renderer.render(renderer.parseArgs([file, '--out-dir', join(TMP, 'padding'), ...extra]), {
      platform: 'win32', env: {}, isExecutable: (p) => p === '/drawio', log: () => {},
      runner: (exe, args) => { seen = args; writeFileSync(args[args.indexOf('-o') + 1], 'png'); return { status: 0 }; },
    });
    return seen;
  };
  const dflt = argsFor(['--drawio-exe', '/drawio']);
  eq(dflt.slice(dflt.indexOf('-b'), dflt.indexOf('-b') + 2).join(' '), '-b 20', 'a default render asks for a 20px border');
  eq(renderer.parseArgs(['a', '--padding', '0']).padding, 0, 'zero is accepted');
  const flush = argsFor(['--drawio-exe', '/drawio', '--padding', '0']);
  assert(!flush.includes('-b'), `--padding 0 sends no border flag at all: ${flush.join(' ')}`);
  eq(argsFor(['--drawio-exe', '/drawio', '--padding', '48']).join(' ').match(/-b (\d+)/)[1], '48', 'an explicit padding is passed through');
});

test('renderer debug passthrough uses the original source and exact raw index on every platform', () => {
  const file = join(TMP, 'passthrough.drawio');
  writeFileSync(file, '<mxfile><diagram/><diagram/></mxfile>');
  for (const platform of ['linux', 'win32', 'darwin']) for (const rawIndex of ['0', '1', '01']) {
    let invocation;
    const options = renderer.parseArgs([file, '--page-index', rawIndex, '--page-index-passthrough', '--out-dir', join(TMP, 'passthrough')]);
    assert(options.pageIndexPassthrough, 'debug switch enabled');
    const result = renderer.render(options, { platform, env: { DISPLAY: ':1' }, isExecutable: () => true, log: () => {}, runner: (exe, args) => {
      invocation = args; writeFileSync(args[args.indexOf('-o') + 1], 'png'); return { status: 0 };
    } });
    assert(result.ok, 'passthrough exported');
    eq(invocation[invocation.indexOf('-o') + 2], file, 'original source, not split');
    eq(invocation[invocation.indexOf('--page-index') + 1], rawIndex, 'raw CLI index unchanged');
  }
});

test('renderer removes split inputs after empty output, spawn failure and reporting failure', () => {
  const file = join(TMP, 'cleanup.drawio'); writeFileSync(file, '<mxfile><diagram/></mxfile>');
  for (const failure of ['empty', 'spawn', 'log']) {
    let input;
    const run = () => renderer.render(renderer.parseArgs([file, '--out-dir', join(TMP, 'cleanup')]), {
      platform: 'linux', env: { DISPLAY: ':1' }, isExecutable: () => true,
      log: () => { if (failure === 'log') throw new Error('report failed'); },
      runner: (exe, args) => { input = args[args.indexOf('-o') + 2]; if (failure === 'spawn') throw new Error('spawn failed'); return { status: 1 }; },
    });
    if (failure === 'log') rejects(run, /report failed/); else assert(!run().ok, 'failure reported');
    assert(input !== file && !existsSync(input) && !existsSync(dirname(input)), `cleaned after ${failure}`);
    assert(existsSync(file), 'source never deleted');
  }
});

test('renderer validates all and passthrough ranges before discovery or export', () => {
  const file = join(TMP, 'invalid-ranges.drawio'); writeFileSync(file, '<mxfile><diagram/><diagram/></mxfile>');
  for (const flags of [[], ['--all'], ['--page-index-passthrough'], ['--all', '--page-index-passthrough']]) {
    const options = renderer.parseArgs([file, '--page-index', '2', ...flags]);
    let probes = 0; let calls = 0;
    rejects(() => renderer.render(options, { isExecutable: () => { probes++; return true; }, runner: () => { calls++; }, log: () => {} }), /out of range/);
    eq(probes, 0, 'no discovery before validation'); eq(calls, 0, 'no export before validation');
  }
});

test('renderer wraps only headless Linux with available xvfb-run and logs the wrapper', () => {
  const file = join(TMP, 'headless.drawio'); writeFileSync(file, '<mxGraphModel/>');
  // [platform, DISPLAY, is that display's X server reachable, xvfb-run installed, wrapped]
  for (const [platform, display, up, haveXvfb, wrapped] of [
    ['linux', '', false, true, true], ['linux', ':7', true, true, false], ['linux', '', false, false, false],
    ['darwin', '', false, true, false], ['win32', '', false, true, false],
    // A sandbox that hides the X socket (WSLg's :0 included) gets xvfb-run (#113).
    ['linux', ':0', false, true, true],
  ]) {
    const lines = []; let invocation;
    renderer.render(renderer.parseArgs([file, '--all', '--out-dir', join(TMP, 'headless')]), {
      platform, env: { PATH: '/tools', DISPLAY: display }, displayUp: () => up,
      isExecutable: p => p.includes('drawio') || (haveXvfb && p.endsWith('xvfb-run')),
      log: s => lines.push(s), runner: (exe, args) => {
        invocation = { exe, args }; writeFileSync(args[args.indexOf('-o') + 1], 'png'); return { status: 0 };
      },
    });
    eq(invocation.exe.endsWith('xvfb-run'), wrapped, 'wrapper selection');
    eq(lines.some(s => s.includes('xvfb-run -a')), wrapped, 'wrapper log');
    if (wrapped) eq(JSON.stringify(invocation.args.slice(0, 3)), JSON.stringify(['-a', '/tools/drawio', '-x']), 'wrapper argv');
    if (wrapped && display) assert(lines.some(s => s.includes(`DISPLAY ${display} has no X server here`)), `says why: ${lines.join(' | ')}`);
  }
});

test('a local DISPLAY counts only when its X socket exists, and a failed export says why (#113)', () => {
  const socket = (want) => (p) => p === want;
  eq(renderer.displayReachable(':0', { exists: socket('/tmp/.X11-unix/X0') }), true, ':0 with its socket');
  eq(renderer.displayReachable(':0', { exists: () => false }), false, ':0 without its socket');
  eq(renderer.displayReachable('unix:3.0', { exists: socket('/tmp/.X11-unix/X3') }), true, 'unix:N.S names socket N');
  eq(renderer.displayReachable('build-host:10.0', { exists: () => false }), true, 'a remote display is trusted');
  eq(renderer.displayReachable('', { exists: () => true }), false, 'no DISPLAY');

  const crashed = { status: null, signal: 'SIGTRAP', stderr: '[9:0918/1:ERROR:dbus/object_proxy.cc:572] Failed to call method: org.freedesktop.systemd1.Manager.StartTransientUnit\n'
    + '[9:0918/1:ERROR:ui/ozone/platform/x11/ozone_platform_x11.cc:257] Missing X server or $DISPLAY\n[9:0918/1:ERROR:ui/aura/env.cc:246] The platform failed to initialize.  Exiting.\n' };
  eq(renderer.exportFailure(crashed), 'killed by SIGTRAP: Missing X server or $DISPLAY', 'the signal and the first real error');
  eq(renderer.exportFailure({ status: 3, stderr: '' }), 'exit 3', 'a bare exit code');
  eq(renderer.exportFailure({ error: new Error('spawn xvfb-run ENOENT') }), 'spawn xvfb-run ENOENT', 'a spawn error');
  eq(renderer.exportFailure({ status: 0, stderr: '' }), '', 'nothing to say');

  const file = join(TMP, 'crash.drawio'); writeFileSync(file, '<mxGraphModel/>');
  const lines = [];
  const result = renderer.render(renderer.parseArgs([file, '--out-dir', join(TMP, 'crash')]), {
    platform: 'linux', env: { PATH: '/tools', DISPLAY: ':1' }, displayUp: () => true, isExecutable: p => p.includes('drawio'),
    log: s => lines.push(s), runner: () => crashed,
  });
  eq(result.ok, false, 'an empty export fails');
  assert(lines.some(s => s.includes('FAILED') && s.includes('(killed by SIGTRAP: Missing X server or $DISPLAY)')), `the log says why: ${lines.join(' | ')}`);
});

test('renderer backs up before export, rejects stale or empty output and continues after failure', () => {
  const file = join(TMP, 'freshness.drawio'); writeFileSync(file, '<mxfile><diagram/><diagram/></mxfile>');
  const outDir = join(TMP, 'freshness'); mkdirSync(outDir);
  const target = join(outDir, 'freshness.p0.png'); writeFileSync(target, 'original');
  const lines = []; let calls = 0;
  const deps = { platform: 'linux', env: {}, isExecutable: () => true, log: s => lines.push(s), runner: (exe, args) => {
    calls++;
    if (calls === 1) {
      assert(!existsSync(target), 'stale output still present during export');
      const backups = readdirSync(outDir).filter(p => p.includes('backup-'));
      eq(backups.length, 1, 'backup exists before invocation');
      eq(readFileSync(join(outDir, backups[0]), 'utf8'), 'original', 'backup bytes');
      return { status: 0, stderr: 'no export' };
    }
    writeFileSync(args[args.indexOf('-o') + 1], 'new'); return { status: 1 };
  } };
  const options = renderer.parseArgs([file, '--all', '--out-dir', outDir]);
  const result = renderer.render(options, deps);
  assert(!result.ok && !result.pages[0].ok && result.pages[1].ok, 'mixed outcome fails overall');
  eq(calls, 2, 'continue after failed page'); eq(lines.length, 2, 'one report each');
  assert(lines[0].includes('FAILED') && lines[0].includes('(0 bytes)'), 'failed report');
  eq(readFileSync(target, 'utf8'), 'original', 'restore previous output on failed export');
  const again = renderer.render({ ...options, all: false }, { ...deps, runner: (exe, args) => {
    writeFileSync(args[args.indexOf('-o') + 1], ''); return { status: 0 };
  } });
  assert(!again.ok, 'empty fresh file cannot succeed');
  eq(readdirSync(outDir).filter(p => p.includes('backup-')).length, 2, 'unique backups even in same second');
  eq(readFileSync(target, 'utf8'), 'original', 'empty export restores original');
  const thrown = renderer.render({ ...options, all: false }, { ...deps, runner: () => { throw new Error('spawn failed'); } });
  assert(!thrown.ok, 'spawn failure reported');
  eq(readFileSync(target, 'utf8'), 'original', 'spawn failure restores original');
  rejects(() => renderer.render({ ...options, file: join(TMP, 'absent.drawio') }, deps), /no such diagram/i);
});

// Draw.io's renderer kept a backup of its own, `<out>.backup-<stamp>`, and never
// deleted one, so a render-look-fix loop left a new one beside the README image
// every turn (#472). It goes through the builders' backups now.
test('a render backs up the image it replaces as the builders do, and keeps the oldest and the newest five (#472)', () => {
  const dir = join(TMP, 'render-retention');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 's.drawio');
  writeFileSync(file, '<mxfile><diagram/></mxfile>');
  const target = join(dir, 's.p0.svg');
  const lines = [];
  let n = 0;
  const deps = { platform: 'linux', env: {}, isExecutable: () => true, log: (s) => lines.push(s),
    runner: (exe, args) => { writeFileSync(args[args.indexOf('-o') + 1], `render ${++n}`); return { status: 0 }; } };
  const run = (...extra) => renderer.render(renderer.parseArgs([file, '--format', 'svg', '--out-dir', dir, ...extra]), deps);
  const backupsOf = () => readdirSync(dir).filter((f) => /^s[.]p0[.]backup-\d{8}-\d{6}(?:-\d+)?[.]svg$/.test(f));
  const held = () => backupsOf().map((f) => readFileSync(join(dir, f), 'utf8')).sort();

  for (let i = 0; i < 9; i++) eq(run().ok, true, `render ${i}`);
  // Nine renders replace eight images; the oldest and the newest five stay.
  eq(held().join(), 'render 1,render 4,render 5,render 6,render 7,render 8', 'the oldest backup and the newest five');
  eq(readdirSync(dir).filter((f) => f.includes('.svg.backup-')).length, 0, 'and none in the old <out>.backup-<stamp> form');
  eq(readFileSync(target, 'utf8'), 'render 9', 'and the image is the newest render');

  const two = run('--keep-backups', '2');
  eq(two.pages[0].pruned.length, 4, '--keep-backups 2 reports the four it removed');
  eq(backupsOf().length, 3, 'and leaves the oldest and the newest two');
  eq(run('--keep-backups', '0').pages[0].pruned.length, 0, '--keep-backups 0 removes nothing');
  eq(backupsOf().length, 4, 'and keeps the new backup');
  for (const bad of [['--keep-backups', '-1'], ['--keep-backups', 'two'], ['--keep-backups', '1.5'], ['--keep-backups']]) {
    rejects(() => renderer.parseArgs([file, ...bad]), /--keep-backups/);
  }

  // What it deleted is printed, as `backup` prints it, and not only returned.
  lines.length = 0;
  run('--keep-backups', '1');
  const lastHere = n;
  assert(lines.some((s) => /^pruned \d+ older backups?$/.test(s)), `the log says what was pruned: ${lines.join(' | ')}`);

  // In a repository that does not ignore the backup, the render says so, once it has written one (#497).
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const inRepo = (...extra) => { lines.length = 0; renderer.render(renderer.parseArgs([file, '--format', 'svg', '--out-dir', repo, ...extra]), deps); return lines.filter((s) => /is not ignored/.test(s)); };
  eq(inRepo().length, 0, 'a first render writes no backup and says nothing');
  eq(inRepo().join(), `the backup beside ${join(repo, 's.p0.svg')} is not ignored: add *.backup-* to .gitignore`, 'a re-render names the backup');
  writeFileSync(join(repo, '.gitignore'), '*.backup-*\n');
  eq(inRepo().length, 0, 'and says nothing once a .gitignore covers it');

  // A failed export restores the image and prunes nothing.
  const failing = { ...deps, runner: () => ({ status: 1, stderr: 'no export' }) };
  const before = backupsOf().length;
  const failed = renderer.render(renderer.parseArgs([file, '--format', 'svg', '--out-dir', dir, '--keep-backups', '1']), failing);
  eq(failed.ok, false, 'a failed export fails');
  eq(readFileSync(target, 'utf8'), `render ${lastHere}`, 'and restores the image');
  eq(backupsOf().length, before + 1, 'and prunes no backup');
  rmSync(dir, { recursive: true, force: true });
});

test('renderer CLI exposes help, validates arguments and propagates through the dispatcher', () => {
  for (const prefix of [[rendererPath], [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', 'render']]) {
    const run = args => spawnSync(process.execPath, [...prefix, ...args], { encoding: 'utf8' });
    const help = run(['--help']); eq(help.status, 0, 'help status');
    assert(help.stdout.includes('--page-index') && help.stdout.includes('--drawio-exe'), 'renderer help surfaced');
    const invalid = run(['a.drawio', '--width', '0']);
    eq(invalid.status, 2, 'argument failure status'); assert(invalid.stderr.includes('positive'), 'argument diagnostic');
    const missing = run([join(TMP, 'missing.drawio')]);
    eq(missing.status, 1, 'missing input status'); assert(missing.stderr.includes('No such diagram'), 'missing input diagnostic');
    // Node is an existing executable but cannot accept Draw.io flags; proves the
    // real subprocess failure path without installing or launching Desktop.
    const noOutput = run([join(TMP, 'headless.drawio'), '--drawio-exe', process.execPath, '--out-dir', join(TMP, 'cli-failure')]);
    eq(noOutput.status, 1, 'no-output export status'); assert(noOutput.stdout.includes('FAILED'), 'export failure report');
  }
  const help = execFileSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), '--help'], { encoding: 'utf8' });
  assert(help.includes('arkitect drawio render'), 'dispatcher command listing');
});

test('renderer rejects an explicit page index beyond the real page count', () => {
  const file = join(TMP, 'range.drawio');
  writeFileSync(file, '<mxfile><diagram id="a"/><diagram id="b"/></mxfile>');
  const outDir = join(TMP, 'range');
  rejects(() => renderer.render(renderer.parseArgs([file, '--page-index', '2', '--out-dir', outDir]), {
    platform: 'linux', env: {}, isExecutable: () => true, log: () => {},
    runner: () => { throw new Error('must not run'); },
  }), /out of range/i);
  const calls = [];
  const ok = renderer.render(renderer.parseArgs([file, '--page-index', '1', '--out-dir', outDir]), {
    platform: 'linux', env: {}, isExecutable: () => true, log: () => {},
    runner: (exe, args) => { calls.push(args); writeFileSync(args[args.indexOf('-o') + 1], 'png'); return { status: 0 }; },
  });
  assert(ok.ok && calls.length === 1, 'in-range index still renders');
});

test('renderer counts only real diagram elements, ignoring comments, CDATA and lookalikes', () => {
  const file = join(TMP, 'county.drawio');
  writeFileSync(file, '<mxfile>'
    + '<diagram id="real1"/>'
    + '<!-- <diagram id="commented"/> -->'
    + '<diagram-extra id="lookalike"/>'
    + '<![CDATA[ <diagram id="cdata"/> ]]>'
    + '<diagram id="real2"/>'
    + '</mxfile>');
  const outDir = join(TMP, 'county');
  let calls = 0;
  const result = renderer.render(renderer.parseArgs([file, '--all', '--out-dir', outDir]), {
    platform: 'linux', env: {}, isExecutable: () => true, log: () => {},
    runner: (exe, args) => { calls++; writeFileSync(args[args.indexOf('-o') + 1], 'png'); return { status: 0 }; },
  });
  assert(result.ok, 'all real pages render');
  eq(calls, 2, 'only the two real <diagram> elements export');
});

test('renderer accepts prototype-key filenames and rejects extra positionals', () => {
  for (const name of ['constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    eq(renderer.parseArgs([name]).file, name, `filename "${name}"`);
  }
  rejects(() => renderer.parseArgs(['a.drawio', 'toString']), /Expected one file/i);
});

test('renderer preserves standalone graph models after declarations and leading comments', () => {
  const model = '<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>';
  const file = join(TMP, 'standalone-prolog.drawio');
  for (const prefix of ['<?xml version="1.0" encoding="UTF-8"?>\r\n', '<!-- <mxfile><diagram/> -->\n', '<?xml version="1.0"?>\n<!-- first -->\n<!-- second -->\n']) {
    writeFileSync(file, prefix + model);
    let input;
    const result = renderer.render(renderer.parseArgs([file, '--out-dir', join(TMP, 'standalone-prolog')]), {
      platform: 'linux', env: {}, isExecutable: () => true, log: () => {},
      runner: (exe, args) => {
        input = args.at(-1);
        eq(readFileSync(input, 'utf8'), `<mxfile><diagram>${model}</diagram></mxfile>`, 'only graph XML inside diagram');
        writeFileSync(args[args.indexOf('-o') + 1], 'png'); return { status: 0 };
      },
    });
    assert(result.ok, 'standalone XML prolog is supported');
    assert(!existsSync(input), 'temporary standalone file cleaned');
  }
});

// Opt-in local integration: ARKITECT_DRAWIO_SMOKE=1 node tests/drawio.mjs.
// Default tests remain offline/deterministic with no new prerequisite skips.
// ARKITECT_DRAWIO_SMOKE=required is what CI sets: a missing Desktop then fails
// the run instead of skipping, so a broken install cannot pass as green.
const SMOKE = process.env.ARKITECT_DRAWIO_SMOKE;
const smokeEnabled = SMOKE === '1' || SMOKE === 'required';
function desktopOrSkip() {
  try { return renderer.discoverDrawio(); } catch (error) {
    if (SMOKE === 'required') throw new Error(`ARKITECT_DRAWIO_SMOKE=required, but ${error.message.split('\n')[0]}`);
    return null;
  }
}
// Ubuntu's AppArmor refuses Electron's sandbox for an unprivileged runner.
const electronFlags = ['--disable-gpu', ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : [])];

if (smokeEnabled) test('installed Desktop exports distinct synthetic pages as real PNGs', () => {
  const exe = desktopOrSkip();
  if (!exe) return 'skip';
  const file = join(TMP, 'desktop-smoke.drawio');
  const page = (id, color, width) => `<diagram id="${id}" name="${id}"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="${id}" style="fillColor=${color};" vertex="1" parent="1"><mxGeometry x="10" y="10" width="${width}" height="80" as="geometry"/></mxCell></root></mxGraphModel></diagram>`;
  writeFileSync(file, `<mxfile>${page('first', '#ff0000', 160)}${page('second', '#0000ff', 320)}</mxfile>`);
  const outDir = join(TMP, 'desktop-smoke');
  const result = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', 'render', file, '--all', '--width', '600', '--out-dir', outDir, '--drawio-exe', exe, ...electronFlags], { encoding: 'utf8', timeout: 120000 });
  eq(result.status, 0, `Desktop export: ${result.stdout} ${result.stderr}`);
  const pages = [0, 1].map(i => readFileSync(join(outDir, `desktop-smoke.p${i}.png`)));
  for (const png of pages) {
    eq(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
    eq(png.readUInt32BE(16), 600, 'PNG width');
    assert(png.length > 100, 'nontrivial PNG');
  }
  assert(!pages[0].equals(pages[1]), 'both exports selected the same page');
});

// The margin is measured on a real export: the drawing's ink stops at least
// 16px short of every edge by default, and runs to within a few pixels of the
// edge with --padding 0 (#249).
if (smokeEnabled) test('a default Desktop render leaves a margin on every side (#249)', () => {
  const exe = desktopOrSkip();
  if (!exe) return 'skip';
  const file = join(TMP, 'desktop-margin.drawio');
  writeFileSync(file, '<mxfile><diagram id="m" name="m"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'
    + '<mxCell id="2" value="" style="fillColor=#000000;strokeColor=#000000;" vertex="1" parent="1"><mxGeometry x="0" y="0" width="300" height="100" as="geometry"/></mxCell>'
    + '</root></mxGraphModel></diagram></mxfile>');
  const inkBounds = (png) => {
    const { width, height, channels, pixels } = png;
    let l = width; let r = -1; let t = height; let b = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * channels;
        const alpha = channels === 4 ? pixels[at + 3] : 255;
        const dark = channels >= 3 ? Math.min(pixels[at], pixels[at + 1], pixels[at + 2]) : pixels[at];
        if (alpha > 32 && dark < 128) { l = Math.min(l, x); r = Math.max(r, x); t = Math.min(t, y); b = Math.max(b, y); }
      }
    }
    return [l, width - 1 - r, t, height - 1 - b];
  };
  for (const [extra, check] of [
    [[], (m) => m.every((side) => side >= 16)],
    [['--padding', '0'], (m) => m.every((side) => side <= 4)],
  ]) {
    const outDir = join(TMP, `desktop-margin${extra.length ? '-flush' : ''}`);
    const result = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', 'render', file, '--width', '400',
      ...extra, '--out-dir', outDir, '--drawio-exe', exe, ...electronFlags], { encoding: 'utf8', timeout: 120000 });
    eq(result.status, 0, `Desktop export: ${result.stdout} ${result.stderr}`);
    const margins = inkBounds(decodePng(readFileSync(join(outDir, 'desktop-margin.p0.png'))));
    assert(check(margins), `${extra.join(' ') || 'default'}: left, right, top, bottom margins ${margins.join(', ')}`);
  }
});

// A PNG as Desktop exports it - 8-bit, non-interlaced grey/RGB/RGBA - decoded to
// pixels, written out longhand because the toolkit takes no dependencies.
function decodePng(buf) {
  let offset = 8;
  let ihdr = null;
  const idat = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], colour: data[9], interlace: data[12] };
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    offset += 12 + length;
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[ihdr?.colour];
  if (!ihdr || ihdr.depth !== 8 || ihdr.interlace !== 0 || !channels) {
    throw new Error(`unsupported PNG layout ${JSON.stringify(ihdr)}`);
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = ihdr.width * channels;
  const pixels = Buffer.alloc(ihdr.height * stride);
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < ihdr.height; y++) {
    const start = y * (stride + 1);
    const filter = raw[start];
    const line = Buffer.from(raw.subarray(start + 1, start + 1 + stride));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? line[x - channels] : 0;
      const up = previous[x];
      const upLeft = x >= channels ? previous[x - channels] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      line[x] = (line[x] + predictor) & 0xff;
    }
    line.copy(pixels, y * stride);
    previous = line;
  }
  return { width: ihdr.width, height: ihdr.height, channels, pixels };
}

// Share of pixels that carry ink - opaque and not near-white - in a box of a
// PNG, the whole image unless a box is given.
function pngInk(png, box = {}) {
  const image = Buffer.isBuffer(png) ? decodePng(png) : png;
  const { x = 0, y = 0, width = image.width, height = image.height } = box;
  const { channels, pixels } = image;
  let ink = 0;
  for (let row = y; row < y + height; row++) {
    for (let col = x; col < x + width; col++) {
      const at = (row * image.width + col) * channels;
      const alpha = channels === 4 ? pixels[at + 3] : channels === 2 ? pixels[at + 1] : 255;
      const darkest = channels >= 3 ? Math.min(pixels[at], pixels[at + 1], pixels[at + 2]) : pixels[at];
      if (alpha > 32 && darkest < 235) ink++;
    }
  }
  return ink / (width * height);
}

function pngBytes(width, height, pixel) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const rows = [];
  for (let y = 0; y < height; y++) {
    rows.push(Buffer.from([0]));
    for (let x = 0; x < width; x++) rows.push(Buffer.from(pixel(x, y)));
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

test('the PNG ink reader tells a drawn page from a blank one', () => {
  eq(pngInk(pngBytes(10, 10, () => [255, 255, 255, 255])), 0, 'white page');
  eq(pngInk(pngBytes(10, 10, () => [0, 0, 0, 0])), 0, 'transparent page');
  eq(pngInk(pngBytes(10, 10, (x) => (x < 3 ? [30, 90, 200, 255] : [255, 255, 255, 255]))), 0.3, 'three columns of ink');
});

// #33: the export covers every committed mark, not the first of each pack.
// Marks sit in 100px cells, 400 to a page, fitted to 78px with no caption or
// border - in a column widened, on every page alike, to hold the widest lockup
// (#76) - and two invisible corner cells pin each page's bounds so every mark
// lands on known pixels. Ink is measured inside each mark's own box: a share
// taken over the whole page cannot see one blank mark among 399 drawn ones, and
// a caption's text would pass for artwork.
const TILE_GRID = { perRow: 20, perPage: 400, cell: 100, icon: 78 };

function tilePages(icons, { perRow, perPage, cell, icon: size } = TILE_GRID) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const corner = (id, x, y) => `<mxCell id="${id}" value="" style="fillColor=none;strokeColor=none;" vertex="1" parent="1">`
    + `<mxGeometry x="${x}" y="${y}" width="1" height="1" as="geometry"/></mxCell>`;
  const sizedAll = icons.map((icon) => ({ icon, ...finder.recommendedSize(icon, size) }));
  // A wide lockup is drawn wider than the footprint (#76), so the column has to
  // hold the widest tile: ink is measured inside each mark's own box, and boxes
  // that overlapped would let a blank mark borrow the ink of the one beside it.
  // One width serves every page, not one per page - the export renders all pages
  // in a single call at a single --width, so a page laid out wider than that
  // comes back scaled and its tiles are no longer where the measurement looks.
  const colW = Math.max(cell, ...sizedAll.map((t) => t.width + 4));
  const pages = [];
  for (let start = 0; start < icons.length; start += perPage) {
    const n = pages.length;
    const sized = sizedAll.slice(start, start + perPage);
    const rows = Math.ceil(sized.length / perRow);
    const tiles = sized.map((t, i) => ({
      ...t,
      x: (i % perRow) * colW + Math.round((colW - t.width) / 2),
      y: Math.floor(i / perRow) * cell + Math.round((cell - t.height) / 2),
    }));
    const cells = tiles.map((t, i) => `<mxCell id="i${i}" value="" style="${esc(finder.styleFor(t.icon))}" vertex="1" parent="1">`
      + `<mxGeometry x="${t.x}" y="${t.y}" width="${t.width}" height="${t.height}" as="geometry"/></mxCell>`).join('')
      + corner('top-left', 0, 0) + corner('bottom-right', perRow * colW - 1, rows * cell - 1);
    pages.push({
      tiles, width: perRow * colW, height: rows * cell,
      xml: `<diagram id="p${n}" name="p${n}"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel></diagram>`,
    });
  }
  return pages;
}

test('ink is measured in each mark\'s own tile, so one blank mark among drawn ones is found (#33)', () => {
  const icons = finder.loadCatalog().icons.filter((i) => i.bytes === 'committed').slice(0, 3);
  const pages = tilePages(icons, { perRow: 2, perPage: 2, cell: 100, icon: 78 });
  eq(pages.length, 2, 'three marks at two a page');
  eq(pages.map((p) => `${p.width}x${p.height}`).join(' '), '200x100 200x100', 'page bounds follow the rows used');
  assert(pages.every((p) => p.xml.includes('id="top-left"') && p.xml.includes('id="bottom-right"')), 'corner cells pin every page');
  const [drawn, blank] = pages[0].tiles;
  assert(drawn.x >= 0 && drawn.x + drawn.width <= blank.x && blank.x + blank.width <= 200
    && [drawn, blank].every((t) => t.y >= 0 && t.y + t.height <= 100), 'tiles stay apart and inside their page');
  const inside = (t, x, y) => x >= t.x && x < t.x + t.width && y >= t.y && y < t.y + t.height;
  const png = decodePng(pngBytes(200, 100, (x, y) => (inside(drawn, x, y) ? [20, 20, 20, 255] : [255, 255, 255, 255])));
  assert(pngInk(png) > 0.01, 'the page as a whole carries ink');
  eq(pngInk(png, drawn), 1, 'the drawn tile is all ink');
  eq(pngInk(png, blank), 0, 'the blank tile is found');
});

// The five GCP legacy marks with luminance masks and filters are named, because
// an export that silently drops a mask is exactly what #13 feared.
const MASKED_GCP = ['Cloud Healthcare API', 'My Cloud', 'OS Inventory Management', 'Pub/Sub', 'Security Health Advisor'];

if (smokeEnabled) test('every committed mark, the masked GCP marks among them, exports with ink in its own tile (#12, #13, #33)', () => {
  const exe = desktopOrSkip();
  if (!exe) return 'skip';
  const icons = finder.loadCatalog().icons.filter((i) => i.bytes === 'committed');
  for (const title of MASKED_GCP) assert(icons.some((i) => i.pack === 'gcp' && i.title === title), `no committed GCP mark "${title}"`);
  const pages = tilePages(icons);
  const file = join(TMP, 'every-mark.drawio');
  writeFileSync(file, `<mxfile>${pages.map((p) => p.xml).join('')}</mxfile>`);
  const outDir = join(TMP, 'every-mark');
  // Flush, so each tile sits where it was laid out (#249).
  const result = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', 'render', file, '--all',
    '--width', String(pages[0].width), '--padding', '0', '--out-dir', outDir, '--drawio-exe', exe, ...electronFlags],
  { encoding: 'utf8', timeout: 1200000 });
  eq(result.status, 0, `Desktop export: ${result.stdout} ${result.stderr}`);
  const problems = [];
  const measured = [];
  const digests = new Set();
  pages.forEach((page, n) => {
    const bytes = readFileSync(join(outDir, `every-mark.p${n}.png`));
    digests.add(createHash('sha256').update(bytes).digest('hex'));
    const png = decodePng(bytes);
    // Desktop can round a page edge by a pixel. Every mark sits at least 11px
    // inside its cell, so that much drift still measures the right artwork.
    if (Math.abs(png.width - page.width) > 2 || Math.abs(png.height - page.height) > 2) {
      problems.push(`page ${n}: exported at ${png.width}x${png.height}, laid out at ${page.width}x${page.height}, so its tiles cannot be located`);
      return;
    }
    for (const tile of page.tiles) {
      const box = { x: tile.x, y: tile.y, width: Math.min(tile.width, png.width - tile.x), height: Math.min(tile.height, png.height - tile.y) };
      const ink = pngInk(png, box);
      measured.push({ id: tile.icon.id, ink });
      // The sparsest committed mark covers about 5% of its box; a mark the
      // exporter could not paint covers none of it.
      if (ink < 0.01) problems.push(`${tile.icon.pack} / ${tile.icon.libraryIndex} / ${tile.icon.id} / ${(ink * 100).toFixed(2)}% ink in its tile`);
    }
  });
  eq(digests.size, pages.length, 'every page exported its own marks');
  const sparsest = [...measured].sort((a, b) => a.ink - b.ink).slice(0, 10);
  console.log(`        ${measured.length} of ${icons.length} marks measured; sparsest: `
    + sparsest.map((m) => `${m.id} ${(m.ink * 100).toFixed(1)}%`).join(', '));
  assert(problems.length === 0, reportProblems(problems));
});

// ------------------------------------------------------------- packs

const packs = await import(`file://${join(SCRIPTS, 'build-packs.mjs').replace(/\\/g, '/')}`);

test('every pack the manifest declares is committed and parses', () => {
  const manifest = packs.loadManifest();
  const cat = finder.loadCatalog();
  eq(cat.packs.length, manifest.packs.length, 'pack count');
  for (const p of cat.packs) {
    const entries = core.readLibrary(join(LIB_DIR, p.file));
    eq(entries.length, p.count, `${p.id} entry count`);
  }
});

// Draw.io opens a library in EditorUi.loadLibrary: mxUtils.parseXml, an
// <mxlibrary> root, then JSON.parse(mxUtils.getTextContent(root)). Then
// addLibraryEntries turns each entry's `data` into `image=<data>` at w x h under
// its title. This loader follows that path, at least as strictly as a browser's
// XML parser, and shares no code with readLibrary, so an escaping bug in
// writeLibrary cannot pass by being read back by an equally forgiving reader.
const iconBuild = await import(`file://${join(SCRIPTS, 'lib', 'icon-build.mjs').replace(/\\/g, '/')}`);
const XML_TEXT_ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const XML_CHAR = /^[\t\n\r\x20-퟿-�\u{10000}-\u{10FFFF}]*$/u;

const xmlCheck = await import(`file://${join(SCRIPTS, 'lib', 'xml-check.mjs').replace(/\\/g, '/')}`);

// Every problem counted, the first twenty shown, so one run names every broken
// mark instead of one per run (#33).
function reportProblems(problems, shown = 20) {
  return `${problems.length} problem${problems.length === 1 ? '' : 's'}:\n        ${problems.slice(0, shown).join('\n        ')}`
    + (problems.length > shown ? `\n        ... and ${problems.length - shown} more` : '');
}

// A fault in the library itself throws: Draw.io would not open it. A fault in
// an entry is collected, every one of them, because Draw.io still lists the
// other entries and paints nothing for that one (#33).
function loadLikeDrawio(text) {
  if (!XML_CHAR.test(text)) throw new Error('a character XML does not allow');
  const m = /^﻿?(?:<\?xml[^?]*\?>)?\s*<mxlibrary((?:\s+[A-Za-z_:][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*>([^<]*)<\/mxlibrary>\s*$/.exec(text);
  if (!m) throw new Error('not a single <mxlibrary> root holding only text');
  const body = m[2];
  if (body.includes(']]>')) throw new Error('"]]>" inside XML text');
  const reference = /&(#x[0-9A-Fa-f]+|#[0-9]+|lt|gt|amp|quot|apos);/g;
  if (body.replace(reference, '').includes('&')) throw new Error('an unescaped "&" or an entity XML does not define');
  const decoded = body.replace(reference, (_, ref) => {
    if (ref[0] !== '#') return XML_TEXT_ENTITIES[ref];
    const ch = String.fromCodePoint(ref[1] === 'x' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1)));
    if (!XML_CHAR.test(ch)) throw new Error(`character reference &${ref}; is not an XML character`);
    return ch;
  });
  const entries = JSON.parse(decoded);
  if (!Array.isArray(entries)) throw new Error('the library JSON is not an array');
  const problems = [];
  const loaded = entries.map((e, index) => {
    try {
      return loadEntryLikeDrawio(e);
    } catch (error) {
      problems.push({ index, title: typeof e?.title === 'string' ? e.title : null, reason: error.message });
      return null;
    }
  });
  return { entries: loaded, problems };
}

function loadEntryLikeDrawio(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw new Error('not an object');
  if (typeof e.title !== 'string' || !e.title) throw new Error('no title');
  if (!(Number.isFinite(e.w) && e.w > 0 && Number.isFinite(e.h) && e.h > 0)) throw new Error('no usable size');
  const uri = typeof e.data === 'string' && /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(e.data);
  if (!uri || uri[2].length % 4 !== 0) throw new Error('not a base64 image data URI');
  const bytes = Buffer.from(uri[2], 'base64');
  // The browser inside Draw.io parses an SVG payload as XML and paints nothing
  // when it is not well-formed: a mismatched or unclosed tag, a raw "&", an
  // undefined entity, a namespace prefix used out of scope (#29, #33).
  if (uri[1] === 'image/svg+xml') {
    const problem = xmlCheck.svgBytesProblem(bytes);
    if (problem) throw new Error(`SVG payload is not well-formed: ${problem}`);
  }
  if (uri[1] === 'image/png' && bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('payload is not a PNG');
  }
  return { title: e.title, mime: uri[1], sha256: createHash('sha256').update(bytes).digest('hex') };
}

test('every committed library loads the way Draw.io reads one, every broken entry named (#12, #33)', () => {
  const cat = finder.loadCatalog();
  const problems = [];
  for (const p of cat.packs) {
    const file = join(LIB_DIR, p.file);
    let loaded;
    try { loaded = loadLikeDrawio(readFileSync(file, 'utf8')); } catch (e) { problems.push(`${p.id}: Draw.io would not open the library: ${e.message}`); continue; }
    const committed = new Map(cat.icons.filter((i) => i.pack === p.id && i.bytes === 'committed').map((i) => [i.libraryIndex, i]));
    for (const bad of loaded.problems) problems.push(`${p.id} / ${bad.index} / ${committed.get(bad.index)?.id ?? 'no catalog entry'} / ${bad.reason}`);
    if (loaded.entries.length !== p.count) problems.push(`${p.id}: Draw.io would list ${loaded.entries.length} entries, the catalog says ${p.count}`);
    const lenient = core.readLibrary(file);
    loaded.entries.forEach((entry, i) => {
      if (entry && entry.title !== lenient[i]?.title) problems.push(`${p.id} / ${i}: title ${JSON.stringify(entry.title)} disagrees with readLibrary`);
    });
    for (const icon of committed.values()) {
      const entry = loaded.entries[icon.libraryIndex];
      if (entry && entry.sha256 !== icon.sha256) problems.push(`${p.id} / ${icon.libraryIndex} / ${icon.id} / the payload Draw.io would show does not match the catalog`);
    }
  }
  assert(problems.length === 0, reportProblems(problems));
});

test('the Draw.io-strict loader round-trips awkward titles and rejects a mis-escaped library', () => {
  const svg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')}`;
  const titles = ['Weights & Biases', '<script>alert(1)</script>', 'a "quoted" ]]> title', "it's",
    'rocket \u{1F680}', 'line separator', 'tab\tand\\backslash'];
  const file = join(TMP, 'awkward.drawio');
  iconBuild.writeLibrary(file, titles.map((title) => ({ data: svg, title })));
  eq(loadLikeDrawio(readFileSync(file, 'utf8')).entries.map((e) => e.title).join('|'), titles.join('|'), 'titles survive writeLibrary exactly');

  const escapeText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const good = `<mxlibrary>${escapeText(JSON.stringify([{ data: svg, w: 78, h: 78, title: 'ok' }]))}</mxlibrary>`;
  const loaded = loadLikeDrawio(good);
  eq(loaded.entries.length, 1, 'a well-formed library loads');
  eq(loaded.problems.length, 0, 'a well-formed library has no broken entry');
  const broken = {
    'a raw ampersand': good.replace('"ok"', '"A & B"'),
    'a raw angle bracket': good.replace('"ok"', '"<b>"'),
    'an entity only HTML defines': good.replace('"ok"', '"A&nbsp;B"'),
    'a control character': good.replace('"ok"', '"A\u0001B"'),
    'the wrong root': good.replace(/mxlibrary/g, 'mxfile'),
    'a second element': `${good}<extra/>`,
    'a truncated payload': good.replace(/base64,[^"]+/, (s) => s.slice(0, -3)),
    'an entry with no title': good.replace(',"title":"ok"', ''),
    'JSON that is not an array': '<mxlibrary>{}</mxlibrary>',
    'an SVG using a namespace prefix it never declares': good.replace(svg, `data:image/svg+xml;base64,${Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><use xlink:href="#a"/></svg>').toString('base64')}`),
    'an SVG with an unclosed element': good.replace(svg, `data:image/svg+xml;base64,${Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><g></svg>').toString('base64')}`),
  };
  for (const [what, text] of Object.entries(broken)) {
    let rejected = false;
    try { rejected = loadLikeDrawio(text).problems.length > 0; } catch { rejected = true; }
    assert(rejected, `a library with ${what} loaded`);
  }
});

// The shared strict check (#33). Its negative inputs are the four the Excalidraw
// tracer accepts without complaint, plus the faults a browser also refuses; its
// positive ones are XML the packs never use but a browser draws.
test('an SVG payload must be well-formed XML with an <svg> root in the SVG namespace (#33)', () => {
  const NS = 'xmlns="http://www.w3.org/2000/svg"';
  const path = '<path d="M0 0 L10 0 L10 10Z"/>';
  const refused = {
    'an unclosed group': `<svg ${NS}><g>${path}</svg>`,
    'a raw ampersand': `<svg ${NS}><path id="A&B" d="M0 0 L10 0 L10 10Z"/></svg>`,
    'an undefined entity': `<svg ${NS}><path id="&nbsp;" d="M0 0 L10 0 L10 10Z"/></svg>`,
    'an unclosed root': `<svg ${NS}>${path}`,
    'a prefix declared only on a sibling': `<svg ${NS}><g xmlns:xlink="http://www.w3.org/1999/xlink"/><use xlink:href="#a"/></svg>`,
    'a repeated attribute': `<svg ${NS} width="1" width="2"/>`,
    'an unquoted attribute': `<svg ${NS} width=1/>`,
    'a "<" in an attribute': `<svg ${NS} id="a<b"/>`,
    '"--" inside a comment': `<svg ${NS}><!-- a -- b --></svg>`,
    'a second root': `<svg ${NS}/><svg ${NS}/>`,
    'an XML declaration after a comment': `<!-- c --><?xml version="1.0"?><svg ${NS}/>`,
    'a reference to a character XML forbids': `<svg ${NS}><text>&#0;</text></svg>`,
    'a control character': `<svg ${NS}>\u0001</svg>`,
    'no SVG namespace': '<svg/>',
    'a root that is not <svg>': '<html xmlns="http://www.w3.org/1999/xhtml"/>',
    'a parameter entity': `<!DOCTYPE svg [<!ENTITY % p "x">]><svg ${NS}/>`,
    'nothing at all': '',
  };
  for (const [what, svg] of Object.entries(refused)) assert(xmlCheck.svgProblem(svg), `accepted ${what}`);
  const notUtf8 = Buffer.concat([Buffer.from(`<svg ${NS}><title>`), Buffer.from([0xC3, 0x28]), Buffer.from('</title></svg>')]);
  assert(xmlCheck.svgBytesProblem(notUtf8), 'accepted bytes that are not UTF-8');

  const accepted = {
    'a declaration, comments, CDATA and every reference form': `<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<!-- lead --><svg ${NS}><!----><style><![CDATA[ a > b && c ]]></style><text>&lt;&amp;&#x41;&#66;&quot;&apos;&gt;</text></svg>\n<!-- trail -->`,
    'a prefix declared on an ancestor': `<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink"><g><use xlink:href="#a"/></g></svg>`,
    'a prefix declared on the element using it': `<svg ${NS}><use xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="#a"/></svg>`,
    'a prefixed SVG root': '<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:g/></s:svg>',
    'the implicit xml prefix': `<svg ${NS} xml:space="preserve"/>`,
    'a DOCTYPE declaring an entity': `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [\n<!ENTITY ns_flows "http://ns.adobe.com/Flows/1.0/">\n]><svg ${NS} xmlns:x="&ns_flows;"/>`,
    'a processing instruction': `<svg ${NS}><?foo bar?></svg>`,
    'a byte-order mark and CRLF': `﻿<svg ${NS}>\r\n</svg>`,
  };
  for (const [what, svg] of Object.entries(accepted)) {
    const problem = xmlCheck.svgProblem(svg);
    assert(!problem, `refused ${what}: ${problem}`);
  }
  eq(xmlCheck.svgProblem(`<svg ${NS}><g>${path}</svg>`), 'line 1, column 74: </svg> closes <g>', 'a problem says where and why');
});

test('one load names every broken entry in a library, not only the first (#33)', () => {
  const NS = 'xmlns="http://www.w3.org/2000/svg"';
  const uri = (svg) => `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  const file = join(TMP, 'two-broken.drawio');
  iconBuild.writeLibrary(file, [
    { data: uri(`<svg ${NS}/>`), title: 'fine' },
    { data: uri(`<svg ${NS}><g></svg>`), title: 'unclosed' },
    { data: uri(`<svg ${NS}><path id="A&B"/></svg>`), title: 'ampersand' },
  ]);
  const { entries, problems } = loadLikeDrawio(readFileSync(file, 'utf8'));
  eq(entries.length, 3, 'every entry is still listed');
  eq(problems.map((p) => `${p.index}:${p.title}`).join(' '), '1:unclosed 2:ampersand', 'both broken entries are reported');
  assert(/closes <g>/.test(problems[0].reason) && /raw "&"/.test(problems[1].reason), `reasons: ${problems.map((p) => p.reason).join('; ')}`);
  const report = reportProblems(Array.from({ length: 25 }, (_, i) => `p${i}`));
  assert(report.startsWith('25 problems:') && report.includes('p19') && !report.includes('p20') && report.endsWith('... and 5 more'),
    `the report caps what it shows, not what it counts: ${report}`);
});

test('build-packs refuses to write a pack holding a malformed SVG, naming every bad entry (#33)', () => {
  const svg = (inner) => `<svg xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;
  packs.refuseMalformedSvg('test-pack', [
    { slug: 'fine', title: 'Fine', svg: svg('<g/>') },
    { slug: 'raster', title: 'Raster', data: 'data:image/png;base64,iVBORw0KGgo=' },
  ]);
  let error;
  try {
    packs.refuseMalformedSvg('test-pack', [
      { slug: 'fine', title: 'Fine', svg: svg('<g/>') },
      { slug: 'unclosed', title: 'Unclosed', svg: svg('<g>') },
      { slug: 'entity', title: 'Entity', data: `data:image/svg+xml;base64,${Buffer.from(svg('<path id="&nbsp;"/>')).toString('base64')}` },
      { slug: 'plain-uri', title: 'Plain URI', data: `data:image/svg+xml,${svg('')}` },
    ]);
  } catch (e) { error = e; }
  assert(error, 'a pack with malformed payloads was accepted');
  assert(/3 malformed SVG payloads/.test(error.message) && ['unclosed', 'entity', 'plain-uri'].every((s) => error.message.includes(`test-pack/${s}:`))
    && !error.message.includes('test-pack/fine'), error.message);
});

test('build-packs refuses a mark whose every paint is white, and nothing that also draws in a colour (#85)', () => {
  const svg = (inner, root = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"${root}>${inner}</svg>`;
  const shape = (attrs = '') => `<path d="M0 0h24v24z"${attrs}/>`;
  const refused = {
    'white fills': svg(shape(' fill="white"') + shape(' fill="#FFF"')),
    'a white root fill': svg(shape(), ' fill="#ffffff"'),
    'a near-white style fill and a white stroke': svg(shape(' style="fill: rgb(250, 250, 250)" stroke="#fefefe"')),
    'a gradient with only white stops': svg('<defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/><stop offset="1" style="stop-color:white"/></linearGradient></defs>'
      + shape(' fill="url(#g)"')),
    'a white class in a style sheet': svg(`<style>.a{fill:#fff}</style>${shape(' class="a" fill="#fff"')}`),
    'a white shape under a clip path drawn with the default black': svg(`<clipPath id="c">${shape()}</clipPath>${shape(' fill="#fff" clip-path="url(#c)"')}`),
  };
  for (const [what, text] of Object.entries(refused)) assert(iconBuild.paintsOnlyWhite(text), `accepted ${what}`);

  const accepted = {
    'an implicit black fill': svg(shape()),
    'an implicit black fill beside a white one': svg(shape() + shape(' fill="white"')),
    'a stroke-only mark': svg(shape(' fill="none" stroke="#1B1F23"')),
    'white ink on a coloured plate': svg(`<rect width="24" height="24" fill="#E11D48"/>${shape(' fill="#fff"')}`),
    'a gradient with one dark stop': svg('<linearGradient id="g"><stop stop-color="#fff"/><stop offset="1" stop-color="#312e81"/></linearGradient>'
      + shape(' fill="url(#g)"')),
    'currentColor': svg(shape(' fill="currentColor"')),
    'an embedded raster': svg(`<image href="data:image/png;base64,iVBORw0KGgo="/>${shape(' fill="#fff"')}`),
    'a group fill overridden by its child': svg(`<g fill="#fff">${shape(' fill="#0f172a"')}</g>`),
    'nothing drawn at all': svg(''),
  };
  for (const [what, text] of Object.entries(accepted)) assert(!iconBuild.paintsOnlyWhite(text), `refused ${what}`);

  packs.refuseWhiteMarks('test-pack', [
    { slug: 'dark', title: 'Dark', svg: accepted['a stroke-only mark'] },
    { slug: 'raster', title: 'Raster', data: 'data:image/png;base64,iVBORw0KGgo=' },
  ]);
  let error;
  try {
    packs.refuseWhiteMarks('test-pack', [
      { slug: 'dark', title: 'Dark', svg: accepted['an implicit black fill'] },
      { slug: 'mem0', title: 'Mem0', svg: refused['white fills'], upstreamId: 'mem0-logo.svg' },
      { slug: 'plate', title: 'Plate', data: iconBuild.dataUri(refused['a white root fill']) },
    ]);
  } catch (e) { error = e; }
  assert(error, 'a pack with white-only marks was accepted');
  assert(/every paint is white in 2 marks/.test(error.message) && error.message.includes('test-pack/mem0 (mem0-logo.svg)')
    && error.message.includes('test-pack/plate') && !error.message.includes('test-pack/dark'), error.message);

  const shipped = JSON.parse(readFileSync(join(SKILL, 'references', 'icon-catalog.json'), 'utf8')).packs
    .flatMap((p) => core.readLibrary(join(SKILL, 'assets', 'libraries', p.file)).map((e) => ({ ...e, pack: p.id })))
    .filter((e) => /^data:image\/svg\+xml;base64,/.test(e.dataUri ?? ''))
    .filter((e) => iconBuild.paintsOnlyWhite(Buffer.from(e.dataUri.slice(e.dataUri.indexOf(',') + 1), 'base64').toString('utf8')));
  eq(shipped.map((e) => `${e.pack}[${e.index}] ${e.title}`).join(', '), '', 'shipped marks that paint only white');
});

// #31: a devicon mark with no paint of its own draws black. One flagged
// "paint": "tint" is filled with its brand colour through the root, keeping
// every namespace and its viewBox; artwork that already carries paint is
// refused, never guessed at.
test('a devicon mark flagged for tint is filled through its root, and paint it cannot override is refused (#31)', () => {
  const NS = 'xmlns="http://www.w3.org/2000/svg"';
  const plain = `<svg ${NS} viewBox="0 0 128 128"><path d="M0 0h10v10z"/></svg>`;
  const { svg, render } = iconBuild.tintUnpaintedMark(plain, '00b0ad');
  eq(render, 'tinted', 'render');
  eq(svg, `<svg ${NS} width="64" height="64" viewBox="0 0 128 128" fill="#00b0ad"><path d="M0 0h10v10z"/></svg>`, 'filled through the root, viewBox kept');
  const linked = iconBuild.tintUnpaintedMark(`<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24">`
    + '<defs><path id="a" d="M0 0h1v1z"/></defs><use xlink:href="#a"/></svg>', '00b0ad');
  assert(linked.svg.includes(' xmlns:xlink="http://www.w3.org/1999/xlink"') && linked.svg.includes('xlink:href="#a"'),
    `the xlink declaration survives the tint: ${linked.svg}`);
  const refused = {
    'an explicit black fill': `<svg ${NS} viewBox="0 0 24 24"><path fill="#000000" d="M0 0h1v1z"/></svg>`,
    currentColor: `<svg ${NS} viewBox="0 0 24 24"><path fill="currentColor" d="M0 0h1v1z"/></svg>`,
    'a stroke': `<svg ${NS} viewBox="0 0 24 24"><path stroke="#000" d="M0 0h1v1z"/></svg>`,
    'a style attribute': `<svg ${NS} viewBox="0 0 24 24"><path style="fill:#000" d="M0 0h1v1z"/></svg>`,
    'a gradient': `<svg ${NS} viewBox="0 0 24 24"><linearGradient id="g"/><path d="M0 0h1v1z"/></svg>`,
    'fill="none" on the root': `<svg ${NS} viewBox="0 0 24 24" fill="none"><path d="M0 0h1v1z"/></svg>`,
  };
  for (const [what, text] of Object.entries(refused)) {
    let error;
    try { iconBuild.tintUnpaintedMark(text, '00b0ad'); } catch (e) { error = e; }
    assert(error && /already carries paint/.test(error.message), `tinted artwork with ${what}: ${error?.message ?? 'no error'}`);
  }
  rejects(() => iconBuild.tintUnpaintedMark(plain, '#00b0ad'), /six-digit hex/);
  rejects(() => iconBuild.tintUnpaintedMark(plain, undefined), /six-digit hex/);
  eq(iconBuild.sizedSvg(`<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink" width="128" height="128"><path/></svg>`),
    `<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64" viewBox="0 0 128 128"><path/></svg>`,
    'a verbatim mark is only resized');
});

// The seven full-colour devicon marks as built before #31. The tint must not
// touch a byte of them.
const DEVICON_VERBATIM = {
  'databases/oracle': '7643635b2306795d283976c2ac3bcbe36a321e5567c144042eccf8ec1cf3333e',
  'databases/microsoftsqlserver': 'fbdd4a5cbd969f9d97b210d162d23a393776780f7ce3979c821d3a81bccede9c',
  'databases/memcached': '83073fc28501ea75994af428cc1faedfd359ce98321ccfaaa60bc88b0c88d2d8',
  'databases/yugabytedb': '0273097482e119d86fb981f0dbeae1f5f85b5404e019fef3c6b81b21ea496123',
  'ml-training/kubeflow': 'f5873bb2d4133f4f5157e13992eb7eac0f1d0be8a37a5cf0c2a9f97bdaef3471',
  'devops/sonarqube': '44ab2530f7a929e37be661b5ce074de01a9192383d54c0705dd7e1516cf3e641',
  'languages-runtimes/csharp': 'd73d492a523c1102b8e59660de27da613f65e5dc47652971fb376c2b09aaaaa4',
  'security-identity/teleport': 'a45e6ae1cfcaa8f7f065c6e4418d06b540c1cdfc7cf312c05c1f52c711d3bda2',
  'devops/argocd': '2e3b6661a6a1e94342f63414527f1d1e5be02081aee2369cc7c72b7a0d52c79e',
  'languages-runtimes/playwright': '1bc125e2248458631f7cc63da68ff708b3197d12e5d5f753d57f0ce205cecf15',
};

test('gRPC ships tinted in its manifest colour, the other devicon marks stay verbatim, and painted rows record their hex (#31)', () => {
  const cat = finder.loadCatalog();
  const grpc = cat.icons.find((i) => i.id === 'languages-runtimes/grpc');
  eq(`${grpc.render} ${grpc.hex}`, 'tinted 00b0ad', 'the gRPC catalog row');
  const entry = core.readLibrary(join(LIB_DIR, 'languages-runtimes.drawio'))[grpc.libraryIndex];
  const svg = Buffer.from(entry.dataUri.split(',')[1], 'base64').toString('utf8');
  assert(/^<svg [^>]*\sfill="#00b0ad"[^>]*>/.test(svg) && svg.includes('viewBox="0 0 128 128"'), `gRPC's payload root: ${svg.slice(0, 160)}`);
  const devicon = cat.icons.filter((i) => i.source.startsWith('devicon@') && i.id !== grpc.id);
  eq(devicon.map((i) => i.id).sort().join(' '), Object.keys(DEVICON_VERBATIM).sort().join(' '), 'the other devicon marks');
  for (const icon of devicon) {
    eq(`${icon.render} ${icon.hex ?? '-'}`, 'verbatim-colour -', `${icon.id} render`);
    eq(icon.sha256, DEVICON_VERBATIM[icon.id], `${icon.id} payload untouched by the tint`);
  }
  const painted = cat.icons.filter((i) => i.render === 'tinted' || i.render === 'tile-bright');
  const unrecorded = painted.filter((i) => !/^[0-9A-Fa-f]{6}$/.test(i.hex ?? ''));
  assert(painted.length > 3000 && unrecorded.length === 0, `painted rows without the colour they were painted: ${unrecorded.slice(0, 3).map((i) => i.id).join(', ')}`);
  const stray = cat.icons.filter((i) => i.hex && i.render !== 'tinted' && i.render !== 'tile-bright');
  eq(stray.length, 0, `rows carrying a hex nothing painted: ${stray.slice(0, 3).map((i) => i.id).join(', ')}`);
});

// #11: the ASF licenses its project graphic logos under the Apache License, so
// the official originals that draw correctly at icon size ship byte-for-byte.
// The Apache and CNCF marks that do not ship say why, and where to fetch them.
const ASF_SHIPPED = {
  'data-platforms/apacheiceberg': 'iceberg.svg',
  'data-platforms/apachepinot': 'pinot.svg',
  'streaming-orchestration/apachebeam': 'beam-2.svg',
  // APISIX joined the same source rather than getting its own: the ASF policy
  // and licence are identical for every project logo in that index (#20).
  'devops/apacheapisix': 'apisix.svg',
};

test('Apache Iceberg, Pinot, Beam and APISIX ship byte-for-byte from the pinned ASF originals, at their own aspect (#11, #20)', () => {
  const src = packs.loadManifest().sources['asf-logos'];
  eq(`${src.type} ${src.terms} ${src.licence}`, 'local-files licence Apache-2.0', 'the asf-logos source');
  assert(src.licenceUrl === 'https://www.apache.org/foundation/marks/' && /licensed to the public under the Apache License/.test(src.note),
    'the source records the ASF policy that licenses its graphic logos');
  const dir = join(LIB_DIR, src.dir);
  const files = new Map(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))]));
  eq([...files.keys()].join(' '), Object.values(ASF_SHIPPED).sort().join(' '), 'exactly the shipped originals are committed');
  eq(packs.localFilesDigest(files), src.sha256, 'the committed originals match their pin');
  const cat = finder.loadCatalog();
  for (const [id, file] of Object.entries(ASF_SHIPPED)) {
    const icon = cat.icons.find((i) => i.id === id);
    eq(`${icon?.bytes} ${icon?.source} ${icon?.licence} ${icon?.render}`, 'committed asf-logos Apache-2.0 verbatim', `${id} catalog row`);
    eq(icon.sha256, createHash('sha256').update(files.get(file)).digest('hex'), `${id} embeds the original byte-for-byte`);
    eq(icon.upstreamId, `https://www.apache.org/logos/originals/${file}`, `${id} names where its bytes came from`);
    const entry = core.readLibrary(join(LIB_DIR, `${icon.pack}.drawio`))[icon.libraryIndex];
    const fitted = finder.recommendedSize(icon);
    eq(`${entry.w}x${entry.h} ${entry.aspect}`, `${fitted.width}x${fitted.height} fixed`, `${id} library cell keeps the artwork's aspect`);
  }
  const iceberg = finder.recommendedSize(cat.icons.find((i) => i.id === 'data-platforms/apacheiceberg'));
  eq(`${iceberg.width}x${iceberg.height}`, '95x26', 'the Iceberg lockup is drawn wide and legible, not squashed into a square nor left a hairline');
});

// #20: a logo the project itself authored and ships in its own repository,
// under that repository's OSI licence, ships byte-for-byte when no separate
// logo or trademark policy governs it. [source, file, licence, where it came from]
const PROJECT_LOGOS = {
  'ml-training/jax': ['jax-logo', 'jax_logo.svg', 'Apache-2.0',
    'https://raw.githubusercontent.com/jax-ml/jax/adb0562417371429beddf7d575a0753dc957de19/images/jax_logo.svg'],
  'ml-training/flax': ['flax-logo', 'flax_logo.svg', 'Apache-2.0',
    'https://raw.githubusercontent.com/google/flax/01854da11286b4109c59d7fd9205f3822fe807d6/images/flax_logo.svg'],
  'ml-training/lightgbm': ['lightgbm-logo', 'LightGBM_logo_black_text.svg', 'MIT',
    'https://raw.githubusercontent.com/lightgbm-org/LightGBM/6d386edf77a363750669ba622b133ca4e794e353/docs/logo/LightGBM_logo_black_text.svg'],
  'ml-training/catboost': ['catboost-logo', 'catboost.png', 'Apache-2.0',
    'https://raw.githubusercontent.com/catboost/catboost/bc912d111cd9afc7efb89857e119634049b54e76/logo/catboost.png'],
  'ml-training/metaflow': ['metaflow-logo', 'metaflow.svg', 'Apache-2.0',
    'https://raw.githubusercontent.com/Netflix/metaflow/72591a0a9e17e8070523cfcdfbdf38e11ee1dba1/docs/metaflow.svg'],
  'observability/signoz': ['signoz-logo', 'signoz-brand-logo.svg', 'MIT',
    'https://raw.githubusercontent.com/SigNoz/signoz/c8e9e362f7ec90578a828d0c39c8db6408abc035/frontend/src/assets/Logos/signoz-brand-logo.svg'],
};

test('JAX, Flax, LightGBM, CatBoost, Metaflow and SigNoz ship their own logos under their own repositories\' licences (#20)', () => {
  const manifest = packs.loadManifest();
  const cat = finder.loadCatalog();
  for (const [id, [key, file, licence, upstream]] of Object.entries(PROJECT_LOGOS)) {
    const src = manifest.sources[key];
    eq(`${src?.type} ${src?.terms} ${src?.licence}`, `local-files licence ${licence}`, `${key} source`);
    const commit = upstream.split('/')[5];
    assert(/^[0-9a-f]{40}$/.test(commit) && src.licenceUrl.endsWith(`/blob/${commit}/LICENSE`),
      `${key} links the LICENSE at the commit its file came from: ${src.licenceUrl}`);
    assert(/no separate logo or trademark policy governs it \(#20\)/.test(src.note) && src.note.includes(upstream.split(`${commit}/`)[1]),
      `${key} records the file it took and the finding`);
    const dir = join(LIB_DIR, src.dir);
    const files = new Map(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))]));
    eq([...files.keys()].join(' '), file, `${key} commits exactly its original`);
    eq(packs.localFilesDigest(files), src.sha256, `${key} matches its pin`);
    const icon = cat.icons.find((i) => i.id === id);
    eq(`${icon?.bytes} ${icon?.source} ${icon?.licence} ${icon?.render}`, `committed ${key} ${licence} verbatim`, `${id} catalog row`);
    eq(icon.sha256, createHash('sha256').update(files.get(file)).digest('hex'), `${id} embeds the original byte-for-byte`);
    eq(icon.upstreamId, upstream, `${id} names where its bytes came from`);
    const entry = core.readLibrary(join(LIB_DIR, `${icon.pack}.drawio`))[icon.libraryIndex];
    const fitted = finder.recommendedSize(icon);
    eq(`${entry.w}x${entry.h} ${entry.aspect} ${entry.mime}`, `${fitted.width}x${fitted.height} fixed ${file.endsWith('.png') ? 'image/png' : 'image/svg+xml'}`,
      `${id} library cell keeps the artwork's aspect and format`);
  }
});

test('the #20 projects whose artwork no licence covers stay on-demand, each with its finding and a fetch source (#20)', () => {
  const cat = finder.loadCatalog();
  const pinned = /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[0-9a-f]{40}\//;
  for (const [id, licence, why] of [
    ['ml-training/flyte', /Linux Foundation/, /link to its project/],
    ['ml-training/feast', /Linux Foundation/, /link to its project/],
    ['ml-training/kserve', /Linux Foundation/, /link to its project/],
    ['security-identity/spiffe', /Linux Foundation/, /link to its project/],
    ['security-identity/sigstore', /Linux Foundation/, /all rights reserved/],
    ['security-identity/cosign', /Linux Foundation/, /all rights reserved/],
    ['devops/kustomize', /no published logo/, /favicon/],
    ['ml-training/seldon', /Business Source License/, /not an open-source licence/],
    ['devops/dagger', /Dagger trademark guidelines/, /written permission/],
  ]) {
    const icon = cat.icons.find((i) => i.id === id);
    eq(icon?.bytes, 'on-demand', id);
    assert(licence.test(icon.licence) && why.test(icon.reason) && /^https:\/\//.test(icon.licenceUrl ?? ''),
      `${id} records its finding: ${icon.licence} / ${icon.reason}`);
    // Dagger publishes no artwork file to point at, only a brand page.
    if (id === 'devops/dagger') {
      assert(icon.brandUrl === 'https://dagger.io/brand/' && icon.artwork === 'none pinned' && !icon.fetch,
        `${id} points at the brand page and offers nothing to fetch`);
    } else assert(pinned.test(icon.upstreamUrl ?? '') && icon.fetch.includes(icon.upstreamUrl), `${id} fetches pinned artwork: ${icon.upstreamUrl}`);
  }
  for (const [q, id] of [['jax', 'ml-training/jax'], ['flax', 'ml-training/flax'], ['lightgbm', 'ml-training/lightgbm'],
    ['catboost', 'ml-training/catboost'], ['metaflow', 'ml-training/metaflow'], ['signoz', 'observability/signoz']]) {
    const r = finder.resolve(q);
    assert(r.confident, `"${q}" is not confident: ${r.reason}`);
    eq(r.icon.id, id, `"${q}"`);
  }
});

// #20, third batch: the remaining 123 products a modern data, ML and platform
// stack uses. [source, file, licence] for each mark whose licence let it ship.
const STACK_LOGOS = {
  'ai-frameworks/dspy': ['dspy-logo', 'dspy-logo.svg', 'MIT'],
  'ai-frameworks/guardrails': ['guardrails-logo', 'guardrails-logo.svg', 'Apache-2.0'],
  'ai-frameworks/llamacpp': ['llamacpp-logo', 'icon-light.svg', 'CC-BY-NC-4.0 with ggml-org brand-usage grant'],
  'ai-frameworks/localai': ['localai-logo', 'logo-mark.png', 'MIT'],
  'ai-frameworks/mem0': ['mem0-logo', 'mem0-logo.svg', 'Apache-2.0'],
  'ai-frameworks/pydanticai': ['pydanticai-logo', 'pydantic-ai-light.svg', 'MIT'],
  'ai-frameworks/trl': ['trl-logo', 'trl-logo.png', 'Apache-2.0'],
  'ai-frameworks/axolotl': ['axolotl-logo', 'axolotl-symbol.svg', 'Apache-2.0'],
  'ai-frameworks/whylogs': ['whylogs-logo', 'whylogs-logo.png', 'Apache-2.0'],
  'data-platforms/lightdash': ['lightdash-logo', 'lightdash-logo-icon.svg', 'MIT'],
  'data-platforms/evidence': ['evidence-logo', 'evidence-logo.svg', 'MIT'],
  'data-platforms/datahub': ['datahub-logo', 'datahub-logo.svg', 'Apache-2.0'],
  'data-platforms/openmetadata': ['openmetadata-logo', 'openmetadata-monogram.svg', 'Apache-2.0'],
  'saas-collab/flagsmith': ['flagsmith-logo', 'flagsmith-logo.svg', 'BSD-3-Clause'],
  'ml-training/apachehamilton': ['hamilton-logo', 'hamilton-logo.png', 'Apache-2.0'],
  'ml-training/marimo': ['marimo-logo', 'marimo-logotype.svg', 'Apache-2.0'],
  'ml-training/statsmodels': ['statsmodels-logo', 'statsmodels-logo.svg', 'BSD-3-Clause'],
  'languages-runtimes/move': ['move-logo', 'move-logo.svg', 'Apache-2.0'],
  'languages-runtimes/hatch': ['hatch-logo', 'hatch-logo.svg', 'MIT'],
  'languages-runtimes/tox': ['tox-logo', 'tox-logo.svg', 'MIT'],
  'streaming-orchestration/hatchet': ['hatchet-logo', 'hatchet-logo.svg', 'MIT'],
  'streaming-orchestration/trigger': ['trigger-logo', 'trigger-logo.svg', 'Apache-2.0'],
  'streaming-orchestration/restate': ['restate-logo', 'restate-logo.svg', 'MIT'],
  'streaming-orchestration/meltano': ['meltano-logo', 'meltano-logo.svg', 'MIT'],
  'streaming-orchestration/sqlmesh': ['sqlmesh-logo', 'sqlmesh-logo.svg', 'Apache-2.0'],
  'security-identity/sysdig': ['sysdig-logo', 'sysdig-logo.png', 'Apache-2.0'],
  'security-identity/checkov': ['checkov-logo', 'checkov-logo.svg', 'Apache-2.0'],
  'security-identity/tfsec': ['tfsec-logo', 'tfsec.png', 'MIT'],
  'security-identity/infisical': ['infisical-logo', 'infisical-logo.svg', 'MIT'],
  'security-identity/zitadel': ['zitadel-logo', 'zitadel-logo-solo.svg', 'MIT'],
  'databases/lancedb': ['lancedb-logo', 'lancedb-logo.png', 'Apache-2.0'],
  'databases/marqo': ['marqo-logo', 'marqo-logo.svg', 'Apache-2.0'],
  'databases/orientdb': ['orientdb-logo', 'orientdb-logo.svg', 'Apache-2.0'],
  'devops/okteto': ['okteto-logo', 'okteto.svg', 'Apache-2.0'],
  'devops/tilt': ['tilt-logo', 'tilt-logo.svg', 'Apache-2.0'],
  'devops/colima': ['colima-logo', 'colima.png', 'MIT'],
  'devops/dokku': ['dokku-logo', 'dokku-logo.svg', 'MIT'],
};

test('the modern-stack marks that ship are pinned to a commit and committed byte-for-byte (#20)', () => {
  const manifest = packs.loadManifest();
  const cat = finder.loadCatalog();
  for (const [id, [key, file, licence]] of Object.entries(STACK_LOGOS)) {
    const src = manifest.sources[key];
    eq(`${src?.type} ${src?.terms} ${src?.licence}`, `local-files licence ${licence}`, `${key} source`);
    assert(/^https:\/\//.test(src.licenceUrl ?? ''), `${key} links its licence`);
    assert(/\(#20\)/.test(src.note) && src.note.includes('committed'), `${key} records its finding`);
    const dir = join(LIB_DIR, src.dir);
    const files = new Map(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))]));
    eq([...files.keys()].join(' '), file, `${key} commits exactly its original`);
    eq(packs.localFilesDigest(files), src.sha256, `${key} matches its pin`);
    const icon = cat.icons.find((i) => i.id === id);
    eq(`${icon?.bytes} ${icon?.source} ${icon?.render}`, `committed ${key} verbatim`, `${id} catalog row`);
    eq(icon.sha256, createHash('sha256').update(files.get(file)).digest('hex'), `${id} embeds the original byte-for-byte`);
    // Every mark names a pinned upstream: a 40-char commit, or the ASF's own index.
    assert(/^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[0-9a-f]{40}\//.test(icon.upstreamId)
      || icon.upstreamId.startsWith('https://www.apache.org/logos/originals/'), `${id} pins its upstream: ${icon.upstreamId}`);
    const entry = core.readLibrary(join(LIB_DIR, `${icon.pack}.drawio`))[icon.libraryIndex];
    // The cell is the footprint fit, floored so a wide lockup stays legible
    // (#76), and keeps the artwork's own aspect - both sides checked against the
    // committed original's own size, the one build-packs fits: Restate's 34.46
    // by 30.52, not the 34 by 31 the catalog rounds it to. recommendedSize hands
    // back that same cell (#80). The rule itself is tested on its own; here it
    // is the builder having applied it that is under test.
    const original = files.get(file);
    const png = file.endsWith('.png') ? iconBuild.pngSize(original) : null;
    const [width, height] = png ? [png.width, png.height] : iconBuild.viewBoxOf(original.toString('utf8')).slice(2);
    const fit = core.fitCell(width, height);
    eq(`${entry.w}x${entry.h} ${entry.aspect} ${entry.mime}`,
      `${fit.width}x${fit.height} fixed ${file.endsWith('.png') ? 'image/png' : 'image/svg+xml'}`,
      `${id} library cell is its artwork fitted to the footprint, in its own format`);
    const fitted = finder.recommendedSize(icon);
    eq(`${fitted.width}x${fitted.height}`, `${entry.w}x${entry.h}`, `${id} recommendedSize is its library cell`);
  }
  // llama.cpp is the one mark a policy rather than a bare licence lets in: the
  // brand repository grants redistribution notwithstanding CC BY-NC's terms.
  const brand = manifest.sources['llamacpp-logo'];
  assert(brand.licenceUrl.endsWith('/BRAND-USAGE.md') && /notwithstanding the NonCommercial term/.test(brand.note),
    'llama.cpp records the grant that permits it, not just the licence');
});

test('the modern-stack findings each name what blocked the mark (#20)', () => {
  const cat = finder.loadCatalog();
  for (const [id, licence, why] of [
    ['streaming-orchestration/vector', /MPL-2\.0/, /copyleft/],
    ['streaming-orchestration/windmill', /AGPL-3\.0/, /AGPLv3/],
    ['streaming-orchestration/inngest', /SSPL-1\.0/, /non-OSI/],
    ['saas-collab/unleash', /AGPL-3\.0/, /copyleft/],
    ['data-platforms/rudderstack', /Elastic License 2\.0/, /non-OSI/],
    ['security-identity/boundary', /HashiCorp trademark policy/, /hyperlink/],
    ['observability/cortex', /Linux Foundation/, /LICENSE\.md/],
    ['observability/telegraf', /InfluxData trademark guidelines/, /written logo licence/],
    ['observability/logzio', /express written consent/, /a published policy decides before a repository licence/],
    ['ml-training/triton', /NVIDIA/, /expressly authorized in writing/],
    ['ai-frameworks/unsloth', /does not cover the artwork directory/, /appears in neither list/],
    ['ai-frameworks/instructor', /no published logo/, /no logo image of any kind/],
    // The trap the render pass caught: the permissively licensed file that
    // looked like OpenObserve's mark is still the ZincSearch logo.
    ['streaming-orchestration/openobserve', /AGPL-3\.0/, /ZincSearch/],
  ]) {
    const icon = cat.icons.find((i) => i.id === id);
    eq(icon?.bytes, 'on-demand', id);
    assert(licence.test(icon.licence) && why.test(icon.reason) && /^https:\/\//.test(icon.licenceUrl ?? ''),
      `${id} records its finding: ${icon.licence} / ${icon.reason}`);
    assert(icon.brandUrl || icon.upstreamUrl, `${id} says where to get the artwork`);
  }
});

test('two of the #20 products needed no new source at all (#20)', () => {
  const cat = finder.loadCatalog();
  // AWS renamed QuickSight: the architecture package already shipped the mark
  // under a name nobody searches for.
  for (const q of ['quicksight', 'amazon quicksight', 'quick suite']) {
    const r = finder.resolve(q);
    assert(r.confident && r.icon.id === 'aws/amazon-quick', `"${q}" -> ${r.confident ? r.icon.id : r.reason}`);
  }
  // Aqua Security shipped all along, stranded in the rank-90 catch-all.
  const aqua = cat.icons.find((i) => i.id === 'security-identity/aqua');
  eq(`${aqua?.title} ${aqua?.bytes}`, 'Aqua Security committed', 'Aqua Security is promoted out of the catch-all');
  assert(!cat.icons.some((i) => i.id === 'brands/aqua'), 'the catch-all copy is gone, so the title cannot tie with itself');
  for (const q of ['aqua', 'aqua security', 'aquasec']) {
    const r = finder.resolve(q);
    assert(r.confident && r.icon.id === 'security-identity/aqua', `"${q}" -> ${r.confident ? r.icon.id : r.reason}`);
  }
});

test('every product #20 lists has a recorded outcome, and none resolves to nothing (#20)', () => {
  const cat = finder.loadCatalog();
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const known = new Map();
  for (const i of cat.icons) {
    for (const k of [i.id.split('/').pop(), i.title, ...(i.aliases ?? [])]) {
      if (k && !known.has(norm(k))) known.set(norm(k), i);
    }
  }
  // The issue's ten clusters, verbatim. "bun tooling" is the one phrase that
  // names no product of its own: bun itself already shipped.
  const LISTED = `together fireworks baseten runpod lambdalabs litellm dspy arize whylabs galileo instructor
    guardrails llamacpp localai openwebui agno phidata letta mem0 smolagents pydanticai trl unsloth axolotl
    hex sigma preset lightdash evidence hightouch census rudderstack segment amplitude datahub openmetadata
    amundsen atlan collibra alation greatexpectations soda montecarlo datafold dune quicksight mode thoughtspot
    wiz orca aquasecurity sysdig semgrep checkov tfsec gitleaks vanta drata stepsecurity sigstore cosign spiffe
    teleport boundary infisical doppler zitadel supertokens stytch flyte metaflow hamilton triton torchserve
    kserve seldon feast tecton marimo fastai jax flax catboost lightgbm statsmodels dagger earthly garden okteto
    tilt kustomize argocd werf colima orbstack lima flatcar dokku tyk apisix krakend hatchet inngest trigger
    restate windmill benthos vector cribl openobserve meltano singer sqlmesh dlt slab craft height productboard
    aha launchdarkly statsig unleash flagsmith chronosphere lightstep coralogix logzio signoz telegraf cortex
    mimir lancedb marqo libsql rethinkdb ravendb orientdb janusgraph move hatch tox bun`.split(/\s+/);
  const missing = LISTED.filter((n) => !known.has(norm(n)));
  eq(missing.join(' '), '', 'every product the issue names is answered');
  // Of the products the issue names, these ship their artwork and the rest are
  // catalogued with the licence or policy that blocked it. Change the numbers
  // deliberately, when a finding changes — never to make a build pass.
  const shipped = LISTED.filter((n) => known.get(norm(n)).bytes === 'committed');
  // 142 products: the issue lists 143 distinct names, but "bun tooling" is a
  // phrase rather than a product and bun itself already shipped.
  eq(`${shipped.length} of ${LISTED.length}`, '49 of 142', 'the split between shipped and catalogued');
});

test('the Apache and CNCF marks that stay on-demand record the licence finding, the reason and a fetch source (#11)', () => {
  const cat = finder.loadCatalog();
  const row = (id) => cat.icons.find((i) => i.id === id);
  for (const id of ['data-platforms/apachehudi', 'streaming-orchestration/apachesamza',
    'streaming-orchestration/apacheactivemq', 'streaming-orchestration/apachezookeeper']) {
    const icon = row(id);
    eq(`${icon.bytes} ${icon.licence}`, 'on-demand Apache-2.0', id);
    assert(icon.licenceUrl === 'https://www.apache.org/foundation/marks/' && /^the ASF licenses its graphic logos under Apache-2\.0, but /.test(icon.reason),
      `${id} says why its licensed original does not ship: ${icon.reason}`);
    assert(icon.upstreamUrl?.startsWith('https://www.apache.org/logos/res/') && icon.fetch.includes(icon.upstreamUrl),
      `${id} fetches the ASF's own render: ${icon.fetch}`);
  }
  for (const id of ['devops/crossplane', 'devops/fluxcd', 'security-identity/openpolicyagent']) {
    const icon = row(id);
    eq(icon.bytes, 'on-demand', id);
    assert(/Linux Foundation/.test(icon.licence) && /link/.test(icon.reason) && icon.licenceUrl === 'https://github.com/cncf/artwork/blob/main/LICENSE.md',
      `${id} records the Linux Foundation finding: ${icon.licence} / ${icon.reason}`);
    assert(/^https:\/\/raw\.githubusercontent\.com\/cncf\/artwork\/[0-9a-f]{40}\//.test(icon.upstreamUrl ?? ''), `${id} points at pinned CNCF artwork: ${icon.upstreamUrl}`);
  }
});

const verified = await settle(packs.verify());
test('committed libraries still match the manifest they were built from', () => {
  if (verified.error) throw verified.error;
  const checks = verified.value;
  const bad = checks.filter((c) => !c.pass);
  assert(bad.length === 0, `failing checks: ${bad.map((c) => `${c.name} [${c.detail}]`).join(', ')}`);
  assert(checks.length >= 50, `expected at least 50 checks, got ${checks.length}`);
  const wellFormed = checks.filter((c) => c.name.endsWith('every SVG payload is well-formed'));
  eq(wellFormed.length, finder.loadCatalog().packs.length, '--verify parses the payloads of every pack (#33)');
});

// ------------------------------------------------------------- upstream watch

// The checks reach the network, so the suite drives them with fake fetchers.
// test() is synchronous: settle the promises first, assert afterwards.
const upstream = await import(`file://${join(SCRIPTS, 'lib', 'upstream.mjs').replace(/\\/g, '/')}`);

const fakeCatalog = { icons: [
  { id: 'brands/gonebrand', bytes: 'committed', source: 'simple-icons@1.0.0', upstreamId: 'gonebrand' },
  { id: 'brands/oldname', bytes: 'committed', source: 'simple-icons@1.0.0', upstreamId: 'oldname' },
  { id: 'languages-runtimes/rome', bytes: 'committed', source: 'simple-icons@1.0.0', upstreamId: 'rome' },
  { id: 'devops/docker', bytes: 'committed', source: 'simple-icons@1.0.0', upstreamId: 'docker' },
  { id: 'file-types/dockerfile', bytes: 'committed', source: 'simple-icons@1.0.0', upstreamId: 'icons/docker.svg' },
  { id: 'ai-frameworks/openai', bytes: 'on-demand', source: 'simple-icons@0.9.0', upstreamId: 'openai' },
  { id: 'vendor/queue', bytes: 'committed', source: 'vendor-zip', upstreamId: 'queue.svg' },
] };
const fakeManifest = { sources: {
  'simple-icons': { type: 'npm', package: 'simple-icons', version: '1.0.0',
    dataUrl: 'https://cdn.example/npm/simple-icons@1.0.0/data/simple-icons.json' },
  'simple-icons-withdrawn': { type: 'npm', package: 'simple-icons', version: '0.9.0' },
  'vendor-zip': { type: 'zip', url: 'https://vendor.example/icons.zip', sha256: 'a'.repeat(64) },
  'unused-zip': { type: 'zip', url: 'https://vendor.example/other.zip', sha256: 'b'.repeat(64) },
  palette: { type: 'local' },
} };
// 2.0.0 withdraws "gonebrand", moves "Old Name" to a new slug, and renames Rome
// to Biome while keeping the old title under aliases.old.
const pinnedRelease = [{ title: 'Gone Brand', slug: 'gonebrand' }, { title: 'Old Name', slug: 'oldname' },
  { title: 'Rome', slug: 'rome' }, { title: 'Docker', slug: 'docker' }];
const latestRelease = [{ title: 'Old Name', slug: 'newname' },
  { title: 'Biome', slug: 'biome', aliases: { old: ['Rome'] } }, { title: 'Docker', slug: 'docker' }];
const fetched = [];
const hashed = [];
const fakeGet = async (url) => {
  fetched.push(url);
  if (url === `${upstream.REGISTRY}/simple-icons/latest`) return { version: '2.0.0' };
  if (url.includes('@1.0.0/')) return pinnedRelease;
  if (url.includes('@2.0.0/')) return latestRelease;
  throw new Error(`unexpected fetch ${url}`);
};
const fakeHash = async (url) => { hashed.push(url); return 'c'.repeat(64); };

const removals = await settle(upstream.checkSimpleIcons({ catalog: fakeCatalog, manifest: fakeManifest, get: fakeGet }));
const drift = await settle(upstream.checkDrift({ catalog: fakeCatalog, manifest: fakeManifest, get: fakeGet, hash: fakeHash }));
const offline = await settle(upstream.checkSimpleIcons({ catalog: fakeCatalog, manifest: fakeManifest,
  get: async () => { throw new Error('network down'); } }));

test('the upstream check tells a removal from a rename, and ignores marks that ship no bytes (#10)', () => {
  assert(!removals.error, `check threw: ${removals.error?.message}`);
  const r = removals.value;
  eq(`${r.pinned}->${r.latest}`, '1.0.0->2.0.0', 'versions compared');
  eq(r.shipped, 4, 'distinct shipped slugs, the file-type glyph folded into docker');
  eq(r.removed.map((m) => m.slug).join(), 'gonebrand', 'removed');
  eq(r.removed[0].title, 'Gone Brand', 'title taken from the pinned release');
  eq(r.renamed.map((m) => `${m.slug}->${m.to}`).sort().join(), 'oldname->newname,rome->biome', 'renamed');
  assert(fetched.includes('https://cdn.example/npm/simple-icons@2.0.0/data/simple-icons.json'), 'latest data fetched at the new version');
  assert(!r.removed.concat(r.renamed).some((m) => m.slug === 'openai'), 'an on-demand mark is not "shipped"');
});

test('every shipped Simple Icons mark in the real catalog is watched', () => {
  const version = packs.loadManifest().sources['simple-icons'].version;
  const cat = finder.loadCatalog();
  const shipped = upstream.shippedSimpleIcons(cat, version);
  const committed = cat.icons.filter((i) => i.bytes === 'committed' && i.source === `simple-icons@${version}`);
  eq([...shipped.values()].reduce((n, s) => n + s.ids.length, 0), committed.length, 'every committed mark counted once');
  assert(shipped.size > 3000, `only ${shipped.size} slugs watched`);
  assert(shipped.has('markdown') && !shipped.has('icons/markdown.svg'), 'file-type glyph paths fold into their slug');
});

test('a removal report names the mark and the fix, and a failed check is an error, not a finding', () => {
  const report = upstream.removalReport(removals.value);
  for (const needle of ['`gonebrand`', 'Gone Brand', '`brands/gonebrand`', 'onDemand', 'oldname', 'Nothing in the repository was changed']) {
    assert(report.includes(needle), `report is missing ${needle}`);
  }
  assert(offline.error && /network down/.test(offline.error.message), 'a network failure must reject, never report clean');
});

test('the drift check flags moved pins and skips sources nothing ships from (#9)', () => {
  assert(!drift.error, `check threw: ${drift.error?.message}`);
  const row = (key) => drift.value.find((r) => r.key === key);
  assert(row('simple-icons').drifted, 'a newer npm release is drift');
  assert(row('vendor-zip').drifted, 'a changed archive hash is drift');
  assert(!row('simple-icons-withdrawn').drifted && row('simple-icons-withdrawn').note, 'a pin kept for withdrawn marks is skipped');
  assert(!row('unused-zip').drifted && row('unused-zip').note, 'an archive nothing ships from is skipped');
  assert(!row('palette').drifted, 'a local source has no upstream');
  eq(hashed.join(), 'https://vendor.example/icons.zip', 'only the watched archive is downloaded');
  const report = upstream.driftReport(drift.value);
  assert(report.includes('`vendor-zip`') && !report.includes('unused-zip'), 'report lists only what drifted');
});

// Seven committed project logos, each wrong in one way, and one that is fine.
const pinUrl = (repo, sha, path) => `https://raw.githubusercontent.com/${repo}/${sha}/${path}`;
const blobUrl = (repo, sha, path) => `https://github.com/${repo}/blob/${sha}/${path}`;
const SHA = '1'.repeat(40);
const logoSources = {
  fine: ['o/fine', {}], redrawn: ['o/redrawn', {}], vanished: ['o/vanished', {}], relicensed: ['o/relicensed', {}],
  archived: ['o/archived', {}], known: ['o/known', { archived: true, dormant: false, checked: '2026-01-01' }],
  sleepy: ['o/sleepy', {}], renamed: ['o/renamed', {}],
};
const logoManifest = { sources: {
  asf: { type: 'local-files', dir: 'asf', licenceUrl: 'https://foundation.example/marks/' },
  unused: { type: 'local-files', dir: 'unused', licenceUrl: blobUrl('o/unused', SHA, 'LICENSE') },
  ...Object.fromEntries(Object.entries(logoSources).map(([key, [repo, recorded]]) => [key, {
    type: 'local-files', dir: key, licenceUrl: blobUrl(repo, SHA, 'LICENSE'), upstreamRepo: recorded,
  }])),
}, packs: [{ id: 'p', icons: [
  { slug: 'asf', source: 'asf', file: 'asf.svg', upstreamUrl: 'https://foundation.example/logos/asf.svg' },
  ...Object.entries(logoSources).map(([key, [repo]]) => ({ slug: key, source: key, file: `${key}.svg`,
    upstreamUrl: pinUrl(repo, SHA, `img/${key}.svg`) })),
] }] };
const logoCatalog = { icons: Object.keys(logoManifest.sources).filter((k) => k !== 'unused')
  .map((key) => ({ id: `p/${key}`, bytes: 'committed', source: key })) };
const NOW = Date.parse('2026-09-16T00:00:00Z');
const probed = [];
const logoProbe = async (url) => {
  probed.push(url);
  if (url === 'https://foundation.example/marks/') return { status: 200, sha256: 'policy' };
  if (url === 'https://foundation.example/logos/asf.svg') return { status: 200, sha256: 'asf-bytes' };
  if (url.includes('/o/vanished/HEAD/img/')) return { status: 404 };
  if (url.includes('/o/redrawn/HEAD/img/')) return { status: 200, sha256: 'redrawn' };
  if (url.includes('/o/relicensed/HEAD/LICENSE')) return { status: 200, sha256: 'BUSL' };
  return { status: 200, sha256: url.replace(/\/(HEAD|1{40})\//, '/@/') };
};
const logoGet = async (url) => {
  const repo = url.replace(`${upstream.GITHUB_API}/repos/`, '');
  const days = { 'o/sleepy': 400, 'o/archived': 10, 'o/known': 900 }[repo] ?? 1;
  return { full_name: repo === 'o/renamed' ? 'neworg/renamed' : repo, archived: repo === 'o/archived' || repo === 'o/known',
    pushed_at: new Date(NOW - days * 86_400_000).toISOString() };
};
const logoDrift = await settle(upstream.checkDrift({ catalog: logoCatalog, manifest: logoManifest, get: logoGet,
  probe: logoProbe, committed: (src, file) => (file === 'asf.svg' ? 'asf-bytes' : 'unexpected'), now: NOW }));
const logoOffline = await settle(upstream.checkDrift({ catalog: logoCatalog, manifest: logoManifest, get: logoGet,
  probe: async () => { throw new Error('503 Service Unavailable'); }, committed: () => 'x', now: NOW }));

test('the drift check compares each committed project logo, its licence and its repository with the pin (#74, #82)', () => {
  assert(!logoDrift.error, `check threw: ${logoDrift.error?.message}`);
  const row = (key) => logoDrift.value.find((r) => r.key === key);
  const found = (key) => row(key).checks.filter((c) => c.state !== 'ok').map((c) => `${c.what} ${c.state}`).join();
  eq(found('fine'), '', 'unchanged artwork, licence and live repository');
  assert(!row('fine').drifted, 'a clean source is not drift');
  eq(row('fine').checks.map((c) => c.what).join(), 'artwork,licence,repo', 'all three checked');
  eq(found('redrawn'), 'artwork changed', 'a redrawn logo');
  eq(found('vanished'), 'artwork gone', 'a logo no longer at its path');
  eq(found('relicensed'), 'licence changed', 'a relicensed repository');
  eq(found('archived'), 'repo archived', 'a repository archived since it was recorded');
  eq(found('known'), '', 'an archived, long-dormant repository already recorded as archived stays quiet');
  eq(found('sleepy'), 'repo dormant', `no push in ${upstream.DORMANT_DAYS} days`);
  eq(found('renamed'), 'repo moved', 'a repository that answers under another name');
  eq(found('asf'), '', 'an unpinned URL is compared with the committed bytes, a policy page only for existing');
  eq(row('unused').note, 'ships no bytes', 'a source nothing ships from is skipped');
  assert(probed.includes('https://raw.githubusercontent.com/o/redrawn/HEAD/img/redrawn.svg'), 'artwork read at HEAD');
  assert(probed.includes(`https://raw.githubusercontent.com/o/redrawn/${SHA}/img/redrawn.svg`), 'and at the pinned commit, not our own bytes, which may be downscaled');
  assert(!probed.some((u) => u.includes('/o/unused/')), 'nothing fetched for an unshipped source');
  assert(logoOffline.error && /503/.test(logoOffline.error.message), 'an upstream that cannot be read fails the check, never reports clean');

  const report = upstream.driftReport(logoDrift.value);
  for (const needle of ['`redrawn` | artwork changed', '`vanished` | artwork gone', '`relicensed` | licence changed',
    '`archived` | repo archived', '`sleepy` | repo dormant', 'now `neworg/renamed`', 'onDemand', 'upstreamRepo']) {
    assert(report.includes(needle), `report is missing ${needle}`);
  }
  assert(!report.includes('`fine`') && !report.includes('`known`'), 'report lists only what drifted');
  assert(!report.includes('| pinned | upstream now |'), 'no archive table when no archive drifted');
});

test('every committed project logo on GitHub records its repository state, so the drift check can tell news (#82)', () => {
  const manifest = packs.loadManifest();
  const committed = new Set(finder.loadCatalog().icons.filter((i) => i.bytes === 'committed').map((i) => i.source));
  const unrecorded = [];
  let watched = 0;
  for (const [key, src] of Object.entries(manifest.sources)) {
    if (src.type !== 'local-files' || !committed.has(key)) continue;
    const icons = upstream.localFileIcons(manifest, key);
    if (!upstream.sourceRepo(src, icons)) continue;
    watched++;
    const r = src.upstreamRepo;
    if (!r || typeof r.archived !== 'boolean' || typeof r.dormant !== 'boolean' || !/^\d{4}-\d{2}-\d{2}$/.test(r.checked ?? '')) unrecorded.push(key);
    else if ((r.archived || r.dormant) && !r.note) unrecorded.push(`${key} (archived or dormant with no note saying why it still ships)`);
  }
  assert(watched >= 40, `only ${watched} GitHub-backed logo sources found`);
  eq(unrecorded.join(', '), '', 'sources missing upstreamRepo { archived, dormant, checked }');
});

test('the upstream workflow can open issues and nothing else', () => {
  const yml = readFileSync(join(ROOT, '.github', 'workflows', 'upstream-watch.yml'), 'utf8');
  assert(/permissions:\s*\n\s*contents: read\s*\n\s*issues: write/.test(yml), 'expected contents: read, issues: write');
  assert(!/contents:\s*write|pull-requests:\s*write|git push/.test(yml), 'the watch must never write to the repository');
  assert(yml.includes("'17 6 * * 1'") && yml.includes("'41 6 1 1,4,7,10 *'"), 'weekly and quarterly schedules');
  assert((yml.match(/"\$code" -ge 2/g) ?? []).length === 2, 'a failed check must not open an issue');
});

test('the AWS pack is built from Amazon\'s pinned icon package and keeps every palette id (#8)', () => {
  const manifest = packs.loadManifest();
  const pack = manifest.packs.find((p) => p.id === 'aws');
  const ids = new Set(finder.loadCatalog().icons.filter((i) => i.pack === 'aws').map((i) => i.id));
  // legacyTitles holds one caption per id the original 243-entry palette shipped;
  // a spec may name any of them.
  const palette = Object.keys(pack.legacyTitles);
  eq(palette.length, 243, 'palette ids recorded');
  const missing = palette.filter((slug) => !ids.has(`aws/${slug}`));
  assert(!missing.length, `ids a spec may name are gone: ${missing.join(', ')}`);
  assert(ids.size >= 300, `only ${ids.size} AWS icons`);
  const archive = pack.sources.map((s) => manifest.sources[s.source]).find((src) => src.type === 'zip');
  assert(archive && /^[0-9a-f]{64}$/.test(archive.sha256), 'built from an archive pinned by sha256');
  eq(core.readLibrary(join(LIB_DIR, 'aws.drawio')).length, ids.size, 'library and catalog agree');
});

test('AgentCore ships small: the official SVG for the service, 156px PNGs for its five features (#7)', () => {
  const cat = finder.loadCatalog();
  for (const suffix of ['', ' Gateway', ' Identity', ' Memory', ' Observability', ' Runtime']) {
    assert(cat.icons.some((i) => i.pack === 'aws' && i.title === `Amazon Bedrock AgentCore${suffix}`),
      `missing Amazon Bedrock AgentCore${suffix}`);
  }
  const aws = core.readLibrary(join(LIB_DIR, 'aws.drawio'));
  const pngs = aws.filter((e) => e.mime === 'image/png');
  eq(pngs.length, 5, 'PNG entries');
  for (const e of pngs) {
    assert(/^Amazon Bedrock AgentCore \w+$/.test(e.title), `${e.title} is not an AgentCore feature mark`);
    eq(Math.max(e.intrinsic.width, e.intrinsic.height), 156, `${e.title} longest side`);
    assert(e.byteLength < 32 * 1024, `${e.title} is ${e.byteLength} bytes`);
    eq(e.aspect, 'fixed', `${e.title} keeps its aspect in the palette`);
  }
  const service = cat.icons.filter((i) => i.pack === 'aws' && i.title === 'Amazon Bedrock AgentCore');
  eq(service.map((i) => i.id).sort().join(), 'aws/amazon-bedrock-agentcore,aws/amazon-bedrock-agentcore-2', 'the service and the id that duplicated it');
  assert(service.every((i) => i.mime === 'image/svg+xml'), 'both carry the official SVG');
  eq(service[0].sha256, service[1].sha256, 'one artwork under both ids');
  const decoded = aws.reduce((n, e) => n + e.byteLength, 0);
  assert(decoded < 2 * 1048576, `the AWS pack decodes to ${(decoded / 1048576).toFixed(2)} MB`);
});

test('the committed AgentCore rasters match the digest the manifest pins', () => {
  const src = packs.loadManifest().sources['aws-agentcore-extras'];
  const dir = join(LIB_DIR, src.dir);
  const files = new Map(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))]));
  eq(files.size, 5, 'feature marks committed');
  eq(packs.localFilesDigest(files), src.sha256, 'a changed raster must be re-pinned deliberately');
});

test('the PNG codec round-trips, shrinks by area average, keeps aspect and never enlarges', () => {
  const pixels = Buffer.alloc(40 * 20 * 3);
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 40; x++) pixels.fill((x + y) % 2 ? 0 : 255, (y * 40 + x) * 3, (y * 40 + x + 1) * 3);
  }
  const png = iconBuild.encodePng({ width: 40, height: 20, channels: 3, pixels });
  assert(iconBuild.decodePng(png).pixels.equals(pixels), 'decode(encode(x)) is x');
  const small = iconBuild.decodePng(iconBuild.downscalePng(png, 10));
  eq(`${small.width}x${small.height}`, '10x5', 'longest side fitted, aspect kept');
  assert([...small.pixels].every((v) => Math.abs(v - 128) <= 1), 'a one-pixel checker averages to grey, not aliased stripes');
  eq(iconBuild.downscalePng(png, 64), png, 'a raster already small enough comes back untouched');
  const rgba = Buffer.from([255, 0, 0, 255, 0, 0, 0, 0]);
  const edge = iconBuild.decodePng(iconBuild.downscalePng(iconBuild.encodePng({ width: 2, height: 1, channels: 4, pixels: rgba }), 1));
  eq([...edge.pixels].join(), '255,0,0,128', 'colour is averaged by alpha, so a transparent neighbour cannot darken it');
  rejects(() => iconBuild.decodePng(Buffer.from('not a png')), /not a PNG/);
});

test('an icon cell is fitted to its image, never stretched square', () => {
  const size = (w, h, requested) => JSON.stringify(finder.recommendedSize({ width: w, height: h }, requested));
  eq(size(156, 147, 78), JSON.stringify({ width: 78, height: 74 }), 'a requested size is the longest side');
  eq(size(78, 78), JSON.stringify({ width: 78, height: 78 }), 'a square mark stays square');
  eq(size(1024, 512), JSON.stringify({ width: 78, height: 39 }), 'the default footprint is fitted too');
  // Fitting the longest side alone drew a 6:1 wordmark 78x13, a hairline with
  // its text a couple of pixels tall. The short side has a floor of a third of
  // the footprint, the long side a ceiling of twice it, and both are shares of
  // the size asked for rather than fixed pixels (#76).
  eq(size(600, 100), JSON.stringify({ width: 156, height: 26 }), 'a 6:1 lockup is grown until it is legible');
  eq(size(800, 100), JSON.stringify({ width: 156, height: 20 }), 'past 6:1 the width ceiling wins over the floor');
  eq(size(600, 100, 40), JSON.stringify({ width: 80, height: 13 }), 'both bounds scale with the size asked for');
  eq(size(0, 0), JSON.stringify({ width: 78, height: 78 }), 'a mark with no usable size falls back to the footprint');
});

// A mark may sit below the floor only because the width ceiling stopped it
// growing; anything else short is the hairline this fixed (#76).
test('no committed mark is drawn as a hairline (#76)', () => {
  const floor = core.ICON_FOOTPRINT * core.MIN_SIDE_SHARE;
  const ceiling = core.ICON_FOOTPRINT * core.MAX_SIDE_SHARE;
  const thin = [];
  for (const icon of finder.loadCatalog().icons.filter((i) => i.bytes === 'committed')) {
    const { width, height } = finder.recommendedSize(icon);
    if (Math.min(width, height) < floor && Math.max(width, height) < ceiling) {
      thin.push(`${icon.id} ${width}x${height}`);
    }
  }
  assert(!thin.length, `${thin.length} marks are drawn under the floor with room to grow:\n        ${thin.join('\n        ')}`);
});

// The size the resolver hands back is the cell the library ships (#80). The
// catalog keeps the artwork's size rounded to integers, and fitting that pair
// drew Restate's 34.46x30.52 artwork at 78x71 beside its 78x69 cell.
test('recommendedSize is the library cell of every committed mark (#80)', () => {
  const cat = finder.loadCatalog();
  const libraries = new Map();
  const committed = cat.icons.filter((i) => i.bytes === 'committed');
  const mismatched = [];
  for (const icon of committed) {
    if (!libraries.has(icon.pack)) libraries.set(icon.pack, core.readLibrary(join(LIB_DIR, `${icon.pack}.drawio`)));
    const entry = libraries.get(icon.pack)[icon.libraryIndex];
    const fitted = finder.recommendedSize(icon);
    if (`${fitted.width}x${fitted.height}` !== `${entry?.w}x${entry?.h}`) {
      mismatched.push(`${icon.id}: recommends ${fitted.width}x${fitted.height}, its cell is ${entry?.w}x${entry?.h}`);
    }
  }
  assert(committed.length > 0, 'no committed marks to check');
  assert(!mismatched.length, `${mismatched.length} of ${committed.length} marks disagree with their cell:\n        ${mismatched.slice(0, 10).join('\n        ')}`);

  // What an agent is handed: the build's own call, --cell and a search.
  const restate = committed.find((i) => i.id === 'streaming-orchestration/restate');
  const at78 = finder.recommendedSize(restate, 78);
  eq(`${at78.width}x${at78.height}`, '78x69', 'Restate at the 78px footprint a build asks for');
  assert(node('find-icon.mjs', ['--cell', restate.id]).includes('width="78" height="69"'), '--cell places Restate at its cell');
  const hit = JSON.parse(node('find-icon.mjs', ['restate'])).matches[0].variants[0];
  eq(hit.recommended, '78x69', 'a search recommends Restate at its cell');
});

// `redis --cell` dropped the flag and printed the search: the payload flags
// worked only first, on an exact id, and an agent mid-edit built a scratch spec
// to get the cell (#367).
test('--cell, --style and --data work anywhere, on an id or a confident name (#367)', () => {
  const run = (args) => spawnSync(process.execPath, [join(SCRIPTS, 'find-icon.mjs'), ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const byId = run(['--cell', 'databases/redis']);
  eq(byId.status, 0, 'by id');
  assert(byId.stdout.startsWith('<mxCell id="icon-databases-redis"'), byId.stdout.slice(0, 80));
  eq(run(['redis', '--cell']).stdout, byId.stdout, 'a name after the flag gives the same cell');
  eq(run(['--cell', 'redis']).stdout, byId.stdout, 'and a name after it');
  const placed = run(['Redis', '--cell', '--label', 'Redis Cache', '--x', '441', '--y', '340']).stdout;
  assert(placed.includes('value="Redis Cache"') && placed.includes('x="441" y="340"'), 'value flags are not read as the name');
  eq(run(['kafka', '--style']).stdout, run(['--style', 'streaming-orchestration/apachekafka']).stdout, 'style by name');
  assert(run(['redis', '--data']).stdout.startsWith('data:image/'), 'data by name');

  const tie = run(['monitor', '--cell']);
  eq(tie.status, 1, 'an open tie is refused');
  eq(tie.stdout, '', 'with no bytes on stdout');
  const choices = JSON.parse(tie.stderr.split('\n')[0]).choices.map((c) => c.id);
  assert(choices.includes('primitives/monitor') && choices.includes('azure/monitor'), `and its choices on stderr: ${choices}`);

  const none = run(['--data', 'data-platforms/deltalake']);
  eq(none.status, 1, 'an on-demand mark has no bytes to print');
  assert(none.stderr.includes('ships no bytes') && !none.stderr.includes('    at '), 'and says why, without a stack');
  eq(run(['--cell']).status, 2, 'nothing to print');
});

test('both SVG and PNG entries decode with real dimensions', () => {
  const aws = core.readLibrary(join(LIB_DIR, 'aws.drawio'));
  const svg = aws.find((e) => e.mime === 'image/svg+xml');
  const png = aws.find((e) => e.mime === 'image/png');
  assert(svg.intrinsic.width > 0 && svg.intrinsic.height > 0, 'svg dimensions');
  assert(png.intrinsic.width > 0 && png.intrinsic.height > 0, 'png dimensions');
});

// A size used to be whichever width came first in the document: a child <rect>,
// a <symbol> in <defs>, or `stroke-width`, because `\b` matches after a hyphen.
// A fetched logo sized from that is drawn at an aspect that is not its own, and
// LOGO_STYLE sets imageAspect=0, so it stretches to fit. Both engines now read
// the root <svg> element's own attributes, viewBox first (#96).
test('SVG dimensions come from the root element only, in both engines (#96)', () => {
  const ns = 'xmlns="http://www.w3.org/2000/svg"';
  const cases = [
    [`<svg ${ns} viewBox="0 0 283.5 283.5"><rect width="10" height="40"/></svg>`, '283.5x283.5', 'a child rect is not the mark'],
    [`<svg ${ns} stroke-width="3" viewBox="0 0 18 18"><path d="M0 0h90v90"/></svg>`, '18x18', 'stroke-width is not a width'],
    [`<svg ${ns} width="64" height="16"><defs><symbol viewBox="0 0 5 5"/></defs></svg>`, '64x16', 'a symbol in defs is not the root'],
    [`<svg ${ns} width="200" height="100" viewBox="0 0 200 100"/>`, '200x100', 'a fully attributed root still reads as itself'],
    [`<svg ${ns} width='48px' height='24px'/>`, '48x24', 'px lengths, single quotes, no viewBox'],
    [`<svg ${ns} width="100%" height="100%"><rect width="7" height="9"/></svg>`, 'nullxnull', 'a percentage is relative to a viewport an image does not have'],
    ['<p>not an SVG at all</p>', 'nullxnull', 'a document with no root svg'],
  ];
  for (const [svg, expect, what] of cases) {
    const bytes = Buffer.from(svg);
    const d = core.svgDimensions(bytes);
    eq(`${d.width}x${d.height}`, expect, what);
    // One rule, one implementation: the Excalidraw reader re-exports this one.
    const e = makeIcon.svgDimensions(bytes);
    eq(`${e.width}x${e.height}`, expect, `${what}, read by the Excalidraw engine`);
  }

  // What the misread cost: the cell a fetched logo is drawn in. logoBox keeps
  // the aspect, so a wrong aspect in means a wrong cell out.
  const box = (w, h) => { const b = logos.logoBox({ width: w, height: h }, 78); return `${b.width}x${b.height}`; };
  eq(box(200, 100), '78x39', 'a 2:1 logo gets a 2:1 cell');
  eq(box(10, 40), '26x104', 'the child rect this used to read would have drawn it tall and narrow');
});

// The two marks the document-wide regex misread: ai-frameworks/axolotl read
// 46.4x23.2 from a child <rect> against a 283.5x283.5 root viewBox, and
// azure/intune-trends 2.17x7.32 against 18x18 (#96).
test('every committed SVG entry reads the size its own root declares (#96)', () => {
  const rootViewBox = (bytes) => {
    const attrs = /<svg\b([^>]*)>/i.exec(bytes.toString('utf8'))?.[1] ?? '';
    const vb = /(?:^|\s)viewBox\s*=\s*"([^"]*)"/i.exec(attrs)?.[1];
    const n = vb ? vb.trim().split(/[\s,]+/).map(Number) : [];
    return n.length === 4 && n.every(Number.isFinite) && n[2] > 0 && n[3] > 0 ? { width: n[2], height: n[3] } : null;
  };
  const misread = [];
  let checked = 0;
  for (const pack of finder.loadCatalog().packs) {
    for (const e of core.readLibrary(join(LIB_DIR, pack.file))) {
      if (e.mime !== 'image/svg+xml' || !e.dataUri) continue;
      const vb = rootViewBox(core.parseDataUri(e.dataUri).bytes);
      if (!vb) continue;
      checked++;
      const read = `${e.intrinsic.width}x${e.intrinsic.height}`;
      if (read !== `${vb.width}x${vb.height}`) misread.push(`${pack.id}/${e.title}: read ${read}, its root viewBox is ${vb.width}x${vb.height}`);
    }
  }
  assert(checked > 4000, `only ${checked} committed SVG entries examined`);
  assert(!misread.length, `${misread.length} of ${checked} entries read a size their root does not declare:\n        ${misread.slice(0, 10).join('\n        ')}`);
});

test('duplicate titles are retained and disambiguated by id and hash', () => {
  const cat = finder.loadCatalog();
  const dupes = cat.icons.filter((i) => i.title === 'AWS Compute Optimizer');
  eq(dupes.length, 2, 'Compute Optimizer variants in catalog');
  assert(dupes[0].libraryIndex !== dupes[1].libraryIndex, 'library indices differ');
  assert(dupes[0].sha256 !== dupes[1].sha256, 'payload hashes differ');
  assert(dupes[0].id !== dupes[1].id, 'catalog ids differ');
  assert(dupes.every((d) => d.ambiguousTitle === true), 'both flagged ambiguous');
});

test('ids that draw identical artwork name each other in the catalog, the search and the build report (#77)', () => {
  const cat = finder.loadCatalog();
  const byPayload = new Map();
  for (const i of cat.icons.filter((row) => row.bytes === 'committed')) {
    byPayload.set(i.sha256, [...(byPayload.get(i.sha256) ?? []), i.id]);
  }
  for (const i of cat.icons) {
    const twins = i.bytes === 'committed' ? byPayload.get(i.sha256).filter((id) => id !== i.id) : [];
    eq((i.sameArtworkAs ?? []).join(' '), twins.join(' '), `${i.id} sameArtworkAs`);
  }
  const byId = (id) => cat.icons.find((i) => i.id === id);
  eq(byId('azure/my-customers').sameArtworkAs.join(' '), 'azure/groups', 'Groups and My Customers are one picture');
  eq(byId('azure/intune').sameArtworkAs.join(' '), 'azure/intune-app-protection azure/intune-for-education', 'the Intune trio');
  assert(!byId('aws/aws-compute-optimizer').sameArtworkAs, 'a shared title with different artwork is not a twin');

  const shown = JSON.parse(node('find-icon.mjs', ['my customers', '--pack', 'azure'])).matches
    .flatMap((m) => m.variants).find((v) => v.id === 'azure/my-customers');
  eq(shown?.sameArtworkAs?.join(' '), 'azure/groups', 'find-icon shows the twin');

  const at = (id, icon, col) => ({ id, kind: 'icon', icon, label: id, col, row: 0 });
  const { report } = builder.buildDiagram({
    nodes: [at('a', 'azure/groups', 0), at('b', 'aws/aws-lambda', 1), at('c', 'azure/my-customers', 2), at('d', 'azure/groups', 3)],
  });
  eq(JSON.stringify(report.sameArtwork), JSON.stringify([{ ids: ['azure/groups', 'azure/my-customers'], nodes: ['a', 'c', 'd'] }]),
    'the report names both ids and every node drawing that picture');
  const repeated = builder.buildDiagram({ nodes: [at('a', 'azure/groups', 0), at('b', 'azure/groups', 1)] });
  eq(repeated.report.sameArtwork.length, 0, 'one id used twice is not a finding');
});

const lifecycle = await import(`file://${join(SCRIPTS, 'lib', 'lifecycle.mjs').replace(/\\/g, '/')}`);

test('a product status is refused unless its state, dates and successor say something checkable (#83)', () => {
  const ok = { state: 'absorbed', on: '2025-05', successor: 'Fivetran Activations', checked: '2026-09-16' };
  eq(lifecycle.statusProblems('p/x', ok).join(), '', 'a well-formed status');
  eq(lifecycle.statusProblems('p/x', undefined).join(), '', 'no status is fine');
  const problems = (s) => lifecycle.statusProblems('p/x', s).join(' | ');
  assert(/not one of/.test(problems({ ...ok, state: 'dead' })), 'an unknown state');
  assert(/status.on/.test(problems({ ...ok, on: 'May 2025' })), 'a date that is not ISO');
  assert(/status.checked/.test(problems({ ...ok, checked: '2026-09' })), 'checked is a day');
  assert(/names its successor/.test(problems({ state: 'renamed', on: '2024', checked: '2026-09-16' })), 'a rename to nothing');
  assert(/not a known field/.test(problems({ ...ok, sucessor: 'typo' })), 'a misspelt field');
  assert(/needs a successor name/.test(problems({ state: 'acquired', on: '2025', successorId: 'a/b', checked: '2026-09-16' })), 'an id with no name');

  const warn = /check before drawing it into a target state/;
  assert(warn.test(lifecycle.caveat('Height', { state: 'discontinued', on: '2025-09-24' })), 'a dead product warns');
  assert(!warn.test(lifecycle.caveat('Redpanda Connect', { state: 'renamed', on: '2024', from: 'Benthos' })), 'the current name of a renamed product does not');
  assert(!warn.test(lifecycle.caveat('Stytch', { state: 'acquired', on: '2025', by: 'Twilio' })), 'a brand still operating does not');
  assert(/not closed/.test(lifecycle.caveat('Arize AI', { state: 'acquired', on: '2026-08-13', by: 'Dynatrace', pending: true })), 'a pending deal says so');
  assert(lifecycle.staleStatus({ checked: '2025-01-01' }, Date.parse('2026-09-16')), 'a year-old fact is stale');
  assert(!lifecycle.staleStatus({ checked: '2026-09-01' }, Date.parse('2026-09-16')), 'a fresh one is not');
});

test('a discontinued, renamed or absorbed product still resolves, and says so in the search and the build (#83)', () => {
  const cat = finder.loadCatalog();
  const withStatus = cat.icons.filter((i) => i.status);
  for (const id of ['saas-collab/height', 'observability/lightstep', 'ml-training/tecton', 'data-platforms/census',
    'streaming-orchestration/redpandaconnect', 'devops/earthly', 'data-platforms/mode', 'security-identity/stytch',
    'saas-collab/statsig', 'ai-frameworks/arize', 'ai-frameworks/galileo', 'ml-training/torchserve']) {
    assert(withStatus.some((i) => i.id === id), `${id} carries no status`);
  }
  const manifest = packs.loadManifest();
  const invalid = manifest.packs.flatMap((p) => [...(p.icons ?? []), ...(p.onDemand ?? [])]
    .flatMap((e) => lifecycle.statusProblems(`${p.id}/${e.slug}`, e.status)));
  eq(invalid.join('; '), '', 'every recorded status is well-formed');
  for (const i of withStatus.filter((row) => row.status.successorId)) {
    assert(finder.byExactId(cat, i.status.successorId), `${i.id} names a successor id that is not catalogued`);
  }

  // The mark is still the right mark for that name: confidence is unchanged.
  const r = finder.resolve('height');
  assert(r.confident && r.icon.id === 'saas-collab/height', `"height" -> ${r.icon?.id} (${r.reason})`);

  const shown = JSON.parse(node('find-icon.mjs', ['census'])).matches.flatMap((m) => m.variants)
    .find((v) => v.id === 'data-platforms/census');
  eq(shown?.lifecycle?.state, 'absorbed', 'find-icon shows the state');
  assert(/Fivetran Activations/.test(shown.lifecycle.caveat), 'and the caveat names the successor');
  eq(shown.lifecycle.successor?.id, 'streaming-orchestration/fivetran', 'and the successor id to offer');

  const at = (id, icon, col) => ({ id, kind: 'icon', icon, label: id, col, row: 0 });
  const { report } = builder.buildDiagram({ nodes: [at('a', 'saas-collab/height', 0), at('b', 'aws/aws-lambda', 1)] });
  eq(report.lifecycle.map((l) => `${l.id}:${l.state}`).join(), 'saas-collab/height:discontinued', 'the build report names it');
  eq(report.needsFetch.map((n) => n.id).join(), 'saas-collab/height', 'and still reports it as needing artwork');
});

const lifecycleDrift = await settle(upstream.checkDrift({
  catalog: { icons: [] },
  manifest: { sources: {}, packs: [{ id: 'p', icons: [], onDemand: [
    { slug: 'old', title: 'Old Co', status: { state: 'acquired', on: '2024', by: 'Big Co', checked: '2025-06-01' } },
    { slug: 'new', title: 'New Co', status: { state: 'discontinued', on: '2026-01', checked: '2026-09-01' } },
  ] }] },
  now: Date.parse('2026-09-16T00:00:00Z'),
}));

test('the drift pass reports product statuses last confirmed a year ago or more (#83)', () => {
  assert(!lifecycleDrift.error, `check threw: ${lifecycleDrift.error?.message}`);
  const row = lifecycleDrift.value.find((r) => r.kind === 'lifecycle');
  assert(row?.drifted, 'a stale fact is a finding');
  eq(`${row.recorded} ${row.stale.map((s) => s.id).join()}`, '2 p/old', 'only the stale one is listed');
  const report = upstream.driftReport(lifecycleDrift.value);
  assert(report.includes('`p/old` (Old Co) | acquired | 2025-06-01') && !report.includes('p/new'), 'the report names it and nothing else');
  assert(!report.includes('| pinned | upstream now |') && !report.includes('Project logos'), 'no other section');
});

test('the old palette captions still resolve as aliases', () => {
  const cases = [
    ['Arch Amazon-Bedrock 64', 'Amazon Bedrock'],
    ['Arch AWS-Lambda 64', 'AWS Lambda'],
    ['Arch Amazon-Simple-Storage-Service 64', 'Amazon Simple Storage Service'],
  ];
  for (const [legacy, expect] of cases) {
    const r = finder.search(legacy);
    assert(r.length, `no match for ${legacy}`);
    eq(r[0].title, expect, `legacy caption "${legacy}"`);
  }
});

test('catalog carries no base64 payloads', () => {
  const raw = readFileSync(join(SKILL, 'references', 'icon-catalog.json'), 'utf8');
  assert(!raw.includes('data:image/'), 'catalog embeds image data');
  const cat = JSON.parse(raw);
  assert(cat.icons.length > 4000, `catalog size ${cat.icons.length}`);
  assert(cat.icons.every((i) => i.id && i.title && i.pack && i.licence), 'catalog fields present');
  const committed = cat.icons.filter((i) => i.bytes === 'committed');
  assert(committed.every((i) => i.sha256 && Number.isInteger(i.libraryIndex)), 'committed entries indexed');
});

test('every catalog id is unique', () => {
  const ids = finder.loadCatalog().icons.map((i) => i.id);
  eq(new Set(ids).size, ids.length, 'unique ids');
});

test('nothing ships bytes for a mark we lack permission to redistribute', () => {
  const cat = finder.loadCatalog();
  const onDemand = cat.icons.filter((i) => i.bytes === 'on-demand');
  assert(onDemand.length > 0, 'expected on-demand entries');
  for (const i of onDemand) assert(i.libraryIndex === undefined, `${i.id} has a library index`);
  // ...and the library genuinely does not contain them.
  const lib = core.readLibrary(join(LIB_DIR, 'ai-frameworks.drawio'));
  assert(!lib.some((e) => e.title === 'OpenAI'), 'an on-demand mark leaked into a library');
});

// ------------------------------------------------------------- icon lookup

test('icon lookup resolves an exact service name', () => {
  const r = finder.search('Amazon Bedrock');
  eq(r[0].title, 'Amazon Bedrock', 'exact match');
});

test('icon lookup resolves fuzzy and abbreviated names', () => {
  const cases = [['bedrock', 'Amazon Bedrock'], ['lambda', 'AWS Lambda'],
    ['cloudwatch', 'Amazon CloudWatch'], ['s3', 'Amazon Simple Storage Service'],
    ['kafka', 'Apache Kafka'], ['terraform', 'Terraform'], ['blob storage', 'Storage Accounts'],
    ['gke', 'GKE'], ['snowflake', 'Snowflake']];
  for (const [q, expect] of cases) {
    const r = finder.resolve(q);
    assert(r.groups.length, `no match for ${q}`);
    eq(r.groups[0].title, expect, `lookup for "${q}"`);
  }
});

test('a curated pack outranks the catch-all', () => {
  for (const q of ['docker', 'kubernetes', 'grafana', 'postgresql']) {
    const r = finder.resolve(q);
    assert(r.confident, `"${q}" should resolve confidently`);
    assert(r.icon.pack !== 'brands', `"${q}" resolved into the catch-all`);
  }
});

// Vespa and Nebula were promoted too, by slug, and were the wrong products:
// Simple Icons' marks are Piaggio's scooter and the nebula.tv streaming service (#81).
test('the 64 products promoted out of the catch-all now live in curated packs (#19)', () => {
  const cat = finder.loadCatalog();
  const promoted = {
    'data-platforms': 'mixpanel posthog elementary',
    databases: 'pocketbase appwrite turso',
    'ai-frameworks': 'modal braintrust langflow openaigym',
    'ml-training': 'deepnote lightning',
    observability: 'checkmk icinga netdata thanos',
    devops: 'devbox talos coolify caprover portainer watchtower kong',
    'security-identity': 'ory clerk',
    'saas-collab': 'coda obsidian logseq shortcut pivotaltracker retool appsmith budibase',
    'languages-runtimes': 'zig nim crystal ocaml fsharp clojure erlang solidity astro solid qwik remix nuxt vite esbuild '
      + 'rollupdotjs webpack turborepo nx biome eslint prettier ruff uv poetry pdm rye pytest vitest jest cypress',
  };
  const ids = new Set(cat.icons.filter((i) => i.bytes === 'committed').map((i) => i.id));
  let count = 0;
  for (const [pack, slugs] of Object.entries(promoted)) {
    for (const slug of slugs.split(' ')) {
      count++;
      assert(ids.has(`${pack}/${slug}`), `${pack}/${slug} is not curated`);
      assert(!ids.has(`brands/${slug}`), `brands/${slug} still ships a second copy`);
    }
  }
  eq(count, 64, 'promoted products');
  // Named exactly, each now answers from its curated pack without the catch-all caveat.
  for (const [q, id] of [['kong', 'devops/kong'], ['posthog', 'data-platforms/posthog'], ['thanos', 'observability/thanos'],
    ['vite', 'languages-runtimes/vite'], ['pytest', 'languages-runtimes/pytest'], ['f#', 'languages-runtimes/fsharp']]) {
    const r = finder.resolve(q);
    assert(r.confident, `"${q}" is not confident: ${r.reason}`);
    eq(r.icon.id, id, `"${q}"`);
  }
});

test('Vespa and NebulaGraph never draw the scooter or the streaming service Simple Icons names alike (#81)', () => {
  const cat = finder.loadCatalog();
  const row = (id) => cat.icons.find((i) => i.id === id);
  for (const [id, title, wrong] of [['databases/vespa', 'Vespa', 'brands/vespa'], ['databases/nebula', 'NebulaGraph', 'brands/nebula']]) {
    eq(`${row(id)?.bytes} ${row(id)?.title}`, `on-demand ${title}`, id);
    assert(/not the/.test(row(id).reason), `${id} records why its Simple Icons mark is the wrong product`);
    eq(row(wrong)?.bytes, 'committed', `${wrong} stays in the catch-all, where it names what it is`);
  }
  for (const q of ['vespa', 'nebula']) {
    const r = finder.resolve(q);
    assert(!r.confident, `"${q}" resolved confidently to ${r.icon?.id}`);
    eq(r.icon?.id, `databases/${q}`, `"${q}" ranks the database first`);
  }
  const graph = finder.resolve('nebulagraph');
  assert(graph.confident && graph.icon.id === 'databases/nebula', `"nebulagraph" -> ${graph.icon?.id}`);
});

test('Teleport, Argo CD, Playwright and dlt ship from sources already pinned (#20)', () => {
  const cat = finder.loadCatalog();
  const byId = new Map(cat.icons.filter((i) => i.bytes === 'committed').map((i) => [i.id, i]));
  // Three full-colour devicon originals, verbatim, and one Simple Icons mark
  // promoted out of the catch-all. No new source, no new licence.
  for (const [id, title, source, upstreamId] of [
    ['security-identity/teleport', 'Teleport', 'devicon@2.17.0', 'icons/teleport/teleport-original.svg'],
    ['devops/argocd', 'Argo CD', 'devicon@2.17.0', 'icons/argocd/argocd-original.svg'],
    ['languages-runtimes/playwright', 'Playwright', 'devicon@2.17.0', 'icons/playwright/playwright-original.svg'],
    ['streaming-orchestration/dlthub', 'dlt', 'simple-icons@16.35.0', 'dlthub'],
  ]) {
    const r = byId.get(id);
    assert(r, `${id} does not ship`);
    eq(`${r.title} | ${r.source} | ${r.upstreamId}`, `${title} | ${source} | ${upstreamId}`, id);
    if (source.startsWith('devicon')) eq(r.render, 'verbatim-colour', `${id} ships its own colours`);
  }
  assert(!byId.has('brands/dlthub'), 'brands/dlthub still ships a second copy');
  // The Argo octopus stays Argo's; Argo CD answers from DevOps in colour.
  for (const [q, id] of [['teleport', 'security-identity/teleport'], ['argocd', 'devops/argocd'], ['argo cd', 'devops/argocd'],
    ['argo', 'streaming-orchestration/argo'], ['argo workflows', 'streaming-orchestration/argo'],
    ['playwright', 'languages-runtimes/playwright'], ['dlt', 'streaming-orchestration/dlthub'], ['dlthub', 'streaming-orchestration/dlthub']]) {
    const r = finder.resolve(q);
    assert(r.confident, `"${q}" is not confident: ${r.reason}`);
    eq(r.icon.id, id, `"${q}"`);
  }
  // "F#" normalises to "f"; an alias that short would answer to any one-letter query.
  assert(!cat.icons.find((i) => i.id === 'languages-runtimes/fsharp').aliases.includes('f'), 'F# carries a one-letter alias');
});

test('pack context breaks a tie toward the stack being drawn', () => {
  const plain = finder.resolve('opensearch');
  const aws = finder.resolve('opensearch', { packs: ['aws'] });
  eq(aws.groups[0].pack, 'aws', 'AWS context wins');
  assert(plain.groups[0].pack !== 'aws', 'context made no difference');
});

test('an ambiguous lookup is flagged rather than resolved silently', () => {
  const r = finder.resolve('compute optimizer');
  assert(!r.confident, 'should not be confident');
  eq(r.groups[0].variants.length, 2, 'both variants offered');
});

test('an unknown service returns no match rather than a wrong icon', () => {
  eq(finder.search('nonexistent quantum widget').length, 0, 'match count');
  // Across ~4,800 icons some query will always graze something. What must never
  // happen is a confident answer to a question the catalog cannot answer.
  for (const q of ['acme internal gateway', 'widget factory service', 'frobnicator']) {
    assert(!finder.resolve(q).confident, `"${q}" resolved confidently`);
  }
});

test('a name that only starts a different product flags itself instead of resolving (#21)', () => {
  // Each ranks a real icon first, and each is the wrong product: Grafana Tempo is
  // not Temporal, Cube is not Azure's generic "Cubes", and Active Directory is not
  // its Connect Health sub-product.
  for (const q of ['tempo', 'cube', 'active directory']) {
    const r = finder.resolve(q);
    assert(r.groups.length, `"${q}" should still offer candidates`);
    assert(!r.confident, `"${q}" resolved confidently to ${r.icon?.id}`);
  }
  // A prefix that only drops a generic tail still names the product.
  for (const [q, id] of [['postgres', 'databases/postgresql'], ['rabbit', 'streaming-orchestration/rabbitmq'],
    ['envoy', 'devops/envoyproxy'], ['azure key vault', 'azure/key-vaults'], ['azure storage account', 'azure/storage-accounts']]) {
    const r = finder.resolve(q);
    assert(r.confident, `"${q}" lost confidence: ${r.reason}`);
    eq(r.icon.id, id, `"${q}"`);
  }
  // Doubt must not work by lowering a score: that widens the margin and hands
  // confidence to a different wrong answer - here, the airline.
  assert(!finder.resolve('delta').confident, '"delta" became confident');
});

// A generic word drew a cloud vendor's own mark: "function" was GCP's (#231).
test('a generic word never draws a cloud vendor\'s mark unattended, unless the spec names the vendor (#231)', () => {
  const reason = "a generic word matches a cloud vendor's own icon, which would say the component runs there";
  for (const q of ['function', 'functions', 'users', 'app service']) {
    const r = finder.resolve(q);
    assert(!r.confident, `"${q}" drew ${r.icon?.id} unattended`);
    eq(r.reason, reason, `"${q}" says why`);
  }
  assert(finder.resolve('function', { packs: ['gcp'] }).confident, 'a GCP spec still draws GCP\'s mark');
  // Offered first among the choices, a vendor's mark was taken anyway; the
  // compact answer offers only neutral ones and a node that keeps the name.
  const compact = finder.compactAnswer(finder.resolve('function'));
  eq(JSON.stringify(compact.node), '{"kind":"icon","icon":"function"}', 'the node to copy draws a labelled box');
  assert(!(compact.choices ?? []).some((c) => /^(aws|azure|gcp)\//.test(c.id)), `no vendor choice: ${JSON.stringify(compact.choices)}`);
  // Azure's Monitor ties the neutral one; the neutral one is what is offered.
  eq(finder.compactAnswer(finder.resolve('monitor')).choices[0].id, 'primitives/monitor', '"monitor" offers the neutral mark');
  for (const q of ['lambda', 's3', 'bigquery', 'cloud storage']) assert(finder.resolve(q).confident, `the product "${q}" still draws`);
  eq(finder.resolve('server').icon.id, 'primitives/server', 'a vendor-neutral mark still draws');
  assert(finder.resolve('server').confident, 'and draws unattended');

  const { report } = builder.buildDiagram({ nodes: [
    { id: 'f', kind: 'icon', icon: 'function' },
    { id: 'g', kind: 'icon', icon: 'gcp/cloud-functions', col: 1 },
  ] });
  eq(report.missing.map((m) => m.query).join(','), 'function', 'a node named by the generic word is not drawn');
  eq(report.used.map((u) => u.id).join(','), 'gcp/cloud-functions', 'the deliberate id is');
  const inContext = builder.buildDiagram({ context: { packs: ['gcp'] }, nodes: [{ id: 'f', kind: 'icon', icon: 'function' }] }).report;
  eq(inContext.used.map((u) => u.id).join(','), 'gcp/cloud-functions', 'and a GCP spec draws it by name');
});

// "HashiCorp Vault" was a weak match with Azure's vaults and the HashiCorp
// company mark as its choices, and an agent drew the company logo (#285).
const VENDOR_NAMED = {
  'hashicorp vault': 'security-identity/vault', 'hcp vault': 'security-identity/vault',
  'hashicorp terraform': 'devops/terraform', 'hcp terraform': 'devops/terraform', 'terraform cloud': 'devops/terraform',
  'hashicorp consul': 'devops/consul', 'hashicorp nomad': 'devops/nomad', 'hashicorp packer': 'devops/packer',
  'hashicorp vagrant': 'devops/vagrant', 'atlassian jira': 'saas-collab/jira', 'atlassian confluence': 'saas-collab/confluence',
  'atlassian bitbucket': 'devops/bitbucket', 'atlassian trello': 'saas-collab/trello',
  'atlassian opsgenie': 'observability/opsgenie', 'atlassian statuspage': 'observability/statuspage',
  'elastic kibana': 'observability/kibana', 'elastic logstash': 'observability/logstash',
  'red hat ansible': 'devops/ansible', 'redhat ansible': 'devops/ansible', 'anthropic claude': 'ai-frameworks/claude',
  'jetbrains teamcity': 'devops/teamcity', 'langchain langgraph': 'ai-frameworks/langgraph', 'mongodb atlas': 'databases/mongodb',
  // Already right through the title; kept so an alias change can't break them.
  'apache kafka': 'streaming-orchestration/apachekafka', 'microsoft sql server': 'databases/microsoftsqlserver',
  'grafana loki': 'observability/grafanaloki', 'google gemini': 'ai-frameworks/googlegemini',
};

test('a bundled product named with its vendor draws the product, and the vendor alone still draws the vendor (#285)', () => {
  for (const [q, id] of Object.entries(VENDOR_NAMED)) {
    const r = finder.resolve(q);
    assert(r.confident && r.icon.id === id, `"${q}" -> ${r.confident ? r.icon.id : r.reason}, expected ${id}`);
  }
  // On-demand marks have no bytes to draw, but the name must still find them.
  for (const [q, id] of [['langchain langsmith', 'ai-frameworks/langsmith'], ['microsoft power bi', 'data-platforms/powerbi']]) {
    eq(finder.search(q)[0].variants[0].id, id, `"${q}" leads with the product`);
  }
  const products = new Set(Object.values(VENDOR_NAMED));
  for (const vendor of ['hashicorp', 'hcp', 'atlassian', 'elastic', 'red hat', 'redhat', 'anthropic', 'jetbrains', 'langchain', 'mongodb']) {
    const r = finder.resolve(vendor);
    if (vendor === 'mongodb') { eq(r.icon.id, 'databases/mongodb', 'MongoDB is its own product'); continue; }
    assert(!(r.confident && products.has(r.icon.id)), `the vendor word "${vendor}" alone drew the product ${r.icon?.id}`);
  }
});

// "Redis cache" drew ElastiCache through its alias with no AWS stack named, and
// "postgres database" offered Azure's and RDS first (#283).
test('a product name before generic words draws the product, not a vendor mark carrying its name (#283)', () => {
  const drawn = (q, opts) => { const r = finder.resolve(q, opts); return r.confident ? r.icon.id : `~${r.reason}`; };
  for (const [q, id] of [['redis cache', 'databases/redis'], ['Redis cache', 'databases/redis'], ['memcached cache', 'databases/memcached'],
    ['postgres database', 'databases/postgresql'], ['elasticsearch service', 'databases/elasticsearch'],
    ['kafka topic', 'streaming-orchestration/apachekafka'], ['kubernetes cluster', 'devops/kubernetes']]) {
    eq(drawn(q), id, `"${q}"`);
  }
  eq(drawn('redis cache', { packs: ['aws'] }), 'aws/amazon-elasticache', 'an AWS spec still draws ElastiCache');
  eq(drawn('s3 bucket', { packs: ['aws'] }), 'aws/amazon-simple-storage-service', 'and S3 for "s3 bucket"');
  // A vendor's own name for its service keeps its mark; the head settles no tie
  // (#75) and reaches no vendor mark nobody asked for.
  for (const [q, id] of [['azure functions', 'azure/function-apps'], ['elastic container service', 'aws/amazon-elastic-container-service'],
    ['activity log', 'azure/activity-log'], ['amazon elasticache', 'aws/amazon-elasticache']]) {
    eq(drawn(q), id, `"${q}"`);
  }
  // Oracle's own mark wins the tie with Azure's tile of the same name (#347).
  eq(drawn('oracle database'), 'databases/oracle', 'Oracle Database');
  for (const q of ['billing service', 's3 bucket', 'managed airflow']) assert(!finder.resolve(q).confident, `"${q}" drew ${drawn(q)}`);

  // Every alias a vendor mark carries that names another bundled product,
  // not through the vendor's own title or name, must not draw the vendor.
  // "Elastic" in "Elastic Compute Cloud" is a word of AWS's formal name.
  const catalog = finder.loadCatalog();
  const curated = new Set(catalog.packs.filter((p) => p.rank === 20 && !['primitives', 'agents', 'file-types', 'github'].includes(p.id)).map((p) => p.id));
  const names = new Set();
  for (const i of catalog.icons) {
    if (!curated.has(i.pack)) continue;
    const t = core.normalizeTitle(i.title);
    if (t.length > 2) names.add(t);
    if (t.startsWith('apache ')) names.add(t.slice(7));
  }
  const vendorWord = { aws: /\b(aws|amazon)\b/, azure: /\b(azure|microsoft)\b/, gcp: /\b(google|gcp)\b/ };
  const squash = (s) => s.replace(/ /g, '');
  const borrowed = [];
  for (const i of catalog.icons) {
    if (!vendorWord[i.pack]) continue;
    const own = squash(core.normalizeTitle(i.title));
    const generated = new Set(i.generatedAliases ?? []);
    for (const a of i.aliases) {
      if (generated.has(a) || !a.includes(' ') || vendorWord[i.pack].test(a) || own.includes(squash(a))) continue;
      const words = a.split(' ');
      const spans = words.flatMap((_, s) => words.slice(s).map((__, n) => words.slice(s, s + n + 1).join(' ')));
      const hit = spans.find((s) => names.has(s) && !own.includes(squash(s)) && s !== 'elastic');
      if (hit) borrowed.push([i.id, a, drawn(a)]);
    }
  }
  eq(borrowed.map(([id, a]) => `${id} "${a}"`).join(', '), 'aws/amazon-elasticache "redis cache", aws/amazon-elasticache "memcached cache", '
    + 'aws/amazon-opensearch-service "elasticsearch service"', 'the aliases that name another product (Composer\'s "managed airflow" names a concept, gone with #347)');
  for (const [id, a, got] of borrowed) assert(got !== id, `"${a}" still draws ${id} unattended`);
});

test('icon resolution corpus: never confidently wrong, and precision at rank 1 holds its floor (#15)', () => {
  const key = JSON.parse(readFileSync(join(HERE, 'icon-queries.json'), 'utf8'));
  const m = { answerable: 0, top1: 0, gated: 0, refusals: 0, held: 0 };
  const wrong = [];
  for (const [q, accept, context] of key.queries) {
    const r = finder.resolve(q, context ? { packs: context.split(',') } : {});
    const right = accept !== null && [].concat(accept).includes(r.icon?.id);
    if (accept === null) { m.refusals++; if (!r.confident) m.held++; } else {
      m.answerable++;
      if (right) m.top1++;
      if (!r.confident) m.gated++;
    }
    // A wrong confident answer gets drawn; a right unconfident one gets asked about.
    if (r.confident && !right) wrong.push(`${q}${context ? ` [${context}]` : ''} -> ${r.icon.id}`);
  }
  const pct = (a, b) => `${((100 * a) / b).toFixed(1)}%`;
  console.log(`        corpus: precision@1 ${pct(m.top1, m.answerable)} (${m.top1}/${m.answerable}), `
    + `gate fires on ${pct(m.gated, m.answerable)}, refusals held ${m.held}/${m.refusals}, confident-wrong ${wrong.length}`);
  assert(!wrong.length, `confident and wrong: ${wrong.join('; ')}`);
  assert(m.top1 / m.answerable >= key.precisionFloor,
    `precision@1 ${pct(m.top1, m.answerable)} fell below the ${key.precisionFloor * 100}% floor`);
});

// The builder drew the leader of every search it was unsure of: "java" came out
// as the JavaScript file mark, "tempo" as Temporal and "nat gateway" as API
// Gateway, and validate passed each one (#432). An unsure search is now a
// labelled box listed with its alternatives; only one product's own variants draw.
test('a Draw.io icon the search is unsure of draws a labelled box, listed with its alternatives (#432)', () => {
  for (const q of ['java', 'tempo', 'nat gateway']) {
    const { xml, report } = builder.buildDiagram({ nodes: [{ id: 'a', kind: 'icon', icon: q, label: 'Service', col: 0, row: 0 }] });
    eq(report.used.map((u) => u.id).join(), '', `"${q}" draws no mark`);
    assert(!xml.includes('shape=image'), `"${q}" embedded artwork`);
    eq(report.missing.map((m) => m.query).join(), q, `"${q}" is listed missing`);
    assert(report.missing[0].reason && report.missing[0].alternatives.length, `"${q}" is listed without its reason and alternatives`);
    eq(report.ambiguous.length, 0, `"${q}" is not drawn as a guess`);
  }

  const cat = finder.loadCatalog();
  const variants = finder.resolve('agentcore');
  assert(variants.groups[0].variants.length > 1, 'agentcore no longer has same-title variants to test');
  const report = { used: [], missing: [], ambiguous: [], needsFetch: [] };
  eq(builder.resolveIcon({ kind: 'icon', icon: 'agentcore' }, cat, report, null)?.id, variants.icon.id, 'one product\'s variants still draw');
  eq(report.ambiguous.map((a) => a.reason).join(), 'several icons share this title', 'and are named');

  // Same-title variants with another product close behind are not one product's.
  const widget = (id, pack, title) => ({ id, pack, title, aliases: ['widget'], bytes: 'committed' });
  const tiny = { packs: [{ id: 'x', rank: 10 }, { id: 'y', rank: 10 }],
    icons: [widget('x/widget', 'x', 'Widget'), widget('x/widget-2', 'x', 'Widget'), widget('y/widget-hub', 'y', 'Widget Hub')] };
  const close = finder.resolve('widget', { catalog: tiny });
  eq(close.reason, 'runner-up is too close', 'a close runner-up outranks the variants');
  eq(finder.unattended(close), null, 'and nothing draws');
});

test('no row of the icon answer key draws, through the builder, artwork the key does not accept (#432)', () => {
  const key = JSON.parse(readFileSync(join(HERE, 'icon-queries.json'), 'utf8'));
  const cat = finder.loadCatalog();
  const wrong = [];
  let drawn = 0;
  for (const [q, accept, context] of key.queries) {
    const report = { used: [], missing: [], ambiguous: [], needsFetch: [] };
    const chosen = builder.resolveIcon({ kind: 'icon', icon: q }, cat, report, context ? context.split(',') : null);
    if (!chosen) continue;
    drawn++;
    if (accept === null || ![].concat(accept).includes(chosen.id)) wrong.push(`${q}${context ? ` [${context}]` : ''} -> ${chosen.id}`);
  }
  assert(drawn > 300, `only ${drawn} rows draw artwork`);
  assert(!wrong.length, `${wrong.length} rows draw a mark the key does not accept: ${wrong.join('; ')}`);
});

// "router" drew Google's Cloud Router, "etl" AWS Glue, "state machine" Step
// Functions, "object storage" S3: 24 of 63 common architecture nouns drew a
// vendor's mark with no vendor in the spec (#347).
const vendorAliases = await import(`file://${join(SCRIPTS, 'lib', 'vendor-aliases.mjs').replace(/\\/g, '/')}`);
test('a generic noun draws no cloud vendor\'s mark unless the spec or the query names the vendor (#347)', () => {
  const { aliasNamesItsProduct } = vendorAliases;
  for (const [alias, title] of [['etl', 'AWS Glue'], ['state machine', 'AWS Step Functions'], ['object storage', 'Amazon Simple Storage Service'],
    ['blob', 'Storage Accounts'], ['web app', 'App Services'], ['serverless function', 'AWS Lambda'], ['managed airflow', 'Cloud Composer']]) {
    assert(!aliasNamesItsProduct(alias, title), `"${alias}" names a concept, not ${title}`);
  }
  for (const [alias, title] of [['s3', 'Amazon Simple Storage Service'], ['aks', 'Kubernetes Services'], ['iam', 'Identity and Access Management'],
    ['key vault', 'Key Vaults'], ['relational database service', 'Amazon RDS'], ['dynamo', 'Amazon DynamoDB'], ['google redis', 'Memorystore']]) {
    assert(aliasNamesItsProduct(alias, title), `"${alias}" names ${title}`);
  }
  const sources = JSON.parse(readFileSync(join(SKILL, 'assets', 'libraries', 'sources.json'), 'utf8'));
  const cat = finder.loadCatalog();
  const bad = [];
  for (const pack of sources.packs.filter((p) => ['aws', 'azure', 'gcp'].includes(p.id))) {
    for (const map of [pack.aliasExtras ?? {}, pack.abbreviations ?? {}]) {
      for (const [slug, aliases] of Object.entries(map)) {
        const title = cat.icons.find((i) => i.id === `${pack.id}/${slug}`)?.title ?? slug;
        for (const a of aliases) if (!aliasNamesItsProduct(a, title)) bad.push(`${pack.id}/${slug} "${a}"`);
      }
    }
  }
  eq(bad.join(', '), '', 'every vendor alias names its own product');

  const drawn = (q, opts) => { const r = finder.resolve(q, opts); return r.confident ? r.icon.id : null; };
  const vendor = /^(aws|azure|gcp)\//;
  for (const q of ['router', 'agent', 'agents', 'etl', 'object storage', 'block storage', 'directory', 'translation', 'vision', 'region',
    'model', 'notebook', 'chatbot', 'iam', 'waf', 'nat gateway', 'virtual machine', 'sql database', 'key vault', 'billing',
    'artifact registry', 'secret manager', 'text to speech', 'subnet', 'state machine']) {
    assert(!vendor.test(drawn(q) ?? ''), `"${q}" drew ${drawn(q)}`);
    assert(!/^brands\//.test(drawn(q) ?? ''), `"${q}" drew a company's logo, ${drawn(q)}`);
  }
  eq(drawn('router'), 'agents/router', 'a neutral router');
  eq(drawn('router', { packs: ['gcp'] }), 'gcp/cloud-router', 'a GCP spec\'s router is Cloud Router');
  for (const [q, id] of [['azure key vault', 'azure/key-vaults'], ['google cloud router', 'gcp/cloud-router'], ['aws glue', 'aws/aws-glue'],
    ['google text-to-speech', 'gcp/text-to-speech'], ['lambda', 'aws/aws-lambda'], ['s3', 'aws/amazon-simple-storage-service']]) {
    eq(drawn(q), id, `"${q}" names its product or its vendor`);
  }
  eq(drawn('azure lambda'), null, 'naming one vendor never takes another\'s mark');
});

// Two packs can ship marks with exactly the same title, and both then score 105,
// so the margin is nil and nothing is drawn. Every such tie needs a recorded
// judgement, and a new one must not appear unnoticed the way Azure's corrected
// Prometheus caption once did. `brands` is left out: it is the catch-all, ranked
// last by design, and the issue scopes it out (#75).
test('every exact-title tie is judged, and naming the stack settles it (#75)', () => {
  const key = JSON.parse(readFileSync(join(HERE, 'icon-queries.json'), 'utf8'));
  const judged = new Set(key.queries.map((r) => String(r[0]).toLowerCase()));
  const byTitle = new Map();
  for (const icon of finder.loadCatalog().icons.filter((i) => i.bytes === 'committed')) {
    const title = String(icon.title).toLowerCase();
    byTitle.set(title, [...(byTitle.get(title) ?? []), icon]);
  }
  const ties = [...byTitle].filter(([, g]) => new Set(g.map((i) => i.pack)).size > 1
    && !g.some((i) => i.pack === 'brands'));
  assert(ties.length > 0, 'no cross-pack title ties found, so this test proves nothing');

  // Naming a stack cannot settle a tie whose runner-up sits in that same pack:
  // Azure ships File beside Files, and primitives ships Monitor beside Desktop.
  const RUNNER_UP_IN_SAME_PACK = new Set(['file::azure', 'monitor::primitives']);

  const problems = [];
  for (const [title, group] of ties) {
    if (!judged.has(title)) {
      problems.push(`"${title}" ties ${group.map((i) => i.id).join(' and ')}, with no row in icon-queries.json`);
    }
    // A cloud vendor's mark loses a tie to the one vendor-neutral mark that
    // shares its title, so the neutral one draws with no stack named (#347).
    // Any other tie still needs the stack.
    const vendors = new Set(['aws', 'azure', 'gcp']);
    const neutral = group.filter((i) => !vendors.has(i.pack));
    const plain = finder.resolve(title);
    if (neutral.length === 1 && neutral.length < group.length) {
      // Unless a neutral runner-up is as close: primitives ships Desktop
      // beside Monitor, agents Orchestrator beside GitHub's Workflow.
      const rest = finder.search(title, { skip: (pack) => vendors.has(pack) || pack === 'brands' });
      const crowded = rest[1] && rest[0].best - rest[1].best < 15;
      if (crowded ? plain.confident : (!plain.confident || plain.icon.id !== neutral[0].id)) {
        problems.push(`"${title}" should draw the neutral ${neutral[0].id} with no stack named: ${plain.confident ? plain.icon.id : plain.reason}`);
      }
    } else if (plain.confident) {
      problems.push(`"${title}" is confident with no stack named, although ${group.length} packs share the title`);
    }
    for (const icon of group) {
      const r = finder.resolve(title, { packs: [icon.pack] });
      const settled = r.confident && r.icon.id === icon.id;
      const exception = RUNNER_UP_IN_SAME_PACK.has(`${title}::${icon.pack}`);
      if (exception && settled) problems.push(`"${title}" [${icon.pack}] settles now, so it is no longer an exception`);
      if (!exception && !settled) {
        problems.push(`"${title}" [${icon.pack}] does not settle on ${icon.id}: ${r.confident ? r.icon.id : r.reason}`);
      }
    }
  }
  assert(!problems.length, `${problems.length} problems:\n        ${problems.join('\n        ')}`);
});

// A search prints `<pack>/<slug>` as the thing to put in a spec, and the skill
// says to do exactly that - but the builder passed it to the text search like
// any free-text query. 752 of the 4,843 committed ids embedded another
// product's mark, 227 drew a plain box, and only 288 came back confidently
// right (#95). An exact id is now an instruction: it selects that row or
// nothing.
test('every exact catalog id embeds its own artwork (#95)', () => {
  const cat = finder.loadCatalog();
  const wrong = [];
  for (const icon of cat.icons) {
    const report = { used: [], missing: [], ambiguous: [], needsFetch: [] };
    const chosen = builder.resolveIcon({ kind: 'icon', icon: icon.id }, cat, report, null);
    // An exact id on a mark that ships no bytes still goes to needsFetch: a
    // licence we do not have is not fixed by drawing something else.
    if (icon.bytes === 'on-demand') {
      if (chosen) wrong.push(`${icon.id}: drew ${chosen.id} for a mark that ships no bytes`);
      else if (report.needsFetch[0]?.id !== icon.id) wrong.push(`${icon.id}: not reported to fetch`);
      continue;
    }
    if (!chosen) { wrong.push(`${icon.id}: drew a plain box`); continue; }
    if (chosen.id !== icon.id) { wrong.push(`${icon.id}: drew ${chosen.id}`); continue; }
    const uri = finder.styleSafeDataUri(chosen).replace(/^data:([^;,]+),/, 'data:$1;base64,');
    const { hash } = core.parseDataUri(uri);
    if (hash !== icon.sha256) wrong.push(`${icon.id}: embedded ${hash.slice(0, 12)}, catalog says ${icon.sha256.slice(0, 12)}`);
  }
  assert(cat.icons.length > 4000, `no catalog to check (${cat.icons.length} rows)`);
  assert(!wrong.length, `${wrong.length} of ${cat.icons.length} ids resolve to the wrong artwork:\n        ${wrong.slice(0, 10).join('\n        ')}`);
});

test('a build draws the mark each exact id names, and says so (#95)', () => {
  const cat = finder.loadCatalog();
  const ids = ['azure/advisor', 'databases/postgresql', 'streaming-orchestration/restate'];
  const { xml, report } = builder.buildDiagram({
    title: 'exact ids',
    nodes: [
      ...ids.map((id, i) => ({ id: `n${i}`, kind: 'icon', icon: id, label: id, col: i, row: 0 })),
      { id: 'od', kind: 'icon', icon: 'ai-frameworks/openai', label: 'OpenAI', col: 0, row: 1 },
    ],
  });
  eq(report.used.map((u) => u.id).join(','), ids.join(','), 'the report names the ids the spec asked for');
  eq(report.ambiguous.length, 0, 'an exact id is not ambiguous');
  eq(report.missing.length, 0, 'an exact id is not missing');
  for (const id of ids) {
    const payload = finder.styleSafeDataUri(cat.icons.find((i) => i.id === id)).replace(/^data:[^,]+,/, '');
    assert(xml.includes(payload), `${id}: its own artwork is not in the file`);
  }
  eq(report.needsFetch.map((f) => f.id).join(), 'ai-frameworks/openai', 'an exact on-demand id is reported to fetch');
  assert(!report.used.some((u) => u.query === 'ai-frameworks/openai'), 'an on-demand id must not be drawn');

  // A node that pins a pack the id does not belong to is a spec arguing with
  // itself. Searching the pinned pack for it is the same bug in miniature:
  // "aws" plus `databases/postgresql` scored Amazon RDS, confidently. It is
  // reported and drawn as a box instead.
  const clash = builder.buildDiagram({
    nodes: [{ id: 'n0', kind: 'icon', icon: 'databases/postgresql', pack: 'aws', label: 'Postgres', col: 0, row: 0 }],
  });
  assert(!clash.report.used.length, `a contradicted id drew ${clash.report.used[0]?.id} unattended`);
  eq(clash.report.missing.length, 1, 'a contradicted id is reported once');
  assert(/pack/.test(clash.report.missing[0].reason ?? ''), 'the report names the pack the id really lives in');
});

// The builder read an exact id as that entry since #95, but the search an
// agent checks an id with still searched it as text: `databases/postgresql`
// answered "weak match" with Amazon RDS first, and `data-platforms/tableau`,
// a catalogued on-demand mark, "No pack has it" (#443).
test('the search answers an exact id with that entry, in either spelling (#443, #440)', () => {
  const cat = finder.loadCatalog();
  const wrong = [];
  for (const icon of cat.icons) {
    for (const q of [icon.id, `drawio:${icon.id}`]) {
      const r = finder.resolve(q, { catalog: cat });
      if (!r.confident || r.icon.id !== icon.id) wrong.push(`${q}: ${r.confident ? r.icon.id : r.reason}`);
    }
  }
  assert(!wrong.length, `${wrong.length} exact ids answered as something else:\n        ${wrong.slice(0, 10).join('\n        ')}`);

  const ask = (...args) => JSON.parse(node('find-icon.mjs', [...args, '--compact']));
  const pg = ask('databases/postgresql');
  eq(pg.confident, true, 'an exact id is confident');
  eq(pg.resolved, 'databases/postgresql', 'and answers itself');
  eq(JSON.stringify(pg.node), '{"kind":"icon","icon":"databases/postgresql"}', 'with the node to copy');
  eq(ask('drawio:databases/postgresql').resolved, 'databases/postgresql', "Excalidraw's spelling answers the same entry");
  const tableau = ask('data-platforms/tableau');
  eq(tableau.resolved, 'data-platforms/tableau', 'a catalogued on-demand id is not "no pack has it"');
  assert(tableau.onDemand, 'and carries its on-demand note');
  eq(ask('postgres').resolved, 'databases/postgresql', 'a name still searches as before');

  // The builder refuses an id that contradicts its node's pack; so does the
  // search, rather than scoring Amazon RDS inside the pinned pack.
  const clash = ask('databases/postgresql', '--pack', 'aws');
  eq(clash.confident, false, 'an id outside the pinned pack is not confident');
  assert(!clash.choices?.some((c) => c.id.startsWith('aws/')), `and offers no AWS mark: ${JSON.stringify(clash.choices)}`);
});

// Excalidraw writes a shared mark as `drawio:<pack>/<slug>`, and Draw.io
// refused that spelling: `shared-icon-packs.spec.json`, built here, drew 3 of
// its 4 icons as boxes (#440). An Excalidraw library ref names no Draw.io
// mark at all, and searched as text it offered Icons8.
test('a build reads both spellings of a shared-pack id, and names an Excalidraw library ref (#440)', () => {
  const spec = JSON.parse(readFileSync(join(ROOT, 'skills/arkitect-excalidraw/assets/templates/shared-icon-packs.spec.json'), 'utf8'));
  const icons = spec.nodes.filter((n) => n.kind === 'icon');
  const { report } = builder.buildDiagram(spec);
  eq(report.missing.length, 0, `nothing is missing: ${JSON.stringify(report.missing)}`);
  eq(report.used.length, icons.length, 'every icon of the Excalidraw template draws');
  for (const n of icons.filter((x) => x.icon.startsWith('drawio:'))) {
    assert(report.used.some((u) => u.query === n.icon && u.id === n.icon.slice('drawio:'.length)), `${n.icon} draws the mark it names`);
  }

  const ref = builder.buildDiagram({ nodes: [{ id: 'a', kind: 'icon', icon: 'aws-architecture-icons:16', label: 'Lambda' }] }).report;
  eq(ref.used.length, 0, 'an Excalidraw library ref draws no Draw.io mark');
  eq(ref.missing.length, 1, 'it is reported');
  assert(/Excalidraw library/.test(ref.missing[0].reason ?? ''), `as an Excalidraw library item: ${JSON.stringify(ref.missing[0])}`);
  assert(!ref.missing[0].alternatives, 'with no other product offered in its place');
});

test('an on-demand icon refuses to produce bytes and hands back the command', () => {
  const cat = finder.loadCatalog();
  const icon = cat.icons.find((i) => i.id === 'ai-frameworks/openai');
  assert(icon, 'openai catalog entry');
  let threw = null;
  try { finder.dataUriFor(icon); } catch (e) { threw = e; }
  assert(threw, 'expected dataUriFor to refuse');
  assert(threw.message.includes(icon.fetch), 'error should name the fetch command');
});

// 122 of 158 on-demand entries once carried `--url <logo URL from ...>`, a
// sentence an agent cannot run. Only a pinned artwork file gets a command (#84).
test('only an on-demand entry with pinned artwork offers a fetch command; the rest say there is nothing to fetch (#84)', () => {
  const cat = finder.loadCatalog();
  const onDemand = cat.icons.filter((i) => i.bytes === 'on-demand');
  for (const i of onDemand) {
    const slug = i.id.slice(i.pack.length + 1);
    if (i.upstreamUrl) {
      eq(i.artwork, 'pinned', i.id);
      eq(i.fetch, command('drawio', 'logo', '--url', i.upstreamUrl, '--name', slug), `${i.id} fetch`);
    } else {
      eq(i.artwork, 'none pinned', i.id);
      assert(i.fetch === undefined, `${i.id} offers a command with nothing to download: ${i.fetch}`);
    }
  }
  for (const p of cat.packs) {
    const mine = onDemand.filter((i) => i.pack === p.id);
    eq(`${p.onDemand}/${p.onDemandPinned}`, `${mine.length}/${mine.filter((i) => i.artwork === 'pinned').length}`, `${p.id} on-demand/pinned`);
  }

  const pinned = cat.icons.find((i) => i.id === 'ai-frameworks/openai');
  const unpinned = cat.icons.find((i) => i.id === 'data-platforms/deltalake');
  assert(pinned.artwork === 'pinned' && unpinned.artwork === 'none pinned', 'fixture rows changed');
  let threw = null;
  try { finder.dataUriFor(unpinned); } catch (e) { threw = e; }
  assert(threw && /nothing to fetch/.test(threw.message) && threw.message.includes('https://delta.io/')
    && threw.message.includes('--file "<path>" --name deltalake') && !threw.message.includes('--url'), threw?.message);

  const variant = (query, id) => JSON.parse(node('find-icon.mjs', [query])).matches.flatMap((m) => m.variants).find((v) => v.id === id);
  const shownPinned = variant('openai', pinned.id);
  assert(shownPinned?.artwork === 'pinned' && shownPinned.fetch === pinned.fetch && !shownPinned.next, JSON.stringify(shownPinned));
  const shownUnpinned = variant('delta lake', unpinned.id);
  assert(shownUnpinned?.artwork === 'none pinned' && !shownUnpinned.fetch && /placeholder/.test(shownUnpinned.next), JSON.stringify(shownUnpinned));

  const { report } = builder.buildDiagram({
    nodes: [
      { id: 'a', kind: 'icon', icon: pinned.id, label: 'OpenAI', col: 0, row: 0 },
      { id: 'b', kind: 'icon', icon: unpinned.id, label: 'Delta Lake', col: 1, row: 0 },
    ],
  });
  const [a, b] = report.needsFetch;
  assert(a?.id === pinned.id && a.artwork === 'pinned' && a.fetch === pinned.fetch && !a.next, JSON.stringify(a));
  assert(b?.id === unpinned.id && b.artwork === 'none pinned' && !b.fetch && /nothing to fetch/.test(b.next), JSON.stringify(b));

  const listed = JSON.parse(node('find-icon.mjs', ['--list-packs'])).packs.find((p) => p.id === 'data-platforms');
  eq(`${listed.onDemand}/${listed.onDemandPinned}`, `${cat.packs.find((p) => p.id === 'data-platforms').onDemand}/`
    + `${cat.packs.find((p) => p.id === 'data-platforms').onDemandPinned}`, '--list-packs shows the pinned count');
  const index = readFileSync(join(SKILL, 'references', 'pack-index.md'), 'utf8');
  assert(!index.includes('<logo URL'), 'pack-index still offers a placeholder URL');
  const heading = `## ${cat.packs.find((p) => p.id === 'data-platforms').title}\n`;
  const start = index.indexOf(heading);
  const section = index.slice(start, index.indexOf('\n## ', start + 1));
  assert(start >= 0, `pack-index has no "${heading.trim()}" section`);
  assert(/\*Fetchable with your own permission \(\d+\)\.\*/.test(section) && /\*Nothing to fetch \(\d+\)\.\*/.test(section)
    && section.indexOf('Delta Lake') > section.indexOf('*Nothing to fetch'), 'pack-index separates the two kinds');
});

test('cell styles use the comma-only data URI form draw.io can parse', () => {
  const cat = finder.loadCatalog();
  for (const id of ['aws/aws-lambda', 'azure/storage-accounts', 'agents/memory', 'file-types/py']) {
    const icon = cat.icons.find((i) => i.id === id);
    assert(icon, `catalog entry ${id}`);
    const style = finder.styleFor(icon);
    assert(!style.includes(';base64,'), `${id}: style holds a semicolon that would split it`);
    const parsed = core.parseStyle(style);
    const data = core.parseDataUri(parsed.image);
    assert(data && data.bytes.length > 0, `${id}: embedded image does not decode`);
    eq(data.hash, icon.sha256, `${id}: embedded payload matches catalog hash`);
  }
});

test('every generated pack renders as a parseable SVG', () => {
  for (const id of ['agents', 'primitives', 'github', 'file-types']) {
    const entries = core.readLibrary(join(LIB_DIR, `${id}.drawio`));
    for (const e of entries) {
      const svg = e.dataUri && core.parseDataUri(e.dataUri);
      assert(svg && svg.mime === 'image/svg+xml', `${id}/${e.title}: not an SVG`);
      const text = svg.bytes.toString('utf8');
      assert(text.startsWith('<svg') && text.trimEnd().endsWith('</svg>'), `${id}/${e.title}: malformed SVG`);
    }
  }
});

test('a file-type band never renders under 8px, and a long extension takes a shorter band (#14)', () => {
  const glyph = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20H2z"/></svg>';
  const fontOf = (svg) => Number(/<text[^>]*font-size="([\d.]+)"/.exec(svg)[1]);
  const textOf = (svg) => /<text[^>]*>([^<]*)<\/text>/.exec(svg)[1];
  const refusal = (options) => {
    try { iconBuild.fileSheet(glyph, { colour: '#2496ED', ...options }); } catch (error) { return error.message; }
    return null;
  };

  eq(fontOf(iconBuild.fileSheet(glyph, { ext: 'py', colour: '#3776AB' })), 9, 'a short extension keeps 9px');
  const seven = iconBuild.fileSheet(glyph, { ext: 'parquet', colour: '#50ABF1' });
  assert(textOf(seven) === 'PARQUET' && fontOf(seven) >= iconBuild.MIN_BAND_FONT, 'seven capitals still fit at 8px or more');
  assert(/"DOCKERFILE" would render at 5\.65px, under 8px/.test(refusal({ ext: 'dockerfile' }) ?? ''), 'a ten-letter band is refused');
  assert(/under 8px/.test(refusal({ ext: 'py', band: 'abcdefgh' }) ?? ''), 'an eight-letter band is refused too');
  for (const band of ['', '  ']) assert(/"band" is empty/.test(refusal({ ext: 'py', band }) ?? ''), `band ${JSON.stringify(band)} accepted`);
  const docker = iconBuild.fileSheet(glyph, { ext: 'dockerfile', band: 'docker', colour: '#2496ED' });
  assert(textOf(docker) === 'DOCKER' && fontOf(docker) === 9, 'the band label replaces the extension at full size');

  const entries = core.readLibrary(join(LIB_DIR, 'file-types.drawio'));
  const svgOf = (e) => core.parseDataUri(e.dataUri).bytes.toString('utf8');
  for (const e of entries) assert(fontOf(svgOf(e)) >= iconBuild.MIN_BAND_FONT, `${e.title}: band at ${fontOf(svgOf(e))}px`);
  eq(textOf(svgOf(entries.find((e) => e.title === 'Docker file (.dockerfile)'))), 'DOCKER', 'committed dockerfile band');
  eq(textOf(svgOf(entries.find((e) => e.title === 'Excalidraw file (.excalidraw)'))), 'EXCALI', 'committed excalidraw band');
  for (const [query, title] of [['dockerfile', 'Docker file (.dockerfile)'], ['dot excalidraw', 'Excalidraw file (.excalidraw)'],
    ['excalidraw file', 'Excalidraw file (.excalidraw)']]) {
    const top = finder.search(query)[0];
    assert(top?.pack === 'file-types' && top.title === title, `${query} now finds ${top?.pack}/${top?.title}`);
  }
});

// ------------------------------------------------------------- contact sheets

const sheets = await import(`file://${join(SCRIPTS, 'contact-sheet.mjs').replace(/\\/g, '/')}`);
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake shot')]);

// Stands in for Chrome: fills the profile it was handed with the kind of files
// a real one leaves, then does whatever `shoot` says with the screenshot path.
function fakeChrome(calls, shoot) {
  const flag = (args, name) => args.find((a) => a.startsWith(`--${name}=`)).slice(name.length + 3);
  return (exe, args) => {
    const call = { profile: flag(args, 'user-data-dir'), shot: flag(args, 'screenshot'), html: fileURLToPath(args.at(-1)) };
    calls.push(call);
    assert(existsSync(call.html), 'the sheet HTML exists while Chrome runs');
    mkdirSync(call.profile, { recursive: true });
    for (const f of ['Cookies', 'History', 'Login Data']) writeFileSync(join(call.profile, f), 'private');
    shoot(call.shot);
  };
}

test('a contact sheet leaves only its PNG, and a failed shot keeps the old one (#44)', () => {
  const sheetDir = join(TMP, 'contact-sheets');
  mkdirSync(sheetDir, { recursive: true });
  const committed = join(sheetDir, 'file-types.png');
  const listing = () => readdirSync(sheetDir).sort().join(',');
  writeFileSync(committed, 'committed sheet');
  const before = listing();

  const calls = [];
  const ok = sheets.build('file-types', { png: true, sheetDir, chrome: 'chrome', runner: fakeChrome(calls, (shot) => writeFileSync(shot, PNG_BYTES)) });
  assert(ok.pngPath === committed && !ok.error && !ok.htmlPath, 'reports the PNG and no HTML');
  assert(readFileSync(committed).equals(PNG_BYTES), 'the new screenshot replaced the sheet');
  assert(!calls[0].profile.startsWith(ROOT) && !calls[0].html.startsWith(ROOT), 'profile and HTML live outside the repository');
  assert(!existsSync(dirname(calls[0].profile)), 'the scratch directory is removed');
  eq(listing(), before, 'nothing new beside the PNG');

  const failures = [
    ['Chrome crashes', (shot) => { throw new Error('boom'); }, /Chrome failed: boom/],
    ['Chrome times out', () => { throw Object.assign(new Error('spawnSync chrome ETIMEDOUT'), { code: 'ETIMEDOUT' }); }, /timed out/],
    ['no screenshot', () => {}, /without writing/],
    ['an empty screenshot', (shot) => writeFileSync(shot, ''), /not a PNG/],
    ['a screenshot that is not a PNG', (shot) => writeFileSync(shot, '<svg/>'), /not a PNG/],
  ];
  for (const [why, shoot, message] of failures) {
    writeFileSync(committed, 'committed sheet');
    const r = sheets.build('file-types', { png: true, sheetDir, chrome: 'chrome', runner: fakeChrome(calls, shoot) });
    assert(r.error && message.test(r.error) && !r.pngPath, `${why}: reported as "${r.error}"`);
    eq(readFileSync(committed, 'utf8'), 'committed sheet', `${why}: the previous sheet is untouched`);
    assert(!existsSync(dirname(calls.at(-1).profile)), `${why}: the scratch profile is removed`);
    eq(listing(), before, `${why}: nothing left beside the sheet`);
  }
});

test('the sheet HTML stays only when it is the output or --keep-html asks for it (#44)', () => {
  const sheetDir = join(TMP, 'contact-sheets-html');
  const html = join(sheetDir, 'file-types.html');
  const never = () => { throw new Error('Chrome must not run'); };

  const plain = sheets.build('file-types', { sheetDir, chrome: 'chrome', runner: never });
  assert(plain.htmlPath === html && existsSync(html) && !plain.pngPath, 'without --png the HTML is the sheet');
  rmSync(html);

  const kept = sheets.build('file-types', { png: true, keepHtml: true, sheetDir, chrome: 'chrome', runner: fakeChrome([], (shot) => writeFileSync(shot, PNG_BYTES)) });
  assert(kept.pngPath && kept.htmlPath === html && existsSync(html), '--keep-html keeps it beside the PNG');
  rmSync(html);

  const noChrome = sheets.build('file-types', { png: true, sheetDir, chrome: null, runner: never });
  assert(noChrome.htmlPath === html && existsSync(html) && !noChrome.error && /no Chrome/.test(noChrome.note), 'no Chrome falls back to the HTML');

  eq(sheets.staleProfile(sheetDir), null, 'no legacy profile reported when there is none');
  mkdirSync(join(sheetDir, '.shot'));
  eq(sheets.staleProfile(sheetDir), join(sheetDir, '.shot'), 'a legacy profile is reported');
  assert(existsSync(join(sheetDir, '.shot')), 'and never deleted');
});

test('a review record pins each verdict to the artwork it saw, and an unseen entry stays unchecked (#18)', () => {
  const recordDir = join(TMP, 'reviews');
  mkdirSync(recordDir, { recursive: true });
  const fresh = sheets.reviewStatus('file-types', { recordDir });
  assert(fresh.rows.length > 4 && fresh.unchecked.length === fresh.rows.length && fresh.ok.length === 0,
    'with no record, every entry is unchecked');

  const [a, b, c, d] = fresh.rows;
  writeFileSync(join(recordDir, 'file-types.json'), JSON.stringify({ entries: {
    [a.id]: { sha256: a.sha256, verdict: 'ok' },
    [b.id]: { sha256: '0'.repeat(64), verdict: 'ok' },
    [c.id]: { sha256: c.sha256, verdict: 'mismatch', note: 'wears another mark' },
    [d.id]: { sha256: d.sha256, verdict: 'looks fine' },
    'file-types/gone': { sha256: a.sha256, verdict: 'ok' },
  } }));
  const s = sheets.reviewStatus('file-types', { recordDir });
  eq(s.ok.join(), a.id, 'a row at the current hash counts');
  eq(s.stale.join(), b.id, 'a row for artwork that has changed since is stale, not ok');
  eq(s.mismatch.join(), c.id, 'a recorded mismatch stays visible');
  eq(s.unknown.join(), d.id, 'a verdict outside ok/mismatch is not taken as a pass');
  eq(s.orphaned.join(), 'file-types/gone', 'a row for an id that no longer ships is orphaned');
  eq(s.unchecked.length, s.rows.length - 4, 'everything else is unchecked');
});

test('review pages cover every entry, 54 to a page, and write only under review/ (#18)', () => {
  const sheetDir = join(TMP, 'contact-sheets-review');
  const recordDir = join(TMP, 'reviews-none');
  const calls = [];
  const pages = [];
  const shoot = (shot) => { pages.push(readFileSync(calls.at(-1).html, 'utf8')); writeFileSync(shot, PNG_BYTES); };
  const out = sheets.buildReview('azure', { sheetDir, recordDir, chrome: 'chrome', runner: fakeChrome(calls, shoot) });

  eq(out.pageCount, Math.ceil(out.status.rows.length / 54), 'pages of 54');
  eq(out.pages.map((p) => p.page).join(), Array.from({ length: out.pageCount }, (_, i) => i + 1).join(), 'every page is rendered');
  eq(pages.map((h) => h.split('<figure').length - 1).reduce((x, y) => x + y, 0), out.status.rows.length, 'every entry is on a page once');
  eq(out.pages.at(-1).last, out.status.rows.at(-1).index, 'the last page ends on the last entry');
  const first = out.status.rows[0];
  assert(pages[0].includes(first.id) && pages[0].includes(first.sha256.slice(0, 12)) && pages[0].includes('unchecked'),
    'a tile names its id, its hash and its review state');
  eq(readdirSync(sheetDir).join(), 'review', 'nothing is written beside the committed sheets');
  eq(readdirSync(join(sheetDir, 'review')).length, out.pageCount, 'one PNG per page');
  assert(calls.every((c) => !existsSync(dirname(c.profile))), 'every scratch profile is removed');

  const one = sheets.buildReview('azure', { page: 2, sheetDir, recordDir, chrome: 'chrome', runner: fakeChrome([], (shot) => writeFileSync(shot, PNG_BYTES)) });
  eq(one.pages.map((p) => `${p.page}:${p.first}`).join(), '2:54', '--page renders just that page');
  for (const page of [0, out.pageCount + 1, 1.5, Number.NaN]) {
    let error = null;
    try { sheets.buildReview('azure', { page, sheetDir, recordDir, chrome: 'chrome', runner: () => { throw new Error('Chrome must not run'); } }); } catch (e) { error = e; }
    assert(error && /there is no page/.test(error.message), `page ${page} is refused before anything renders`);
  }

  const htmlOnly = sheets.buildReview('azure', { page: 1, sheetDir: join(TMP, 'contact-sheets-review-html'), recordDir, chrome: null });
  assert(htmlOnly.pages[0].htmlPath && existsSync(htmlOnly.pages[0].htmlPath) && !htmlOnly.pages[0].pngPath, 'no Chrome falls back to the HTML page');
});

test('two Azure marks sharing a name and a folder are told apart by file number, and keep their old caption (#18)', () => {
  const cat = JSON.parse(readFileSync(join(SKILL, 'references', 'icon-catalog.json'), 'utf8'));
  const row = (id) => cat.icons.find((i) => i.id === id);
  for (const [id, title, formerly, other] of [
    ['azure/workspaces-compute', 'Workspaces (00400)', 'workspaces compute', 'azure/workspaces'],
    ['azure/load-balancer-hub-networking', 'Load Balancer Hub (029029174)', 'load balancer hub networking', 'azure/load-balancer-hub'],
  ]) {
    const r = row(id);
    eq(r?.title, title, `${id} is captioned by Microsoft's file number`);
    assert(r.aliases.includes(formerly), `${id} still answers to "${formerly}"`);
    assert(row(other) && row(other).sha256 !== r.sha256, `${other} is a different mark`);
    eq(dirname(r.upstreamId), dirname(row(other).upstreamId), `${id} and ${other} come from the same folder`);
  }
  eq(row('azure/multifactor-authentication-security')?.title, 'Multifactor Authentication (Security)',
    'a pair from different folders keeps its folder as the suffix');
});

test('Azure captions Microsoft misspelled or ran together are corrected, and the upstream spelling still resolves (#18)', () => {
  const cat = JSON.parse(readFileSync(join(SKILL, 'references', 'icon-catalog.json'), 'utf8'));
  const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const [id, title, upstream] of [
    ['azure/promethus', 'Azure Monitor Managed Service for Prometheus', 'Promethus'],
    ['azure/entra-privleged-identity-management', 'Entra Privileged Identity Management', 'Entra Privleged Identity Management'],
    ['azure/defender-programable-board', 'Defender Programmable Board', 'Defender Programable Board'],
    ['azure/azure-a', 'Azure', 'Azure a'],
    ['azure/azureattestation', 'Azure Attestation', 'AzureAttestation'],
    ['azure/extendedsecurityupdates', 'Extended Security Updates', 'ExtendedSecurityUpdates'],
    ['azure/machinesazurearc', 'Machines Azure Arc', 'MachinesAzureArc'],
    ['azure/vpnclientwindows', 'VPN Client Windows', 'VPNClientWindows'],
    ['azure/windows10-core-services', 'Windows 10 Core Services', 'Windows10 Core Services'],
    ['azure/web-application-firewall-policies-waf', 'Web Application Firewall Policies (WAF)', 'Web Application Firewall Policies(WAF)'],
  ]) {
    const r = cat.icons.find((i) => i.id === id);
    eq(r?.title, title, `${id} keeps its id and reads "${title}"`);
    assert(r.aliases.some((a) => squash(a) === squash(upstream)), `${id} still answers to Microsoft's "${upstream}"`);
  }
});

// A pack with a record is a reviewed pack: a new or changed mark cannot ship
// into it unreviewed. Every pack must have one, the catch-all included (#18, #73, #81, #72).
test('every shipped mark in every pack has been reviewed at the artwork that ships (#18, #72, #73, #81)', () => {
  const recordDir = join(SKILL, 'assets', 'libraries', 'reviews');
  const reviewed = readdirSync(recordDir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).sort();
  for (const { id } of finder.loadCatalog().packs) {
    assert(reviewed.includes(id), `${id} has no review record`);
  }
  for (const pack of reviewed) {
    const s = sheets.reviewStatus(pack);
    const open = [
      ...s.unchecked.map((id) => `${id}: unchecked`), ...s.stale.map((id) => `${id}: artwork changed since review`),
      ...s.mismatch.map((id) => `${id}: recorded mismatch`), ...s.unknown.map((id) => `${id}: unknown verdict`),
      ...s.orphaned.map((id) => `${id}: record row for an id that no longer ships`),
    ];
    assert(s.rows.length > 0 && s.ok.length === s.rows.length && open.length === 0,
      `${pack}: ${open.length} open (contact-sheet.mjs --pack ${pack} --review):\n        ${open.slice(0, 20).join('\n        ')}`);
  }
});

// Amazon's and Google's file names drop the punctuation their product names
// carry ("AWS X Ray", "Speech to Text"). The corrected caption resolves, the
// upstream spelling still does, and neither moves to another mark (#73).
test('AWS and Google Cloud captions their file names mangled are corrected, and the upstream spelling still resolves (#73)', () => {
  const cat = finder.loadCatalog();
  const title = (id) => cat.icons.find((i) => i.id === id)?.title;
  for (const [id, caption, upstream] of [
    ['aws/aws-x-ray', 'AWS X-Ray', 'aws x ray'], ['aws/aws-repost', 'AWS re:Post', 'aws repost'],
    ['aws/aws-site-to-site-vpn', 'AWS Site-to-Site VPN', 'aws site to site vpn'],
    ['aws/amazon-fsx-for-wfs', 'Amazon FSx for Windows File Server', 'fsx for wfs'],
    ['aws/aws-parallel-cluster', 'AWS ParallelCluster', 'aws parallel cluster'],
    ['gcp/identity-aware-proxy', 'Identity-Aware Proxy', 'identity aware proxy'],
    ['gcp/beyondcorp', 'BeyondCorp', 'beyondcorp'], ['gcp/speech-to-text', 'Speech-to-Text', 'speech to text'],
  ]) {
    eq(title(id), caption, id);
    // "Speech-to-Text" is all generic words, which draw Google's mark only
    // with Google's stack named (#347).
    const opts = id === 'gcp/speech-to-text' ? { packs: ['gcp'] } : {};
    for (const q of [caption, upstream]) {
      const r = finder.resolve(q, opts);
      assert(r.confident && r.icon.id === id, `"${q}" should resolve to ${id}, got ${r.icon?.id} (${r.reason})`);
    }
  }
  // Oracle's own spelling now ranks Amazon's mark first rather than Azure's, but
  // "Oracle Database" scores too close behind for it to resolve on its own.
  eq(title('aws/oracle-database-at-aws'), 'Oracle Database@AWS', 'aws/oracle-database-at-aws');
  eq(finder.resolve('Oracle Database@AWS').icon?.id, 'aws/oracle-database-at-aws', 'Oracle Database@AWS ranks first');
  assert(finder.resolve('oracle database at aws').confident, 'the upstream spelling still resolves');
});

// ------------------------------------------------------------- generation

const SPEC = join(SKILL, 'assets', 'templates', 'starter-architecture.spec.json');
const OUT = join(TMP, 'generated.drawio');

// Agents read the committed examples, and their PNGs, before writing a spec, so
// a stale one teaches the wrong output. Draw.io output is deterministic, so each
// committed file must be exactly what its spec builds today (#50). A two-page
// example ships one PNG per page, named as `render --all` names them (#184).
test('every committed Draw.io template is exactly what its spec builds (#50)', () => {
  const dir = join(SKILL, 'assets', 'templates');
  const names = readdirSync(dir).filter((f) => f.endsWith('.spec.json')).map((f) => f.slice(0, -'.spec.json'.length));
  assert(names.includes('starter-architecture') && names.includes('as-is-to-be'), `templates: ${names.join(', ')}`);
  for (const name of names) {
    const build = () => builder.buildDiagram(JSON.parse(readFileSync(join(dir, `${name}.spec.json`), 'utf8'))).xml;
    const xml = build();
    eq(build(), xml, `${name}: two builds of the same spec are identical`);
    const pages = (xml.match(/<diagram /g) ?? []).length;
    const pngs = pages === 1 ? [`${name}.png`] : Array.from({ length: pages }, (_, n) => `${name}.p${n}.png`);
    for (const png of pngs) assert(existsSync(join(dir, png)), `${png} ships beside the example`);
    const committed = readFileSync(join(dir, `${name}.drawio`), 'utf8');
    if (xml === committed) continue;
    const a = committed.split('\n');
    const b = xml.split('\n');
    let line = a.findIndex((l, i) => l !== b[i]);
    if (line === -1) line = Math.min(a.length, b.length);
    const cell = /<mxCell id="([^"]+)"/.exec(a[line] ?? b[line] ?? '')?.[1];
    const column = [...(a[line] ?? '')].findIndex((c, i) => c !== (b[line] ?? '')[i]) + 1;
    throw new Error(`${name}.drawio is stale: line ${line + 1}${cell ? `, cell "${cell}"` : ''}, column ${column} differs from a fresh build. `
      + `Rebuild it (node bin/arkitect.mjs drawio build skills/arkitect-drawio/assets/templates/${name}.spec.json --out <tmp> --defaults), `
      + `copy it over, and re-render ${pngs.join(' and ')} in the same pull request.`);
  }
});

// ------------------------------------------------------------- per-install style (#89)

const OWN_STORE = join(process.env.ARKITECT_HOME, 'drawio');
const OVERRIDES = join(OWN_STORE, 'style-overrides.json');
const COMMITTED_STARTER = join(SKILL, 'assets', 'templates', 'starter-architecture.drawio');
const clearStore = () => rmSync(process.env.ARKITECT_HOME, { recursive: true, force: true });
const plantOverride = (value) => {
  mkdirSync(OWN_STORE, { recursive: true });
  writeFileSync(OVERRIDES, typeof value === 'string' ? value : JSON.stringify(value));
};
const buildCli = (...args) => spawnSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), ...args], { encoding: 'utf8' });
const toolCli = (script, ...args) => spawnSync(process.execPath, [join(SCRIPTS, script), ...args], { encoding: 'utf8' });
const SQL_QUERY_LOOK = { stroke: '#7A00CC', dashed: 0, width: 2, meaning: 'SQL query' };
const PERSONAL = {
  schemaVersion: 1,
  engine: 'drawio',
  tokens: { rounded: 1, noteFill: '#FFF4CC' },
  edgeKinds: {
    flow: { meaning: 'trigger' },
    query: SQL_QUERY_LOOK,
  },
};

test('the style store lives outside the plugin, and ARKITECT_HOME moves it (#89)', () => {
  const env = { ...process.env };
  delete env.ARKITECT_HOME;
  const home = store.arkitectHome(env);
  eq(home, join(osHome, '.arkitect'), 'the default is <home>/.arkitect');
  // Outside means `..` - or, when the checkout and the home directory are on
  // different Windows drives (the checkout on D: and the home directory on C:,
  // as on a CI runner), an absolute path, which is what relative() returns
  // across drives.
  const fromPlugin = relative(ROOT, home);
  assert(fromPlugin.startsWith('..') || isAbsolute(fromPlugin), `the default store is not inside the plugin, so an update cannot wipe it (${fromPlugin})`);
  eq(store.arkitectHome({ ARKITECT_HOME: '' }), join(osHome, '.arkitect'), 'an empty ARKITECT_HOME counts as unset');
  eq(store.engineStore('drawio', { ARKITECT_HOME: TMP }), join(TMP, 'drawio'), 'ARKITECT_HOME replaces <home>/.arkitect');
  eq(styleTokens.overridesPath({ ARKITECT_HOME: TMP }), join(TMP, 'drawio', 'style-overrides.json'), 'the override sits in the drawio store');
  let threw = false;
  try { store.engineStore('visio'); } catch { threw = true; }
  assert(threw, 'an unknown engine is refused');
});

test('without an override every build is the shipped house style, byte for byte (#89)', () => {
  clearStore();
  const spec = JSON.parse(readFileSync(SPEC, 'utf8'));
  const committed = readFileSync(COMMITTED_STARTER, 'utf8');
  eq(builder.buildDiagram(spec, { style: styleTokens.resolveStyle() }).xml, committed, 'the house style handed over explicitly draws the committed example');
  const style = styleTokens.loadStyle();
  eq(style.source, 'defaults', 'an empty store means the house style');
  eq(JSON.stringify(style.tokens), JSON.stringify(builder.T), 'every token is the shipped one');
  eq(builder.buildDiagram(spec, { style }).xml, committed, 'and draws the committed example');
  const out = join(TMP, 'no-override.drawio');
  const r = buildCli(SPEC, '--out', out);
  eq(r.status, 0, `build: ${r.stderr}`);
  eq(r.stderr, '', 'no warning');
  eq(readFileSync(out, 'utf8'), committed, 'the CLI with no override draws the committed example');
  const report = JSON.parse(r.stdout);
  eq(report.style.source, 'defaults', 'the report says the house style drew it');
  // --print-style already gave the house style's kinds; a rebuild loop
  // repeated them in every report (#386).
  eq(report.style.edgeKinds, undefined, 'and leaves the kinds to --print-style');
});

// A committed example is shared: it must build the same on a maintainer's
// machine with a personal override as on CI with none (#50). buildDiagram()
// never reads the store, and the CLI's --defaults skips it.
test('the committed starter builds exactly even with a personal override on the machine (#50, #89)', () => {
  clearStore();
  plantOverride(PERSONAL);
  const committed = readFileSync(COMMITTED_STARTER, 'utf8');
  eq(builder.buildDiagram(JSON.parse(readFileSync(SPEC, 'utf8'))).xml, committed, 'buildDiagram() ignores the store');
  const forced = join(TMP, 'forced-defaults.drawio');
  const r = buildCli(SPEC, '--out', forced, '--defaults');
  eq(r.status, 0, `--defaults build: ${r.stderr}`);
  eq(readFileSync(forced, 'utf8'), committed, '--defaults draws the committed example although an override is present');
  eq(JSON.parse(r.stdout).style.reason, '--defaults', 'and says why');
  const personal = join(TMP, 'personal.drawio');
  const p = buildCli(SPEC, '--out', personal);
  eq(p.status, 0, `personal build: ${p.stderr}`);
  assert(readFileSync(personal, 'utf8') !== committed, 'without --defaults the override is picked up automatically');
  eq(JSON.parse(p.stdout).style.source, 'override', 'and the report says so');
  eq(JSON.parse(p.stdout).style.edgeKinds.flow, 'trigger', 'naming each kind by its meaning on this install (#386)');
  clearStore();
});

test('an override restyles tokens and kinds, adds a kind, and never outranks the spec (#89)', () => {
  const style = styleTokens.resolveStyle({ ...PERSONAL, tokens: { ...PERSONAL.tokens, colPitch: 500 } });
  eq(style.source, 'override', 'a valid override applies');
  eq(style.overridden.join(','), 'tokens.rounded,tokens.noteFill,tokens.colPitch,edgeKinds.flow.meaning,edgeKinds.query',
    'overridden names every value it changed');
  const spec = {
    title: 'Styled', titleColor: '#123456', layout: { colPitch: 400 },
    boundaries: [{ id: 'zone', label: 'Zone', col: 0, row: 0, cols: 3 }],
    nodes: [
      { id: 'a', kind: 'box', label: 'A', col: 0, row: 0, parent: 'zone' },
      { id: 'b', kind: 'box', label: 'B', col: 1, row: 0, parent: 'zone' },
      { id: 'c', kind: 'box', label: 'C', col: 2, row: 0, parent: 'zone' },
      { id: 'n', kind: 'note', label: 'Note', col: 0, row: 1 },
    ],
    edges: [
      { from: 'a', to: 'b', kind: 'flow' },
      { from: 'b', to: 'c', kind: 'query' },
      { from: 'a', to: 'c', kind: 'error' },
    ],
  };
  const { xml, report } = builder.buildDiagram(spec, { style });
  eq(report.unknownKinds.length, 0, 'a kind the override adds is a known kind');
  eq(report.style.source, 'override', 'the report names the style');
  assert(xml.includes('<mxCell id="a" value="A" style="rounded=1;'), 'boxes take the rounded token');
  assert(xml.includes('<mxCell id="zone" value="Zone" style="rounded=1;'), 'scopes take the rounded token');
  assert(xml.includes('fillColor=#FFF4CC;'), 'notes take the note fill token');
  assert(xml.includes('value="trigger"'), 'the legend gives flow its overridden meaning');
  assert(xml.includes('value="SQL query"') && xml.includes('value="failure or exception path"'),
    'the new kind joins the legend, and error keeps its own meaning');
  assert(xml.includes('strokeColor=#7A00CC;strokeWidth=2;dashed=0;'), 'the new kind draws in its own stroke');
  assert(xml.includes('fontColor=#123456;'), 'a colour the spec sets still wins');
  const geometryOf = (x, id) => new RegExp(`<mxCell id="${id}" [^>]*><mxGeometry x="(-?\\d+)"`).exec(x)?.[1];
  const houseStyle = builder.buildDiagram(spec).xml;
  eq(geometryOf(xml, 'b'), geometryOf(houseStyle, 'b'), 'the spec layout pitch still wins over an overridden pitch');
});

// An override is named values only; a raw style string, or a value that would
// break a cell, is refused - and never echoed when it is a legend's free text.
// Icon choice is not a token, so no override can reach it (invariant 4).
test('an override is checked field by field, and a bad one is ignored whole (#89)', () => {
  const base = { schemaVersion: 1, engine: 'drawio' };
  const kind = { stroke: '#7A00CC', dashed: 0, width: 2, meaning: 'SQL query' };
  const cases = [
    [{ ...base, tokens: { rounded: 2 } }, 'tokens.rounded: expected 0 or 1'],
    [{ ...base, tokens: { text: 'red' } }, 'tokens.text: expected a #RRGGBB colour'],
    [{ ...base, tokens: { shadow: 1 } }, 'tokens.shadow: not a style token'],
    [{ ...base, tokens: { box: 'rounded=1;shadow=1' } }, 'tokens.box: not a style token'],
    [{ ...base, tokens: { icon: 'aws/amazon-s3' } }, 'tokens.icon: not a style token'],
    [{ ...base, tokens: { scopeDashPattern: '8 8;shadow=1' } }, 'tokens.scopeDashPattern: expected a dash pattern'],
    [{ ...base, tokens: { colPitch: 100 } }, 'tokens.colPitch: 100 leaves less than 40px'],
    [{ ...base, edgeKinds: { query: { stroke: '#CC0000' } } }, 'a new kind needs all of stroke, dashed, width and meaning'],
    [{ ...base, edgeKinds: { Query: kind } }, 'a kind name is lower-case'],
    [{ ...base, edgeKinds: { constructor: { meaning: 'x' } } }, 'edgeKinds.constructor: a new kind needs all'],
    [{ ...base, edgeKinds: { flow: { meaning: 'x'.repeat(61) } } }, 'edgeKinds.flow.meaning: expected one line of 1 to 60 characters'],
    [{ ...base, edgeKinds: { flow: { style: 'dashed=1' } } }, 'edgeKinds.flow.style: not an edge kind field'],
    [{ schemaVersion: 2, engine: 'drawio' }, 'schemaVersion: expected 1'],
    [{ schemaVersion: 1, engine: 'excalidraw' }, 'engine: expected "drawio"'],
    [{ ...base, extra: true }, 'extra: not a field an override carries'],
    [[], 'expected a JSON object'],
  ];
  for (const [raw, expected] of cases) {
    const errors = styleTokens.validateOverrides(raw);
    assert(errors.some((e) => e.includes(expected)), `expected "${expected}", got: ${errors.join('; ')}`);
    const resolved = styleTokens.resolveStyle(raw);
    assert(resolved.source === 'defaults' && resolved.errors.length && resolved.overridden.length === 0,
      `a bad override is ignored whole: ${expected}`);
    eq(JSON.stringify(resolved.tokens), JSON.stringify(builder.T), `and every token is the house style's: ${expected}`);
    assert(!errors.some((e) => e.includes('xxxxxxxxxx')), 'a legend meaning is never echoed');
  }
  eq(styleTokens.validateOverrides({ ...base, tokens: { ...builder.T }, edgeKinds: { query: kind } }).length, 0,
    'every shipped value, and a whole new kind, is itself a valid override');
});

test('a broken override warns once, and the build draws the house style (#89)', () => {
  for (const [label, content] of [
    ['bad JSON', '{"schemaVersion":1,'],
    ['bad value', JSON.stringify({ schemaVersion: 1, engine: 'drawio', tokens: { rounded: 5 } })],
  ]) {
    clearStore();
    plantOverride(content);
    const out = join(TMP, `broken-override-${label.replace(' ', '-')}.drawio`);
    const r = buildCli(SPEC, '--out', out);
    eq(r.status, 0, `${label}: the build still succeeds (${r.stderr})`);
    eq(r.stderr.trim().split('\n').length, 1, `${label}: one warning line`);
    assert(r.stderr.startsWith('warning: ignoring'), `${label}: the warning says what was ignored`);
    const report = JSON.parse(r.stdout);
    eq(report.style.source, 'defaults', `${label}: the house style drew it`);
    assert(report.style.errors.length > 0, `${label}: the report lists the problems`);
    eq(readFileSync(out, 'utf8'), readFileSync(COMMITTED_STARTER, 'utf8'), `${label}: exactly the house-style output`);
  }
  clearStore();
});

test('--print-style shows the style a build would use, and writes nothing (#89)', () => {
  clearStore();
  plantOverride(`﻿${JSON.stringify(PERSONAL)}`);
  const r = buildCli('--print-style');
  eq(r.status, 0, `--print-style: ${r.stderr}`);
  const shown = JSON.parse(r.stdout);
  eq(shown.source, 'override', 'a byte-order mark does not make the override unreadable');
  eq(shown.edgeKinds.query, 'SQL query', 'a kind the override added is its meaning');
  eq(JSON.stringify(shown.overridden['edgeKinds.query']), JSON.stringify(SQL_QUERY_LOOK), 'and its look is under overridden, where it differs from the house style');
  eq(shown.edgeKinds.flow, 'trigger', 'one whose meaning alone changed is its meaning');
  eq(shown.overridden['edgeKinds.flow.meaning'], 'trigger', 'which overridden lists too');
  eq(shown.edgeKinds.error, 'failure or exception path', 'shipped kinds, by meaning');
  eq(shown.overridden['tokens.rounded'], 1, 'each overridden token with its value');
  assert(!('tokens' in shown) && !('store' in shown), 'and nothing the override left alone');
  const full = JSON.parse(buildCli('--print-style', '--verbose').stdout);
  eq(full.store, OWN_STORE, '--verbose names the store');
  eq(full.edgeKinds.query.meaning, 'SQL query', '--verbose has every active kind, in full');
  eq(full.edgeKinds.error.meaning, 'failure or exception path', 'shipped kinds included');
  eq(full.tokens.rounded, 1, 'every token');
  eq(full.overridden.includes('tokens.rounded'), true, 'and overridden as the list of names it always was');
  eq(JSON.parse(buildCli('--print-style', '--defaults').stdout).source, 'defaults', '--defaults shows the house style');
  const plain = buildCli('--print-style', '--defaults').stdout;
  assert(Buffer.byteLength(plain) < 400, `the house style prints ${Buffer.byteLength(plain)} bytes, which is not under 400 (#481)`);
  eq(Object.keys(JSON.parse(plain)).join(), 'source,reason,file,overridden,errors,edgeKinds', 'and is the source, what it changed and each kind');
  assert(Object.values(JSON.parse(plain).edgeKinds).every((m) => typeof m === 'string'), 'every kind is its meaning');
  const stray = join(TMP, 'print-style-stray.drawio');
  for (const bad of [[SPEC, '--print-style'], ['--print-style', '--out', stray]]) {
    eq(buildCli(...bad).status, 2, `${bad.join(' ')} is a usage error`);
  }
  assert(!existsSync(stray), 'nothing was written');
  // A shipped kind whose look changed: the new value is under overridden, and the kind is still its meaning.
  plantOverride({ schemaVersion: 1, engine: 'drawio', edgeKinds: { flow: { stroke: '#7A00CC' } } });
  const restyled = JSON.parse(buildCli('--print-style').stdout);
  eq(restyled.overridden['edgeKinds.flow.stroke'], '#7A00CC', 'the changed look of a shipped kind is listed with its new value');
  eq(restyled.edgeKinds.flow, 'primary data or control flow', 'and the kind is still its meaning');
  clearStore();
});

test('learning writes your record to the store, and elsewhere only by --out (#89)', () => {
  clearStore();
  const shipped = join(SKILL, 'references', 'source-analysis.json');
  const before = readFileSync(shipped);
  const r = toolCli('build-knowledge.mjs', '--sources', COMMITTED_STARTER);
  eq(r.status, 0, `learn: ${r.stderr}`);
  const record = JSON.parse(readFileSync(join(OWN_STORE, 'source-analysis.json'), 'utf8'));
  assert(Array.isArray(record.tokens.rounded) && record.tokens.rounded[0].value === '0', 'the record tallies corner rounding');
  eq(JSON.parse(readFileSync(join(OWN_STORE, 'sources.json'), 'utf8')).files[0], COMMITTED_STARTER, 'the designated paths stay beside it, in the store');
  assert(before.equals(readFileSync(shipped)), 'the shipped record is untouched');
  const elsewhere = join(TMP, 'maintainer', 'record.json');
  eq(toolCli('build-knowledge.mjs', '--sources', COMMITTED_STARTER, '--out', elsewhere).status, 0, '--out builds a record elsewhere');
  assert(existsSync(elsewhere) && !existsSync(join(TMP, 'maintainer', 'sources.json')), '--out writes the record where it is told, and no paths beside it');
  clearStore();
});

// `learn --sources x --help` used to ignore the --help, do the learn, and
// replace a record the caller only meant to read the usage for (#151).
test('learning checks its arguments before it reads or writes anything (#151)', () => {
  clearStore();
  mkdirSync(OWN_STORE, { recursive: true });
  const record = join(OWN_STORE, 'source-analysis.json');
  const sources = join(OWN_STORE, 'sources.json');
  const sentinel = () => {
    writeFileSync(record, 'SENTINEL-RECORD');
    writeFileSync(sources, 'SENTINEL-SOURCES');
  };
  const untouched = (what) => {
    eq(readFileSync(record, 'utf8'), 'SENTINEL-RECORD', `${what}: the record is untouched`);
    eq(readFileSync(sources, 'utf8'), 'SENTINEL-SOURCES', `${what}: the source list is untouched`);
  };

  for (const args of [
    ['--sources', COMMITTED_STARTER, '--help'],
    ['--help', '--sources', COMMITTED_STARTER],
    ['--sources', COMMITTED_STARTER, '--merge', '-h'],
  ]) {
    sentinel();
    const r = toolCli('build-knowledge.mjs', ...args);
    eq(r.status, 0, `${args.join(' ')} exits 0`);
    assert(r.stdout.includes('usage: build-knowledge.mjs'), `${args.join(' ')} prints the usage`);
    assert(!r.stdout.includes('source-analysis v'), `${args.join(' ')} does not learn`);
    untouched(args.join(' '));
  }

  for (const [args, said] of [
    [['--sources', COMMITTED_STARTER, '--nope'], 'unknown option --nope'],
    [['--sources', COMMITTED_STARTER, '--out'], '--out needs a value'],
    [['--sources', COMMITTED_STARTER, '--out', 'a', '--out', 'b'], '--out given more than once'],
    [['--sources', '--merge'], '--sources needs at least one value'],
    [['--merge'], '--sources needs at least one file'],
    [['stray.drawio', '--sources', COMMITTED_STARTER], 'unexpected argument stray.drawio'],
    [['--sources', join(TMP, 'not-here.drawio')], 'no such file'],
  ]) {
    sentinel();
    const r = toolCli('build-knowledge.mjs', ...args);
    eq(r.status, 2, `${args.join(' ')} is a usage error`);
    assert(r.stderr.includes(said), `${args.join(' ')} says "${said}", got "${r.stderr.trim()}"`);
    untouched(args.join(' '));
  }

  // The commands that are supposed to work still do.
  clearStore();
  eq(toolCli('build-knowledge.mjs', '--sources', COMMITTED_STARTER).status, 0, 'a plain learn still works');
  eq(toolCli('build-knowledge.mjs', '--sources', COMMITTED_STARTER, '--merge').status, 0, 'and --merge still works');
  eq(JSON.parse(readFileSync(join(OWN_STORE, 'source-analysis.json'), 'utf8')).version, 2, 'the merge counted as a second version');
  clearStore();
});

test('findings: --derive reads four tokens, --add is checked, and an agent finding holds its target (#89)', () => {
  const record = {
    version: 3,
    conventions: [{ id: 'type-scale', evidence: { total: 155 } }],
    tokens: {
      fontSize: [{ value: '14', count: 120 }, { value: '18', count: 30 }, { value: '12', count: 5 }],
      fontColor: [{ value: '#ffffff', count: 30 }, { value: '#232f3e', count: 3 }],
      rounded: [{ value: '0', count: 200 }, { value: '1', count: 10 }],
    },
  };
  const { derived, skipped } = findingsTool.deriveFindings(record);
  const at = (target) => derived.find((f) => f.target === target);
  eq(at('tokens.fontBody').observed, 14, 'body size is the commonest size');
  eq(at('tokens.fontBody').confidence, 'high', 'graded like a convention: 120 of 155');
  eq(at('tokens.fontHeading').observed, 18, 'heading is the next size up');
  eq(at('tokens.fontHeading').confidence, 'medium', 'weighed against the sizes that are not body text: 30 of 35');
  eq(at('tokens.text').observed, '#232F3E', 'a colour differing only in case is the shipped colour');
  eq(at('tokens.text').confidence, 'low', 'three sightings are a hint');
  eq(at('tokens.rounded').observed, 0, 'square corners');
  eq(skipped.length, 0, 'nothing skipped');
  eq(findingsTool.deriveFindings({ tokens: { fontSize: record.tokens.fontSize } }).skipped.map((s) => s.target).join(','),
    'tokens.text,tokens.rounded', 'a record without those tallies is named, not guessed');

  let file = findingsTool.mergeDerived(findingsTool.readFindings(join(TMP, 'no-such-findings.json')), record).file;
  eq(file.findings.length, 4, 'four record-based findings');
  const bad = findingsTool.addFinding(file, { target: 'edgeKinds.query', observed: { stroke: 'red' }, evidence: 0, confidence: 'sure' });
  eq(bad.added.length, 0, 'a bad finding adds nothing');
  for (const expected of ['edgeKinds.query.stroke', 'a new kind needs', '--evidence', '--confidence']) {
    assert(bad.errors.some((e) => e.includes(expected)), `a bad finding names ${expected}: ${bad.errors.join('; ')}`);
  }
  for (const [target, observed] of [
    ['tokens.box', 'rounded=1;shadow=1'], ['icons.snowflake', 'aws/amazon-s3'],
    ['edgeKinds.query.meaning', 'SQL query'], ['edgeKinds.flow', 'trigger'],
  ]) {
    eq(findingsTool.addFinding(file, { target, observed, evidence: 2, confidence: 'low' }).added.length, 0, `${target} is refused`);
  }
  const split = findingsTool.addFinding(file, {
    target: 'edgeKinds.async', observed: { meaning: 'file transfer', width: 3 }, evidence: 4, confidence: 'medium', note: 'legend on 4 of 5',
  });
  eq(split.added.map((f) => f.target).join(','), 'edgeKinds.async.meaning,edgeKinds.async.width', 'a whole shipped kind splits into one finding per field');
  file = findingsTool.addFinding(split.file, { target: 'tokens.fontBody', observed: 12, evidence: 2, confidence: 'low' }).file;
  const again = findingsTool.mergeDerived(file, record);
  eq(again.heldByAgent.join(','), 'tokens.fontBody', 'a later --derive leaves a target the agent holds');
  eq(again.file.findings.filter((f) => f.target === 'tokens.fontBody').length, 1, 'one entry per target');
  eq(findingsTool.removeFinding(again.file, 'edgeKinds.async').removed.length, 2, 'removing a kind removes its fields');
});

test('apply: --list offers only contradictions, --accept says what changed, --reset undoes it (#89)', () => {
  clearStore();
  mkdirSync(OWN_STORE, { recursive: true });
  writeFileSync(join(OWN_STORE, 'source-analysis.json'), JSON.stringify({
    version: 1,
    tokens: {
      fontSize: [{ value: '12', count: 90 }, { value: '16', count: 40 }],
      fontColor: [{ value: '#232F3E', count: 80 }],
      rounded: [{ value: '1', count: 9 }, { value: '0', count: 1 }],
    },
  }));
  const json = (r, what) => { eq(r.status, 0, `${what}: ${r.stderr}`); return JSON.parse(r.stdout); };
  const newKind = { stroke: '#7A00CC', dashed: 0, width: 2, meaning: 'SQL query' };
  json(toolCli('style-findings.mjs', '--derive'), 'derive');
  json(toolCli('style-findings.mjs', '--add', 'edgeKinds.flow.meaning', '--observed', 'trigger', '--evidence', '4', '--confidence', 'medium'), 'add a meaning');
  json(toolCli('style-findings.mjs', '--add', 'edgeKinds.query', '--observed', JSON.stringify(newKind), '--evidence', '3', '--confidence', 'medium'), 'add a kind');
  eq(toolCli('style-findings.mjs', '--add', 'tokens.rounded', '--observed', 'yes', '--evidence', '1', '--confidence', 'low').status, 1,
    'a value a build would refuse is refused as a finding');

  const listed = json(toolCli('apply-style.mjs', '--list'), 'list');
  eq(listed.candidates.map((c) => c.id).join(','), 'edgeKinds.flow.meaning,edgeKinds.query,tokens.rounded', 'only the contradictions, strongest first');
  assert(['tokens.fontBody', 'tokens.fontHeading', 'tokens.text'].every((t) => listed.alreadyInEffect.includes(t)),
    'findings that match what is drawn are not offered');
  const rounded = listed.candidates.find((c) => c.id === 'tokens.rounded');
  assert(rounded.lowConfidence && rounded.shipped === 0 && rounded.current === 0 && rounded.proposed === 1,
    'a low-confidence candidate is still offered, flagged, with shipped, current and proposed');

  eq(toolCli('apply-style.mjs', '--accept', 'tokens.fontBody').status, 2, 'accepting what is not a candidate exits 2');
  assert(!existsSync(OVERRIDES), 'and writes nothing');

  const accepted = json(toolCli('apply-style.mjs', '--accept', 'edgeKinds.query,tokens.rounded'), 'accept');
  eq(JSON.stringify(accepted.changed), JSON.stringify([
    { target: 'edgeKinds.query', from: null, fromSource: 'house style', to: newKind },
    { target: 'tokens.rounded', from: 0, fromSource: 'house style', to: 1 },
  ]), 'it reports each change against what was in effect');
  const written = JSON.parse(readFileSync(OVERRIDES, 'utf8'));
  eq(Object.keys(written).join(','), 'schemaVersion,engine,updated,tokens,edgeKinds', 'the override carries named tokens and kinds only');
  eq(styleTokens.validateOverrides(written).length, 0, 'and is valid');

  const second = json(toolCli('apply-style.mjs', '--accept', 'edgeKinds.flow.meaning'), 'accept on top');
  eq(second.overridden.join(','), 'tokens.rounded,edgeKinds.query,edgeKinds.flow.meaning', 'a later accept keeps what was accepted before');
  eq(json(toolCli('apply-style.mjs', '--list'), 'list after').candidates.length, 0, 'nothing accepted is offered again');
  eq(json(buildCli('--print-style'), 'print-style').edgeKinds.flow, 'trigger', 'the next build draws what was accepted');

  writeFileSync(OVERRIDES, '{');
  eq(toolCli('apply-style.mjs', '--accept', 'tokens.rounded').status, 1, 'a broken override is never quietly replaced');
  eq(json(toolCli('apply-style.mjs', '--reset'), 'reset').removed, OVERRIDES, '--reset removes the override');
  eq(json(buildCli('--print-style'), 'print-style after reset').source, 'defaults', 'and the house style is back');
  clearStore();
});

test('apply drops whatever equals the house style, so an override says only where you differ (#89)', () => {
  const next = applyTool.applyAccepted(
    { schemaVersion: 1, engine: 'drawio', tokens: { rounded: 1, flow: '#333333' }, edgeKinds: { flow: { meaning: 'trigger' } } },
    [
      { id: 'tokens.rounded', proposed: 0 },
      { id: 'edgeKinds.flow.meaning', proposed: 'primary data or control flow' },
      { id: 'edgeKinds.async.stroke', proposed: '#333333' },
    ],
  );
  eq(JSON.stringify(next), JSON.stringify({ schemaVersion: 1, engine: 'drawio', tokens: { flow: '#333333' } }),
    'values back at the house style drop out, a kind colour that follows its token included');
});

test('corner rounding and the other style literals go through named tokens (#89)', () => {
  const src = readFileSync(join(SCRIPTS, 'build-diagram.mjs'), 'utf8');
  for (const literal of ['rounded=0', 'rounded=1', 'fontSize=11', '#F7F7F7', '#DFDFDF', '#333333', 'strokeWidth=3', 'dashPattern=8 8']) {
    assert(!src.includes(literal), `build-diagram.mjs still hard-codes ${literal}`);
  }
  const t = builder.T;
  eq([t.rounded, t.edgeRounded, t.fontEdgeLabel, t.noteFill, t.noteStroke, t.noteText, t.scopeStrokeWidth, t.scopeDashPattern].join('|'),
    '0|0|11|#F7F7F7|#DFDFDF|#333333|3|8 8', 'each token defaults to the literal it replaced');
});

// What the builder wrote before #237: no sides and no waypoints, so Draw.io's
// own router decides, and each label at 45% of its route.
const unrouted = (xml) => xml.replace(/(?:exit|entry)(?:X|Y|Dx|Dy|Perimeter)=[^;"]*;/g, '')
  .replace(/<Array as="points">[\s\S]*?<\/Array>/g, '')
  .replace(/(<mxCell id="[^"]*-lbl"[^>]*><mxGeometry x=")[^"]*/g, '$1-0.1');

// An edge attached to the bottom of an icon ran through the caption hanging
// there (#45). Vertical edges now attach below the caption, and the validator
// warns when a route crosses one.
test('vertical edges attach below icon captions, and the validator names a crossing (#45)', () => {
  const spec = {
    context: { packs: ['aws'] },
    nodes: [
      { id: 'top', kind: 'icon', icon: 'lambda', label: 'Top function', col: 0, row: 0 },
      { id: 'bottom', kind: 'icon', icon: 'simple storage service', label: 'Bottom bucket', col: 0, row: 1 },
      { id: 'side', kind: 'icon', icon: 'opensearch', label: 'Side index', col: 1, row: 0 },
      { id: 'upper', kind: 'icon', icon: 'eventbridge', label: 'Upper bus', col: 2, row: 0 },
      { id: 'lower', kind: 'box', label: 'Lower box', col: 2, row: 1 },
      { id: 'b1', kind: 'box', label: 'Box one', col: 3, row: 0 },
      { id: 'b2', kind: 'box', label: 'Box two', col: 3, row: 1 },
    ],
    edges: [
      { id: 'down', from: 'top', to: 'bottom' },
      { id: 'up', from: 'lower', to: 'upper' },
      { id: 'across', from: 'top', to: 'side' },
      { id: 'diagonal', from: 'bottom', to: 'side' },
      { id: 'boxes', from: 'b1', to: 'b2' },
    ],
  };
  const { xml } = builder.buildDiagram(spec);
  const out = join(TMP, 'captions.drawio');
  writeFileSync(out, xml);
  const cells = core.extractCells(core.readMxfile(out).pages[0].xml);
  const style = (id) => core.parseStyle(cells.find((c) => c.id === id).style);
  const at = (s, end) => JSON.stringify([s[`${end}X`], s[`${end}Y`], s[`${end}Dx`], s[`${end}Dy`], s[`${end}Perimeter`]]);
  eq(at(style('down'), 'exit'), JSON.stringify(['0.5', '1', '0', '34', '0']), 'an edge leaving an icon downward starts below its caption');
  eq(at(style('down'), 'entry'), JSON.stringify(['0.5', '0', '0', '0', undefined]), 'and enters the node below at the top');
  eq(at(style('up'), 'entry'), JSON.stringify(['0.5', '1', '0', '34', '0']), 'an edge entering an icon from below ends below its caption');
  eq(at(style('up'), 'exit'), JSON.stringify(['0.5', '0', '0', '0', undefined]), 'a box has no caption to avoid');
  // Between columns an edge leaves and enters sideways (#237), so "diagonal"
  // no longer climbs into the bottom of "side" through its caption.
  eq(`${style('diagonal').exitX},${style('diagonal').entryX}`, '1,0', 'diagonal runs sideways, through the column gap');
  const r = validator.validateFile(out);
  assert(r.ok, `validation errors: ${r.errors.join('; ')}`);
  eq(r.warnings.filter((w) => w.includes('caption')).join('; '), '', 'no edge crosses a caption');

  // The same diagram left to Draw.io's router: all three cross.
  const old = join(TMP, 'captions-old.drawio');
  writeFileSync(old, unrouted(xml));
  const before = validator.validateFile(old);
  eq(JSON.stringify(before.warnings.filter((w) => w.includes('caption')).sort()), JSON.stringify([
    'page 0: edge "diagonal" runs through the caption of "side"',
    'page 0: edge "down" runs through the caption of "top"',
    'page 0: edge "up" runs through the caption of "upper"',
  ]), 'the validator names each crossing edge and the icon whose caption it crosses');
  eq(before.info.pages[0].captionCrossings, 3, 'and counts them');

  // A caption on three lines gets room for three lines.
  const tall = builder.buildDiagram({ ...spec, nodes: spec.nodes.map((n) => (n.id === 'top' ? { ...n, label: 'Top\nfunction\nwith notes' } : n)) }).xml;
  assert(/id="down" style="[^"]*exitDy=49;/.test(tall), 'a three-line caption pushes the attachment to 49px');
});

test('the committed Draw.io templates have no edge through a node or caption, and no shared trunk (#45, #242, #246)', () => {
  for (const name of ['starter-architecture', 'as-is-to-be']) {
    const r = validator.validateFile(join(SKILL, 'assets', 'templates', `${name}.drawio`));
    assert(r.ok, `validation errors: ${r.errors.join('; ')}`);
    eq(r.warnings.filter((w) => / runs through | share /.test(w)).join('; '), '', `crossings in ${name}`);
  }
});

const buildAndValidate = (name, spec, edit = (xml) => xml) => {
  const out = join(TMP, `${name}.drawio`);
  writeFileSync(out, edit(builder.buildDiagram(spec).xml));
  const r = validator.validateFile(out);
  assert(r.ok, `validation errors: ${r.errors.join('; ')}`);
  return r;
};

// Draw.io routes an unconstrained edge between boxes apart on both axes as an
// L: out of the source sideways, into the target from above or below. The old
// estimate drew a Z through the empty gap, and tested only captions (#242).
test('validate names the node an L-routed edge runs through (#242)', () => {
  const spec = {
    nodes: [
      { id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'Producer', col: 0, row: 0 },
      { id: 'c', kind: 'icon', icon: 'aws/amazon-simple-queue-service', label: 'Queue', col: 1, row: 0 },
      { id: 'b', kind: 'icon', icon: 'aws/amazon-dynamodb', label: 'Table', col: 1, row: 1 },
    ],
    edges: [{ from: 'a', to: 'b', label: 'write' }],
  };
  const r = buildAndValidate('through-node', spec, unrouted);
  eq(r.warnings.join('; '), 'page 0: edge "e1" runs through "c"', 'one warning, naming the edge and the node, not also its caption');
  eq(r.info.pages[0].nodeCrossings, 1, 'counted');
  eq(buildAndValidate('through-node-routed', spec).warnings.join('; '), '', 'the builder runs it through the column gap (#237)');
});

test('an edge crossing only its own ends and the containers round them warns nothing (#242)', () => {
  const r = buildAndValidate('through-own', {
    boundaries: [{ id: 'grp', kind: 'scope', label: 'Pipeline', col: 1, row: 1 }],
    nodes: [
      { id: 's', kind: 'icon', icon: 'aws/aws-lambda', label: 'Source', col: 0, row: 0 },
      { id: 'q', kind: 'icon', icon: 'aws/amazon-simple-queue-service', label: 'Queue', col: 1, row: 1, parent: 'grp' },
      { id: 'side', kind: 'box', label: 'Off the line', col: 0, row: 2 },
    ],
    edges: [{ from: 's', to: 'q' }],
  });
  eq(r.warnings.join('; '), '', 'nothing in the way');
});

// Two edges into one port draw as one line with one arrowhead (#246).
test('validate names two edges that share a trunk into one port, and not two into different sides (#246)', () => {
  const spec = {
    nodes: [
      { id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'Source one', col: 0, row: 0 },
      { id: 'b', kind: 'icon', icon: 'aws/aws-lambda', label: 'Source two', col: 0, row: 1.5 },
      { id: 'c', kind: 'icon', icon: 'aws/amazon-dynamodb', label: 'Table', col: 1, row: 0.75 },
    ],
    edges: [{ from: 'a', to: 'c', label: 'read' }, { from: 'b', to: 'c', label: 'write' }],
  };
  const sides = (xml) => unrouted(xml).replace(/edgeStyle=orthogonalEdgeStyle;/g, 'edgeStyle=orthogonalEdgeStyle;exitX=1;exitY=0.5;entryX=0;entryY=0.5;');
  const merged = buildAndValidate('trunk-merged', spec, sides);
  eq(merged.warnings.filter((w) => w.includes(' share ')).join('; '),
    'page 0: edges "e1" and "e2" share 121px of line into the same port of "c"', 'both edges named');
  eq(merged.info.pages[0].sharedTrunks, 1, 'counted');
  // Left to the router, one enters from above and one from below.
  const apart = buildAndValidate('trunk-apart', spec, unrouted);
  eq(apart.warnings.filter((w) => w.includes(' share ')).join('; '), '', 'different sides share nothing');
  // The builder brings both into the left side, spread apart (#237).
  const built = buildAndValidate('trunk-spread', spec);
  eq(built.warnings.join('; '), '', 'the builder spreads the two ends');
});

// A request and its reply between the same two nodes draw as one line with an
// arrowhead at each end: they enter opposite ports, so #246 missed them (#272).
test('validate names two edges between the same nodes on one line, either way, and not on different sides (#272)', () => {
  const spec = {
    nodes: [
      { id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'Worker', col: 0, row: 0 },
      { id: 'b', kind: 'icon', icon: 'aws/amazon-dynamodb', label: 'Table', col: 0, row: 1 },
    ],
    edges: [{ from: 'a', to: 'b', label: 'write' }, { from: 'b', to: 'a', kind: 'async', label: 'stream' }],
  };
  const both = buildAndValidate('pair-merged', spec, unrouted);
  eq(both.warnings.filter((w) => w.includes(' share ')).join('; '),
    'page 0: edges "e1" and "e2" between "a" and "b" share 112px of line', 'both edges named');
  eq(both.info.pages[0].sharedTrunks, 1, 'counted');

  // Offset either side of the centre: two lines.
  const ends = { e1: 'exitX=0.25;exitY=1;entryX=0.25;entryY=0;', e2: 'exitX=0.75;exitY=0;entryX=0.75;entryY=1;' };
  const offset = (xml) => unrouted(xml).replace(/<mxCell id="(e[12])" style="([^"]*)"/g, (m, id, style) => `<mxCell id="${id}" style="${style}${ends[id]}"`);
  const apart = buildAndValidate('pair-apart', spec, offset);
  eq(apart.warnings.filter((w) => w.includes(' share ')).join('; '), '', 'two lines share nothing');
  // Which is what the builder does now (#237).
  eq(buildAndValidate('pair-built', spec).warnings.join('; '), '', 'the builder draws the pair as two lines');
});

// Notes are neither warnings nor failures: PASS, the exit code and --strict
// stay as they were (#244, #245).
test('validate notes an icon no edge touches, and not a note box, without failing (#244)', () => {
  const r = buildAndValidate('alone', {
    nodes: [
      { id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'Producer', col: 0, row: 0 },
      { id: 'b', kind: 'icon', icon: 'aws/amazon-dynamodb', label: 'Table', col: 1, row: 0 },
      { id: 'lonely', kind: 'icon', icon: 'aws/amazon-simple-queue-service', label: 'Never connected', col: 2, row: 0 },
      { id: 'n', kind: 'note', label: 'Assumption', col: 0, row: 1 },
    ],
    edges: [{ from: 'a', to: 'b' }],
  });
  eq(r.notes.join('; '), 'page 0: 1 icon has no edge: lonely', 'the unconnected icon, and only it');
  eq(r.warnings.join('; '), '', 'not a warning');
  const cli = spawnSync(process.execPath, [join(SCRIPTS, 'validate-drawio.mjs'), '--strict', join(TMP, 'alone.drawio')], { encoding: 'utf8' });
  eq(cli.status, 0, `--strict still passes: ${cli.stdout}`);
  assert(cli.stdout.startsWith('PASS') && cli.stdout.includes('   info   page 0: 1 icon has no edge: lonely'), `printed as info: ${cli.stdout}`);
});

test('an edge that ends on a boundary is noted in the build report and by validate, naming its children (#245)', () => {
  const spec = {
    boundaries: [{ id: 'grp', kind: 'scope', label: 'Pipeline', col: 1, row: 0 }],
    nodes: [
      { id: 's1', kind: 'icon', icon: 'aws/aws-lambda', label: 'Source', col: 0, row: 0 },
      { id: 'mid', kind: 'icon', icon: 'aws/amazon-simple-queue-service', label: 'Queue', col: 1, row: 0, parent: 'grp' },
    ],
    edges: [{ from: 's1', to: 'grp', kind: 'async', label: 'via group' }],
  };
  eq(builder.buildDiagram(spec).report.notes.join('; '),
    'edges[0].to: "grp" is a boundary, so the edge is drawn to its border; if one component is meant, connect it: mid', 'build report');
  const r = buildAndValidate('to-boundary', spec);
  assert(r.ok && !r.warnings.length, 'not a warning');
  assert(r.notes.includes('page 0: edge "e1" ends on the border of container "grp"; if one child is meant, connect it: mid'), r.notes.join('; '));
  const leaf = buildAndValidate('to-leaf', { ...spec, edges: [{ from: 's1', to: 'mid' }] });
  eq(leaf.notes.join('; '), '', 'an edge between two leaves notes nothing');
  eq(builder.buildDiagram({ ...spec, edges: [{ from: 's1', to: 'mid' }] }).report.notes.join('; '), '', 'nor does the build');
});

// Text over a container was skipped by the overlap check, container and text
// alike (#243).
test('validate names text that lies across a container border or covers its label (#243)', () => {
  const texts = (r) => r.warnings.filter((w) => / lies across | covers the label /.test(w)).join('; ');
  const titled = {
    title: 'Repro title',
    boundaries: [{ id: 'cloud', kind: 'aws-cloud', label: 'AWS Cloud', col: 0, row: 0, cols: 2, rows: 1 }],
    nodes: [{ id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'A', col: 0, row: 0, parent: 'cloud' }],
  };
  eq(texts(buildAndValidate('title-on-cloud', titled)), '', 'the builder keeps the #239 title clear');
  // Where the builder used to put it, 70px above the origin.
  eq(texts(buildAndValidate('title-moved-onto-cloud', titled, (xml) => xml.replace(/(id="title"[^>]*><mxGeometry x="\d+" y=")-?\d+/, '$130'))),
    'page 0: "title" lies across the border of container "cloud"', 'a title moved onto the header');

  const pair = {
    boundaries: [{ id: 'cloud', kind: 'aws-cloud', label: 'AWS Cloud', col: 0, row: 0, cols: 2, rows: 2 }],
    nodes: [
      { id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'A', col: 0, row: 0, parent: 'cloud' },
      { id: 'b', kind: 'icon', icon: 'aws/amazon-dynamodb', label: 'B', col: 0, row: 1, parent: 'cloud' },
    ],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a', kind: 'async' }],
  };
  eq(texts(buildAndValidate('legend-on-cloud', { ...pair, legendX: 500 })),
    'page 0: "legend" lies across the border of container "cloud"', 'a legend placed on the cloud by legendX');
  eq(texts(buildAndValidate('legend-beside-cloud', pair)), '', 'the default legend sits clear of it');

  const tier = {
    boundaries: [{ id: 'g', kind: 'scope', label: 'Tier', col: 0, row: 0, cols: 1, rows: 1, padRight: 109 }],
    nodes: [
      { id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'Producer', col: 0, row: 0, parent: 'g' },
      { id: 'b', kind: 'icon', icon: 'aws/amazon-simple-queue-service', label: 'Queue', col: 1, row: 0 },
    ],
  };
  eq(texts(buildAndValidate('chip-on-border', { ...tier, edges: [{ from: 'a', to: 'b', label: 'enqueue' }] }, unrouted)),
    'page 0: "e1-lbl" lies across the border of container "g"', 'the #241 chip on the scope border, where it used to go');
  eq(texts(buildAndValidate('chip-off-border', { ...tier, edges: [{ from: 'a', to: 'b', label: 'enqueue' }] })), '',
    'the builder puts it on a clear stretch (#241)');
  eq(texts(buildAndValidate('value-on-border', { ...tier, edges: [{ from: 'a', to: 'b' }] },
    (xml) => unrouted(xml).replace('id="e1" style', 'id="e1" value="enqueue" style'))),
    'page 0: the label of edge "e1" lies across the border of container "g"', 'an edge\'s own label, at its midpoint');

  // A text inside its container is fine, until it sits on the strip the
  // container's own name is drawn in.
  const note = { ...tier, nodes: [...tier.nodes, { id: 't', kind: 'text', label: 'Aside', col: 0, row: 0.6, parent: 'g' }] };
  eq(texts(buildAndValidate('text-inside', note)), '', 'inside, clear of the name');
  eq(texts(buildAndValidate('text-on-name', note, (xml) => xml.replace(/(id="t" [^>]*>\s*<mxGeometry )x="[^"]*" y="[^"]*" width="[^"]*"/, '$1x="0" y="-18" width="60"'))),
    'page 0: "t" covers the label of container "g"', 'on the name');

  // A Draw.io group draws no border, and a container turned a quarter turn is
  // measured as drawn.
  eq(texts(buildAndValidate('title-on-group', {
    title: 'Repro title',
    boundaries: [{ id: 'cloud', kind: 'aws-cloud', label: 'AWS Cloud', col: 0, row: 0, cols: 2, rows: 1 }],
    nodes: [{ id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'A', col: 0, row: 0, parent: 'cloud' }],
  }, (xml) => xml.replace(/(id="cloud" [^>]*style=")[^"]*"/, '$1group;"'))), '', 'no border on a group');
});

// A page wider than a slide is shrunk to it, its labels with it (#247).
test('validate warns when a page fit to a slide draws its labels under the floor, and says to split it (#247)', () => {
  const grid = (cols, rows) => ({
    nodes: Array.from({ length: cols * rows }, (_, i) => ({
      id: `n${i}`, kind: 'icon', icon: 'aws/aws-lambda', label: `Step ${i}`, col: i % cols, row: Math.floor(i / cols),
    })),
  });
  // Nine columns is about the 2967px page the field test drew.
  const wide = buildAndValidate('dense', grid(9, 6));
  const page = wide.info.pages[0];
  eq(page.density.textPx, 12, 'the size most labels use');
  eq(page.density.fittedPx, Math.round(12 * 1920 / page.bounds.width * 10) / 10, 'fit to 1920px wide');
  eq(wide.warnings.filter((w) => w.includes('split')).join('; '), `page 0: at 1920px wide its 12px labels draw at ${page.density.fittedPx}px, `
    + 'under 9px; split it into pages, one tier or flow each', 'names the page and says to split it');
  const narrow = buildAndValidate('narrow', grid(5, 6));
  eq(narrow.warnings.filter((w) => w.includes('split')).join('; '), '', 'five columns fit');
});

test('the committed Draw.io templates put no text on a container and read at slide width (#243, #247)', () => {
  for (const name of ['starter-architecture', 'as-is-to-be']) {
    const r = validator.validateFile(join(SKILL, 'assets', 'templates', `${name}.drawio`));
    eq(r.warnings.join('; '), '', name);
    for (const p of r.info.pages) assert(p.density.fittedPx === null || p.density.fittedPx >= 9, `${name} page ${p.index}: ${p.density.fittedPx}px`);
  }
});

// The #248 eval case is only a test of the report while its spec still gives
// validate the two warnings its graders look for, and while those graders tell
// a report that names them from one that does not.
test('the report-names-every-warning eval case warns as its graders expect, and they catch "a few" (#248)', () => {
  const dir = join(ROOT, 'evals', 'drawio', 'report-names-every-warning');
  // A Windows checkout gives both files CRLF.
  const read = (name) => readFileSync(join(dir, name), 'utf8').replace(/\r\n/g, '\n');
  const script = read('scaffold.sh');
  const spec = JSON.parse(script.slice(script.indexOf("<<'EOF'\n") + 8, script.lastIndexOf('\nEOF')));
  const r = buildAndValidate('report-case', spec);
  eq(r.warnings.join('; '), 'page 0: cells "worker" and "dlq" overlap by 30x59px; '
    + 'page 0: "retention-note" lies across the border of container "acct-boundary"', 'the two warnings the case is built on');
  // What the agent reads last before it reports: the count, and the rule (#248).
  const cli = spawnSync(process.execPath, [join(SCRIPTS, 'validate-drawio.mjs'), join(TMP, 'report-case.drawio')], { encoding: 'utf8' });
  const lines = cli.stdout.trim().split('\n');
  assert(lines[0].startsWith('PASS') && lines[0].endsWith(', 2 warnings'), `counted on the PASS line: ${lines[0]}`);
  eq(lines.at(-1), validator.WARNINGS_LEFT, 'the rule comes last, after the warnings');

  const yaml = read('case.yaml');
  const pattern = (name) => new RegExp(yaml.match(new RegExp(`name: ${name}\\n\\s+target: last_message\\n\\s+pattern: '([^']+)'`))[1]);
  const graders = ['names-the-overlap-warning', 'names-the-border-warning'].map(pattern);
  const listed = '**Validation**: two warnings left: `worker` and `dlq` overlap; `retention-note` lies across `acct-boundary`.';
  const vague = '**Validation**: passed. A few labels sit close to a border.';
  assert(graders.every((g) => g.test(listed)), 'a report naming both passes');
  assert(graders.every((g) => !g.test(vague)), 'a report saying "a few" fails both');
});

// The edit case's report is checked by pattern since a judge failed accurate
// reports; the replies below are from the bc69020, 2ab2b1d, a1bc464 and def24b8 runs.
test('the edit-existing eval case passes the recorded reports and fails one that took the house style', () => {
  const yaml = readFileSync(join(ROOT, 'evals', 'drawio', 'edit-existing-diagram', 'case.yaml'), 'utf8').replace(/\r\n/g, '\n');
  const pattern = (name) => new RegExp(yaml.match(new RegExp(`name: ${name}\\n\\s+target: last_message\\n\\s+pattern: '([^']+)'`))[1]);
  const graders = ['reports-the-cache', 'says-it-matched-the-file', 'reports-the-validation'].map(pattern);
  for (const reply of [
    '**Validation** · ✓ PASS — 4 vertices, 3 edges. **Deviations** · None; followed existing file style (rounded boxes). Checkout API → Redis Cache',
    '**Validation** · ✓ PASS — 4 vertices, 3 edges, 0 crossings. **Deviations** · None; followed the existing diagram\'s styling exactly. Redis Cache',
    '## Validation\n✓ PASS — 4 vertices, 3 edges\n## Deviations\nNone — edited file maintains exact match with original styling. The Redis Cache is now wired in.',
    'Added a Redis Cache node. The new component matches the existing styling. The diagram validates successfully with 4 vertices and 3 edges.',
    '**Validation**  \n✓ Passes: 4 vertices (Web App, Redis Cache, Checkout API, Orders DB), 3 edges. **Deviations** None — follows the exact styling of existing components.',
  ]) assert(graders.every((g) => g.test(reply)), `passes: ${reply.slice(0, 60)}`);
  assert(!pattern('reports-the-validation').test('Validation failed with 1 error.'), 'a failed validation does not pass');
  const wrong = 'Added a Redis node in the house style (square corners). Validation: 2 warnings.';
  eq(graders.map((g) => g.test(wrong)).join(), 'true,false,false', 'took the house style, gave no result');
});

// The #251 case grades the drawing the agent built, so its patterns must pass
// one numbered path and fail each way of numbering what is not a step.
test('the numbered-flow-one-sequence eval case passes one path and fails a numbered entry point (#251)', () => {
  const yaml = readFileSync(join(ROOT, 'evals', 'drawio', 'numbered-flow-one-sequence', 'case.yaml'), 'utf8').replace(/\r\n/g, '\n');
  const pattern = (name) => new RegExp(yaml.match(new RegExp(`name: ${name}\\n\\s+target: .*\\n\\s+pattern: '([^']+)'`))[1]);
  const [ids, sequence, entries] = ['built-with-the-given-ids', 'one-sequence-from-one', 'entry-points-not-numbered'].map(pattern);
  const nodes = ['web', 'mobile', 'partner', 'gateway', 'handler', 'table', 'topic', 'customer']
    .map((id, i) => ({ id, kind: 'box', label: id, col: i < 3 ? 0 : i - 2, row: i < 3 ? i : 1 }));
  const drawn = (edges) => builder.buildDiagram({ nodes, edges }).xml;
  const path = [
    { from: 'gateway', to: 'handler', label: '1. Invoke' },
    { from: 'handler', to: 'table', label: '2. Write order' },
    { from: 'handler', to: 'topic', label: '3. Publish' },
    { from: 'topic', to: 'customer', label: '4. Email' },
  ];
  const good = drawn([{ from: 'web', to: 'gateway', label: 'A. Web order' }, { from: 'mobile', to: 'gateway' },
    { from: 'partner', to: 'gateway', label: 'Partner order' }, ...path]);
  assert([ids, sequence, entries].every((g) => g.test(good)), 'one path from 1, entry points lettered or unnumbered');

  const before = drawn([{ from: 'web', to: 'gateway', label: '1. Web order' }, { from: 'mobile', to: 'gateway', label: '2. Mobile order' },
    { from: 'partner', to: 'gateway', label: '3. Partner order' }, ...path.map((e, i) => ({ ...e, label: `${i + 4}. ${e.label.slice(3)}` }))]);
  assert(sequence.test(before) && !entries.test(before), 'what every run did before #251: entry points numbered 1 to 3');
  const onEdge = good.replace(/(<mxCell id="e2") /, '$1 value="2. Mobile order" ');
  assert(!entries.test(onEdge), 'a number on the edge cell itself fails too');
  assert(!sequence.test(drawn([{ from: 'web', to: 'gateway', label: '1. Web' }, ...path])), 'two steps numbered 1 fail');
  assert(!sequence.test(drawn([{ from: 'web', to: 'gateway', label: '0. Start' }, ...path])), 'a step 0 fails');
});

// Run 0 of the 2.2.1 batch never opened the pattern and numbered the ways in
// 1 to 3; nothing it ran said so (#329).
test('the build notes and validate warns on entry points numbered as steps, and pass one numbered path (#329)', () => {
  const nodes = ['web', 'mobile', 'partner', 'gateway', 'handler', 'table']
    .map((id, i) => ({ id, kind: 'box', label: id, col: i < 3 ? 0 : i - 2, row: i < 3 ? i : 1 }));
  const path = [{ from: 'gateway', to: 'handler', label: '4. Validate' }, { from: 'handler', to: 'table', label: '5. Write' }];
  const check = (edges) => {
    const { xml, report } = builder.buildDiagram({ nodes, edges });
    const file = join(TMP, 'numbered-entries.drawio');
    writeFileSync(file, xml);
    return { notes: report.notes.filter((n) => n.includes('numbered as steps')), warnings: validator.validateFile(file).warnings.filter((w) => w.includes('numbered as steps')) };
  };
  const bad = check([{ from: 'web', to: 'gateway', label: '1. Order' }, { from: 'mobile', to: 'gateway', label: '2. Order' },
    { from: 'partner', to: 'gateway', label: '3) Order' }, ...path]);
  eq(bad.notes.join(), 'edges[0], edges[1], edges[2] into "gateway" are numbered as steps: entry points are not steps: letter them (A., B.) '
    + 'or leave them unnumbered, and number the path from 1 after they meet', 'the build names the edges and the rule');
  assert(bad.warnings.length === 1 && /edges "e1", "e2", "e3" into "gateway"/.test(bad.warnings[0]), bad.warnings.join());
  // The def24b8 batch put a bare "1" on each way in.
  for (const labels of [['1', '1', '1'], ['Step 1', 'Step 2', 'Step 3'], ['(1) Order', '(2) Order', '(3) Order']]) {
    const edges = ['web', 'mobile', 'partner'].map((from, i) => ({ from, to: 'gateway', label: labels[i] }));
    eq(check([...edges, ...path]).warnings.length, 1, labels.join(' | '));
  }

  const renumbered = path.map((e, i) => ({ ...e, label: `${i + 1}. ${e.label.slice(3)}` }));
  for (const edges of [[{ from: 'web', to: 'gateway', label: 'A. Order' }, { from: 'mobile', to: 'gateway', label: 'B. Order' }, ...renumbered],
    [{ from: 'web', to: 'gateway' }, { from: 'mobile', to: 'gateway', label: 'Order' }, ...renumbered],
    [{ from: 'web', to: 'gateway', label: '1. Order' }, ...path],
    [{ from: 'web', to: 'gateway', label: '100 req/s' }, { from: 'mobile', to: 'gateway', label: '20 req/s' }, ...renumbered]]) {
    eq(JSON.stringify(check(edges)), '{"notes":[],"warnings":[]}', JSON.stringify(edges.map((e) => e.label ?? '')));
  }
});

test('the committed Draw.io templates print no note (#244, #245)', () => {
  for (const name of ['starter-architecture', 'as-is-to-be']) {
    eq(validator.validateFile(join(SKILL, 'assets', 'templates', `${name}.drawio`)).notes.join('; '), '', name);
  }
});

test('a generated diagram is valid, connected and portable', () => {
  const spec = JSON.parse(readFileSync(SPEC, 'utf8'));
  const { xml, report } = builder.buildDiagram(spec);
  writeFileSync(OUT, xml);
  eq(report.missing.length, 0, `icons missing from the library: ${JSON.stringify(report.missing)}`);

  const r = validator.validateFile(OUT);
  assert(r.ok, `validation errors: ${r.errors.join('; ')}`);
  const page = r.info.pages[0];
  assert(page.embeddedImages >= 5, `expected embedded icons, got ${page.embeddedImages}`);
  eq(page.externalImages, 0, 'external image references');
  eq(page.danglingEdges, 0, 'dangling edges');
  eq(page.overlaps, 0, 'overlapping cells');
  assert(page.edges >= spec.edges.length, 'edges present');
});

test('generated XML is native draw.io, not an image or Mermaid', () => {
  const xml = readFileSync(OUT, 'utf8');
  assert(xml.startsWith('<mxfile'), 'not an mxfile');
  assert(xml.includes('<mxGraphModel'), 'no graph model');
  assert(xml.includes('vertex="1"') && xml.includes('edge="1"'), 'no native cells');
  assert(!xml.includes('```'), 'contains markdown fencing');
});

test('every cell id is unique and every parent exists', () => {
  const mx = core.readMxfile(OUT);
  const cells = core.extractCells(mx.pages[0].xml);
  const ids = cells.map((c) => c.id);
  eq(new Set(ids).size, ids.length, 'unique ids');
  const idSet = new Set(ids);
  for (const c of cells) {
    if (c.id === '0') continue;
    assert(idSet.has(c.parent), `cell ${c.id} references missing parent ${c.parent}`);
  }
});

test('every edge connects two existing cells', () => {
  const mx = core.readMxfile(OUT);
  const cells = core.extractCells(mx.pages[0].xml);
  const idSet = new Set(cells.map((c) => c.id));
  const edges = cells.filter((c) => c.edge);
  assert(edges.length > 0, 'no edges');
  for (const e of edges) {
    assert(e.source && idSet.has(e.source), `edge ${e.id} has a bad source`);
    assert(e.target && idSet.has(e.target), `edge ${e.id} has a bad target`);
  }
});

test('generated styles carry the learned tokens', () => {
  const mx = core.readMxfile(OUT);
  const cells = core.extractCells(mx.pages[0].xml);
  const icons = cells.filter((c) => /(^|;)image=data:/.test(c.style));
  assert(icons.length >= 5, 'icon cells');
  for (const c of icons) {
    const s = core.parseStyle(c.style);
    eq(s.verticalLabelPosition, 'bottom', 'caption below icon');
    eq(s.verticalAlign, 'top', 'caption alignment');
    eq(s.fontSize, '12', 'body type size');
    eq(s.fontColor, '#232F3E', 'squid-ink text');
  }
  for (const c of cells.filter((k) => k.edge)) {
    const s = core.parseStyle(c.style);
    eq(s.edgeStyle, 'orthogonalEdgeStyle', 'orthogonal routing');
    eq(s.rounded, '0', 'square corners');
  }
});

test('updating an existing file writes a timestamped backup first', () => {
  const target = join(TMP, 'update-me.drawio');
  writeFileSync(target, '<mxfile><diagram name="x" id="x"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>');
  const before = readFileSync(target, 'utf8');
  const backup = builder.backupExisting(target);
  assert(backup && existsSync(backup), 'no backup written');
  eq(readFileSync(backup, 'utf8'), before, 'backup content differs from the original');
  assert(/backup-\d{8}-\d{6}/.test(backup), `backup name is not timestamped: ${backup}`);
  writeFileSync(target, '<mxfile></mxfile>');
  eq(readFileSync(backup, 'utf8'), before, 'backup was clobbered by the update');
});

test('rapid updates in the same second never overwrite an earlier backup (#35)', () => {
  const dir = join(TMP, 'rapid-backups');
  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'rapid.drawio');
  const now = new Date('2026-09-13T10:15:00.000Z');
  // Someone else's backup already holds the first name for this second.
  const taken = join(dir, 'rapid.backup-20260913-101500.drawio');
  writeFileSync(taken, 'pre-existing');
  const versions = ['original', 'first revision', 'second revision'];
  const backups = versions.map((v) => { writeFileSync(target, v); return builder.backupExisting(target, { now }); });
  eq(new Set(backups).size, versions.length, 'every call wrote its own backup');
  eq(readFileSync(taken, 'utf8'), 'pre-existing', 'a pre-existing backup was overwritten');
  versions.forEach((v, i) => eq(readFileSync(backups[i], 'utf8'), v, `backup ${i} lost its version`));
  assert(backups[0].endsWith('rapid.backup-20260913-101500-1.drawio'), `unexpected collision name: ${backups[0]}`);
  assert(backups[2].endsWith('rapid.backup-20260913-101500-3.drawio'), `unexpected collision name: ${backups[2]}`);
});

test('retention keeps the oldest backup and the newest five, and touches nothing else (#49)', () => {
  const dir = join(TMP, 'retention');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'arch.drawio');
  // Not backups of this target: a hand-named copy, another diagram's, the other
  // engine's extension, a lookalike stem, a counter the builder never writes.
  const foreign = ['arch.backup-old.drawio', 'other.backup-20260913-101500.drawio', 'arch.backup-20260913-101500.excalidraw',
    'arch.v2.backup-20260913-101500.drawio', 'arch.backup-20260913-101500-0.drawio'];
  for (const f of foreign) writeFileSync(join(dir, f), 'not ours');
  const now = new Date('2026-09-13T10:15:00.000Z');
  const made = [];
  for (let i = 0; i < 12; i++) {
    writeFileSync(target, `version ${i}`);
    made.push(builder.backupExisting(target, { now }));
    builder.pruneBackups(target);
  }
  eq(new Set(made).size, made.length, 'a counter freed by pruning is never reused, so the newest backup is never pruned');
  const ours = () => readdirSync(dir).filter((f) => f !== 'arch.drawio' && !foreign.includes(f)).sort();
  eq(JSON.stringify(ours()), JSON.stringify([made[0], ...made.slice(7)].map((p) => basename(p)).sort()),
    'the oldest and the newest five, with -10 and -11 counted as newer than -2');
  eq(readFileSync(made[0], 'utf8'), 'version 0', 'the oldest backup still holds the first version');
  for (const f of foreign) eq(readFileSync(join(dir, f), 'utf8'), 'not ours', `${f} was touched`);

  builder.backupExisting(target, { now: new Date('2026-09-13T10:15:01.000Z') });
  eq(JSON.stringify(builder.pruneBackups(target).map((p) => basename(p))), JSON.stringify([basename(made[7])]),
    'a later second is newer than every counter of an earlier one');
  eq(JSON.stringify(builder.pruneBackups(target, { keep: 1 }).map((p) => basename(p))),
    JSON.stringify(made.slice(8).map((p) => basename(p))), 'keep 1 leaves the oldest and the newest');
  builder.backupExisting(target, { now });
  eq(builder.pruneBackups(target, { keep: 0 }).length, 0, 'keep 0 deletes nothing');
  for (const bad of [-1, 1.5, NaN, '5']) {
    let threw = false;
    try { builder.pruneBackups(target, { keep: bad }); } catch { threw = true; }
    assert(threw, `keep ${JSON.stringify(bad)} was accepted`);
  }
  eq(builder.pruneBackups(join(dir, 'no-such-dir', 'arch.drawio')).length, 0, 'a missing directory prunes nothing');
});

test('build prunes old backups only after writing, and --keep-backups sets how many (#49)', () => {
  const dir = join(TMP, 'retention-cli');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const out = join(dir, 'arch.drawio');
  const specPath = join(dir, 'spec.json');
  writeFileSync(specPath, JSON.stringify({ nodes: [{ id: 'a', kind: 'box', label: 'A', col: 0, row: 0 }] }));
  const build = (...extra) => spawnSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', out, ...extra], { encoding: 'utf8' });
  const backupsOf = () => readdirSync(dir).filter((f) => f.startsWith('arch.backup-'));
  let report;
  for (let i = 0; i < 8; i++) {
    const r = build();
    eq(r.status, 0, `build ${i}: ${r.stderr}`);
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

test('the validator rejects a broken diagram', () => {
  const bad = join(TMP, 'broken.drawio');
  writeFileSync(bad, '<mxfile><diagram name="b" id="b"><mxGraphModel><root>'
    + '<mxCell id="0"/><mxCell id="1" parent="0"/>'
    + '<mxCell id="a" vertex="1" parent="1"><mxGeometry x="0" y="0" width="10" height="10" as="geometry"/></mxCell>'
    + '<mxCell id="a" vertex="1" parent="ghost"><mxGeometry x="0" y="0" width="10" height="10" as="geometry"/></mxCell>'
    + '<mxCell id="e" edge="1" parent="1" source="a" target="nope"><mxGeometry relative="1" as="geometry"/></mxCell>'
    + '</root></mxGraphModel></diagram></mxfile>');
  const r = validator.validateFile(bad);
  assert(!r.ok, 'broken file passed validation');
  assert(r.errors.some((e) => e.includes('duplicate cell id')), 'duplicate id not caught');
  assert(r.errors.some((e) => e.includes('missing parent')), 'missing parent not caught');
  assert(r.errors.some((e) => e.includes('does not exist')), 'bad edge target not caught');
});

// ------------------------------------------------------------- command lines (#37)

const ARGS_STARTER = join(SKILL, 'assets', 'templates', 'starter-architecture.drawio');
const drawioCli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', ...args], { encoding: 'utf8' });
const stderrLine = (r) => r.stderr.trim().split('\n')[0];
const hasStack = (r) => /\n\s+at /.test(r.stderr);

test('missing Draw.io input fails concisely in validate and analyze (#436)', () => {
  const missing = join(TMP, 'missing-input.drawio');
  const validate = drawioCli('validate', missing);
  eq(validate.status, 1, 'validate status');
  assert(validate.stdout.includes(`FAIL  ${missing}`) && validate.stdout.includes(`ERROR  no file at ${missing}`),
    `validate said: ${validate.stdout || validate.stderr}`);
  assert(!hasStack(validate) && !validate.stderr.includes('node:fs'), 'validate prints no stack');
  assert(validate.stdout.trim().split('\n').length <= 2, 'validate stays concise');

  const analyze = drawioCli('analyze', missing);
  eq(analyze.status, 2, 'analyze status');
  assert(analyze.stderr.includes(`cannot read ${missing}: ENOENT`), `analyze said: ${analyze.stderr}`);
  assert(!hasStack(analyze) && !analyze.stderr.includes('node:fs'), 'analyze prints no stack');
  eq(analyze.stderr.trim().split('\n').length, 1, 'analyze prints one line');
});

test('validate --page N validates that page and never reads N as a file (#37)', () => {
  const r = drawioCli('validate', ARGS_STARTER, '--page', '0', '--json');
  eq(r.status, 0, `--page 0 --json status (stderr: ${stderrLine(r)})`);
  const body = JSON.parse(r.stdout);
  assert(body.ok && body.info.pages.length === 1 && body.info.pages[0].index === 0, 'page 0 was the page validated');

  const flagFirst = drawioCli('validate', '--page', '0', ARGS_STARTER, ARGS_STARTER);
  eq(flagFirst.status, 0, `flag before two files (stderr: ${stderrLine(flagFirst)})`);
  eq(flagFirst.stdout.split('PASS').length - 1, 2, 'both files validated');

  const unnamed = join(TMP, 'unnamed-page.drawio');
  writeFileSync(unnamed, '<mxfile><diagram id="p"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>');
  eq(drawioCli('validate', unnamed, '--page', '0').status, 0, 'a warning alone passes');
  eq(drawioCli('validate', unnamed, '--strict', '--page', '0').status, 1, '--strict still fails on a warning');

  const range = drawioCli('validate', ARGS_STARTER, '--page', '1');
  eq(range.status, 1, 'a page the file lacks fails');
  assert(range.stdout.includes('FAIL') && range.stdout.includes('page 1 is out of range'), 'says which page is missing');

  for (const bad of [['--page'], ['--page', '-1'], ['--page', '1.5'], ['--page', 'abc'], ['--page', ''], ['--page', '1e3'],
    ['--page', '--json'], ['--page', '0', '--page', '0'], ['--stirct']]) {
    const u = drawioCli('validate', ARGS_STARTER, ...bad);
    eq(u.status, 2, `${bad.join(' ')}: usage status`);
    assert(/non-negative integer|needs a value|more than once|unknown option/.test(u.stderr) && u.stderr.includes('usage:'), `${bad.join(' ')}: said "${stderrLine(u)}"`);
    assert(!u.stdout.includes('PASS') && !hasStack(u), `${bad.join(' ')}: nothing validated, no stack trace`);
  }
  eq(drawioCli('validate').status, 2, 'no file is a usage error');
  const help = drawioCli('validate', '--help');
  assert(help.status === 0 && help.stdout.includes('--page'), 'help names --page');
});

// The one route the builders do not cover: an edit made by hand, by a script or
// through MCP set_page. Both engines run the same shared library (#179).
test('backup copies a file beside itself before an edit, in both engines (#179)', () => {
  const dir = join(TMP, 'backup-cli');
  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'checkout.drawio');
  const original = '<mxfile>hand-edited</mxfile>';
  writeFileSync(target, original);

  const r = drawioCli('backup', target);
  eq(r.status, 0, `backup status (stderr: ${stderrLine(r)})`);
  const written = r.stdout.trim();
  assert(/checkout[.]backup-\d{8}-\d{6}[.]drawio$/.test(written), `printed ${written}`);
  eq(readFileSync(written, 'utf8'), original, 'the backup is not a copy of the file');

  const scene = join(dir, 'scene.excalidraw');
  writeFileSync(scene, '{}');
  const ex = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'excalidraw', 'backup', scene], { encoding: 'utf8' });
  eq(ex.status, 0, `excalidraw backup status (stderr: ${ex.stderr})`);
  assert(existsSync(ex.stdout.trim()), 'the excalidraw side wrote no backup');

  const missing = drawioCli('backup', join(dir, 'nope.drawio'));
  eq(missing.status, 1, 'a file that does not exist exits 1');
  assert(missing.stderr.includes('no such file'), `said "${stderrLine(missing)}"`);

  for (const bad of [[], ['--keep-backups'], ['--keep-backups', 'two'], ['--keep-backups', '-1'], ['--nope']]) {
    const u = drawioCli('backup', ...(bad.length ? [target, ...bad] : []));
    eq(u.status, 2, `${bad.join(' ') || 'no file'}: usage status`);
    assert(!hasStack(u), `${bad.join(' ')}: no stack trace`);
  }
  eq(readdirSync(dir).filter((f) => f.startsWith('checkout.backup-')).length, 1, 'a refused flag writes no backup');
});

// The tag scanner extractCells needs is forgiving on purpose, and it recovers
// from a mismatched closing tag rather than seeing one, so the validator used to
// answer PASS for XML no parser would accept (#155). The page body below is the
// one from the report, and its only defect is </WRONG>.
const PAGE_CELLS = '<mxCell id="0"/><mxCell id="1" parent="0"/>'
  + '<mxCell id="a" vertex="1" parent="1"><mxGeometry x="0" y="0" width="100" height="50" as="geometry"/></mxCell>';

test('the validator refuses XML that is not well-formed (#155)', () => {
  const malformed = [
    ['a closing tag that matches nothing',
      `<mxfile><diagram id="p" name="P"><mxGraphModel><root>${PAGE_CELLS}</WRONG></mxGraphModel></diagram></mxfile>`,
      /<\/WRONG> closes <root>/],
    ['an element that is never closed',
      `<mxfile><diagram id="p" name="P"><mxGraphModel><root>${PAGE_CELLS}</root></mxGraphModel></diagram>`,
      /<mxfile> is never closed/],
    ['the same attribute twice',
      '<mxfile><diagram id="p" name="P"><mxGraphModel><root><mxCell id="0"/>'
      + '<mxCell id="1" parent="0" parent="0"/></root></mxGraphModel></diagram></mxfile>',
      /attribute parent appears twice/],
    ['an unquoted attribute value',
      '<mxfile><diagram id=p name="P"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'
      + '</root></mxGraphModel></diagram></mxfile>',
      /is not quoted/],
    ['a raw ampersand in an attribute value',
      '<mxfile><diagram id="p" name="P"><mxGraphModel><root><mxCell id="0"/>'
      + '<mxCell id="1" parent="0" value="a & b"/></root></mxGraphModel></diagram></mxfile>',
      /raw "&"/],
    ['content after the root element',
      `<mxfile><diagram id="p" name="P"><mxGraphModel><root>${PAGE_CELLS}</root></mxGraphModel></diagram></mxfile><mxfile/>`,
      /a second root element/],
  ];
  for (const [what, xml, expected] of malformed) {
    const p = join(TMP, `wellformed-${what.replace(/[^a-z]+/gi, '-')}.drawio`);
    writeFileSync(p, xml);
    const r = validator.validateFile(p);
    eq(r.ok, false, `${what} must fail`);
    assert(r.errors.some((e) => /not well-formed XML at line \d+, column \d+/.test(e) && expected.test(e)),
      `${what} must say where and why, got: ${r.errors.join('; ')}`);
    eq(drawioCli('validate', p).status, 1, `${what} fails on the command line too`);
  }
});

// Well-formedness is checked, not tidiness: everything XML actually allows has
// to keep passing, or the gate becomes a style opinion.
test('declarations, comments, CDATA and quoting stay acceptable (#155)', () => {
  const p = join(TMP, 'wellformed-legal.drawio');
  writeFileSync(p, '<?xml version="1.0" encoding="UTF-8"?>\n'
    + "<!-- written by hand -->\n"
    + "<mxfile host='local' agent=\"a &amp; b\">"
    + '<diagram id="p" name="P"><mxGraphModel><root>'
    + '<mxCell id="0"/><mxCell id="1" parent="0"/>'
    + '<mxCell id="a" vertex="1" parent="1" value="&lt;b&gt;x&lt;/b&gt;">'
    + '<mxGeometry x="0" y="0" width="100" height="50" as="geometry"/></mxCell>'
    + '<![CDATA[free text < & > inside]]>'
    + '</root></mxGraphModel></diagram></mxfile>\n'
    + '<!-- and a trailing comment -->\n');
  const r = validator.validateFile(p);
  assert(!r.errors.some((e) => /well-formed/.test(e)), `legal XML must not be called malformed: ${r.errors.join('; ')}`);
  eq(r.ok, true, `legal XML must pass: ${r.errors.join('; ')}`);

  // Well-formed but not a diagram: the parse names the root it did find, which
  // is what the two wrapper string checks used to do less accurately.
  const wrong = join(TMP, 'wellformed-wrong-root.drawio');
  writeFileSync(wrong, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
  const w = validator.validateFile(wrong);
  eq(w.ok, false, 'a well-formed non-mxfile document must not pass');
  assert(w.errors.some((e) => e === 'the root element is <svg>, not <mxfile>, and no diagram is embedded in it'), `errors: ${w.errors.join('; ')}`);
});

test('a compressed page is checked after it is decoded (#155)', () => {
  const pack = (inner) => deflateRawSync(Buffer.from(encodeURIComponent(inner), 'binary')).toString('base64');
  const wrap = (body) => `<mxfile compressed="true"><diagram id="p" name="P">${body}</diagram></mxfile>`;

  const good = join(TMP, 'wellformed-packed-good.drawio');
  writeFileSync(good, wrap(pack(`<mxGraphModel><root>${PAGE_CELLS}</root></mxGraphModel>`)));
  const okResult = validator.validateFile(good);
  eq(okResult.ok, true, `a well-formed compressed page passes: ${okResult.errors.join('; ')}`);
  eq(okResult.info.pages[0].compressed, true, 'and really was compressed');

  const bad = join(TMP, 'wellformed-packed-bad.drawio');
  writeFileSync(bad, wrap(pack(`<mxGraphModel><root>${PAGE_CELLS}</WRONG></mxGraphModel>`)));
  const r = validator.validateFile(bad);
  eq(r.ok, false, 'a malformed compressed page must fail');
  assert(r.errors.some((e) => /^page 0: not well-formed XML at line \d+, column \d+/.test(e)),
    `the error names the page, got: ${r.errors.join('; ')}`);
});

// The wrapper is not a cheaper place to leak than the cells are: the report
// says what went wrong with the markup and where, never what the diagram says.
test('a well-formedness error quotes no attribute value (#155)', () => {
  const p = join(TMP, 'wellformed-secret.drawio');
  const secret = 'Acme Bank card issuing';
  writeFileSync(p, `<mxfile><diagram id="p" name="${secret}"><mxGraphModel><root>`
    + `<mxCell id="0"/><mxCell id="1" parent="0" value="${secret}" style="a & b"/>`
    + `</root></mxGraphModel></diagram></mxfile>`);
  const r = validator.validateFile(p);
  eq(r.ok, false, 'the raw ampersand fails the file');
  const said = JSON.stringify(r);
  assert(!said.includes('Acme'), `the report repeats the diagram's text: ${r.errors.join('; ')}`);
});

test('validateFile fails a page it cannot check and throws on a malformed index (#37)', () => {
  const broken = join(TMP, 'broken-one-page.drawio');
  writeFileSync(broken, '<mxfile><diagram name="b" id="b"><mxGraphModel><root>'
    + '<mxCell id="0"/><mxCell id="1" parent="0"/>'
    + '<mxCell id="e" edge="1" parent="1" source="1" target="nope"><mxGeometry relative="1" as="geometry"/></mxCell>'
    + '</root></mxGraphModel></diagram></mxfile>');
  eq(validator.validateFile(broken).ok, false, 'the broken page fails');
  eq(validator.validateFile(broken, { pageIndex: 0 }).ok, false, 'page 0 is that page');
  const missing = validator.validateFile(broken, { pageIndex: 999 });
  eq(missing.ok, false, 'page 999 of a one-page file must not pass');
  assert(missing.errors.some((e) => e === 'page 999 is out of range: "broken-one-page.drawio" has 1 page (0-0)'), `errors: ${missing.errors.join('; ')}`);
  eq(missing.info.pages.length, 0, 'no page is claimed as validated');
  for (const pageIndex of [-1, 1.5, NaN, Infinity, '0']) {
    let threw = null;
    try { validator.validateFile(broken, { pageIndex }); } catch (error) { threw = error; }
    assert(threw instanceof TypeError && /pageIndex must be a non-negative integer/.test(threw.message), `pageIndex ${String(pageIndex)} was accepted`);
  }
  const good = validator.validateFile(ARGS_STARTER, { pageIndex: 0 });
  assert(good.ok && good.info.pages[0].index === 0, 'a real page still validates');
});

test('build reads the spec, not the --out value, and refuses a bad command line in one line (#37)', () => {
  const dir = join(TMP, 'build-args');
  mkdirSync(dir, { recursive: true });
  const out = join(dir, 'arch.drawio');
  const specBytes = readFileSync(SPEC);
  const flagFirst = drawioCli('build', '--out', out, SPEC);
  eq(flagFirst.status, 0, `--out before the spec (stderr: ${stderrLine(flagFirst)})`);
  eq(JSON.parse(flagFirst.stdout).wrote, out, 'reports the output it wrote');
  assert(validator.validateFile(out).ok, 'the spec was built');
  assert(readFileSync(SPEC).equals(specBytes), 'the spec was never written to');

  const malformed = join(dir, 'malformed.spec.json');
  writeFileSync(malformed, '{ "nodes": [ ');
  const target = join(dir, 'never.drawio');
  for (const [args, message] of [
    [[malformed, '--out', target], /is not valid JSON$/],
    [[join(dir, 'absent.spec.json'), '--out', target], /^no spec file at /],
    [[SPEC, SPEC, '--out', target], /expected one spec file, got 2/],
    [['--out', target], /expected a spec file/],
    [[SPEC], /--out <file.drawio> is required/],
    [[SPEC, '--out'], /--out needs a value/],
    [[SPEC, '--out', target, '--verbose'], /--verbose applies to --print-style/],
  ]) {
    const r = drawioCli('build', ...args);
    const shown = args.map((a) => basename(a)).join(' ');
    eq(r.status, 2, `${shown}: usage status`);
    assert(message.test(stderrLine(r)), `${shown}: said "${stderrLine(r)}"`);
    assert(!hasStack(r) && !existsSync(target), `${shown}: no stack trace and nothing written`);
  }
  eq(drawioCli('build', malformed, '--out', target).stderr.trim().split('\n').length, 1, 'a malformed spec is one line');
});

// Fifteen keys per cell, pretty-printed, made the starter's table 11 KB: the
// route the read hook names in place of reading the file (#385).
test('analyze --cells prints one compact row per cell, every key only with --all (#385)', () => {
  const cells = drawioCli('analyze', '--page', '0', ARGS_STARTER, '--cells');
  eq(cells.status, 0, stderrLine(cells));
  assert(cells.stdout.length < 6144, `the starter's table is ${cells.stdout.length} B`);
  const rows = cells.stdout.trim().split('\n').map((line) => JSON.parse(line));
  const all = drawioCli('analyze', '--page', '0', ARGS_STARTER, '--cells', '--all');
  eq(all.status, 0, stderrLine(all));
  const full = JSON.parse(all.stdout);
  eq(rows.map((r) => r.id).join(), full.map((r) => r.id).join(), 'a row for every cell --all lists');
  assert(rows.every((r) => !Object.values(r).some((v) => v === null || v === false)), 'no empty keys');
  const edge = full.find((r) => r.kind === 'edge');
  eq(JSON.stringify(rows.find((r) => r.id === edge.id).src), JSON.stringify(edge.src), 'an edge keeps its ends');
  assert(full.every((r) => 'fill' in r && 'src' in r), '--all keeps every key');
  const bare = drawioCli('analyze', ARGS_STARTER, '--all');
  eq(bare.status, 2, 'and needs --cells');
  assert(/--all goes with --cells/.test(stderrLine(bare)), stderrLine(bare));
  // --labels adds the plain label to a row, for the questions the geometry cannot answer (#523).
  const labelled = drawioCli('analyze', '--page', '0', ARGS_STARTER, '--cells', '--labels');
  eq(labelled.status, 0, stderrLine(labelled));
  const withLabels = labelled.stdout.trim().split('\n').map((line) => JSON.parse(line));
  eq(withLabels.map((r) => r.id).join(), rows.map((r) => r.id).join(), 'the same rows');
  eq(withLabels.filter((r) => r.label).length, rows.filter((r) => r.labelWords).length, 'a label wherever the cell has words');
  assert(withLabels.every((r) => !r.label || (!/[<>]/.test(r.label) && r.label.length <= 120)), 'plain text, cut at 120');
  assert(rows.every((r) => !('label' in r)), 'and without the flag, none');
  const lonely = drawioCli('analyze', ARGS_STARTER, '--labels');
  eq(lonely.status, 2, '--labels needs --cells');
  assert(/--labels goes with --cells/.test(stderrLine(lonely)), stderrLine(lonely));
});

test('analyze --page is checked the same way, and a missing page exits 1 instead of crashing (#37)', () => {
  const cells = drawioCli('analyze', '--page', '0', ARGS_STARTER, '--cells');
  eq(cells.status, 0, `--page 0 --cells (stderr: ${stderrLine(cells)})`);
  assert(cells.stdout.trim().split('\n').every((line) => JSON.parse(line).id), 'prints the geometry table, a row per line');

  const range = drawioCli('analyze', ARGS_STARTER, '--page', '3', '--images');
  eq(range.status, 1, 'a page the file lacks');
  assert(/page 3 is out of range/.test(range.stderr) && !hasStack(range), `said "${stderrLine(range)}"`);

  for (const [args, message] of [
    [[ARGS_STARTER, '--page', 'abc', '--cells'], /--page must be a non-negative integer/],
    [[ARGS_STARTER, '--page', '0'], /--page selects the page for --cells or --images/],
    [[ARGS_STARTER, ARGS_STARTER, '--cells'], /--cells and --images read one file/],
    [[ARGS_STARTER, '--bogus', 'none'], /unknown option --bogus/],
  ]) {
    const r = drawioCli('analyze', ...args);
    eq(r.status, 2, `${args.slice(1).join(' ')}: usage status`);
    assert(message.test(r.stderr) && !hasStack(r), `${args.slice(1).join(' ')}: said "${stderrLine(r)}"`);
  }
  const summary = join(TMP, 'analyze-summary.json');
  eq(drawioCli('analyze', '--out', summary, ARGS_STARTER).status, 0, '--out before the file');
  assert(existsSync(summary), 'summary written');
});

// `analyze a.drawio --out a.drawio` wrote its summary over the diagram, with no
// backup and exit 0, and `build` wrote a diagram over its own spec (#349).
test('analyze and build refuse an --out that names their input or the wrong kind of file (#349)', () => {
  const dir = join(TMP, 'out-guard');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const diagram = join(dir, 'a.drawio');
  const spec = join(dir, 'a.spec.json');
  writeFileSync(diagram, readFileSync(ARGS_STARTER));
  writeFileSync(spec, readFileSync(join(SKILL, 'assets', 'templates', 'starter-architecture.spec.json')));
  const before = { [diagram]: readFileSync(diagram, 'utf8'), [spec]: readFileSync(spec, 'utf8') };
  for (const [args, message] of [
    [['analyze', diagram, '--out', diagram], /is the file this reads/],
    [['analyze', diagram, '--out', join(dir, 'x.excalidraw')], /is a \.excalidraw diagram/],
    [['build', spec, '--out', spec], /is the file this reads/],
    [['build', spec, '--out', join(dir, 'x.excalidraw')], /--out must end in \.drawio or \.dio or \.xml, got "\.excalidraw"/],
  ]) {
    const r = drawioCli(...args);
    eq(r.status, 2, `${args.join(' ')}: usage status`);
    assert(message.test(r.stderr) && !hasStack(r), `${args[0]}: said "${stderrLine(r)}"`);
  }
  for (const [file, text] of Object.entries(before)) eq(readFileSync(file, 'utf8'), text, `${file} untouched`);
  eq(readdirSync(dir).length, 2, 'no backup and no stray file');
  eq(drawioCli('build', spec, '--out', join(dir, 'b.drawio'), '--defaults').status, 0, 'a .drawio still builds');
  eq(drawioCli('analyze', diagram, '--out', join(dir, 'summary.json')).status, 0, 'a .json summary still writes');
});

// A hard link to the input has a path of its own, so the #349 guard let
// `analyze a.drawio --out summary.json` replace the diagram through it (#391).
test('analyze and build refuse an --out that is another name for their input (#391)', () => {
  const dir = join(TMP, 'out-alias');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const diagram = join(dir, 'a.drawio');
  const spec = join(dir, 'a.spec.json');
  writeFileSync(diagram, readFileSync(ARGS_STARTER));
  writeFileSync(spec, readFileSync(join(SKILL, 'assets', 'templates', 'starter-architecture.spec.json')));
  linkSync(diagram, join(dir, 'summary.json'));
  linkSync(spec, join(dir, 'spec-alias.drawio'));
  const before = { [diagram]: readFileSync(diagram, 'utf8'), [spec]: readFileSync(spec, 'utf8') };
  for (const args of [['analyze', diagram, '--out', join(dir, 'summary.json')], ['build', spec, '--out', join(dir, 'spec-alias.drawio')]]) {
    const r = drawioCli(...args);
    eq(r.status, 2, `${args[0]} through a hard link: usage status`);
    assert(/is the file this reads/.test(r.stderr) && !hasStack(r), `${args[0]}: said "${stderrLine(r)}"`);
  }
  for (const [file, text] of Object.entries(before)) eq(readFileSync(file, 'utf8'), text, `${file} untouched`);
  eq(readdirSync(dir).filter((f) => f.includes('.backup-')).length, 0, 'no backup');
  eq(drawioCli('analyze', diagram, '--out', join(dir, 'own.json')).status, 0, 'a summary with its own file still writes');
  // `claude plugin eval` refuses a plugin that holds a hard link anywhere.
  rmSync(dir, { recursive: true, force: true });
});

// Run from the skill folder, as the Codex skill used to say, a relative --out
// wrote the user's diagram inside the install an update replaces (#377).
test('build refuses an --out inside the Arkitect install, unless --defaults (#377)', () => {
  const name = 'zz-install-guard';
  const spec = join(TMP, `${name}.spec.json`);
  writeFileSync(spec, JSON.stringify({ nodes: [{ id: 'a', label: 'A' }] }));
  const run = (...extra) => spawnSync(process.execPath, ['scripts/build-diagram.mjs', spec, '--out', `${name}.drawio`, ...extra],
    { cwd: SKILL, encoding: 'utf8' });
  const strays = () => readdirSync(SKILL).filter((f) => f.startsWith(name));
  try {
    const r = run();
    eq(r.status, 2, 'usage status');
    assert(/inside the Arkitect install/.test(r.stderr) && !hasStack(r), `said "${stderrLine(r)}"`);
    eq(strays().length, 0, 'nothing written');
    eq(run('--defaults').status, 0, 'the template rebuild, with --defaults, still writes');
  } finally {
    for (const f of strays()) rmSync(join(SKILL, f), { force: true });
  }
  eq(drawioCli('build', spec, '--out', join(TMP, `${name}.drawio`)).status, 0, 'the suite\'s own scratch folder still builds');
});

// A hand edit or MCP set_page that links an image passed with a warning, while
// editing.md says it fails validation, as Excalidraw's does (#379).
test('validate fails an image linked by URL, and passes Draw.io\'s own img/ artwork (#379)', () => {
  const built = builder.buildDiagram({ nodes: [{ id: 'fn', icon: 'lambda' }] }).xml;
  const check = (name, image) => {
    const file = join(TMP, `linked-${name}.drawio`);
    writeFileSync(file, image ? built.replace(/image=data:[^;"]*/, `image=${image}`) : built);
    return validator.validateFile(file);
  };
  const embedded = check('embedded', null);
  assert(embedded.ok && !embedded.warnings.length, `embedded: ${embedded.errors} ${embedded.warnings}`);
  for (const url of ['https://example.com/worker.svg', 'http://example.com/a.png', '//example.com/a.png', 'file:///C:/a.png']) {
    const r = check('url', url);
    assert(!r.ok && r.errors.some((e) => /cell "fn" links its image to a URL/.test(e)), `${url}: ${r.errors}`);
  }
  const app = check('app', 'img/lib/aws/compute/lambda.svg');
  assert(app.ok && !app.warnings.some((w) => /external image/.test(w)), `img/lib: ${app.errors} ${app.warnings}`);
});

// Every box wraps, and wrapping breaks at spaces and hyphens, so a code-style
// name ran out of both sides of its box and passed (#381).
test('validate warns on a word too wide to wrap inside its box (#381)', () => {
  const check = (label) => {
    const file = join(TMP, 'wide-word.drawio');
    writeFileSync(file, builder.buildDiagram({ nodes: [{ id: 'a', label }, { id: 'b', label: 'B', col: 1 }] }).xml);
    return validator.validateFile(file).warnings.filter((w) => /cannot wrap/.test(w));
  };
  for (const label of ['OrdersReconciliationNightlyBatchWorker', 'orders_reconciliation_nightly_batch_worker']) {
    const w = check(label);
    assert(w.length === 1 && /cell "a"/.test(w[0]) && !w[0].includes(label), `${label}: ${w}`);
  }
  for (const label of ['orders-reconciliation-nightly-batch-worker', 'Reconciliation worker']) eq(check(label).length, 0, `${label} wraps`);
});

// `layout.colPich` moved nothing and was named nowhere (#393).
test('unknownFields names an unknown key inside layout and context, and nothing a template uses (#393)', () => {
  const typo = builder.buildDiagram({ layout: { colPich: 1000 }, nodes: [{ id: 'a', col: 1 }] }).report.unknownFields;
  eq(JSON.stringify(typo.map(({ field, value }) => [field, value])), '[["layout.colPich",1000]]', 'the typo, with its value');
  assert(typo[0].valid.includes('colPitch'), 'with the keys layout takes');
  eq(builder.buildDiagram({ layout: { colPitch: 1000, _comment: 'x' }, nodes: [{ id: 'a' }] }).report.unknownFields.length, 0,
    'the right key, and a comment, report nothing');
  const pages = builder.unknownFields({ context: { pakcs: ['aws'] }, layout: { rowPitch: 200 }, pages: [{ name: 'A', nodes: [] }] });
  eq(JSON.stringify(pages.map((f) => f.field)), '["context.pakcs"]', 'a multi-page spec\'s shared context');
  const specPath = join(TMP, 'unknown-layout.spec.json');
  writeFileSync(specPath, JSON.stringify({ layout: { colPich: 1000 }, nodes: [{ id: 'a' }] }));
  const out = JSON.parse(drawioCli('build', specPath, '--out', join(TMP, 'unknown-layout.drawio')).stdout);
  eq(out.unknownFields[0]?.field, 'layout.colPich', 'the CLI report names it');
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
  const out = join(dir, 'bad.drawio');
  writeFileSync(out, 'original');
  const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', 'build', specPath, '--out', out], { encoding: 'utf8' });
  eq(r.status, 1, 'exit status');
  const body = JSON.parse(r.stderr);
  eq(body.ok, false, 'reported as not ok');
  assert(body.errors.some((e) => e.startsWith('edges[0].to: "missing"')), `errors: ${body.errors.join('; ')}`);
  eq(readFileSync(out, 'utf8'), 'original', 'the existing target was changed');
  eq(readdirSync(dir).filter((f) => f.includes('.backup-')).length, 0, 'a refused build wrote a backup');
});

test('spec checks list every broken reference, id clash and cycle in one run (#36)', () => {
  const spec = {
    title: 'Title',
    boundaries: [
      { id: 'outer', parent: 'inner', col: 0, row: 0 },
      { id: 'inner', parent: 'outer', col: 0, row: 0 },
      { id: 'shared', col: 2, row: 0 },
    ],
    nodes: [
      { id: 'a', col: 0, row: 0, parent: 'nowhere' },
      { id: 'shared', col: 1, row: 0 },
      { id: 'title', col: 2, row: 0 },
      { id: 'b-lbl', col: 3, row: 0 },
      { label: 'no id', col: 4, row: 0 },
      { id: 'c', col: 5, row: 0, parent: 'a' },
    ],
    edges: [
      { from: 'a', to: 'ghost' },
      { from: 'a' },
      { id: 'a', from: 'a', to: 'shared' },
    ],
  };
  const errors = builder.validateSpec(spec);
  for (const expected of [
    'nodes[0].parent: "nowhere" is not a boundary id',
    'nodes[1].id: "shared" is already used by boundaries[2]',
    'nodes[2].id: "title" is reserved',
    'nodes[3].id: "b-lbl" is reserved',
    'nodes[4].id: expected a non-empty string',
    'nodes[5].parent: "a" is not a boundary id',
    'boundaries[0].parent: boundary "outer" is nested inside itself',
    'boundaries[1].parent: boundary "inner" is nested inside itself',
    'edges[0].to: "ghost" is not a node or boundary id',
    'edges[1].to: missing',
    'edges[2].id: "a" is already used by nodes[0]',
  ]) {
    assert(errors.some((e) => e.startsWith(expected)), `missing "${expected}" in:\n        ${errors.join('\n        ')}`);
  }
  let thrown = null;
  try { builder.buildDiagram(spec); } catch (e) { thrown = e; }
  assert(thrown instanceof builder.SpecError, 'buildDiagram did not refuse the spec');
  eq(thrown.errors.length, errors.length, 'the thrown error carries every problem');
});

// `{}` built an empty page that validate passed (#433).
test('a spec that would draw nothing is refused, on one page or across pages (#433)', () => {
  const refused = (spec) => { try { builder.buildDiagram(spec); } catch (e) { return e; } return null; };
  for (const spec of [{}, { title: 'T' }, { nodes: [], boundaries: [], edges: [] }]) {
    const e = refused(spec);
    assert(e instanceof builder.SpecError, `${JSON.stringify(spec)} must be refused`);
    eq(JSON.stringify(e.errors), JSON.stringify(['nodes: the spec draws nothing; list each component in `nodes`']), `${JSON.stringify(spec)} is told why`);
  }
  eq(JSON.stringify(builder.validateSpec({ pages: [{ name: 'A', nodes: [] }, { name: 'B', title: 'T' }] })),
    JSON.stringify(['pages: no page draws anything; list each component in its page\'s `nodes`']), 'pages that all draw nothing');
  assert(/`node` is not a field: nodes go in `nodes`/.test(builder.validateSpec({ node: [{ id: 'a' }] })[0] ?? ''), 'a misspelled nodes list is named');
  eq(builder.validateSpec({ nodes: 'a' }).join(), 'nodes: expected an array', 'a nodes value that is not a list is told that, once');
  eq(builder.validateSpec({ nodes: [{ id: 'a' }] }).length, 0, 'control: one node builds');
  eq(builder.validateSpec({ boundaries: [{ id: 'b', label: 'B' }] }).length, 0, 'control: boundaries alone build, as pattern fragments do');
  eq(builder.validateSpec({ pages: [{ name: 'A', nodes: [] }, { name: 'B', nodes: [{ id: 'a' }] }] }).length, 0,
    'control: one page with a node builds');

  const dir = join(TMP, 'no-node');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = join(dir, 'empty.spec.json');
  const out = join(dir, 'x.drawio');
  writeFileSync(spec, '{}');
  writeFileSync(out, 'before');
  const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', 'build', spec, '--out', out, '--defaults'], { encoding: 'utf8' });
  eq(r.status, 1, `exit 1, got ${r.status}: ${r.stdout}${r.stderr}`);
  assert(/draws nothing/.test(r.stderr), r.stderr);
  eq(readFileSync(out, 'utf8'), 'before', 'nothing written');
  eq(readdirSync(dir).sort().join(), 'empty.spec.json,x.drawio', 'and no backup');
});

// ------------------------------------------------------------- UTF-8 BOM (#156)

// Windows PowerShell 5.1's `Set-Content -Encoding UTF8` writes a byte order
// mark, so a spec written on Windows is ordinary UTF-8 JSON with U+FEFF in
// front of it. Both builders refused it as "not valid JSON", which is the one
// thing it certainly was (#156).
const BOM = '\uFEFF';

test('a spec with a UTF-8 BOM builds exactly the diagram the same spec without one does (#156)', () => {
  const dir = join(TMP, 'bom');
  mkdirSync(dir, { recursive: true });
  const spec = { nodes: [{ id: 'a', label: 'Résumé 数据' }, { id: 'b', col: 1, label: 'Zürich' }], edges: [{ from: 'a', to: 'b' }] };
  const plain = join(dir, 'plain.json');
  const marked = join(dir, 'marked.json');
  writeFileSync(plain, JSON.stringify(spec), 'utf8');
  writeFileSync(marked, BOM + JSON.stringify(spec), 'utf8');
  eq(readFileSync(marked)[0], 0xEF, 'the fixture really starts with a UTF-8 BOM');

  eq(JSON.stringify(readJsonLib.readJson(marked)), JSON.stringify(spec), 'the shared reader hands the builder the spec as written');

  // Through the dispatcher, which is how a person hits this.
  const out = { plain: join(dir, 'plain.drawio'), marked: join(dir, 'marked.drawio') };
  for (const which of ['plain', 'marked']) {
    const r = drawioCli('build', which === 'plain' ? plain : marked, '--out', out[which], '--defaults');
    eq(r.status, 0, `${which}: ${stderrLine(r)}`);
  }
  assert(readFileSync(out.plain).equals(readFileSync(out.marked)), 'both specs build byte-identical diagrams');
  assert(readFileSync(out.marked, 'utf8').includes('Résumé 数据'), 'the Unicode label survives unchanged');

  // Still refused, and still without quoting what is in the file.
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, BOM + '{"nodes": [SENTINEL]}', 'utf8');
  const bad = drawioCli('build', broken, '--out', join(dir, 'broken.drawio'), '--defaults');
  eq(bad.status, 2, 'malformed JSON behind a BOM is still a usage error');
  assert(bad.stderr.includes('is not valid JSON') && !bad.stderr.includes('SENTINEL'), `concise, no content: ${stderrLine(bad)}`);

  // One mark, at the very start. A second U+FEFF is content, not an encoding
  // artefact, and a file that really is malformed must stay malformed.
  const twice = join(dir, 'twice.json');
  writeFileSync(twice, BOM + BOM + JSON.stringify(spec), 'utf8');
  eq(drawioCli('build', twice, '--out', join(dir, 'twice.drawio'), '--defaults').status, 2, 'a second BOM is not stripped');
  eq(readJsonLib.parseJson('{"a":1}').a, 1, 'text with no BOM is passed through untouched');
  eq(readJsonLib.parseJson(`${BOM}{"a":"${BOM}x"}`).a, `${BOM}x`, 'and a U+FEFF inside a string is left where it is');
});

// ------------------------------------------------------------- PowerShell entry point (#157)

// powershell.exe, not pwsh: these are the Windows entry points, and Windows
// PowerShell 5.1 is what ships. -NonInteractive so a prompt can never hang CI.
const powershell = (script, args) => spawnSync('powershell.exe',
  ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
  { encoding: 'utf8', timeout: 180000 });

// The supported Windows helper tested only whether something existed at the
// output path, so an exporter that produced nothing was reported as "rendered
// page 0" over whatever PNG was already sitting there - and the run still
// exited 0. An agent would then look at an old preview and believe its changes
// had rendered (#157). It is an adapter over render-drawio.mjs now, which backs
// the previous output up, judges success by a fresh non-empty file, and puts
// the old one back when the export fails.
test('the Windows Draw.io helper never calls a stale image a render (#157)', () => {
  const script = join(SCRIPTS, 'render-drawio.ps1');
  const source = readFileSync(script, 'utf8');
  // Checked everywhere: a second implementation must not grow back.
  assert(/render-drawio\.mjs/.test(source), 'it delegates to the tested renderer');
  assert(/exit \$code/.test(source), 'and exits with what the renderer said');
  assert(!/Test-Path \$out\b/.test(source), 'an existing output path is no longer success');
  assert(!/--page-index \(\$i \+ 1\)/.test(source), 'and there is no second page-index translation to drift');
  for (const flag of ['--page-index', '--all', '--width', '--out-dir', '--format', '--drawio-exe']) {
    assert(source.includes(flag), `the documented parameters still map to ${flag}`);
  }
  if (process.platform !== 'win32') return;

  const dir = join(TMP, 'ps-render-drawio');
  mkdirSync(dir, { recursive: true });
  const diagram = join(dir, 'sample.drawio');
  writeFileSync(diagram, '<mxfile><diagram id="p" name="P"><mxGraphModel><root>'
    + '<mxCell id="0"/><mxCell id="1" parent="0"/>'
    + '<mxCell id="a" vertex="1" parent="1" value="A" style="rounded=0">'
    + '<mxGeometry x="20" y="20" width="160" height="60" as="geometry"/></mxCell>'
    + '</root></mxGraphModel></diagram></mxfile>');

  // node.exe stands in for an exporter that fails and writes nothing: it is a
  // real executable the renderer can spawn, and Draw.io's flags are not its own.
  const stale = join(dir, 'sample.p0.png');
  writeFileSync(stale, 'stale-render');
  const over = powershell(script, ['-Path', diagram, '-OutDir', dir, '-DrawioExe', process.execPath]);
  assert(over.status !== 0, `a failed export must exit non-zero, got ${over.status}`);
  assert(!/rendered page/.test(over.stdout), `it must not say rendered: ${over.stdout.trim()}`);
  assert(/page 0 FAILED/.test(over.stdout), `it says which page failed: ${over.stdout.trim()}`);
  eq(readFileSync(stale, 'utf8'), 'stale-render', 'the previous output is put back untouched');

  // The same failure with nothing already there must not invent a file.
  rmSync(stale, { force: true });
  for (const f of readdirSync(dir)) if (f.includes('.backup-')) rmSync(join(dir, f), { force: true });
  const fresh = powershell(script, ['-Path', diagram, '-OutDir', dir, '-DrawioExe', process.execPath]);
  assert(fresh.status !== 0, `a failed export with no previous output must exit non-zero, got ${fresh.status}`);
  eq(existsSync(stale), false, 'and leaves no output behind');

  // Parameters really reach the renderer: only it knows the page count.
  const range = powershell(script, ['-Path', diagram, '-OutDir', dir, '-PageIndex', '5', '-DrawioExe', process.execPath]);
  assert(range.status !== 0, '-PageIndex past the end fails');
  assert(/out of range/.test(range.stdout + range.stderr), `-PageIndex reached the renderer: ${(range.stdout + range.stderr).trim()}`);
});

// ------------------------------------------------------------- spec numbers (#115)

test('a node or boundary without col or row sits at 0, and fractional or negative coordinates still build (#115)', () => {
  const geometry = (xml, id) => xml.match(new RegExp(`<mxCell id="${id}"[^>]*>\\s*<mxGeometry x="([^"]*)" y="([^"]*)" width="([^"]*)" height="([^"]*)"`))?.slice(1).join(',');
  const bare = builder.buildDiagram({ boundaries: [{ id: 'z', label: 'Zone' }], nodes: [{ id: 'a', label: 'A' }] }).xml;
  const zero = builder.buildDiagram({ boundaries: [{ id: 'z', label: 'Zone', col: 0, row: 0 }], nodes: [{ id: 'a', label: 'A', col: 0, row: 0 }] }).xml;
  assert(!/NaN|Infinity/.test(bare), 'no NaN or Infinity in the geometry');
  eq(geometry(bare, 'a'), geometry(zero, 'a'), 'a node without col and row is drawn at col 0, row 0');
  eq(geometry(bare, 'z'), geometry(zero, 'z'), 'so is a boundary');
  const spec = { nodes: [{ id: 'a', label: 'Zürich — 東京', col: 1.5, row: -0.5 }] };
  eq(builder.validateSpec(spec).length, 0, 'fractional and negative coordinates are valid');
  const xAt = (col) => Number(geometry(builder.buildDiagram({ nodes: [{ id: 'a', label: 'A', col, row: -0.5 }] }).xml, 'a').split(',')[0]);
  assert(xAt(1) < xAt(1.5) && xAt(1.5) < xAt(2), `a fractional column lands between columns: ${xAt(1)} < ${xAt(1.5)} < ${xAt(2)}`);
  assert(!/NaN/.test(builder.buildDiagram(spec).xml), 'a Unicode label with fractional coordinates builds');
});

test('numeric spec fields are checked in one run, each problem naming its field (#115)', () => {
  const problems = builder.validateSpec({
    layout: { originX: 'left', colPitch: 0 },
    legendY: '10',
    boundaries: [{ id: 'z', label: 'Z', col: 0, row: 0, cols: 0.5, rows: 2, padTop: -1 }],
    nodes: [
      { id: 'a', label: 'A', col: 'oops', row: 0 },
      { id: 'b', label: 'B', col: 0, row: 1, width: -10, height: 0, fontSize: '12' },
      { id: 'c', label: 'C', col: 2, row: null },
    ],
    edges: [{ from: 'a', to: 'b', labelPos: 'mid' }],
  });
  const expected = [
    'layout.originX: expected a finite number, got "left"',
    'layout.colPitch: expected a number greater than 0, got 0',
    'spec.legendY: expected a finite number, got "10"',
    'boundaries[0].cols: expected a number of at least 1, got 0.5',
    'boundaries[0].padTop: expected a number of at least 0, got -1',
    'nodes[0].col: expected a finite number, got "oops"',
    'nodes[1].width: expected a number greater than 0, got -10',
    'nodes[1].height: expected a number greater than 0, got 0',
    'nodes[1].fontSize: expected a number greater than 0, got "12"',
    'edges[0].labelPos: expected a finite number, got "mid"',
  ];
  eq(problems.join('\n'), expected.join('\n'), 'every numeric problem, and a null row taken as absent');
  eq(builder.validateSpec({ layout: 'wide', nodes: [{ id: 'a' }] }).join(), 'layout: expected an object', 'a layout that is not an object');
  eq(builder.validateSpec({ nodes: [{ id: 'a', col: Infinity, row: NaN }] }).length, 2, 'Infinity and NaN from the API are refused too');
  let thrown;
  try { builder.buildDiagram({ nodes: [{ id: 'a', label: 'A', col: 'oops', row: 0 }] }); } catch (e) { thrown = e; }
  assert(thrown instanceof builder.SpecError, 'buildDiagram refuses the spec instead of writing NaN');
});

test('a spec with a bad number is refused on the command line before any backup or write (#115)', () => {
  const dir = join(TMP, 'spec-numbers');
  mkdirSync(dir, { recursive: true });
  const specPath = join(dir, 'bad.spec.json');
  writeFileSync(specPath, JSON.stringify({ nodes: [{ id: 'a', label: 'A', col: 'oops', row: 0, width: -10 }] }));
  const out = join(dir, 'bad.drawio');
  writeFileSync(out, 'original');
  const r = buildCli(specPath, '--out', out);
  eq(r.status, 1, 'exit status');
  eq(JSON.parse(r.stderr).errors.join(' | '),
    'nodes[0].col: expected a finite number, got "oops" | nodes[0].width: expected a number greater than 0, got -10', 'both fields named');
  eq(readFileSync(out, 'utf8'), 'original', 'the existing target is untouched');
  eq(readdirSync(dir).filter((f) => f.includes('.backup-')).length, 0, 'no backup was written');
});

// null is documented as taking the default, and numberProblems lets it through
// for exactly that reason - but object spread then wrote the null over the
// default it was supposed to fall back to, so a whole grid collapsed onto one
// column (#153).
test('an explicit null takes the default, exactly as leaving the field out does (#153)', () => {
  const nodes = [{ id: 'a', label: 'A', col: 0 }, { id: 'b', label: 'B', col: 1 }];
  // The file carries the spec as written, nulls included (#388); the drawing is what must match.
  const drawn = (spec) => builder.buildDiagram(spec).xml.replace(/ arkitect-spec="[^"]*"/, '');
  const nulled = drawn({ layout: { colPitch: null, rowPitch: null, originX: null }, nodes });
  const absent = drawn({ nodes });
  eq(nulled, absent, 'a null layout value must build the same file as no value at all');
  const p = join(TMP, 'null-defaults.drawio');
  writeFileSync(p, nulled);
  const r = validator.validateFile(p);
  assert(r.ok, `the build validates: ${r.errors.join('; ')}`);
  eq(r.info.pages[0].overlaps, 0, 'two columns must not land on top of each other');
});

// Every operand finite, the product not: what used to be written was
// pageWidth="Infinity" and a coordinate to match (#153).
test('a coordinate that overflows the layout is refused, naming the field (#153)', () => {
  const overflowing = [
    [{ nodes: [{ id: 'a', label: 'A', col: 1e308 }] }, 'nodes[0].col: 1e+308 is past what this layout\'s grid can reach'],
    [{ nodes: [{ id: 'a', label: 'A', row: -1e308 }] }, 'nodes[0].row: -1e+308 is past what this layout\'s grid can reach'],
    [{ boundaries: [{ id: 'z', label: 'Z', col: 0, cols: 1e308 }] }, 'boundaries[0].cols: 1e+308 is past what this layout\'s grid can reach'],
    [{ layout: { colPitch: 1e308 }, nodes: [{ id: 'a', label: 'A', col: 1e10 }] },
      'nodes[0].col: 10000000000 is past what this layout\'s grid can reach'],
  ];
  for (const [spec, expected] of overflowing) {
    eq(builder.validateSpec(spec).length, 0, `the fields are individually finite: ${JSON.stringify(spec)}`);
    let thrown;
    try { builder.buildDiagram(spec); } catch (e) { thrown = e; }
    assert(thrown instanceof builder.SpecError, `${JSON.stringify(spec)} must be refused`);
    eq(thrown.errors.join(' | '), expected, 'the field responsible is named');
  }
  // The pitch is what decides, so the same col is fine with the default one.
  assert(!/NaN|Infinity/.test(builder.buildDiagram({ nodes: [{ id: 'a', label: 'A', col: 1e10 }] }).xml),
    'a large but reachable column still builds');
});

test('an overflowing spec never reaches the target file or a backup (#153)', () => {
  const dir = join(TMP, 'spec-overflow');
  mkdirSync(dir, { recursive: true });
  const specPath = join(dir, 'overflow.spec.json');
  writeFileSync(specPath, JSON.stringify({ nodes: [{ id: 'a', label: 'A', col: 1e308 }] }));
  const out = join(dir, 'overflow.drawio');
  writeFileSync(out, 'original');
  const r = buildCli(specPath, '--out', out);
  eq(r.status, 1, 'exit status');
  eq(JSON.parse(r.stderr).errors.join(' | '), 'nodes[0].col: 1e+308 is past what this layout\'s grid can reach', 'the field is named');
  eq(readFileSync(out, 'utf8'), 'original', 'the existing target is untouched');
  eq(readdirSync(dir).filter((f) => f.includes('.backup-')).length, 0, 'no backup was written');
});

test('nested boundaries build, an edge may end on a boundary, and automatic edge ids skip taken ones (#36)', () => {
  const spec = {
    boundaries: [
      { id: 'outer', label: 'Outer', col: 0, row: 0, cols: 3 },
      { id: 'inner', label: 'Inner', parent: 'outer', col: 1, row: 0, cols: 2 },
    ],
    nodes: [
      { id: 'a', label: 'A', col: 0, row: 0, parent: 'outer' },
      { id: 'e1', label: 'Named like an edge', col: 1, row: 0, parent: 'inner' },
      { id: 'c', label: 'C', col: 2, row: 0, parent: 'inner' },
    ],
    edges: [
      { from: 'a', to: 'e1', label: 'first' },
      { from: 'e1', to: 'c' },
      { from: 'a', to: 'inner', kind: 'async' },
    ],
  };
  eq(builder.validateSpec(spec).length, 0, 'a valid nested spec was refused');
  const out = join(TMP, 'nested-boundaries.drawio');
  writeFileSync(out, builder.buildDiagram(spec).xml);
  const r = validator.validateFile(out);
  assert(r.ok, `validation errors: ${r.errors.join('; ')}`);
  const cells = core.extractCells(core.readMxfile(out).pages[0].xml);
  eq(new Set(cells.map((c) => c.id)).size, cells.length, 'cell ids are unique');
  const edges = cells.filter((c) => c.edge && !c.id.startsWith('legend'));
  eq(edges.length, 3, 'every requested edge was drawn');
  assert(edges.some((c) => c.source === 'a' && c.target === 'inner'), 'the edge to a boundary was drawn');
});

test('an unknown edge kind draws as a flow instead of crashing on its label (#36)', () => {
  const { xml } = builder.buildDiagram({
    nodes: [{ id: 'a', label: 'A', col: 0, row: 0 }, { id: 'b', label: 'B', col: 1, row: 0 }],
    edges: [{ from: 'a', to: 'b', kind: 'asnyc', label: 'typo' }, { from: 'b', to: 'a', kind: 'flow' }],
  });
  const out = join(TMP, 'unknown-kind.drawio');
  writeFileSync(out, xml);
  const cells = core.extractCells(core.readMxfile(out).pages[0].xml);
  const edges = cells.filter((c) => c.edge);
  eq(edges.length, 2, 'both edges drawn');
  const kindPart = (style) => style.replace(/(?:exit|entry)(?:X|Y|Dx|Dy|Perimeter)=[^;]*;/g, '');
  eq(kindPart(edges[0].style), kindPart(edges[1].style), 'the unknown kind is not drawn as a flow');
  assert(!cells.some((c) => c.id === 'legend'), 'the unknown kind earned a legend of its own');
});

test('an unknown node or edge kind is named in the build report with what it was drawn as (#48)', () => {
  const spec = {
    boundaries: [{ id: 'scope', kind: 'aws-clod', label: 'Scope', col: 0, row: 0, cols: 4 }],
    nodes: [{ id: 'a', kind: 'box', label: 'A', col: 0, row: 0 }, { id: 'b', kind: 'cylinder', label: 'B', col: 1, row: 0 },
      { id: 'c', kind: 'constructor', label: 'C', col: 2, row: 0 }, { id: 'd', label: 'D', col: 3, row: 0 }],
    edges: [{ from: 'a', to: 'b', kind: 'asnyc' }, { from: 'b', to: 'c', kind: 'toString' },
      { from: 'c', to: 'd', kind: 'async' }, { from: 'a', to: 'd' }],
  };
  const { report } = builder.buildDiagram(spec);
  eq(JSON.stringify(report.unknownKinds.map((u) => [u.field, u.value, u.drawnAs])), JSON.stringify([
    ['boundaries[0].kind', 'aws-clod', 'scope'],
    ['nodes[1].kind', 'cylinder', 'box'], ['nodes[2].kind', 'constructor', 'box'],
    ['edges[0].kind', 'asnyc', 'flow'], ['edges[1].kind', 'toString', 'flow'],
  ]), 'every unknown kind, in spec order, with its fallback');
  for (const u of report.unknownKinds) {
    const expected = u.field.startsWith('boundaries') ? 'aws-cloud' : (u.field.startsWith('nodes') ? 'icon' : 'async');
    assert(u.valid.includes(expected) && !u.valid.includes(u.value), `${u.field} lists the valid kinds`);
  }
  eq(builder.buildDiagram({
    boundaries: [{ id: 's', kind: 'scope' }, { id: 'c', kind: 'aws-cloud' },
      { id: 'g', kind: 'aws-group', grIcon: 'mxgraph.aws4.group_region' }, { id: 'l', kind: 'lane' }, { id: 'o' }],
    nodes: [{ id: 'a', kind: 'note', label: 'A', col: 0, row: 0 }, { id: 'd', label: 'D', col: 1, row: 0 }],
    edges: [{ from: 'a', to: 'd', kind: 'error' }, { from: 'd', to: 'a' }],
  }).report.unknownKinds.length, 0, 'known and omitted kinds report nothing');

  eq(builder.buildDiagram({ pages: [{ boundaries: [{ id: 's', kind: 'aws-clod' }] }] }).report.unknownKinds[0].field,
    'pages[0].boundaries[0].kind', 'a page-qualified boundary path is reported');

  const specPath = join(TMP, 'unknown-kinds.spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = JSON.parse(execFileSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', join(TMP, 'unknown-kinds.drawio')], { encoding: 'utf8' }));
  eq(JSON.stringify(out.unknownKinds.map((u) => u.value)), JSON.stringify(['aws-clod', 'cylinder', 'constructor', 'asnyc', 'toString']),
    'the CLI prints them and the build still succeeds');
});

test('an aws-group reports a missing or unknown grIcon and never writes undefined (#476)', () => {
  const spec = {
    boundaries: [
      { id: 'missing', kind: 'aws-group', label: 'Missing', col: 0 },
      { id: 'short', kind: 'aws-group', label: 'Short', col: 1, grIcon: 'region' },
      { id: 'typo', kind: 'aws-group', label: 'Typo', col: 2, grIcon: 'mxgraph.aws4.group_regoin' },
      { id: 'known', kind: 'aws-group', label: 'Known', col: 3, grIcon: 'mxgraph.aws4.group_region' },
    ],
  };
  const { xml, report } = builder.buildDiagram(spec);
  eq(JSON.stringify(report.unknownKinds.map((u) => [u.field, u.value, u.drawnAs])), JSON.stringify([
    ['boundaries[0].grIcon', undefined, 'plain aws-group'],
    ['boundaries[1].grIcon', 'region', 'plain aws-group'],
    ['boundaries[2].grIcon', 'mxgraph.aws4.group_regoin', 'plain aws-group'],
  ]), 'each absent or unknown group icon is reported with its fallback');
  for (const u of report.unknownKinds) {
    assert(u.valid.includes('mxgraph.aws4.group_region'), `${u.field} lists known group icons`);
  }
  assert(!xml.includes('grIcon=undefined'), 'a missing group icon is never serialized as undefined');
  assert(xml.includes('grIcon=mxgraph.aws4.group_region'), 'a known group icon is still drawn');

  const specPath = join(TMP, 'aws-group-gricon.spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = buildCli(specPath, '--out', join(TMP, 'aws-group-gricon.drawio'));
  eq(out.status, 0, 'the CLI build succeeds with the honest fallback');
  const printed = JSON.parse(out.stdout);
  assert(printed.todo.some((line) => line.includes('boundaries[0].grIcon')),
    `the missing icon reaches todo: ${JSON.stringify(printed.todo)}`);
});

test('an aws4 node with no resIcon is drawn as a box and reported, and never writes undefined (#489)', () => {
  const spec = {
    nodes: [
      { id: 'a', kind: 'aws4', label: 'Orders' },
      { id: 'b', kind: 'aws4', resIcon: 'mxgraph.aws4.lambda', label: 'Worker', col: 1 },
      { id: 'c', kind: 'aws4', resIcon: 7, label: 'Number', col: 2 },
    ],
    edges: [{ from: 'a', to: 'b' }],
  };
  const { xml, report } = builder.buildDiagram(spec);
  eq(JSON.stringify(report.unknownKinds.map((u) => [u.field, u.value, u.drawnAs])), JSON.stringify([
    ['nodes[0].resIcon', undefined, 'box'],
    ['nodes[2].resIcon', 7, 'box'],
  ]), 'each aws4 node without a shape name is reported with its fallback');
  assert(!xml.includes('resIcon=undefined') && !xml.includes('resIcon=7'), 'no resIcon is written for them');
  eq(xml.match(/resIcon=/g).length, 1, 'only the node that named a shape draws as a resource icon');
  assert(xml.includes('resIcon=mxgraph.aws4.lambda'), 'a node with a resIcon is drawn as before');
  eq(builder.buildDiagram({ nodes: [spec.nodes[1]] }).report.unknownKinds.length, 0, 'a valid resIcon reports nothing');

  const specPath = join(TMP, 'aws4-resicon.spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = buildCli(specPath, '--out', join(TMP, 'aws4-resicon.drawio'), '--defaults');
  eq(out.status, 0, 'the CLI build succeeds with the honest fallback');
  assert(JSON.parse(out.stdout).todo.some((line) => line.includes('nodes[0].resIcon')), 'the missing shape reaches todo');
});

test('a label, title or subtitle that is not text is refused, naming its field and the \\n spelling (#488)', () => {
  const spec = {
    title: ['Orders', 'platform'], subtitle: { text: 'v2' },
    boundaries: [{ id: 'g', label: true }],
    nodes: [
      { id: 'a', kind: 'box', label: ['Search index', 'OpenSearch'], parent: 'g' },
      { id: 'b', kind: 'box', label: { text: 'Worker' }, col: 1 },
    ],
    edges: [{ from: 'a', to: 'b', label: ['writes'] }],
  };
  eq(builder.validateSpec(spec).join('\n'), [
    'spec.title: expected text, got a list; join the lines with \\n',
    'spec.subtitle: expected text, got an object',
    'boundaries[0].label: expected text, got true',
    'nodes[0].label: expected text, got a list; join the lines with \\n',
    'nodes[1].label: expected text, got an object',
    'edges[0].label: expected text, got a list; join the lines with \\n',
  ].join('\n'), 'every field that is not text');
  let thrown;
  try { builder.buildDiagram(spec); } catch (e) { thrown = e; }
  assert(thrown instanceof builder.SpecError, 'buildDiagram refuses it instead of drawing [object Object]');
  eq(builder.validateSpec({ pages: [{ id: 'p', name: 'P', nodes: [{ id: 'a', label: ['x'] }] }] }).join(),
    'pages[0].nodes[0].label: expected text, got a list; join the lines with \\n', 'on a page of a multi-page spec too');

  // What still draws: a string with \n, a number, an absent or null label, and the empty string.
  const { xml } = builder.buildDiagram({
    title: 7,
    nodes: [{ id: 'a', kind: 'box', label: 'Search index\nOpenSearch' }, { id: 'b', kind: 'box', label: 42, col: 1 },
      { id: 'c', kind: 'box', label: null, col: 2 }, { id: 'd', kind: 'box', label: '', col: 3 }],
    edges: [{ from: 'a', to: 'b', label: 3 }],
  });
  assert(xml.includes('value="Search index&lt;br&gt;OpenSearch"') && xml.includes('value="42"') && xml.includes('value="3"'),
    'a \\n label and a number still draw');

  const specPath = join(TMP, 'label-not-text.spec.json');
  const outPath = join(TMP, 'label-not-text.drawio');
  writeFileSync(specPath, JSON.stringify(spec));
  rmSync(outPath, { force: true });
  const out = buildCli(specPath, '--out', outPath, '--defaults');
  eq(out.status, 1, 'the CLI refuses the spec');
  assert(!existsSync(outPath), 'nothing is written');
});

// A misspelled or invented field was the one spec mistake that passed in
// silence: the build succeeded, the report said nothing, and the agent that
// wrote a deliberate visual choice was never told it had no effect. An eval run
// wrote `"style": "strokeColor=#232f3e;..."` on five boundaries and got house
// colours back without a word (#205).
test('an unknown spec field is named in the build report, and the build still succeeds (#205)', () => {
  const spec = {
    boundaries: [{ id: 'scope', label: 'Scope', col: 0, row: 0, cols: 2, tint: 'blue' }],
    nodes: [
      { id: 'a', kind: 'box', label: 'A', col: 0, row: 0, parent: 'scope',
        style: 'strokeColor=#232f3e;fillColor=#ffffff;strokeWidth=2' },
      { id: 'b', kind: 'box', label: 'B', col: 1, row: 0, parent: 'scope', fill: '#eee', constructor: 1 },
    ],
    edges: [{ from: 'a', to: 'b', label: 'x', thickness: 3 }],
  };
  const { xml, report } = builder.buildDiagram(spec);
  assert(xml.includes('<mxCell'), 'the build still succeeds; an unknown field is not a broken spec');

  eq(JSON.stringify(report.unknownFields.map((u) => [u.field, u.value])), JSON.stringify([
    ['boundaries[0].tint', 'blue'],
    ['nodes[0].style', 'strokeColor=#232f3e;fillColor=#ffffff;strokeWidth=2'],
    ['nodes[1].fill', '#eee'],
    ['nodes[1].constructor', 1],
    ['edges[0].thickness', 3],
  ]), 'every unknown key, in spec order, with the value that was written');

  // An inherited name is a key like any other, as it is for kinds.
  assert(report.unknownFields.some((u) => u.field.endsWith('.constructor')), 'an inherited name counts as unknown');
  for (const u of report.unknownFields) {
    assert(Array.isArray(u.valid) && u.valid.includes('id') && !u.valid.includes(u.field.split('.').pop()),
      `${u.field} lists the fields that part does take`);
  }
  // `style` is what an agent reaches for when the house style will not give it
  // what it wants, so that one is answered rather than only named.
  const styled = report.unknownFields.find((u) => u.field === 'nodes[0].style');
  assert(/kind/.test(styled.hint), `the style hint points at kind: ${styled.hint}`);

  // Every documented field stays silent, including the ones no template uses.
  eq(builder.buildDiagram({
    boundaries: [{ id: 's', label: 'S', kind: 'lane', col: 0, row: 0, cols: 2, rows: 1, color: '#333', dashed: false,
      padLeft: 10, padRight: 10, padTop: 10, padBottom: 10 }],
    nodes: [
      { id: 'a', kind: 'text', label: 'A', parent: 's', col: 0, row: 0, width: 80, height: 40,
        color: '#333', fontSize: 14, bold: true, align: 'left' },
      { id: 'b', kind: 'icon', label: 'B', icon: 'aws/lambda', pack: 'aws', size: 60, col: 1, row: 0 },
    ],
    edges: [{ id: 'e', kind: 'async', from: 'a', to: 'b', label: 'x', labelPos: -0.2 }],
  }).report.unknownFields.length, 0, 'no documented field is reported');

  const specPath = join(TMP, 'unknown-fields.spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = JSON.parse(execFileSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', join(TMP, 'unknown-fields.drawio')], { encoding: 'utf8' }));
  eq(JSON.stringify(out.unknownFields.map((u) => u.field)), JSON.stringify([
    'boundaries[0].tint', 'nodes[0].style', 'nodes[1].fill', 'nodes[1].constructor', 'edges[0].thickness',
  ]), 'the CLI prints them and exits 0');
});

// One level up from #205: a misspelled `edges` dropped every connector and the
// report said nothing (#221). A key starting with `_` is a comment.
test('an unknown top-level spec key is named, and a _comment is not (#221)', () => {
  const spec = {
    _meta: 'x', legned: true,
    nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', col: 1 }],
    edge: [{ from: 'a', to: 'b' }],
  };
  const { xml, report } = builder.buildDiagram(spec);
  eq((xml.match(/edge="1"/g) ?? []).length, 0, 'the misspelled list still draws nothing');
  eq(JSON.stringify(report.unknownFields.map((u) => u.field)), JSON.stringify(['legned', 'edge']),
    'each unknown top-level key, bare, in spec order; _meta is a comment');
  assert(/`edges`/.test(report.unknownFields.find((u) => u.field === 'edge').hint), 'edge points at edges');

  // A spec with pages keeps layout and context at the top, and they are known.
  eq(JSON.stringify(builder.unknownFields({ _comment: 'x', layout: {}, context: { packs: ['aws'] }, pages: [{ name: 'A', nodes: [] }] })),
    '[]', 'the keys a multi-page spec keeps at the top are known');

  for (const file of readdirSync(join(SKILL, 'assets', 'templates')).filter((f) => f.endsWith('.spec.json'))) {
    const template = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', file), 'utf8'));
    eq(JSON.stringify(builder.unknownFields(template)), '[]', `${file} reports nothing unknown`);
  }

  const specPath = join(TMP, 'unknown-top-level.spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = JSON.parse(execFileSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', join(TMP, 'unknown-top-level.drawio')], { encoding: 'utf8' }));
  eq(JSON.stringify(out.unknownFields.map((u) => u.field)), JSON.stringify(['legned', 'edge']), 'the CLI prints them');
});

// Pattern 7 offered a recipe the builder cannot execute: filled blue circles
// sat on the connectors, drawn from a raw ellipse style. A model following the
// selector reached an unknown kind and an unfilled rectangle, or hand-written
// XML - inventing ids, styles and connector-relative placement, which is the
// work the scripts are supposed to own. A sequence keeps its meaning in the
// edge labels, and that is a fragment the builder draws (#193).
test('the numbered-flow pattern builds numbered edge labels, with no unknown kind (#193)', () => {
  const fragments = JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', 'patterns.json'), 'utf8'));
  const frag = fragments['numbered-flow'];
  assert(frag, 'patterns.json has no numbered-flow fragment');
  eq(frag.pattern, 7, 'the fragment names the catalog section it belongs to');

  const { xml, report } = builder.buildDiagram({ nodes: frag.nodes, edges: frag.edges });
  eq(report.unknownKinds.length, 0, `the fragment uses supported kinds: ${JSON.stringify(report.unknownKinds)}`);
  eq(report.unknownFields.length, 0, `and supported fields: ${JSON.stringify(report.unknownFields)}`);

  const numbered = [...xml.matchAll(/value="([^"]*)"/g)].map((m) => m[1]).filter((v) => /^[\dA-Z]+\.\s/.test(v));
  eq(numbered.join(' | '), 'A. Submit request | B. Submit request | 1. Persist | 2. Notify',
    'the numbers reach the generated XML as edge labels, in reading order; the ways in are lettered (#251)');

  // The recipe is gone from the default reading path, and the evidence for what
  // the corpus actually did is kept off it, in the style guide.
  const catalog = readFileSync(join(SKILL, 'references', 'pattern-catalog.md'), 'utf8');
  const section = catalog.slice(catalog.indexOf('## 7. Numbered flow'), catalog.indexOf('## 8. Legend'));
  assert(!/ellipse;fillColor/.test(section), 'the raw badge style is back on the default reading path');
  assert(section.includes('numbered-flow'), 'section 7 does not point at the fragment that draws it');
  // It carries what to number (#251), and stays under the largest section, so
  // it never sets the SKILL.md reading budget.
  const others = catalog.split(/\n(?=## \d)/).filter((s) => !s.startsWith('## 7.')).map((s) => Buffer.byteLength(s));
  assert(Buffer.byteLength(section) < Math.max(...others), `section 7 is ${Buffer.byteLength(section)} bytes, the largest`);
  assert(/one sequence per page/.test(section.replace(/\s+/g, ' ')), 'section 7 no longer says what to number');
  assert(/ellipse;fillColor/.test(readFileSync(join(SKILL, 'references', 'style-guide.md'), 'utf8')),
    'the badge evidence was dropped rather than moved to the style guide');
});

// A boundary owns what is inside it: the nodes are its children and move with
// it. A plain box laid over the same nodes draws much the same picture, owns
// nothing, and validates. An eval run drew five AWS accounts that way; its spec
// gave each `width: 2, height: 2`, a count of grid cells read as pixels, which
// draws a 2px dot. Both mistakes are arithmetic the builder can do (#204).
// A node with an icon and no kind drew a plain box, and the agent reported
// the icon anyway (#228).
test('a node that names an icon draws it without kind "icon", and a box that names one says so (#228)', () => {
  const { xml, report } = builder.buildDiagram({ nodes: [
    { id: 'p', icon: 'databases/postgresql', label: 'Postgres' },
    { id: 'q', icon: 'nothing-like-this-exists', label: 'Quillrose Ledger', col: 1 },
    { id: 'b', kind: 'box', icon: 'databases/postgresql', label: 'Box', col: 2 },
  ] });
  const style = (id) => xml.match(new RegExp(`<mxCell id="${id}"[^>]*style="([^"]*)"`))[1];
  assert(style('p').startsWith('shape=image;'), `the kind-less node draws its icon: ${style('p').slice(0, 40)}`);
  eq(report.used.map((u) => u.id).join(','), 'databases/postgresql', 'resolved and reported');
  eq(report.missing.map((m) => m.query).join(','), 'nothing-like-this-exists', 'an unresolvable one is reported missing');
  assert(!style('b').startsWith('shape=image;'), 'an explicit box stays a box');
  eq(report.notes.join('; '), 'nodes[2].icon is not drawn: the node\'s kind is "box"; leave kind out, or set it to "icon"', 'and says so');
});

test('a box drawn where a boundary was meant is named in the build report (#204)', () => {
  const spec = {
    nodes: [
      { id: 'mgmt', kind: 'box', label: 'Management Account', col: 0, row: 1, width: 2, height: 2 },
      { id: 'org', kind: 'box', label: 'Organizations', col: 0, row: 1 },
      { id: 'security', kind: 'box', label: 'Security Account', col: 3, row: 1, width: 520, height: 320 },
      { id: 'gd', kind: 'box', label: 'GuardDuty', col: 3, row: 1 },
      { id: 'sh', kind: 'box', label: 'Security Hub', col: 4, row: 1 },
      { id: 'panel', kind: 'panel', label: 'Unknown kind, drawn as a box', col: 0, row: 4, width: 520, height: 320 },
      { id: 'inside', kind: 'icon', icon: 'aws/aws-lambda', label: 'Lambda', col: 0, row: 4 },
    ],
  };
  const { xml, report } = builder.buildDiagram(spec);
  assert(xml.includes('value="Security Account"'), 'the build still succeeds; the box is drawn as asked');
  eq(JSON.stringify(report.looksLikeBoundary.map(({ hint, ...r }) => r)), JSON.stringify([
    { field: 'nodes[0].width', node: 'mgmt', value: 2 },
    { field: 'nodes[0].height', node: 'mgmt', value: 2 },
    { field: 'nodes[2]', node: 'security', covers: ['gd'] },
    { field: 'nodes[5]', node: 'panel', covers: ['inside'] },
  ]), 'the grid-cell size and both covering boxes, in spec order; the dot covers nothing it is smaller than');
  const [cells, , covering] = report.looksLikeBoundary;
  assert(/pixels/.test(cells.hint) && /boundaries/.test(cells.hint), `the size hint names the unit and the fix: ${cells.hint}`);
  assert(/`boundaries`/.test(covering.hint) && /`parent`/.test(covering.hint), `the cover hint names the fix: ${covering.hint}`);

  // What is not a boundary claim stays silent.
  eq(JSON.stringify(builder.buildDiagram({
    boundaries: [{ id: 'acct', kind: 'scope', label: 'A real boundary', col: 0, row: 0, cols: 2 }],
    nodes: [
      { id: 'a', kind: 'box', label: 'A child', parent: 'acct', col: 0, row: 0 },
      { id: 'b', kind: 'box', label: 'Another', parent: 'acct', col: 1, row: 0 },
      { id: 'backdrop', kind: 'box', label: 'Backdrop, nothing inside', col: 6, row: 0, width: 520, height: 320 },
      { id: 'clip', kind: 'box', label: 'Wide, clips a neighbour', col: 0, row: 3, width: 500 },
      { id: 'neighbour', kind: 'box', label: 'Neighbour', col: 1, row: 3 },
      { id: 'note', kind: 'note', label: 'A note over things', col: 0, row: 5, width: 520, height: 320 },
      { id: 'text', kind: 'text', label: 'A heading over things', col: 1, row: 5, width: 900, height: 320 },
      { id: 'twin', kind: 'box', label: 'Same size, same cell', col: 0, row: 5 },
      { id: 'under', kind: 'box', label: 'Under the note', col: 0, row: 5 },
    ],
  }).report.looksLikeBoundary), '[]', 'a real boundary, a backdrop, a clipped neighbour, a note, a text and two same-size boxes are not flagged');

  const templates = join(SKILL, 'assets', 'templates');
  for (const f of readdirSync(templates).filter((f) => f.endsWith('.spec.json'))) {
    eq(builder.buildDiagram(JSON.parse(readFileSync(join(templates, f), 'utf8'))).report.looksLikeBoundary.length, 0,
      `${f} is flagged: a template is what agents copy`);
  }

  const specPath = join(TMP, 'looks-like-boundary.spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = JSON.parse(execFileSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', join(TMP, 'looks-like-boundary.drawio')], { encoding: 'utf8' }));
  eq(JSON.stringify(out.looksLikeBoundary.map((u) => u.field)), JSON.stringify([
    'nodes[0].width', 'nodes[0].height', 'nodes[2]', 'nodes[5]',
  ]), 'the CLI prints them and exits 0');
});

// A landing-zone run drew each account as a box beside its services, which
// covers nothing, so nothing was reported and the file had no container (#203).
test('a box named like an account or a VPC is listed with the boundary to paste in its place (#203)', () => {
  const nodes = [
    { id: 'mgmt', kind: 'box', label: 'Management Account', col: 1, row: 0 },
    { id: 'org', kind: 'icon', icon: 'aws/aws-organizations', label: 'AWS Organizations', col: 2, row: 0 },
    { id: 'w2', kind: 'box', label: 'Workload Account 2', col: 0, row: 2 },
    { id: 'vpc', label: 'Prod VPC', col: 1, row: 2 },
    { id: 'svc', kind: 'box', label: 'Account service', col: 2, row: 2 },
  ];
  const found = builder.buildDiagram({ nodes, edges: [{ from: 'mgmt', to: 'org' }] }).report.looksLikeBoundary;
  eq(found.map((f) => `${f.node}:${f.named}`).join(), 'mgmt:account,w2:account,vpc:vpc', 'a service named after accounts is not one');
  eq(JSON.stringify(found[0].boundary), '{"id":"mgmt","label":"Management Account","col":1,"row":0,"cols":1,"rows":1}', 'the entry to paste');
  // Pasted, spanned and parented, it draws a container and the list empties.
  const fixed = builder.buildDiagram({
    boundaries: [{ ...found[0].boundary, cols: 2 }],
    nodes: [{ ...nodes[1], parent: 'mgmt' }],
  });
  eq(fixed.report.looksLikeBoundary.length, 0, 'nothing left to report');
  assert(/id="mgmt"[^>]*container=1/.test(fixed.xml), 'a container');
});

// A boundary was sized from its grid span alone: a default 190px box crossed
// both sides of a one-cell scope, and one given no col or row sat at the page
// origin while its children were drawn far to the right. Validate passed both
// (#295).
test('a Draw.io boundary grows to hold its children, nested ones and captions included, and validate names one that does not (#295)', () => {
  mkdirSync(TMP, { recursive: true });
  const geometry = (xml) => {
    const cells = new Map();
    for (const m of xml.matchAll(/<mxCell id="([^"]+)"[^>]*?parent="([^"]+)"[^>]*>\s*<mxGeometry x="(-?\d+)" y="(-?\d+)" width="(\d+)" height="(\d+)"/g)) {
      cells.set(m[1], { parent: m[2], x: Number(m[3]), y: Number(m[4]), w: Number(m[5]), h: Number(m[6]) });
    }
    const abs = (id) => {
      const c = cells.get(id);
      const p = cells.has(c.parent) ? abs(c.parent) : { x: 0, y: 0 };
      return { x: c.x + p.x, y: c.y + p.y, w: c.w, h: c.h };
    };
    return abs;
  };
  const inside = (abs, child, parent, gap = 0) => {
    const c = abs(child); const p = abs(parent);
    return c.x >= p.x + gap && c.y >= p.y + gap && c.x + c.w <= p.x + p.w - gap && c.y + c.h <= p.y + p.h - gap;
  };
  const clean = (xml, name) => {
    const file = join(TMP, `${name}.drawio`);
    writeFileSync(file, xml);
    return validator.validateFile(file).warnings.filter((w) => /outside its container|container "/.test(w));
  };

  const one = builder.buildDiagram({ boundaries: [{ id: 'group', kind: 'scope', label: 'Service' }], nodes: [{ id: 'worker', parent: 'group', label: 'Worker' }] });
  assert(inside(geometry(one.xml), 'worker', 'group', 25), 'the issue\'s worker sits inside its scope with the default padding');
  eq(clean(one.xml, 'p295-one').join(), '', 'validates clean');

  const spec = {
    boundaries: [
      { id: 'cloud', kind: 'aws-cloud', label: 'AWS Cloud', col: 0, row: 0 },
      { id: 'core', kind: 'scope', label: 'Core services', parent: 'cloud' },
      { id: 'edge', kind: 'scope', label: 'Edge', parent: 'cloud', col: 0, row: 0 },
    ],
    nodes: [
      { id: 'cdn', kind: 'icon', icon: 'aws/amazon-cloudfront', label: 'CDN', parent: 'edge', col: 0, row: 0 },
      { id: 'wide', label: 'A box wider than its cell', parent: 'edge', col: 0, row: 1, width: 320 },
      { id: 'fn', kind: 'icon', icon: 'aws/aws-lambda', label: 'An orders function with a caption far wider than its icon', parent: 'core', col: 4, row: 0 },
      { id: 'q', kind: 'icon', icon: 'aws/amazon-simple-queue-service', label: 'Queue', parent: 'core', col: 5, row: 2 },
    ],
    edges: [{ from: 'cdn', to: 'fn' }, { from: 'fn', to: 'q' }, { from: 'wide', to: 'q' }],
  };
  const built = builder.buildDiagram(spec);
  const abs = geometry(built.xml);
  for (const [child, parent] of [['cdn', 'edge'], ['wide', 'edge'], ['fn', 'core'], ['q', 'core'], ['edge', 'cloud'], ['core', 'cloud']]) {
    assert(inside(abs, child, parent, 10), `${child} inside ${parent}`);
  }
  assert(abs('core').y - abs('cloud').y >= 30, 'a nested boundary sits under its parent\'s name');
  eq(clean(built.xml, 'p295-nested').join(' | '), '', 'no child outside, no caption across a border');
  for (const e of ['e0', 'e1', 'e2'].map((_, i) => spec.edges[i])) {
    assert(new RegExp(`source="${e.from}" target="${e.to}"`).test(built.xml), `edge ${e.from} -> ${e.to} still bound to its nodes`);
  }
  // A span asked for is a minimum: a child inside it changes nothing.
  const asked = builder.buildDiagram({ boundaries: [{ id: 'b', label: 'B', col: 0, row: 0, cols: 4, rows: 2 }], nodes: [{ id: 'i', kind: 'icon', icon: 'aws/aws-lambda', label: 'L', parent: 'b', col: 1, row: 0 }] });
  const grid = builder.buildDiagram({ boundaries: [{ id: 'b', label: 'B', col: 0, row: 0, cols: 4, rows: 2 }], nodes: [] });
  eq(asked.xml.match(/<mxCell id="b"[\s\S]*?<\/mxCell>/)[0], grid.xml.match(/<mxCell id="b"[\s\S]*?<\/mxCell>/)[0], 'the grid span holds');

  // A file built before this, read back: validate names the child and its container.
  const old = one.xml.replace(/(<mxCell id="group"[^>]*>\s*<mxGeometry x=")-?\d+(" y="\d+" width=")\d+/, '$140$2158')
    .replace(/(<mxCell id="worker"[^>]*>\s*<mxGeometry x=")-?\d+/, '$1-16');
  eq(clean(old, 'p295-old').join(), 'page 0: cell "worker" is drawn 16px outside its container "group"; widen the container, '
    + 'or rebuild from the spec, which sizes a boundary to hold what names it as parent', 'both ids, and by how much');
});

// A boundary covers every cell between its members, so a node the spec put
// outside it, set between two members, was drawn inside it; validate passed
// and the report said nothing (#378).
test('a Draw.io node drawn inside a boundary it is not a member of is noted by the build and warned by validate (#378)', () => {
  const stray = (spec, name) => {
    const { xml, report } = builder.buildDiagram(spec);
    const file = join(TMP, `${name}.drawio`);
    writeFileSync(file, xml);
    const warned = validator.validateFile(file).warnings.filter((w) => /is not its child/.test(w));
    return { notes: report.notes.filter((n) => /is not its member/.test(n)), warned };
  };
  const nodes = (outside) => [{ id: 'a', label: 'Orders', col: 0, parent: 'vpc' }, { id: 'w', label: 'Worker', col: outside === 1 ? 2 : 1, parent: 'vpc' },
    { id: 'b', label: 'Outside', col: outside }];
  const between = stray({ boundaries: [{ id: 'vpc', label: 'VPC' }], nodes: nodes(1) }, 'p378-between');
  eq(between.notes.join(), 'node "b" is drawn inside or across boundary "vpc" but is not its member: move it past the members of "vpc", '
    + 'or make it a member (`parent`)', 'the build names the node and the boundary');
  eq(between.warned.join(), 'page 0: cell "b" is drawn inside or across container "vpc" but is not its child: move it clear, '
    + 'or make it a child of "vpc"', 'validate names both');
  const control = stray({ boundaries: [{ id: 'vpc', label: 'VPC' }], nodes: nodes(2) }, 'p378-control');
  eq([...control.notes, ...control.warned].join(), '', 'outside, past the members: nothing');
  // A nested member is no stray, and two sibling scopes that overlap are named once.
  const nested = stray({ boundaries: [{ id: 'vpc', label: 'VPC' }, { id: 'sub', label: 'Subnet', parent: 'vpc' }],
    nodes: [{ id: 'a', label: 'A', parent: 'sub' }, { id: 'c', label: 'C', parent: 'vpc', col: 1 }] }, 'p378-nested');
  eq([...nested.notes, ...nested.warned].join(), '', 'members at any depth');
  const siblings = stray({ boundaries: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }],
    nodes: [{ id: 'a', label: 'A', parent: 'x', col: 0 }, { id: 'b', label: 'B', parent: 'y', col: 1 }, { id: 'c', label: 'C', parent: 'x', col: 2 }] }, 'p378-siblings');
  assert(siblings.notes.some((n) => /boundary "y" is drawn inside or across boundary "x"/.test(n)), siblings.notes.join(' | '));
  eq(siblings.notes.filter((n) => /^boundary/.test(n)).length, 1, 'one pair, one note');
  for (const name of ['starter-architecture', 'as-is-to-be']) {
    const spec = JSON.parse(readFileSync(join(ROOT, 'skills', 'arkitect-drawio', 'assets', 'templates', `${name}.spec.json`), 'utf8'));
    const t = stray(spec, `p378-${name}`);
    eq([...t.notes, ...t.warned].join(), '', `${name}: no new entry`);
  }
});

// Asked to add one node, an agent rebuilt a hand-drawn .drawio from a new spec
// and reported it had followed the file; the build said nothing (#339).
test('a build over a .drawio Arkitect did not write says so in its notes, naming the backup (#339)', () => {
  const dir = join(TMP, 'p339');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = join(dir, 's.json');
  const out = join(dir, 'checkout.drawio');
  writeFileSync(spec, JSON.stringify({ nodes: [{ id: 'a', label: 'A' }] }));
  writeFileSync(out, '<mxfile host="Electron" agent="Mozilla/5.0 draw.io/29.0.3" version="29.0.3"><diagram name="P" id="p">'
    + '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>');
  const first = JSON.parse(buildCli(spec, '--out', out, '--defaults').stdout);
  eq(first.notes.length, 1, 'one note');
  assert(first.notes[0].startsWith(`${out} carries no sign of an Arkitect build`) && first.notes[0].includes(first.backup)
    && first.notes[0].includes('references/editing.md'), first.notes[0]);
  eq(readFileSync(first.backup, 'utf8').includes('draw.io/29.0.3'), true, 'the backup is the hand-drawn file');
  eq(JSON.parse(buildCli(spec, '--out', out, '--defaults').stdout).notes.join(), '', 'rebuilding its own output says nothing');
  assert(builder.isArkitectDrawio(builder.buildDiagram({ nodes: [{ id: 'a' }] }).xml), 'the builder signs what it writes');
  rmSync(dir, { recursive: true, force: true });
});

// A file Arkitect built and someone then added to passed as its own: a
// rebuild dropped the added cell with nothing said, and retention deleted the
// one backup holding it a few rebuilds later (#376).
test('a rebuild over a .drawio someone added to names the dropped cells, and retention keeps their backup (#376)', () => {
  const dir = join(TMP, 'p376');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = join(dir, 's.json');
  const out = join(dir, 'a.drawio');
  writeFileSync(spec, JSON.stringify({ nodes: [{ id: 'orders', label: 'Orders' }, { id: 'worker', label: 'Worker', col: 1 }],
    edges: [{ from: 'orders', to: 'worker' }] }));
  const build = () => JSON.parse(buildCli(spec, '--out', out, '--defaults').stdout);
  const addCell = () => writeFileSync(out, readFileSync(out, 'utf8').replace('</root>',
    '<mxCell id="added" value="Audit &lt;b&gt;log&lt;/b&gt;" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="80" y="400" width="190" height="60" as="geometry" /></mxCell></root>'));
  build();
  eq(build().notes.join(), '', 'a rebuild over its own untouched output says nothing');
  addCell();
  const dropped = build();
  eq(dropped.notes.length, 1, 'one note');
  assert(dropped.notes[0].includes('"added" (Audit log)') && dropped.notes[0].includes(dropped.backup)
    && dropped.notes[0].includes('references/editing.md'), dropped.notes[0]);
  assert(/\.backup-\d{8}-\d{6}-kept(-\d+)?\.drawio$/.test(dropped.backup), dropped.backup);
  assert(readFileSync(dropped.backup, 'utf8').includes('id="added"'), 'the kept backup holds the cell');
  for (let i = 0; i < 7; i++) eq(build().notes.join(), '', `rebuild ${i + 1} drops nothing more`);
  const holding = readdirSync(dir).filter((f) => f.includes('.backup-') && readFileSync(join(dir, f), 'utf8').includes('id="added"'));
  eq(holding.length, 1, 'seven rebuilds later, a backup still holds the added cell');
  eq(readdirSync(dir).filter((f) => /\.backup-\d{8}-\d{6}(-\d+)?\.drawio$/.test(f)).length, 6, 'retention still keeps the oldest and the newest five');
  // Ids the builder makes up are not someone's work, nor is a spec's edge renamed.
  const ids = (text) => builder.droppedCells(text, builder.buildDiagram({ nodes: [{ id: 'orders', label: 'Orders' }] }).xml).map((d) => d.id).join();
  eq(ids(builder.buildDiagram({ title: 'T', nodes: [{ id: 'orders' }, { id: 'w', col: 1 }], edges: [{ from: 'orders', to: 'w', label: 'x' }] }).xml), 'w',
    'a node dropped from the spec is named; title, e1 and e1-lbl are not');
  rmSync(dir, { recursive: true, force: true });
});

// A cell id is unique only within its page, and the rebuild compared ids
// across the whole file: a cell added to one page went with nothing said when
// another page used the same id, and retention deleted its backup (#425).
test('a rebuild names a cell added to one page even when another page uses its id, and keeps its backup (#425)', () => {
  const dir = join(TMP, 'p425');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = join(dir, 's.json');
  const out = join(dir, 'a.drawio');
  const pages = [{ id: 'p', name: 'First', nodes: [{ id: 'orders', label: 'Orders' }] }, { id: 'q', name: 'Second', nodes: [{ id: 'a', label: 'Worker' }] }];
  writeFileSync(spec, JSON.stringify({ pages }));
  const build = () => JSON.parse(buildCli(spec, '--out', out, '--defaults').stdout);
  const cell = (id) => `<mxCell id="${id}" value="Audit log" style="rounded=0;" vertex="1" parent="1"><mxGeometry x="400" y="100" width="190" height="60" as="geometry" /></mxCell>`;
  build();
  eq(build().notes.join(), '', 'a rebuild over its own untouched output says nothing');
  writeFileSync(out, readFileSync(out, 'utf8').replace('</root>', `${cell('a')}</root>`));
  const dropped = build();
  eq(dropped.notes.length, 1, 'one note');
  assert(dropped.notes[0].includes('"a" (Audit log)') && /-kept(-\d+)?\.drawio$/.test(dropped.backup), dropped.notes[0]);
  for (let i = 0; i < 7; i++) eq(build().notes.join(), '', `rebuild ${i + 1} drops nothing more`);
  const holding = readdirSync(dir).filter((f) => f.includes('.backup-') && readFileSync(join(dir, f), 'utf8').includes('Audit log'));
  eq(holding.length, 1, 'seven rebuilds later, a backup still holds the added cell');

  // Kept on its own page, it is not dropped; a page gone takes its cells,
  // whatever the surviving page calls its own.
  const xml = builder.buildDiagram({ pages }).xml;
  const ids = (text, next = xml) => builder.droppedCells(text, next).map((d) => d.id).join();
  eq(ids(xml), '', 'every cell kept on its own page');
  const second = (text) => text.replace(/<\/root>(?![\s\S]*<\/root>)/, `${cell('extra')}</root>`);
  eq(ids(second(xml), builder.buildDiagram({ pages: [pages[0], { ...pages[1], nodes: [...pages[1].nodes, { id: 'extra', col: 1 }] }] }).xml), '',
    'a cell the rebuild draws on the same page is kept');
  eq(ids(second(xml)), 'extra', 'and named when the rebuild does not draw it there');
  eq(ids(xml.replace('</root>', `${cell('extra')}</root>`), builder.buildDiagram({ pages: [{ ...pages[1], nodes: [...pages[1].nodes, { id: 'orders', col: 1 }] }] }).xml),
    'orders,extra', 'a removed page names its cells though the surviving page has an orders');
  rmSync(dir, { recursive: true, force: true });
});

// A rebuild over a file someone restyled or moved in an editor replaced the
// change with nothing said, and its backup was an ordinary one, which
// retention deletes (#403). The build records what each cell looked like on
// <mxfile>, as it records the spec, and a rebuild compares the file with it.
test('a rebuild names a cell restyled or moved since the build, and keeps its backup (#403)', () => {
  const dir = join(TMP, 'p403');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = join(dir, 's.json');
  const out = join(dir, 'a.drawio');
  writeFileSync(spec, JSON.stringify({ title: 'Orders', nodes: [{ id: 'api', label: 'API', kind: 'icon', icon: 'aws lambda' }, { id: 'db', label: 'Orders DB', col: 1 }],
    edges: [{ from: 'api', to: 'db', label: 'writes' }] }));
  const build = () => JSON.parse(buildCli(spec, '--out', out, '--defaults').stdout);
  const edit = (fn) => writeFileSync(out, fn(readFileSync(out, 'utf8')));
  build();
  assert(/ arkitect-built="[\w-]+:[\w-]+( [\w-]+:[\w-]+)*"/.test(readFileSync(out, 'utf8')), 'the build records its cells');
  // Saved by Desktop without a change: its agent, its own attribute order and
  // spacing.
  edit((t) => {
    const saved = t.replace('agent="arkitect-drawio"', 'agent="Mozilla/5.0 draw.io/29.0.3"').replace(/ \/>/g, '/>')
      .replace(/<mxCell id="db" value="([^"]*)" style="([^"]*)" vertex="1" parent="1">/, '<mxCell id="db" parent="1" value="$1" vertex="1" style="$2">');
    assert(saved.includes('<mxCell id="db" parent="1"'), 'the save reordered db');
    return saved;
  });
  const plain = build();
  eq(plain.notes.join(), '', 'a file only opened and saved says nothing');
  assert(!/-kept/.test(plain.backup), plain.backup);
  // Restyled one, moved another.
  edit((t) => t.replace(/(<mxCell id="db"[^>]*style="[^"]*)fillColor=none;/, '$1fillColor=#FF0000;')
    .replace(/(<mxCell id="api"[\s\S]*?<mxGeometry x=")(\d+)/, (_, a, x) => `${a}${Number(x) + 200}`));
  const changed = build();
  eq(changed.notes.length, 1, 'one note');
  assert(changed.notes[0].includes('"api" (API)') && changed.notes[0].includes('"db" (Orders DB)') && changed.notes[0].includes(changed.backup)
    && changed.notes[0].includes('references/editing.md'), changed.notes[0]);
  assert(/\.backup-\d{8}-\d{6}-kept(-\d+)?\.drawio$/.test(changed.backup), changed.backup);
  assert(readFileSync(changed.backup, 'utf8').includes('fillColor=#FF0000'), 'the kept backup holds the restyle');
  assert(!readFileSync(out, 'utf8').includes('FF0000'), 'the rebuild drew the spec');
  for (let i = 0; i < 7; i++) eq(build().notes.join(), '', `rebuild ${i + 1} finds nothing more`);
  eq(readdirSync(dir).filter((f) => f.includes('.backup-') && readFileSync(join(dir, f), 'utf8').includes('FF0000')).length, 1,
    'seven rebuilds later, a backup still holds the restyle');
  // An edge rerouted and a relabelled title count too; a file built before
  // builds recorded their cells says nothing, as before.
  edit((t) => t.replace(/(<mxCell id="e1"[\s\S]*?<mxGeometry relative="1" as="geometry")\s*\/>/, '$1><Array as="points"><mxPoint x="300" y="40"/></Array></mxGeometry>')
    .replace(/(<mxCell id="title" value=")[^"]*/, '$1Orders, renamed'));
  eq(builder.changedCells(readFileSync(out, 'utf8')).map((c) => c.id).join(), 'title,e1', 'a rerouted edge and a relabelled title');
  eq(builder.changedCells(readFileSync(out, 'utf8').replace(/ arkitect-built="[^"]*"/, '')).length, 0, 'no record, nothing compared');
  rmSync(dir, { recursive: true, force: true });
});

// The spec a diagram was built from lived in a separate file, often not
// committed, so an edit meant hand-written XML, and an agent asked to add one
// node wrote a new spec for the whole diagram (#339). Every build carries its
// spec on <mxfile>, which Draw.io Desktop keeps on save, and `spec` prints it
// (#388).
test('a built .drawio carries its spec, `drawio spec` prints it, and rebuilding it reproduces the file (#388)', () => {
  const dir = join(TMP, 'p388');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const templates = join(SKILL, 'assets', 'templates');
  const odd = { title: 'Quotes "and" <tags> & ampersands', nodes: [{ id: 'a', label: 'Line one\nLine två — ü', kind: 'box' },
    { id: 'b', label: "it's `code`", col: 1 }], edges: [{ from: 'a', to: 'b', label: '50%' }] };
  const specs = [...readdirSync(templates).filter((f) => f.endsWith('.spec.json')).map((f) => [f, JSON.parse(readFileSync(join(templates, f), 'utf8'))]), ['odd', odd]];
  for (const [name, spec] of specs) {
    const { xml } = builder.buildDiagram(spec);
    eq(JSON.stringify(builder.specOf(xml)), JSON.stringify(spec), `${name}: the carried spec`);
    eq(builder.buildDiagram(builder.specOf(xml)).xml, xml, `${name}: rebuilding the carried spec`);
  }
  eq(builder.specOf('<mxfile host="Electron"><diagram name="P" id="p"><mxGraphModel/></diagram></mxfile>'), null, 'none carried');

  // Through the dispatcher: print, rebuild, byte for byte.
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', ...args], { encoding: 'utf8' });
  const spec = join(dir, 'odd.spec.json');
  const out = join(dir, 'a.drawio');
  writeFileSync(spec, JSON.stringify(odd, null, 2));
  cli('build', spec, '--out', out, '--defaults');
  const printed = cli('spec', out);
  eq(`${printed.status}|${printed.stderr}`, '0|', 'printed, nothing said');
  writeFileSync(join(dir, 'printed.json'), printed.stdout);
  cli('build', join(dir, 'printed.json'), '--out', join(dir, 'b.drawio'), '--defaults');
  eq(readFileSync(join(dir, 'b.drawio'), 'utf8'), readFileSync(out, 'utf8'), 'the printed spec rebuilds the file');
  const bare = join(dir, 'bare.drawio');
  writeFileSync(bare, '<mxfile host="Electron"><diagram name="P" id="p"><mxGraphModel><root><mxCell id="0"/></root></mxGraphModel></diagram></mxfile>');
  const none = cli('spec', bare);
  eq(none.status, 1, 'a file with no spec exits 1');
  assert(/carries no spec/.test(none.stderr) && none.stdout === '', none.stderr);
  for (const args of [[], [out, bare], [join(dir, 'missing.drawio')]]) assert(cli('spec', ...args).status === 2, `exit 2: ${args.join(' ')}`);

  // Saved in Draw.io Desktop: agent rewritten, the spec kept, a cell added.
  // It is still Arkitect's, `spec` says an editor saved it, and a rebuild from
  // its spec reports the added cell through #376's note and kept backup.
  writeFileSync(out, readFileSync(out, 'utf8').replace('agent="arkitect-drawio"', 'agent="Mozilla/5.0 draw.io/29.0.3"').replace('</root>',
    '<mxCell id="added" value="Audit log" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="80" y="400" width="190" height="60" as="geometry" /></mxCell></root>'));
  assert(builder.isArkitectDrawio(readFileSync(out, 'utf8')), 'a saved file carrying its spec is still Arkitect\'s');
  const saved = cli('spec', out);
  assert(saved.status === 0 && /saved by an editor/.test(saved.stderr), saved.stderr);
  writeFileSync(join(dir, 'saved.json'), saved.stdout);
  const rebuilt = JSON.parse(cli('build', join(dir, 'saved.json'), '--out', out, '--defaults').stdout);
  eq(rebuilt.notes.length, 1, 'one note');
  assert(rebuilt.notes[0].includes('"added" (Audit log)') && /-kept\.drawio$/.test(rebuilt.backup), rebuilt.notes[0]);
  rmSync(dir, { recursive: true, force: true });
});

// One box nudged in Desktop closed the spec route: a rebuild put it back, so the
// next change was hand-written XML. `spec --with-edits` folds a move and a new
// label into the spec, and names what a spec cannot hold (#494).
test('`drawio spec --with-edits` keeps a moved node and a new label through a rebuild, and names a restyle (#494)', () => {
  const dir = join(TMP, 'p494');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', ...args], { encoding: 'utf8' });
  const out = join(dir, 'a.drawio');
  const json = join(dir, 's.json');
  const write = (file, value) => writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  const desktop = (xml) => xml.replace('agent="arkitect-drawio"', 'agent="Mozilla/5.0 draw.io/29.0.3"');
  const move = (xml, id, dx, dy) => xml.replace(new RegExp(`(<mxCell id="${id}"[\\s\\S]*?<mxGeometry x=")(-?\\d+)(" y=")(-?\\d+)`), (_, a, x, b, y) => `${a}${Number(x) + dx}${b}${Number(y) + dy}`);
  // Where a cell is on the page, through the container it is in.
  const at = (xml, id) => {
    const cells = new Map(core.extractCells(core.parseMxfile(xml).pages[0].xml).map((c) => [c.id, c]));
    const sum = { x: 0, y: 0 };
    for (let c = cells.get(id); c?.geometry; c = cells.get(c.parent)) { sum.x += c.geometry.x ?? 0; sum.y += c.geometry.y ?? 0; }
    return sum;
  };
  const within1px = (now, was, what) => assert(Math.abs(now.x - was.x) <= 1 && Math.abs(now.y - was.y) <= 1, `${what}: ${JSON.stringify(now)}, put at ${JSON.stringify(was)}`);
  const placed = { title: 'Orders', boundaries: [{ id: 'vpc', label: 'Production VPC', col: 0, cols: 2 }],
    nodes: [{ id: 'api', label: 'Orders API', parent: 'vpc', col: 0 }, { id: 'db', label: 'Orders DB', parent: 'vpc', col: 1 }, { id: 'cache', kind: 'icon', label: 'Redis', col: 2 }],
    edges: [{ from: 'api', to: 'db', label: 'writes' }, { from: 'api', to: 'cache' }] };
  const unplaced = { ...placed, boundaries: [{ id: 'vpc', label: 'Production VPC' }], nodes: placed.nodes.map(({ col, ...n }) => n) };

  for (const [name, spec] of [['placed', placed], ['placed by the builder', unplaced]]) {
    write(json, spec);
    cli('build', json, '--out', out, '--defaults');
    const clean = cli('spec', out, '--with-edits', '--defaults');
    eq(JSON.stringify(JSON.parse(clean.stdout)), JSON.stringify(spec), `${name}: nothing edited, the spec as it was`);

    // A container dragged with what it holds, a node dragged by itself, three
    // labels retyped, one the way Desktop's editor breaks a line.
    const edited = move(move(desktop(readFileSync(out, 'utf8')), 'vpc', 37, 210), 'cache', 156, -33)
      .replace('value="Redis"', 'value="Cart&lt;div&gt;cache&lt;/div&gt;"').replace('value="writes"', 'value="stores &amp;amp; indexes"').replace('value="Orders"', 'value="Order system"');
    write(out, edited);
    const folded = cli('spec', out, '--with-edits', '--defaults');
    eq(folded.status, 0, folded.stderr);
    assert(/moved "vpc", "api", "db", "cache"; relabelled "cache", "api -> db", "title"/.test(folded.stderr) && !/not carried/.test(folded.stderr), `${name}: ${folded.stderr}`);
    eq(/give each node you add its own/.test(folded.stderr), spec === unplaced, `${name}: says when it placed the page`);
    write(json, folded.stdout);
    const built = JSON.parse(cli('build', json, '--out', out, '--defaults').stdout);
    eq(built.notes.join(), '', `${name}: a rebuild that keeps every edit has nothing to say`);
    assert(!/-kept/.test(built.backup), `${name}: ${built.backup}`);
    const now = readFileSync(out, 'utf8');
    for (const id of ['vpc', 'api', 'db', 'cache']) within1px(at(now, id), at(edited, id), `${name}, ${id}`);
    assert(now.includes('value="Cart&lt;br&gt;cache"') && now.includes('value="stores &amp;amp; indexes"') && now.includes('value="Order system"'), `${name}: the new labels`);
    // An icon found by its label keeps its mark under the new one.
    eq(builder.specOf(now).nodes[2].icon, 'Redis', `${name}: the mark is pinned`);
    eq(/<mxCell id="cache"[^>]*image=([^;"]*)/.exec(now)[1], /<mxCell id="cache"[^>]*image=([^;"]*)/.exec(edited)[1], `${name}: the same artwork`);
  }

  // What a spec cannot hold is named, and the rebuild still names and keeps it,
  // while the move beside it is carried and not named.
  write(json, placed);
  cli('build', json, '--out', out, '--defaults');
  const paint = (xml) => xml.replace(/(<mxCell id="db"[^>]*style="[^"]*)fillColor=none;/, '$1fillColor=#FF0000;');
  write(out, paint(move(desktop(readFileSync(out, 'utf8')), 'cache', 90, 40)).replace('</root>',
    '<mxCell id="added" value="Audit log" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="80" y="600" width="190" height="60" as="geometry" /></mxCell></root>'));
  const partly = cli('spec', out, '--with-edits', '--defaults');
  assert(/moved "cache"\./.test(partly.stderr) && /not carried[^\n]*"db" \(restyled\), "Audit log" \(added\)/.test(partly.stderr), partly.stderr);
  write(json, partly.stdout);
  const kept = JSON.parse(cli('build', json, '--out', out, '--defaults').stdout);
  assert(/-kept\.drawio$/.test(kept.backup) && readFileSync(kept.backup, 'utf8').includes('#FF0000'), kept.backup);
  const note = kept.notes.find((n) => n.includes('restyled, moved or relabelled'));
  assert(note.includes('"db"') && !note.includes('"cache"') && note.includes('--with-edits'), note);

  // Each other edit, by what it is called.
  const why = (xml, spec = placed) => builder.withEdits(xml).left.map((l) => `${l.name}: ${l.why}`).join('; ');
  const fresh = builder.buildDiagram(placed).xml;
  eq(why(fresh), '', 'an untouched file');
  eq(why(fresh.replace(/<mxCell id="cache"[\s\S]*?<\/mxCell>/, '')), 'cache: deleted', 'a deleted node');
  const taller = builder.withEdits(fresh.replace(/(<mxCell id="db"[\s\S]*?height=")60/, '$1120'));
  eq(JSON.stringify([taller.moved, taller.resized, taller.left]), '[[],["db"],[]]', 'a resize from one edge is not a move');
  eq(why(fresh.replace('value="writes"', 'value="&lt;b&gt;writes&lt;/b&gt;"')), 'api -> db: text formatting', 'bold text');
  eq(why(fresh.replace(/(<mxCell id="e1"[^>]*target=")db/, '$1cache')), 'api -> db: reconnected', 'an edge dropped on another node');
  eq(why(move(fresh.replace(/(<mxCell id="db"[^>]*parent=")vpc/, '$11'), 'db', 400, 300)), 'db: taken out of "vpc"', 'a node dragged out of its container');
  const renamed = builder.withEdits(fresh.replace('name="Architecture"', 'name="Target"'));
  eq(renamed.left.map((l) => `${l.name}: ${l.why}`).join(), 'Target: page renamed', 'a renamed page');

  // Two pages, each with its own cells under the same ids.
  const pages = { pages: [{ name: 'As is', nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', col: 1 }] }, { name: 'To be', nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', col: 1 }] }] };
  const two = builder.buildDiagram(pages).xml;
  const second = builder.withEdits(two.slice(0, two.lastIndexOf('<diagram')) + move(two.slice(two.lastIndexOf('<diagram')), 'b', 0, 264)).spec;
  eq(JSON.stringify(second.pages[0]), JSON.stringify(pages.pages[0]), 'the page nobody touched');
  assert(second.pages[1].nodes[1].row > 0 && second.pages[1].nodes[1].col === 1, JSON.stringify(second.pages[1]));

  // No record of the build: nothing to compare with, so the spec as built.
  write(out, move(readFileSync(out, 'utf8'), 'cache', 50, 0).replace(/ arkitect-built="[^"]*"/, ''));
  const old = cli('spec', out, '--with-edits', '--defaults');
  assert(old.status === 0 && /before builds recorded/.test(old.stderr) && JSON.stringify(JSON.parse(old.stdout)) === JSON.stringify(builder.specOf(readFileSync(out, 'utf8'))), old.stderr);
  eq(cli('spec', out, '--defaults').status, 2, '--defaults alone');
  rmSync(dir, { recursive: true, force: true });
});

// A box widened by hand went back to the builder's size, though a node has a
// `width` and a `height` to hold it. Size is folded in with the centre it moved:
// a node is drawn centred on its cell, so an edge dragged out moves that too.
test('`drawio spec --with-edits` keeps the size someone gave a node, and names a stretched mark and a boundary (#494)', () => {
  const dir = join(TMP, 'p494-size');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', ...args], { encoding: 'utf8' });
  const out = join(dir, 'a.drawio');
  const json = join(dir, 's.json');
  const boxOf = (xml, id) => {
    const cells = new Map(core.extractCells(core.parseMxfile(xml).pages[0].xml).map((c) => [c.id, c]));
    const { width, height } = cells.get(id).geometry;
    const sum = { x: 0, y: 0, width, height };
    for (let c = cells.get(id); c?.geometry; c = cells.get(c.parent)) { sum.x += c.geometry.x ?? 0; sum.y += c.geometry.y ?? 0; }
    return sum;
  };
  const resize = (xml, id, change) => xml.replace(new RegExp(`(<mxCell id="${id}"[\\s\\S]*?<mxGeometry )x="(-?\\d+)" y="(-?\\d+)" width="(\\d+)" height="(\\d+)"`),
    (_, a, ...n) => { const g = change(...n.slice(0, 4).map(Number)); return `${a}x="${g[0]}" y="${g[1]}" width="${g[2]}" height="${g[3]}"`; });
  const placed = { title: 'Orders', boundaries: [{ id: 'vpc', label: 'Production VPC' }],
    nodes: [{ id: 'api', label: 'Orders API', parent: 'vpc', col: 0 }, { id: 'db', label: 'Orders DB', parent: 'vpc', col: 1 },
      { id: 'cache', kind: 'icon', label: 'Redis', col: 2 }, { id: 'n', kind: 'note', label: 'Assumption: one region', row: 2 }],
    edges: [{ from: 'api', to: 'db', label: 'writes' }, { from: 'api', to: 'cache' }] };
  const unplaced = { ...placed, nodes: placed.nodes.map(({ col, row, ...n }) => n) };
  for (const [name, spec] of [['placed', placed], ['placed by the builder', unplaced]]) {
    writeFileSync(json, JSON.stringify(spec));
    cli('build', json, '--out', out, '--defaults');
    // One edge dragged, a corner dragged, a mark scaled, and a box both moved and resized.
    let edited = readFileSync(out, 'utf8').replace('agent="arkitect-drawio"', 'agent="Mozilla/5.0 draw.io/29.0.3"');
    edited = resize(edited, 'api', (x, y, w, h) => [x - 50, y, w + 50, h]);
    edited = resize(edited, 'db', (x, y, w, h) => [x, y, w + 31, h + 44]);
    edited = resize(edited, 'cache', (x, y, w, h) => [x, y, w * 1.5, h * 1.5]);
    edited = resize(edited, 'n', (x, y, w, h) => [x + 200, y + 90, w + 60, h + 20]);
    writeFileSync(out, edited);
    const folded = cli('spec', out, '--with-edits', '--defaults');
    assert(/moved "n"; resized "api", "db", "cache", "n"\./.test(folded.stderr) && !/not carried/.test(folded.stderr), `${name}: ${folded.stderr}`);
    eq(/give each node you add its own/.test(folded.stderr), spec === unplaced, `${name}: says when it placed the page`);
    writeFileSync(json, folded.stdout);
    const built = JSON.parse(cli('build', json, '--out', out, '--defaults').stdout);
    eq(built.notes.join(), '', `${name}: a rebuild that keeps every size has nothing to say`);
    assert(!/-kept/.test(built.backup), `${name}: ${built.backup}`);
    const now = readFileSync(out, 'utf8');
    for (const id of ['api', 'db', 'cache', 'n']) {
      const [is, was] = [boxOf(now, id), boxOf(edited, id)];
      assert(Object.keys(was).every((k) => Math.abs(is[k] - was[k]) <= 1), `${name}, ${id}: ${JSON.stringify(is)}, left at ${JSON.stringify(was)}`);
    }
  }

  // Resized about its centre, a page that placed nothing still places nothing.
  const about = builder.withEdits(resize(builder.buildDiagram(unplaced).xml, 'db', (x, y, w, h) => [x - 20, y - 10, w + 40, h + 20]));
  eq(JSON.stringify(about.spec.nodes), JSON.stringify(unplaced.nodes.map((n) => (n.id === 'db' ? { ...n, width: 230, height: 80 } : n))), 'the size and no place');
  // What no field holds is named, and the spec left alone.
  const fresh = builder.buildDiagram(placed).xml;
  for (const [id, what] of [['cache', 'a mark pulled out of its proportions'], ['vpc', 'a boundary']]) {
    const { left, resized, spec } = builder.withEdits(resize(fresh, id, (x, y, w, h) => [x, y, w + 80, h]));
    eq(JSON.stringify([left, resized]), JSON.stringify([[{ name: id, why: 'resized' }], []]), what);
    eq(JSON.stringify(spec), JSON.stringify(placed), `${what}: the spec as it was`);
  }
  // A mark no pack has draws a labelled box, which is as wide and high as it says.
  const boxed = { nodes: [{ id: 'a', kind: 'icon', icon: 'plorbatron', label: 'Plorbatron' }, { id: 'b', label: 'B', col: 1 }] };
  const wide = builder.withEdits(resize(builder.buildDiagram(boxed).xml, 'a', (x, y, w, h) => [x, y, w + 80, h]));
  eq(JSON.stringify([wide.resized, wide.left, wide.spec.nodes[0].width, wide.spec.nodes[0].height]), '[["a"],[],158,78]', 'an icon drawn as a box');
  rmSync(dir, { recursive: true, force: true });
});

// Five AWS accounts shipped as plain boxes with every one listed under
// looksLikeBoundary, and validate passed silent (#341); a PostgreSQL box
// listed under namesAProduct did the same, where Excalidraw's validate warns
// (#326). Validate, read last, now names both.
test('validate warns on a plain box named like a boundary, and on one named for a bundled product (#341)', () => {
  const accounts = [['mgmt', 'Management Account'], ['shared', 'Shared Services Account'], ['security', 'Security Account'],
    ['workload1', 'Workload Account 1'], ['workload2', 'Workload Account 2']];
  const spec = { nodes: [
    ...accounts.map(([id, label], i) => ({ id, kind: 'box', label, col: i * 2, row: 0 })),
    { id: 'db', label: 'PostgreSQL', col: 0, row: 2 }, { id: 'mem', label: 'Memory', col: 2, row: 2 },
    { id: 'svc', label: 'Account service', col: 4, row: 2 },
    // The product warning needs a page that already draws icons (#366).
    { id: 'q', kind: 'icon', icon: 'aws/amazon-simple-queue-service', label: 'Queue', col: 6, row: 2 },
  ], edges: [{ from: 'svc', to: 'db' }, { from: 'svc', to: 'q' }] };
  mkdirSync(TMP, { recursive: true });
  const file = join(TMP, 'p341.drawio');
  const built = builder.buildDiagram(spec);
  writeFileSync(file, built.xml);
  const r = validator.validateFile(file);
  const named = r.warnings.filter((w) => w.includes('named like a boundary'));
  eq(named.map((w) => w.match(/cell "([^"]+)"/)[1]).join(), built.report.looksLikeBoundary.map((x) => x.node).join(), 'one per entry the build listed');
  eq(named.length, 5, 'once per account box');
  const products = r.warnings.filter((w) => w.includes('its product has a bundled mark'));
  eq(products.join(' | '), 'page 0: cell "db" is a plain box, but its product has a bundled mark, databases/postgresql; '
    + 'give that node "kind": "icon", "icon": "databases/postgresql" in the spec and rebuild', 'the replace the build gave');
  assert(!r.warnings.join().includes('PostgreSQL') && !r.warnings.join().includes('Account 1'), 'prints ids, never a label');
  eq(r.info.pages[0].fakeBoundaries, 5, 'counted');

  const fixed = builder.buildDiagram({
    boundaries: accounts.map(([id, label], i) => ({ id, label, col: i * 2, row: 0, cols: 2, rows: 2 })),
    nodes: [{ ...built.report.namesAProduct.find((x) => x.node === 'db').replace, parent: 'mgmt' }, { ...spec.nodes[7], col: 0, row: 4 }],
  });
  writeFileSync(file, fixed.xml);
  eq(validator.validateFile(file).warnings.filter((w) => /named like a boundary|bundled mark/.test(w)).join(), '', 'boundaries and the icon clear it');
  for (const f of readdirSync(join(SKILL, 'assets', 'templates')).filter((n) => n.endsWith('.drawio'))) {
    eq(validator.validateFile(join(SKILL, 'assets', 'templates', f)).warnings.filter((w) => /named like a boundary|bundled mark/.test(w)).join(), '', f);
  }
});

// A label longer than the gap between its two nodes is drawn over both, and its
// grey chip covers the line and the arrowhead: the page shows two boxes and a
// caption and no connector. The chip was measured (`beforeArrow`, #241) and
// compared with containers only (#243), so validate passed it (#473).
test('validate warns once on an edge label that lies over a node or over its own arrowhead (#473)', () => {
  const dir = join(TMP, 'p473');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = (label, worker = { col: 1 }) => ({
    nodes: [{ id: 'orders', kind: 'box', label: 'Orders', col: 0, row: 0 }, { id: 'worker', kind: 'box', label: 'Worker', row: 0, ...worker }],
    edges: [{ from: 'orders', to: 'worker', label }],
  });
  const check = (s, name) => {
    const file = join(dir, `${name}.drawio`);
    writeFileSync(file, builder.buildDiagram(s).xml);
    const r = validator.validateFile(file);
    return { r, mine: r.warnings.filter((w) => /lies over cell|covers its own arrowhead/.test(w)) };
  };
  const clear = check(spec('order events'), 'clear');
  eq(clear.r.warnings.join(' | '), '', 'a label that fits the gap');
  eq(clear.r.info.pages[0].labelsOverCells, 0, 'none counted');
  for (const label of ['publishes order events', 'publishes order events nightly']) {
    const { r, mine } = check(spec(label), `n${label.length}`);
    eq(mine.length, 1, `${label.length} characters: one warning for the label, not one per cell and one for the arrowhead: ${r.warnings.join(' | ')}`);
    assert(mine[0].includes('edge "e1"') && mine[0].includes('cell "orders"') && mine[0].includes('cell "worker"'), mine[0]);
    assert(mine[0].includes('covers its own arrowhead'), mine[0]);
    assert(/widen the gap/.test(mine[0]) && /shorten the label/.test(mine[0]), 'it says what to do');
    assert(!mine[0].includes('publishes'), 'prints ids, never a label');
    eq(r.info.pages[0].labelsOverCells, 1, 'counted');
  }
  // The fix the warning names: a node a column further on holds the label.
  const wide = check(spec('publishes order events nightly', { col: 2 }), 'wide');
  eq(wide.r.warnings.join(' | '), '', 'a fractional or larger col widens the gap');
  // Eleven labels over their nodes are ten warnings, and all eleven are counted.
  const many = { nodes: [], edges: [] };
  for (let i = 0; i < 11; i++) {
    many.nodes.push({ id: `a${i}`, kind: 'box', label: 'A', col: 0, row: i }, { id: `b${i}`, kind: 'box', label: 'B', col: 1, row: i });
    many.edges.push({ from: `a${i}`, to: `b${i}`, label: 'publishes order events nightly' });
  }
  const capped = check(many, 'many');
  eq(capped.mine.length, 10, 'capped at ten');
  eq(capped.r.info.pages[0].labelsOverCells, 11, 'counted in full');
  // A label that only crosses a container's border lies over no cell: that one is #243's.
  const boxed = check({ boundaries: [{ id: 'zone', label: 'Zone', col: 0, row: 0, cols: 1, rows: 1 }],
    nodes: [{ id: 'a', kind: 'box', label: 'A', col: 0, row: 0, parent: 'zone' }, { id: 'b', kind: 'box', label: 'B', col: 2, row: 0 }],
    edges: [{ from: 'a', to: 'b', label: 'out' }] }, 'boxed');
  eq(boxed.mine.length, 0, boxed.r.warnings.join(' | '));
  for (const f of readdirSync(join(SKILL, 'assets', 'templates')).filter((n) => n.endsWith('.drawio'))) {
    const t = validator.validateFile(join(SKILL, 'assets', 'templates', f));
    eq(t.warnings.filter((w) => /lies over cell|covers its own arrowhead/.test(w)).join(), '', f);
    eq(t.info.pages.reduce((n, p) => n + p.labelsOverCells, 0), 0, `${f} counts none`);
  }
});

// Two icons one above the other whose ends met on one point gave a route of no
// length, the label's place along it came out 0 / 0, and the build refused the
// spec naming a cell no spec holds. And the warning a tight column does get
// named `col` and `colPitch`, which move nothing apart there (#542).
test('a labelled edge whose two ends meet builds, and the warning names the row that parts them (#542)', () => {
  const icons = (rowPitch, edge = {}) => ({
    layout: { rowPitch },
    nodes: ['a', 'b'].map((id, row) => ({ id, kind: 'icon', icon: 'aws/aws-lambda', label: id.toUpperCase(), col: 0, row })),
    edges: [{ from: 'a', to: 'b', label: 'l', ...edge }],
  });
  const at = (spec) => builder.buildDiagram(spec).xml.match(/id="e1-lbl"[^>]*><mxGeometry x="([^"]*)"/)?.[1];
  // 78px of icon and 34px of caption: at 112 the ends meet, at 113 they are 1px apart.
  eq(`${at(icons(112))} ${at(icons(113))}`, '0 0', 'the label sits at the middle, as it does a pixel further on');
  const over = (name, spec) => buildAndValidate(name, spec).warnings.filter((w) => w.includes('the label of edge "e1"'));
  const met = over('ends-met', icons(112));
  eq(met.join(), over('ends-1px', icons(113)).join(), 'and validate says of it what it says a pixel further on');
  assert(met.length === 1 && met[0].includes('a fractional `row` or a larger `layout.rowPitch`') && !met[0].includes('col'), met.join(' | '));
  eq(buildAndValidate('ends-apart', icons(200)).warnings.join(' | '), '', 'a larger rowPitch, as it says, clears it');

  // Two boxes side by side that touch, joined at the side they share.
  const touching = { layout: { colPitch: 180 }, nodes: [{ id: 'a', kind: 'box', label: 'A', width: 180, col: 0 }, { id: 'b', kind: 'box', label: 'B', width: 180, col: 1 }],
    edges: [{ from: 'a', to: 'b', label: 'l', exit: 'right', entry: 'left' }] };
  eq(at(touching), '0', 'ends that meet sideways');
  const beside = over('ends-beside', touching);
  assert(beside.length === 1 && beside[0].includes('a fractional `col` or a larger `layout.colPitch`'), beside.join(' | '));
  eq(at(icons(112, { labelPos: 0.4 })), '0.4', 'a labelPos the spec gives stays');
});

// The builder leaves a self-loop to Draw.io, and validate models a route as a
// line between two ports, so a loop became one segment lying on its own node:
// its label then "lay over" that node and "covered its own arrowhead", advice
// no spec can follow, for a page that shows the label beside the loop with the
// arrowhead clear. Nothing models where Draw.io draws the loop, so validate
// says nothing about its label (#491). Excalidraw's validator never did.
test('validate leaves a labelled self-loop alone, and still warns on a long label between neighbours (#491)', () => {
  const dir = join(TMP, 'p491');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const check = (s, name) => {
    const file = join(dir, `${name}.drawio`);
    writeFileSync(file, builder.buildDiagram(s).xml);
    return { r: validator.validateFile(file) };
  };
  const loop = check({ nodes: [{ id: 'a', kind: 'box', label: 'Orders' }], edges: [{ from: 'a', to: 'a', label: 'retry' }] }, 'loop');
  eq(loop.r.warnings.join(' | '), '', 'the loop is not claimed to lie over its own node');
  eq(loop.r.info.pages[0].labelsOverCells, 0, 'none counted');
  eq(loop.r.info.pages[0].labels.length, 0, 'no label distance is reported for a loop nothing models');
  // A long label on the loop, inside a boundary narrower than its chip: the
  // chip's place is not modelled, so it is not said to cross the border either.
  const boxed = check({ boundaries: [{ id: 'zone', label: 'Zone', col: 0, row: 0, cols: 1, rows: 1 }],
    nodes: [{ id: 'a', kind: 'box', label: 'Orders', col: 0, row: 0, parent: 'zone' }],
    edges: [{ from: 'a', to: 'a', label: 'retry the whole failing pipeline step again' }] }, 'boxed');
  eq(boxed.r.warnings.join(' | '), '', 'a loop label in a boundary');
  // The same spec with a long label between two adjacent nodes: #473's warning stands, and names that edge only.
  const mixed = check({ nodes: [{ id: 'orders', kind: 'box', label: 'Orders' }, { id: 'worker', kind: 'box', label: 'Worker', col: 1 }],
    edges: [{ from: 'orders', to: 'orders', label: 'retry' }, { from: 'orders', to: 'worker', label: 'publishes order events nightly' }] }, 'mixed');
  const mine = mixed.r.warnings.filter((w) => /lies over cell|covers its own arrowhead/.test(w));
  eq(mine.length, 1, mixed.r.warnings.join(' | '));
  assert(mine[0].includes('edge "e2"') && !mine[0].includes('edge "e1"'), mine[0]);
  eq(mixed.r.info.pages[0].labelsOverCells, 1, 'counted: the edge between the nodes, not the loop');
});

// "Assumption: one region" is the note both skills ask for on every drawing, and
// its last word is a boundary word. The build leaves a note out of the
// boundary-name and product-name checks; validate decided what was plain from
// the file, which cannot tell a note from a box, and the warning sent the agent
// to turn its assumptions into an empty boundary (#474).
test('validate leaves a note out of the boundary-name and product-name warnings, and a plain box still warns (#474)', () => {
  const dir = join(TMP, 'p474');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const nodes = [{ id: 'orders', kind: 'box', label: 'Orders', col: 0, row: 0 }, { id: 'worker', kind: 'box', label: 'Worker', col: 1, row: 0 }];
  const edges = [{ from: 'orders', to: 'worker' }];
  const check = (spec, name, edit = (x) => x) => {
    const built = builder.buildDiagram(spec);
    const file = join(dir, `${name}.drawio`);
    writeFileSync(file, edit(built.xml));
    return { built, r: validator.validateFile(file) };
  };
  const named = (r) => r.warnings.filter((w) => /named like a boundary|bundled mark/.test(w));
  for (const text of ['Assumption: one region', 'Assumption: single AWS account']) {
    const { built, r } = check({ nodes: [...nodes, { id: 'note', kind: 'note', label: text, col: 0, row: 1 }], edges }, `note${text.length}`);
    eq(built.report.looksLikeBoundary.length + built.report.namesAProduct.length, 0, `the build leaves "${text.length}" characters out`);
    eq(named(r).join(' | '), '', `${text}: validate does too`);
  }
  // The same words in a plain box are still a box that owns nothing, beside a note.
  const both = check({ nodes: [...nodes, { id: 'vpc', kind: 'box', label: 'Prod VPC', col: 2, row: 0 },
    { id: 'note', kind: 'note', label: 'Assumption: one region', col: 0, row: 1 }], edges }, 'both');
  eq(named(both.r).length, 1, named(both.r).join(' | '));
  assert(named(both.r)[0].includes('cell "vpc"'), named(both.r)[0]);
  // A file that no longer carries its spec cannot say which box is a note, and
  // keeps the warning it had.
  const bare = check({ nodes: [...nodes, { id: 'note', kind: 'note', label: 'Assumption: one region', col: 0, row: 1 }], edges }, 'bare',
    (xml) => xml.replace(/ arkitect-spec="[^"]*"/, ''));
  eq(named(bare.r).length, 1, 'a file with no spec keeps today\'s behaviour');
  // A page is checked against its own page of the spec, not the first one's.
  const pages = check({ pages: [
    { name: 'One', nodes: [{ id: 'vpc', kind: 'box', label: 'Prod VPC', col: 0, row: 0 }, nodes[1]], edges: [{ from: 'vpc', to: 'worker' }] },
    { name: 'Two', nodes: [...nodes, { id: 'note', kind: 'note', label: 'Assumption: one region', col: 0, row: 1 }], edges },
  ] }, 'pages');
  eq(named(pages.r).length, 1, named(pages.r).join(' | '));
  assert(named(pages.r)[0].startsWith('page 0: cell "vpc"'), named(pages.r)[0]);
});

// The edit eval's fixture: three plain rounded boxes, no icon. The agent added
// Redis as a matching plain box, the product warning fired, and it swapped in
// the mark in 6 runs of 6 (#366). A plain page gets a note that says both.
test('a page that draws no icon gets a note, not a warning, for a plain product box (#366)', () => {
  const box = (id, label, x) => `<mxCell id="${id}" value="${label}" style="rounded=1;whiteSpace=wrap;html=1;strokeColor=#9E9E9E;" vertex="1" parent="1">`
    + `<mxGeometry x="${x}" y="200" width="160" height="60" as="geometry"/></mxCell>`;
  const page = (cells) => '<mxfile><diagram name="Checkout" id="p1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'
    + `${cells}<mxCell id="e1" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="api" target="redis">`
    + '<mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>';
  mkdirSync(TMP, { recursive: true });
  const file = join(TMP, 'p366.drawio');
  writeFileSync(file, page(box('web', 'Web App', 80) + box('api', 'Checkout API', 400) + box('redis', 'Redis', 720)));
  let r = validator.validateFile(file);
  eq(r.warnings.filter((w) => w.includes('bundled mark')).join(), '', 'no warning on a page of plain boxes');
  eq(r.notes.filter((n) => n.includes('bundled mark')).join(), 'page 0: draws no icons; 1 plain box names a product with a bundled mark: '
    + 'redis (databases/redis). Building it new, give each "kind": "icon"; editing it, keep them plain to match the file', 'the note names both');
  eq(r.info.pages[0].productBoxes, 0, 'not counted as a defect');

  const icon = builder.buildDiagram({ nodes: [{ id: 'q', kind: 'icon', icon: 'aws/amazon-simple-queue-service' }] }).xml
    .match(/<mxCell id="q"[\s\S]*?<\/mxCell>/)[0];
  writeFileSync(file, page(box('web', 'Web App', 80) + box('api', 'Checkout API', 400) + box('redis', 'Redis', 720) + icon));
  r = validator.validateFile(file);
  eq(r.warnings.filter((w) => w.includes('bundled mark')).length, 1, 'a page that draws an icon still warns');
  eq(r.notes.filter((n) => n.includes('bundled mark')).join(), '', 'and has no note');
});

// A box of product names drew as text while the report said nothing, and the
// agent reported the products had no icon (#240).
test('a plain box naming bundled products is listed under namesAProduct; a generic word and a note are not (#240)', () => {
  const spec = {
    nodes: [
      { id: 'src', kind: 'box', label: 'Sources: PostgreSQL, MySQL, Snowflake', col: 0, row: 0, width: 260, height: 60 },
      { id: 'gen', kind: 'box', label: 'Database', col: 1, row: 0 },
      { id: 'bus', kind: 'box', label: 'Event bus', col: 2, row: 0 },
      { id: 'n', kind: 'note', label: 'Assumption: PostgreSQL 15', col: 0, row: 1 },
    ],
  };
  eq(JSON.stringify(builder.buildDiagram(spec).report.namesAProduct), JSON.stringify([
    { node: 'src', text: 'PostgreSQL', icon: 'databases/postgresql' },
    { node: 'src', text: 'MySQL', icon: 'databases/mysql' },
    { node: 'src', text: 'Snowflake', icon: 'data-platforms/snowflake' },
  ]), 'each product with the id an icon node would draw, and nothing else');

  const templates = join(SKILL, 'assets', 'templates');
  for (const f of readdirSync(templates).filter((f) => f.endsWith('.spec.json'))) {
    eq(builder.buildDiagram(JSON.parse(readFileSync(join(templates, f), 'utf8'))).report.namesAProduct.length, 0, f);
  }
  const specPath = join(TMP, 'names-a-product.spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const out = JSON.parse(execFileSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', join(TMP, 'names-a-product.drawio')], { encoding: 'utf8' }));
  eq(out.namesAProduct.length, 3, 'the CLI prints them');
});

// An on-demand entry ships no bytes, so the icon node namesAProduct handed over
// drew the same plain box, and validate repeated a warning nothing could clear:
// Tableau and Power BI, among 124 entries with nothing to fetch (#434).
test('a plain box named for an on-demand product is not listed or warned; a bundled one still is (#434)', () => {
  const spec = { nodes: [
    { id: 'bi', label: 'Tableau', col: 0, row: 0 },
    { id: 'pl', label: 'Teradata', col: 1, row: 0 },
    { id: 'td', kind: 'icon', icon: 'teradata', label: 'Warehouse', col: 2, row: 0 },
  ], edges: [{ from: 'bi', to: 'td' }, { from: 'pl', to: 'td' }] };
  const built = builder.buildDiagram(spec);
  eq(built.report.namesAProduct.map((p) => `${p.node}:${p.icon}`).join(), 'pl:data-platforms/teradata', 'only the bundled product');
  mkdirSync(TMP, { recursive: true });
  const file = join(TMP, 'p434.drawio');
  writeFileSync(file, built.xml);
  const warned = validator.validateFile(file).warnings.filter((w) => w.includes('its product has a bundled mark'));
  eq(warned.map((w) => w.match(/cell "([^"]+)"/)[1]).join(), 'pl', 'validate warns on the bundled product only');

  const recommended = finder.loadCatalog().icons.filter((i) => i.bytes === 'on-demand')
    .filter((i) => finder.drawnMark(finder.resolve(i.title)) === i.id).map((i) => i.id);
  eq(recommended.join(), '', 'no on-demand entry is recommended by its own title');
});

// The agents pack's "Memory" is an idea, not a product, and a shipped pattern
// listed it (#352). An edge into the page around a fragment gets a stand-in.
test('a plain box named for a concept mark is no product, and no pattern fragment lists one (#352)', () => {
  const fragments = Object.entries(JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', 'patterns.json'), 'utf8')))
    .filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v));
  assert(fragments.length >= 8, `only ${fragments.length} fragments`);
  for (const [name, { pattern, ...frag }] of fragments) {
    const ids = new Set((frag.nodes ?? []).map((n) => n.id));
    const outside = [...new Set((frag.edges ?? []).flatMap((e) => [e.from, e.to]).filter((id) => !ids.has(id)))];
    const spec = { ...frag, nodes: [...(frag.nodes ?? []), ...outside.map((id, i) => ({ id, label: 'Stand-in', col: 9, row: i }))] };
    eq(JSON.stringify(builder.buildDiagram(spec).report.namesAProduct), '[]', name);
  }
  const listed = builder.buildDiagram({ nodes: [
    { id: 'mem', kind: 'box', label: 'Memory', col: 0, row: 0 },
    { id: 'rag', kind: 'box', label: 'RAG', col: 1, row: 0 },
    { id: 'db', kind: 'box', label: 'PostgreSQL', col: 2, row: 0 },
  ] }).report.namesAProduct;
  eq(listed.map((x) => `${x.node}:${x.icon}`).join(), 'db:databases/postgresql', 'only the product');
});

// Listed and then ignored: the agent kept a plain shape labelled PostgreSQL
// and reported it as fine (#287). A box that is only the product's name now
// carries the node to paste over it.
test('a box labelled only with a product name carries a replace node that draws the mark and keeps its edges (#287)', () => {
  const spec = { nodes: [
    { id: 'api', kind: 'box', label: 'Orders API', col: 0, row: 0 },
    { id: 'db', kind: 'box', label: 'PostgreSQL', col: 1, row: 0, width: 150 },
    { id: 'src', kind: 'box', label: 'Sources: MySQL, Snowflake', col: 0, row: 1, width: 260 },
  ], edges: [{ from: 'api', to: 'db', label: 'writes' }] };
  const listed = builder.buildDiagram(spec).report.namesAProduct;
  eq(JSON.stringify(listed.find((x) => x.node === 'db').replace),
    '{"id":"db","label":"PostgreSQL","col":1,"row":0,"kind":"icon","icon":"databases/postgresql"}', 'the node to paste');
  assert(listed.filter((x) => x.node === 'src').every((x) => !x.replace), 'a box naming several products gets none');
  const pasted = { ...spec, nodes: spec.nodes.map((n) => listed.find((x) => x.node === n.id)?.replace ?? n) };
  const { xml, report } = builder.buildDiagram(pasted);
  eq(report.used.map((u) => u.id).join(','), 'databases/postgresql', 'it draws the mark');
  eq(report.namesAProduct.map((x) => x.node).join(','), 'src,src', 'and leaves the box off the list');
  assert(/<mxCell id="e1"[^>]*source="api" target="db"/.test(xml), 'the edge still binds to it');
});

// The docs offered multiple pages three times - the engine table, the interview
// ladder, SKILL.md's "two pages or one comparison" - and the builder wrote
// exactly one <diagram>. An agent that asked and got "yes" had hand-written XML
// or a silent single page to choose from (#184).
test('a spec with pages builds one Draw.io page each, and refuses what cannot be drawn (#184)', () => {
  const box = (id, col = 0) => ({ id, kind: 'box', label: id, col, row: 0 });
  const { xml, report } = builder.buildDiagram({
    pages: [
      { name: 'As-is', title: 'Today', nodes: [box('db'), box('app', 1)], edges: [{ from: 'app', to: 'db' }] },
      { name: 'To-be', id: 'target', nodes: [box('db'), box('api', 1)], edges: [{ from: 'api', to: 'db', kind: 'async' }, { from: 'db', to: 'api' }] },
    ],
  });
  eq(JSON.stringify([...xml.matchAll(/<diagram name="([^"]*)" id="([^"]*)">/g)].map((m) => [m[1], m[2]])),
    JSON.stringify([['As-is', 'generated-page-1'], ['To-be', 'target']]), 'one <diagram> per page, named, with a default id');
  assert(/^<mxfile [^>]*\bpages="2"[ >]/.test(xml), 'the file carries its page count, as Draw.io writes it');
  const [first, second] = xml.split('<diagram ').slice(1);
  assert(first.includes('value="Today"') && !second.includes('value="Today"'), 'a title belongs to its own page');
  assert(!first.includes('id="legend"') && second.includes('id="legend"'), 'a page gets a legend only for its own connector kinds');
  eq(report.unknownKinds.length + report.unknownFields.length, 0, 'nothing unknown');

  const path = join(TMP, 'pages.drawio');
  writeFileSync(path, xml);
  const v = validator.validateFile(path);
  assert(v.ok, `the two-page file validates, with the id "db" on both pages: ${JSON.stringify(v.errors)}`);

  // Each page's mistakes are named with its page.
  const r = builder.buildDiagram({
    pages: [
      { name: 'A', nodes: [{ ...box('a'), kind: 'panel' }] },
      { name: 'B', tint: 'blue', nodes: [{ ...box('b'), style: 'x', width: 2 }], edges: [] },
    ],
  }).report;
  eq(JSON.stringify([r.unknownKinds.map((u) => u.field), r.unknownFields.map((u) => u.field), r.looksLikeBoundary.map((u) => u.field)]),
    JSON.stringify([['pages[0].nodes[0].kind'], ['pages[1].tint', 'pages[1].nodes[0].style'], ['pages[1].nodes[0].width']]),
    'report paths name the page');

  const refused = (spec) => {
    try { builder.buildDiagram(spec); } catch (error) { return error.errors; }
    throw new Error(`built: ${JSON.stringify(spec)}`);
  };
  eq(JSON.stringify(refused({ nodes: [box('a')], title: 'T', pages: [{ nodes: [box('b')] }] })),
    JSON.stringify(['pages: nodes, title belong on a page in a spec with pages']), 'top-level page content beside pages');
  eq(JSON.stringify(refused({ pages: [{ nodes: [box('a')], edges: [{ from: 'a', to: 'b' }] }, { nodes: [box('b')] }] })),
    JSON.stringify(['pages[0].edges[0].to: "b" is on pages[1]; an edge cannot cross pages']), 'an edge across pages');
  eq(JSON.stringify(refused({ pages: [{ name: 'X', id: 'p', nodes: [box('a')] }, { name: 'X', id: 'p' }] })), JSON.stringify([
    'pages[1].id: "p" is already the id of pages[0]', 'pages[1].name: "X" is already the name of pages[0]',
  ]), 'two pages with one id or one name');
  eq(JSON.stringify(refused({ pages: [] })), JSON.stringify(['pages: expected a non-empty array of page objects']), 'no pages');
  eq(JSON.stringify(refused({ pages: [{ nodes: [{ ...box('a'), col: 'x' }] }] })),
    JSON.stringify(['pages[0].nodes[0].col: expected a finite number, got "x"']), 'a number is checked on its page');

  const specPath = join(TMP, 'pages.spec.json');
  writeFileSync(specPath, JSON.stringify({ pages: [{ nodes: [box('a')] }, { nodes: [box('a')] }] }));
  const out = JSON.parse(execFileSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), specPath, '--out', join(TMP, 'pages-cli.drawio')], { encoding: 'utf8' }));
  eq((readFileSync(out.wrote, 'utf8').match(/<diagram /g) ?? []).length, 2, 'the CLI writes both pages');
});

// ------------------------------------------------------------- logos

// Minimal valid PNG, so the logo tests stay offline and deterministic.
function makePng(w, h, colorType) {
  const table = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  const crc = (b) => {
    let c = 0xFFFFFFFF;
    for (const x of b) c = table[(c ^ x) & 255] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  };
  const bpp = colorType === 6 ? 4 : 3;
  const raw = Buffer.alloc((w * bpp + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = y * (w * bpp + 1) + 1 + x * bpp;
      raw[o] = 30; raw[o + 1] = 150; raw[o + 2] = 200;
      if (bpp === 4) raw[o + 3] = 0;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const t = Buffer.from(type, 'ascii');
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = colorType;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const LOGO_KEYS = ['arkitect-drawio-test-alpha', 'arkitect-drawio-test-opaque', 'arkitect-drawio-test-wide', 'arkitect-drawio-test-fetched'];
function clearTestLogos() {
  for (const k of LOGO_KEYS) {
    for (const ext of ['.png', '.svg']) {
      const f = join(logos.LOGO_DIR, k + ext);
      if (existsSync(f)) rmSync(f);
    }
  }
  const idx = join(logos.LOGO_DIR, 'index.json');
  if (existsSync(idx)) {
    const j = JSON.parse(readFileSync(idx, 'utf8'));
    let touched = false;
    for (const k of LOGO_KEYS) if (j[k]) { delete j[k]; touched = true; }
    if (touched) writeFileSync(idx, JSON.stringify(j, null, 2) + '\n');
  }
}
clearTestLogos();

test('a transparent PNG logo caches and is reported as transparent', () => {
  const e = logos.storeLogo(LOGO_KEYS[0], makePng(120, 40, 6), { source: 'test', force: true });
  eq(e.mime, 'image/png', 'mime');
  eq(e.width, 120, 'width'); eq(e.height, 40, 'height');
  eq(e.transparent, true, 'transparency detected');
});

test('an opaque PNG logo is flagged rather than accepted silently', () => {
  const e = logos.storeLogo(LOGO_KEYS[1], makePng(64, 64, 2), { source: 'test', force: true });
  eq(e.transparent, false, 'opaque detected');
  assert(/opaque/i.test(e.transparencyNote), `note should say opaque, got "${e.transparencyNote}"`);
});

test('logo sizing fits the longest side and preserves aspect', () => {
  const e = logos.getLogo(LOGO_KEYS[0]);
  const box = logos.logoBox(e, 64);
  eq(box.width, 64, 'wordmark width');
  eq(box.height, 21, 'wordmark height keeps the 3:1 aspect');
  const sq = logos.logoBox(logos.getLogo(LOGO_KEYS[1]), 64);
  eq(`${sq.width}x${sq.height}`, '64x64', 'square logo');
});

test('a logo style embeds the bytes in the style-safe data URI form', () => {
  const e = logos.getLogo(LOGO_KEYS[0]);
  const style = logos.logoStyle(e);
  assert(!style.includes(';base64,'), 'semicolon would split the draw.io style');
  const data = core.parseDataUri(core.parseStyle(style).image);
  assert(data && data.bytes.length > 0, 'embedded logo does not decode');
  eq(data.hash, e.sha256, 'embedded payload matches the cached file');
});

test('non-images and oversized files are refused', () => {
  let threw = false;
  try { logos.storeLogo('arkitect-drawio-test-bad', Buffer.from('<html>nope</html>'), { force: true }); }
  catch { threw = true; }
  assert(threw, 'an HTML page was accepted as a logo');
});

// #444: a logo download followed every redirect, plain http included, read the
// whole body before its 2 MB limit and set no time limit. Offline, against a
// fake fetch: nothing here reaches the network.
const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle cx="5" cy="5" r="4"/></svg>';
const LOGO_LIMIT = 2 * 1024 * 1024;
const logoFetch444 = await (async () => {
  const realFetch = globalThis.fetch;
  const fetchWith = async (routes, url) => {
    const web = fakeWeb(routes);
    globalThis.fetch = web.fetch;
    try { return { ...(await settle(logos.fetchLogo(LOGO_KEYS[3], url, { force: true }))), web }; }
    finally { globalThis.fetch = realFetch; }
  };
  const big = 12 * 1024 * 1024;
  return {
    toHttp: await fetchWith({
      'https://logo.invalid/a.svg': { status: 302, headers: { location: 'http://logo.invalid/a.svg' } },
      'http://logo.invalid/a.svg': { body: LOGO_SVG },
    }, 'https://logo.invalid/a.svg'),
    cachedAfterHttp: logos.getLogo(LOGO_KEYS[3]),
    streamed: await fetchWith({ 'https://logo.invalid/big.svg': { size: big } }, 'https://logo.invalid/big.svg'),
    declared: await fetchWith({ 'https://logo.invalid/big.svg': { size: big, headers: { 'content-length': String(big) } } },
      'https://logo.invalid/big.svg'),
    loop: await fetchWith({ 'https://logo.invalid/loop.svg': { status: 302, headers: { location: '/loop.svg' } } },
      'https://logo.invalid/loop.svg'),
    hop: await fetchWith({
      'https://logo.invalid/latest.svg': { status: 301, headers: { location: '/v2/a.svg' } },
      'https://logo.invalid/v2/a.svg': { body: LOGO_SVG },
    }, 'https://logo.invalid/latest.svg'),
  };
})();
const downloads = await import(`file://${join(SCRIPTS, 'lib', 'download.mjs').replace(/\\/g, '/')}`);
const stalled444 = await (async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = fakeWeb({ 'https://logo.invalid/slow.svg': { stall: true } }).fetch;
  try { return await settle(downloads.download('https://logo.invalid/slow.svg', { limit: 1024, timeout: 20 })); }
  finally { globalThis.fetch = realFetch; }
})();

test('a logo download stays on https, stops at its limit and gives up on a stalled server (#444)', () => {
  const { toHttp, cachedAfterHttp, streamed, declared, loop, hop } = logoFetch444;
  assert(toHttp.error, 'a redirect to http is followed and cached');
  assert(/refused a redirect to http:\/\/logo\.invalid\/a\.svg/.test(toHttp.error.message), `it says why: ${toHttp.error.message}`);
  eq(toHttp.web.calls.map((c) => c.url).join(' '), 'https://logo.invalid/a.svg', 'and never requests the http URL');
  eq(cachedAfterHttp, null, 'nothing is cached');

  assert(/too large/.test(streamed.error?.message), `a 12 MB body is refused: ${streamed.error?.message}`);
  assert(streamed.web.pulled <= LOGO_LIMIT + 2 * 65536, `reading stops at the 2 MB limit, not after ${streamed.web.pulled} bytes`);
  assert(/too large: 12582912 bytes/.test(declared.error?.message), `a declared length over the limit is refused: ${declared.error?.message}`);
  assert(declared.web.pulled <= 65536, `before its body is read: ${declared.web.pulled} bytes`);

  assert(/more than 5 redirects/.test(loop.error?.message), `a redirect loop ends: ${loop.error?.message}`);
  eq(loop.web.calls.length, 6, 'after five hops');

  assert(!hop.error, `an https redirect is followed: ${hop.error?.message}`);
  eq(hop.value.source, 'https://logo.invalid/v2/a.svg', 'and the logo records the URL its bytes came from');
  const opts = hop.web.calls[0].opts;
  eq(opts.redirect, 'manual', 'each hop is checked before it is requested');
  assert(opts.signal instanceof AbortSignal, 'every request carries a time limit');
  eq(hop.web.calls[1].opts.signal, opts.signal, 'one limit for the whole download');

  assert(/timed out after 0\.02 s/.test(stalled444.error?.message), `a stalled server is given up on: ${stalled444.error?.message}`);
});

test('a generated diagram embeds logos and reports missing ones', () => {
  const spec = {
    page: 'Logos', pageId: 'logo-test',
    nodes: [
      { id: 'a', kind: 'logo', logo: LOGO_KEYS[0], label: 'Product A', col: 0, row: 0 },
      { id: 'b', kind: 'logo', logo: 'arkitect-drawio-definitely-not-cached', label: 'Product B', col: 1, row: 0 },
      { id: 'c', kind: 'icon', icon: 'lambda', label: 'Function', col: 2, row: 0 },
    ],
    edges: [{ from: 'a', to: 'c', kind: 'flow' }],
  };
  const { xml, report } = builder.buildDiagram(spec);
  const out = join(TMP, 'logos.drawio');
  writeFileSync(out, xml);

  eq(report.logos.length, 1, 'logos embedded');
  eq(report.missingLogos.length, 1, 'missing logo reported, not substituted');
  eq(report.missingLogos[0], 'arkitect-drawio-definitely-not-cached', 'missing logo named');

  const r = validator.validateFile(out);
  assert(r.ok, `validation errors: ${r.errors.join('; ')}`);
  eq(r.info.pages[0].externalImages, 0, 'logos must embed, never link');
  assert(r.info.pages[0].embeddedImages >= 2, 'logo and icon both embedded');
});

clearTestLogos();

// ------------------------------------------------------------- analysis

sourceTest('all five reference diagrams summarize without emitting page XML', () => {
  if (!haveSources) return 'skip';
  const out = node('analyze-drawio.mjs', sourceList);
  for (const marker of ['<mxCell', '<mxGraphModel', '<root>', 'data:image/']) {
    assert(!out.includes(marker), `summary leaked ${marker}`);
  }
  const parsed = JSON.parse(out);
  eq(parsed.files.length, 5, 'files summarized');
  assert(parsed.files.every((f) => f.pages.length >= 1), 'pages summarized');
});

sourceTest('page inventory matches the shipped record', () => {
  if (!haveSources) return 'skip';
  // Structure only: page names are authored text and never enter the record,
  // so the invariant is the shape of each file, not what its pages are called.
  const record = JSON.parse(readFileSync(join(SKILL, 'references', 'source-analysis.json'), 'utf8'));
  sourceList.forEach((p, i) => {
    const mx = core.readMxfile(p);
    eq(mx.pages.length, record.sources[i].pageCount, `page count for source ${i}`);
  });
});

test('the record carries no page names', () => {
  const record = JSON.parse(readFileSync(join(SKILL, 'references', 'source-analysis.json'), 'utf8'));
  for (const src of record.sources) {
    for (const page of src.pages) {
      assert(!('name' in page), 'a page summary exposes its name');
      assert(typeof page.index === 'number', 'a page summary is missing its index');
    }
    assert(!('mtimeUtc' in src), 'a source exposes a modification time');
  }
});

sourceTest('reference diagrams are unmodified since analysis', () => {
  if (!haveSources) return 'skip';
  const record = JSON.parse(readFileSync(join(SKILL, 'references', 'source-analysis.json'), 'utf8'));
  sourceList.forEach((p, i) => {
    const h = createHash('sha256').update(readFileSync(p)).digest('hex');
    eq(h, record.sources[i].sha256, `source ${i} hash drifted - the file was modified`);
  });
});

test('the analyzer handles a compressed page', () => {
  // Round-trip a page through draw.io's deflate+URI encoding and re-read it.
  const inner = '<mxGraphModel dx="100" dy="100"><root><mxCell id="0"/><mxCell id="1" parent="0"/>'
    + '<mxCell id="n1" value="x" style="rounded=0;" vertex="1" parent="1">'
    + '<mxGeometry x="0" y="0" width="80" height="40" as="geometry"/></mxCell></root></mxGraphModel>';
  const packed = deflateRawSync(Buffer.from(encodeURIComponent(inner), 'binary')).toString('base64');
  const f = join(TMP, 'compressed.drawio');
  writeFileSync(f, `<mxfile><diagram name="c" id="c">${packed}</diagram></mxfile>`);
  const mx = core.readMxfile(f);
  assert(mx.pages[0].compressed, 'page not detected as compressed');
  const cells = core.extractCells(mx.pages[0].xml);
  eq(cells.filter((c) => c.vertex).length, 1, 'decompressed vertex count');
});

// ------------------------------------------------------------- redaction

const GENERIC = new Set(`
aws amazon architecture diagram drawio page cloud data source target lambda bucket
storage service function metrics logs log agent agents model models gateway runtime
memory identity observability bedrock cloudwatch timestream forecast neptune dynamodb
athena eventbridge opensearch elasticsearch batch step functions sns s3 ec2 ecs vpc
subnet region account config file files folder script scripts parser cleaning index
indexing query queries report reports monitoring collector tracker pipeline ingestion
delta recovery manifest backup destination current proposed approach strengths
weaknesses module modules external tools documentation sources producers node true
false null default none text html style value width height parent vertex edge shape
image icon label title name type kind color colour stroke fill font size legend flow
async error success light note assumption reference generic starter template example
python yaml json csv parquet sql table row column view stage integration frontend
backend user users system systems tool date time zone with without from into and the
for not new old set get run runs running use used uses case cases keys key bucketkey
`.trim().split(/\s+/));

// Broad tokenizer, used when scanning repository files: catch anything.
function tokenize(text) {
  return (text.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) ?? [])
    .map((t) => t.replace(/^[-_]+|[-_]+$/g, ''))
    .filter((t) => t.length >= 4 && !GENERIC.has(t));
}

// Common English, SQL and infrastructure vocabulary. Diagram labels are terse
// and heavily Title Cased or SHOUTED, so without this the all-caps rule below
// would flag things like "LEFT JOIN" and "CURRENT APPROACH".
const COMMON = new Set(`
left right full inner outer join union select insert update delete where group order
copy copies copied move moved create created creating update updated read write writes
list lists check checks checked trigger triggers triggered launch launches start starts
stop stops send sends receive receives fetch load loads sync syncs export exports
import imports parse parsed clean cleansed cleaned enrich enriched detect detected
approach current previous next final draft option options solution solutions step steps
first second third only when then that this these those with without more less most
need needs needed want should could would have has had been being will can may might
all any each every some none both other others same different full empty missing exist
exists present absent available ready done complete completed success successful fail
failed failure error errors warning info debug level levels mode modes state states
metadata schema view views stage stages job jobs task tasks work worker workers batch
manifest report reports result results output outputs input inputs record records
document documents item items object objects entry entries value values field fields
number count total sum average min max limit offset range start end date time daily
hourly weekly monthly per rate cost costs price usage quota latency throughput volume
scalability traceability flexibility implementation performance recovery reduced lower
higher large small long short fast slow simple complex custom standard native default
strength strengths weakness weaknesses pros cons note notes comment comments question
questions decision decisions assumption assumptions scope scoped in-scope out-of-scope
tested caching cached fetch fetched download downloaded transparent transparency
logo logos vendor product products wordmark aspect offline synthetic probe
agentic studio knowledge graph engine vector vectors embedding embeddings retrieval
prompt chunk
collection collections namespace namespaces cluster clusters instance instances
claude plugin skill skills anthropic must listing refresh shipped arkitect
carries appears repository sensitive tokens derived structural
`.trim().split(/\s+/));

// Narrow tokenizer, used when deciding what counts as sensitive. Guarding every
// English word that appears in a label would flag ordinary prose and make the
// check meaningless. What actually identifies a customer is identifier-shaped
// text, so only that is collected:
//   - identifiers: contain a digit, an underscore, or two or more hyphens
//   - SHOUTED names: all-caps runs of 4+ letters that are not common vocabulary
// Path segments and hostnames are added separately by the caller.
function sensitiveTokens(text) {
  const out = new Set();
  const keep = (t) => {
    const k = t.toLowerCase().replace(/^[-_]+|[-_]+$/g, '');
    if (k.length >= 4 && !GENERIC.has(k) && !COMMON.has(k)) out.add(k);
  };
  for (const m of text.match(/[A-Za-z][A-Za-z0-9_-]{3,}/g) ?? []) {
    const hyphens = (m.match(/-/g) ?? []).length;
    if (/\d/.test(m) || m.includes('_') || hyphens >= 2) keep(m);
    else if (/^[A-Z]{4,}$/.test(m)) keep(m);
  }
  return [...out];
}

// Titles in the shipped icon catalog are public AWS product naming. They are in
// the repository by design, so they can never count as sensitive.
function publicVocabulary() {
  const cat = finder.loadCatalog();
  const out = new Set();
  for (const icon of cat.icons) {
    for (const t of tokenize(`${icon.title} ${icon.aliases.join(' ')}`.replace(/[-_]/g, ' '))) out.add(t);
  }
  return out;
}

// Public vendor and product names. They appear in the reference diagrams (as
// logos and vendor URLs) but they are not customer data - they are the names of
// commercially available products, and the skill is explicitly meant to mention
// them when sourcing logos. Allowlisting them keeps the redaction check aimed at
// what actually identifies a customer.
const PRODUCTS = new Set(`
streamlit snowflake pinecone grafana loki milvus qdrant databricks datadog talend
matillion langfuse clickhouse litellm github gitlab airflow kafka spark tableau
looker mongodb postgres postgresql redis elasticsearch opensearch terraform
kubernetes docker python java nodejs typescript pandas numpy jupyter neptune
timestream forecast bedrock agentcore veeam azure snowpark parquet delta iceberg
`.trim().split(/\s+/));

const SALT = 'arkitect-drawio:v1:';
const hashToken = (t) => createHash('sha256').update(SALT + t).digest('hex').slice(0, 24);

// The vendored libraries are other people's bytes, verified by digest
// elsewhere, and too heavy to tokenize.
const repoTextFiles = () => repoFiles(ROOT, ({ rel, name, size }) =>
  !rel.split('/').includes('libraries')
  && /\.(md|json|mjs|js|ps1|yaml|yml|drawio|xml|txt)$/i.test(name)
  && size < 8 * 1024 * 1024);

sourceTest('no sensitive string from the reference diagrams appears in the repository', () => {
  const hashFile = join(HERE, 'sensitive-tokens.drawio.sha256');
  let sensitive;

  if (haveSources) {
    // Derive from the live sources: full fidelity, nothing written to disk.
    sensitive = new Set();
    for (const p of sourceList) {
      const mx = core.readMxfile(p);
      for (const page of mx.pages) {
        for (const c of core.extractCells(page.xml)) {
          if (!c.value) continue;
          const plain = String(c.value).replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ');
          for (const t of sensitiveTokens(plain)) sensitive.add(t);
        }
        for (const m of page.xml.matchAll(/\bhttps?:\/\/([a-z0-9.-]+)/gi)) {
          for (const t of tokenize(m[1])) sensitive.add(t);
        }
      }
      // Path components carry customer and project names. Split on separators
      // as well as slashes, so a hyphenated directory name yields its codename
      // on its own and not just the whole compound.
      for (const t of tokenize(p.replace(/[\\/]/g, ' '))) sensitive.add(t);
      for (const t of tokenize(p.replace(/[\\/.\-_]/g, ' '))) sensitive.add(t);
    }
    // AWS product naming shipped in the catalog is public, never sensitive.
    const publicVocab = publicVocabulary();
    for (const t of publicVocab) sensitive.delete(t);
    for (const t of COMMON) sensitive.delete(t);
    for (const t of PRODUCTS) sensitive.delete(t);
    // A hyphen/underscore compound made only of generic words is a category
    // name, not an identifier - "data-ingestion" is not customer data.
    const benign = (w) => COMMON.has(w) || GENERIC.has(w) || publicVocab.has(w) || PRODUCTS.has(w);
    for (const t of [...sensitive]) {
      if (!/[-_]/.test(t)) continue;
      if (t.split(/[-_]+/).filter(Boolean).every(benign)) sensitive.delete(t);
    }
    assert(sensitive.size > 0, 'derived sensitive-token set is empty - the tokenizer is broken');

    // Subtract whatever the repository already says. A real corpus is full of
    // ordinary vocabulary - "quality", "setup", "tables" - that is also all over
    // these docs, and guarding those produces nothing but noise. What this check
    // is for is a distinctive string arriving later: a customer name, a
    // codename, a hostname. So baseline against the repo as it stands, then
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

    // Refresh the digest list so the check still works without the sources.
    writeFileSync(hashFile,
      '# Salted SHA-256 prefixes of tokens that must never appear in this repo.\n'
      + '# Regenerated by tests/run-tests.mjs when local reference sources are present:\n'
      + `# ${sensitive.size} identifier-shaped tokens seen in the corpus, ${union.length} guarded\n`
      + union.join('\n') + '\n');
  } else if (existsSync(hashFile)) {
    sensitive = null; // digest-only mode
  } else {
    return 'skip';
  }

  const digests = new Set(readFileSync(hashFile, 'utf8').split('\n')
    .filter((l) => l && !l.startsWith('#')));
  assert(digests.size > 0, 'no sensitive tokens recorded');

  const hits = [];
  for (const f of repoTextFiles()) {
    if (f === hashFile) continue;
    for (const t of new Set(tokenize(readFileSync(f, 'utf8')))) {
      if (digests.has(hashToken(t))) hits.push(`${relative(ROOT, f)}: "${t}"`);
    }
  }
  assert(hits.length === 0, `sensitive strings leaked into the repo:\n        ${hits.slice(0, 20).join('\n        ')}`);
});

test('the shipped analysis record carries no diagram content', () => {
  const raw = readFileSync(join(SKILL, 'references', 'source-analysis.json'), 'utf8');
  for (const marker of ['<mxCell', 'data:image/', 'http://', 'https://']) {
    assert(!raw.includes(marker), `source-analysis.json contains ${marker}`);
  }
  // A literal path fragment would itself be a leak, so match it by shape.
  assert(!/[A-Za-z]:[\\/]/.test(raw), 'source-analysis.json contains a filesystem path');
  const rec = JSON.parse(raw);
  assert(rec.sources.every((s) => !s.path && !s.name && s.sha256), 'source entries expose a path or name');
});

// ------------------------------------------------------------- plugin shape

test('plugin manifest and both skills are well formed', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  eq(manifest.name, 'arkitect', 'plugin name');
  assert(manifest.description && manifest.description.length > 20, 'plugin description');

  const main = readFileSync(join(SKILL, 'SKILL.md'), 'utf8');
  const learn = readFileSync(join(ROOT, 'skills', 'learn-drawio-style', 'SKILL.md'), 'utf8');
  assert(/^---\r?\n/.test(main) && /^---\r?\n/.test(learn), 'skills need YAML frontmatter');
  assert(main.includes('name: arkitect-drawio'), 'main skill name');
  assert(learn.includes('name: learn-drawio-style'), 'learning skill name');
  assert(learn.includes('disable-model-invocation: true'), 'learning skill must be user-invoked only');
  assert(!main.includes('disable-model-invocation'), 'main skill must stay model-invocable');
  assert(main.includes('${CLAUDE_PLUGIN_ROOT}'), 'main skill should use ${CLAUDE_PLUGIN_ROOT}');
  assert(!/C:\\Users/i.test(main) && !/C:\\Users/i.test(learn), 'skills must not hard-code install paths');
});

test('scripts avoid hard-coded absolute paths', () => {
  for (const f of readdirSync(SCRIPTS).filter((n) => n.endsWith('.mjs'))) {
    const s = readFileSync(join(SCRIPTS, f), 'utf8');
    assert(!/C:[\\/]Users/i.test(s), `${f} hard-codes a user path`);
  }
});

// A boundary's name could only be moved by markup inside the label or a padding
// trick (#250).
test('a boundary takes labelAlign, reports a value it does not know, and builds as before without it (#250)', () => {
  const spec = {
    boundaries: [
      { id: 'cloud', kind: 'aws-cloud', label: 'Account', col: 0, row: 0, cols: 2, labelAlign: 'center' },
      { id: 'vpc', kind: 'scope', label: 'VPC', col: 0, row: 2, labelAlign: 'right' },
      { id: 'lane', kind: 'lane', label: 'Storage', col: 0, row: 4, labelAlign: 'left' },
      { id: 'bad', kind: 'scope', label: 'Bad', col: 0, row: 6, labelAlign: 'middle' },
    ],
    nodes: [],
  };
  const r = builder.buildDiagram(spec);
  const styleOf = (id) => r.xml.match(new RegExp(`<mxCell id="${id}" value="[^"]*" style="([^"]*)"`))[1];
  const aligns = (id) => styleOf(id).match(/(?:^|;)align=\w+/g) ?? [];
  eq(JSON.stringify(aligns('cloud')), '[";align=center"]', 'the AWS group is centred, once');
  eq(JSON.stringify(aligns('vpc')), '[";align=right"]', 'the scope is right-aligned');
  assert(styleOf('vpc').includes('spacingRight=8;'), 'and kept off its right border');
  eq(JSON.stringify(aligns('lane')), '[";align=left"]', 'a lane takes it too');
  eq(JSON.stringify(aligns('bad')), '[";align=left"]', 'an unknown value keeps the default');
  eq(JSON.stringify(r.report.unknownKinds.map((u) => [u.field, u.value])), '[["boundaries[3].labelAlign","middle"]]', 'and is reported');
  eq(r.report.unknownFields.length, 0, 'labelAlign is a field');

  for (const name of ['starter-architecture', 'as-is-to-be']) {
    const dir = join(SKILL, 'assets', 'templates');
    const out = join(TMP, `label-align-${name}.drawio`);
    execFileSync(process.execPath, [join(SCRIPTS, 'build-diagram.mjs'), join(dir, `${name}.spec.json`), '--out', out], { encoding: 'utf8' });
    assert(readFileSync(out).equals(readFileSync(join(dir, `${name}.drawio`))), `${name} still builds byte-identical`);
  }
});

// A plugin update replaces the plugin folder, and fetched logos lived in it
// (#257). They go to the store now; the old folder is still read, never written.
test('a fetched logo is cached in the store, and one cached in the plugin folder before is still found (#257)', () => {
  eq(logos.LOGO_DIR, join(process.env.ARKITECT_HOME, 'drawio', 'logos'), 'the cache is in the store ARKITECT_HOME names');
  const key = 'arkitect-drawio-test-257';
  const legacyIndex = join(logos.LEGACY_LOGO_DIR, 'index.json');
  const prior = existsSync(legacyIndex) ? readFileSync(legacyIndex) : null;
  const legacyFile = join(logos.LEGACY_LOGO_DIR, `${key}-old.png`);
  try {
    const fresh = logos.storeLogo(key, makePng(80, 40, 6), { source: 'test', force: true });
    assert(existsSync(join(logos.LOGO_DIR, fresh.file)), 'written under the store');
    assert(!existsSync(join(logos.LEGACY_LOGO_DIR, fresh.file)), 'and not in the plugin folder');
    const built = builder.buildDiagram({ nodes: [{ id: 'l', kind: 'logo', logo: key, label: 'Logo', col: 0, row: 0 }] });
    eq(built.report.missingLogos.length, 0, 'the builder finds it there');

    // Cached before #257: only in the plugin folder's own index.
    mkdirSync(logos.LEGACY_LOGO_DIR, { recursive: true });
    writeFileSync(legacyFile, makePng(60, 60, 6));
    const index = prior ? JSON.parse(prior) : {};
    index[`${key}-old`] = { name: `${key}-old`, file: `${key}-old.png`, mime: 'image/png', width: 60, height: 60, transparent: true };
    writeFileSync(legacyIndex, JSON.stringify(index));
    const old = logos.getLogo(`${key}-old`);
    assert(old && old.path === legacyFile, `found where it was cached: ${old?.path}`);
    const oldBuilt = builder.buildDiagram({ nodes: [{ id: 'l', kind: 'logo', logo: `${key}-old`, label: 'Old', col: 0, row: 0 }] });
    eq(oldBuilt.report.missingLogos.length, 0, 'and the builder still embeds it');
  } finally {
    if (prior) writeFileSync(legacyIndex, prior); else rmSync(legacyIndex, { force: true });
    rmSync(legacyFile, { force: true });
  }
});

// --cells never prints a label, so a named component in a compressed page had
// no route to its id short of a one-off parser (#266).
test('analyze --find names the cell a label belongs to in a compressed page, and an edit can use it (#266)', () => {
  const spec = {
    nodes: [
      { id: 'web', kind: 'icon', icon: 'aws/amazon-cloudfront', label: 'Web app', col: 0, row: 0 },
      { id: 'n7f3a', kind: 'box', label: 'Checkout API', col: 1, row: 0 },
      { id: 'db', kind: 'icon', icon: 'aws/amazon-dynamodb', label: 'Orders DB', col: 2, row: 0 },
    ],
    edges: [{ from: 'web', to: 'n7f3a', label: 'order' }],
  };
  const { xml } = builder.buildDiagram(spec);
  const packed = xml.replace(/(<diagram[^>]*>)([\s\S]*?)(<\/diagram>)/, (m, open, inner, close) =>
    open + deflateRawSync(Buffer.from(encodeURIComponent(inner), 'binary')).toString('base64') + close);
  assert(!packed.includes('<mxGraphModel'), 'the page is compressed');
  const file = join(TMP, 'find-label.drawio');
  writeFileSync(file, packed);

  const cli = spawnSync(process.execPath, [join(SCRIPTS, 'analyze-drawio.mjs'), file, '--find', 'checkout api'], { encoding: 'utf8' });
  eq(cli.status, 0, cli.stderr);
  const found = JSON.parse(cli.stdout);
  eq(JSON.stringify(found.map((f) => [f.page, f.id, f.kind, f.label])), JSON.stringify([[0, 'n7f3a', 'vertex', 'Checkout API']]), 'one cell, by its full id');
  assert(!/data:image|mxGraphModel|base64/.test(cli.stdout), 'no page XML and no image data');
  const cells = spawnSync(process.execPath, [join(SCRIPTS, 'analyze-drawio.mjs'), file, '--cells'], { encoding: 'utf8' }).stdout;
  assert(!cells.includes('Checkout'), '--cells stays label-free');

  // The edit the lookup is for: connect the cache to the component it named.
  const edited = xml.replace('</root>', '<mxCell id="cache" value="Redis cache" style="rounded=0;whiteSpace=wrap;html=1;" vertex="1" parent="1">'
    + '<mxGeometry x="400" y="400" width="190" height="60" as="geometry" /></mxCell>'
    + `<mxCell id="reads" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="${found[0].id}" target="cache">`
    + '<mxGeometry relative="1" as="geometry" /></mxCell></root>');
  writeFileSync(join(TMP, 'find-label-edited.drawio'), edited);
  const v = validator.validateFile(join(TMP, 'find-label-edited.drawio'));
  assert(v.ok, v.errors.join('; '));
  eq(v.info.pages[0].edges, validator.validateFile(file).info.pages[0].edges + 1, 'one edge more, connected at both ends');
});

// ------------------------------------------------------------- layout (3.0.0)

// Where a cell was drawn, from the builder's own XML.
const geometry = (xml, id) => {
  const m = new RegExp(`<mxCell id="${id}"[^>]*>\\s*<mxGeometry x="([-\\d.]+)" y="([-\\d.]+)" width="([\\d.]+)" height="([\\d.]+)"`).exec(xml);
  const [x, y, w, h] = m.slice(1).map(Number);
  return { x, y, w, h, cx: x + w / 2, cy: y + h / 2 };
};

// A raw newline in an attribute is a space to XML, and whitespace to an html=1
// label: a two-line caption drew on one line (#238).
test('a newline in any label is written as <br>, and a <br> already there stays single (#238)', () => {
  const { xml } = builder.buildDiagram({
    title: 'Two\nlines',
    boundaries: [{ id: 'g', label: 'Zone\nA', col: 0, row: 0 }],
    nodes: [
      { id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'Line one\nLine two', col: 0, row: 0, parent: 'g' },
      { id: 'b', label: 'Box<br>two', col: 1, row: 0 },
    ],
    edges: [{ from: 'a', to: 'b', label: 'first\nsecond' }],
  });
  for (const id of ['title', 'g', 'a', 'b', 'e1-lbl']) {
    const value = new RegExp(`<mxCell id="${id}" value="([^"]*)"`).exec(xml)[1];
    assert(!/[\r\n]/.test(value), `${id} holds a raw newline`);
    eq((value.match(/&lt;br&gt;/g) ?? []).length, 1, `${id} breaks once`);
  }
  // The caption clearance counts the break: an edge leaving "a" downward
  // starts below two lines.
  const down = builder.buildDiagram({ nodes: [
    { id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'One\nTwo\nThree', col: 0, row: 0 },
    { id: 'b', kind: 'icon', icon: 'aws/aws-lambda', label: 'B', col: 0, row: 1.5 },
  ], edges: [{ from: 'a', to: 'b' }] }).xml;
  assert(/exitDy=49;/.test(down), 'three lines push the exit to 49px');
  const starter = readFileSync(join(SKILL, 'assets', 'templates', 'starter-architecture.spec.json'), 'utf8');
  assert(/"label": "[^"]*\\n[^"]*"/.test(starter), 'the starter template shows a two-line label');
});

// Draw.io reads an html=1 label as XML and then as HTML, so text escaped once
// lost anything tag-shaped: "List<String>" drew as "List" (#350).
test('a label with angle brackets or an ampersand reads back as written, decoded as Draw.io does (#350)', () => {
  const typed = 'a<b>c & <<x>>';
  const { xml } = builder.buildDiagram({
    title: typed,
    boundaries: [{ id: 'g', label: typed, col: 0, row: 0 }],
    nodes: [{ id: 'a', label: `${typed}\nline two`, col: 0, row: 0, parent: 'g' }, { id: 'b', label: 'B', col: 2, row: 0 }],
    edges: [{ from: 'a', to: 'b', label: typed }],
  });
  const fromXml = (v) => v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const fromHtml = (v) => v.split(/<br\s*\/?>/i).map((l) => l.replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')).join('\n');
  const drawn = (id) => fromHtml(fromXml(new RegExp(`<mxCell id="${id}" value="([^"]*)"`).exec(xml)[1]));
  for (const id of ['title', 'g', 'e1-lbl']) eq(drawn(id), typed, `${id} draws as typed`);
  eq(drawn('a'), `${typed}\nline two`, 'a newline is still one break');
});

// The title sat 70px above the origin in a 900px box, across the header of a
// boundary at row 0 (#239).
test('the title sits clear of a row-0 boundary, is as wide as its text, and takes a subtitle (#239)', () => {
  const spec = {
    title: 'Repro title',
    boundaries: [{ id: 'cloud', kind: 'aws-cloud', label: 'AWS Cloud', col: 0, row: 0, cols: 2, rows: 1 }],
    nodes: [{ id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'A', col: 0, row: 0, parent: 'cloud' }],
  };
  const { xml } = builder.buildDiagram(spec);
  const title = geometry(xml, 'title'); const cloud = geometry(xml, 'cloud');
  assert(title.y + title.h <= cloud.y - 10, `title ends at ${title.y + title.h}, the cloud starts at ${cloud.y}`);
  assert(title.w < 200, `a 11-character title is ${title.w}px wide`);
  // A page whose content starts lower keeps its title where it always was.
  eq(geometry(builder.buildDiagram({ title: 'T', nodes: [{ id: 'a', label: 'A' }] }).xml, 'title').y, 30, 'originY - 70');

  const both = builder.buildDiagram({ ...spec, subtitle: 'As built' });
  const sub = geometry(both.xml, 'subtitle');
  assert(sub.y >= geometry(both.xml, 'title').y + 30 && sub.y + sub.h <= cloud.y - 10, 'the subtitle sits under the title, above the cloud');
  eq(both.report.unknownFields.length, 0, 'subtitle is a field');
  assert(JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', 'starter-architecture.spec.json'), 'utf8')).subtitle,
    'the starter template shows it');
  assert(builder.validateSpec({ nodes: [{ id: 'subtitle' }] }).some((e) => e.includes('reserved')), 'its id is reserved');
});

// Fitting only the long side drew a 4:1 logo 64x16 (#254), and centring a logo
// as a 190x60 box put it 63px left of its column (#255).
test('a logo is sized by the wordmark floor and centred on its cell (#254, #255)', () => {
  logos.storeLogo(LOGO_KEYS[1], makePng(64, 64, 2), { source: 'test', force: true });
  logos.storeLogo(LOGO_KEYS[2], makePng(240, 60, 6), { source: 'test', force: true });
  const wide = logos.logoBox(logos.getLogo(LOGO_KEYS[2]), 64);
  eq(`${wide.width}x${wide.height}`, '85x21', 'the short side is a third of the size');
  eq(JSON.stringify(logos.logoBox(logos.getLogo(LOGO_KEYS[1]), 64)), '{"width":64,"height":64}', 'a square logo is unchanged');
  const { xml } = builder.buildDiagram({ nodes: [
    { id: 'l', kind: 'icon', icon: 'aws/aws-lambda', label: 'Lambda', col: 0 },
    { id: 'sq', kind: 'logo', logo: LOGO_KEYS[1], label: 'Square', col: 1 },
    { id: 'wd', kind: 'logo', logo: LOGO_KEYS[2], label: 'Wide', col: 2 },
  ] });
  const l = geometry(xml, 'l');
  for (const [id, col] of [['sq', 1], ['wd', 2]]) {
    const g = geometry(xml, id);
    assert(Math.abs(g.cx - (l.cx + col * 320)) <= 1 && Math.abs(g.cy - l.cy) <= 1, `${id} is centred on column ${col}: ${g.cx},${g.cy}`);
  }
});

test('a mark that is not square shares its row\'s centre line, so edges run straight (#255)', () => {
  const { xml } = builder.buildDiagram({ nodes: [
    { id: 'l', kind: 'icon', icon: 'aws/aws-lambda', label: 'Lambda', col: 0 },
    { id: 'w', kind: 'icon', icon: 'ai-frameworks/pydanticai', label: 'PydanticAI', col: 1 },
    { id: 'q', kind: 'icon', icon: 'aws/amazon-simple-queue-service', label: 'Queue', col: 2 },
  ], edges: [{ from: 'l', to: 'w' }, { from: 'w', to: 'q' }] });
  const [l, w, q] = ['l', 'w', 'q'].map((id) => geometry(xml, id));
  eq(`${w.w}x${w.h}`, '156x25', 'the wordmark keeps its size');
  assert(Math.abs(w.cy - l.cy) <= 1 && q.cy === l.cy, `centres ${l.cy}, ${w.cy}, ${q.cy}`);
  assert(Math.abs(w.cx - (l.cx + 320)) <= 1, 'and its column\'s centre');
  assert(!/<Array as="points">/.test(xml), 'both edges straight, no waypoints');
});

// Left to Draw.io's router an edge between columns drew an L down the target's
// column, through what was stacked there (#237).
test('the builder sets edge sides from the grid, and waypoints only round an obstacle (#237)', () => {
  const spec = { nodes: [
    { id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'Producer', col: 0, row: 0 },
    { id: 'c', kind: 'icon', icon: 'aws/amazon-simple-queue-service', label: 'Queue', col: 1, row: 0 },
    { id: 'b', kind: 'icon', icon: 'aws/amazon-dynamodb', label: 'Table', col: 1, row: 1 },
  ], edges: [{ from: 'a', to: 'b', label: 'write' }] };
  const r = buildAndValidate('route-237', spec);
  eq(r.warnings.join('; '), '', 'no edge over an icon or a caption');
  assert(/id="e1" style="[^"]*exitX=1;exitY=0.5;[^"]*entryX=0;entryY=0.5;/.test(builder.buildDiagram(spec).xml), 'out sideways, in sideways');

  // A node in the line between two columns: the edge goes over it, out of the
  // top of one end and into the top of the other, and validate follows the
  // waypoints. Round through the column gaps it ran through a label beside it.
  const skip = { nodes: [
    { id: 'a', kind: 'icon', icon: 'aws/aws-lambda', label: 'A', col: 0 },
    { id: 'm', kind: 'icon', icon: 'aws/aws-lambda', label: 'Mid', col: 1 },
    { id: 'c', kind: 'icon', icon: 'aws/aws-lambda', label: 'C', col: 2 },
  ], edges: [{ from: 'a', to: 'c' }] };
  const { xml } = builder.buildDiagram(skip);
  assert(/<Array as="points">(<mxPoint [^>]*\/>){2}<\/Array>/.test(xml), 'two waypoints over Mid');
  assert(/exitX=0.5;exitY=0;[^"]*entryX=0.5;entryY=0;/.test(xml), 'out of the top, into the top');
  eq(buildAndValidate('route-skip', skip).warnings.join('; '), '', 'clear of Mid and its caption');
  const straight = buildAndValidate('route-skip-flat', skip, (x) => x.replace(/ y="\d+" \/>/g, ' y="139" />'));
  eq(straight.warnings.join('; '), 'page 0: edge "e1" runs through "m"', 'waypoints moved onto the row are checked, not skipped');

  // The override, for what the grid gets wrong.
  const over = builder.buildDiagram({ ...spec, edges: [{ from: 'a', to: 'b', exit: 'bottom', entry: { side: 'left', at: 0.25 } }] });
  assert(/exitX=0.5;exitY=1;[^"]*entryX=0;entryY=0.25;/.test(over.xml), 'exit and entry as given');
  eq(over.report.unknownFields.length, 0, 'exit and entry are fields');
  const bad = builder.buildDiagram({ ...spec, edges: [{ from: 'a', to: 'b', exit: 'up', entry: { side: 'left', at: 2 } }] }).report;
  eq(bad.unknownKinds.map((u) => u.field).join(','), 'edges[0].exit,edges[0].entry', 'a side or fraction it cannot use is reported');
  const catalog = readFileSync(join(SKILL, 'references', 'pattern-catalog.md'), 'utf8');
  assert(/"exit"/.test(catalog) && /"entry"/.test(catalog), 'the override is shown in a pattern section');
});

// Detours used only the gaps between grid columns and rows, so a node at a
// fractional column left no way round and the edge ran through it. The
// report-names-every-warning case was built on exactly that.
test('an edge goes round a node set between grid columns', () => {
  const spec = { nodes: [
    { id: 'producer', kind: 'icon', icon: 'aws/aws-lambda', label: 'Order handler', col: 0, row: 0 },
    { id: 'queue', kind: 'icon', icon: 'aws/amazon-simple-queue-service', label: 'Order queue', col: 0.5, row: 0 },
    { id: 'table', kind: 'icon', icon: 'aws/amazon-dynamodb', label: 'Orders table', col: 1, row: 0 },
    { id: 'worker', kind: 'icon', icon: 'aws/aws-lambda', label: 'Order worker', col: 0.5, row: 1 },
  ], edges: [
    { from: 'producer', to: 'queue' },
    { id: 'write-edge', from: 'producer', to: 'table' },
    { from: 'queue', to: 'worker' },
  ] };
  eq(buildAndValidate('route-off-grid', spec).warnings.join('; '), '', 'write-edge clear of queue and its caption');
  assert(/id="write-edge"[^>]*>\s*<mxGeometry[^>]*>\s*<Array as="points">/.test(builder.buildDiagram(spec).xml), 'by waypoints');
});

// Every label sat 45% along its route, on borders, arrowheads and trunks (#241).
test('each label on a template ends at least 30px before its arrowhead (#241)', () => {
  for (const name of ['starter-architecture', 'as-is-to-be']) {
    for (const page of validator.validateFile(join(SKILL, 'assets', 'templates', `${name}.drawio`)).info.pages) {
      for (const l of page.labels) assert(l.beforeArrow >= 30, `${name} page ${page.index}: ${l.id} ends ${l.beforeArrow}px before the arrowhead`);
    }
  }
  const catalog = readFileSync(join(SKILL, 'references', 'pattern-catalog.md'), 'utf8');
  assert(/"labelPos"/.test(catalog), 'labelPos is shown in the numbered-flow section');
});

// `legend: false` was honoured with nothing said, and nothing on any host
// checked for a note holding the assumptions (#384).
test('the build report notes a diagram with no canvas note, or a legend turned off (#384)', () => {
  const nodes = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, kind: 'box', label: id.toUpperCase(), col: i }));
  const edges = [{ from: 'a', to: 'b', kind: 'flow' }, { from: 'b', to: 'c', kind: 'error' }];
  const note = { id: 'n', kind: 'note', label: 'Assumes one region', col: 0, row: 1 };
  const notesOf = (spec) => builder.buildDiagram(spec).report.notes.filter((n) => /legend: false|no note on the canvas/.test(n));
  const off = notesOf({ nodes, edges, legend: false });
  assert(off.some((n) => n.startsWith('legend: false drew no legend for 2 connector kinds (flow, error)')), off.join(' | '));
  assert(off.some((n) => n.startsWith('no note on the canvas') && n.includes('pattern 9')), off.join(' | '));
  eq(notesOf({ nodes: [...nodes, note], edges }).length, 0, 'a note and a legend');
  eq(notesOf({ nodes: [...nodes, note], edges: edges.slice(0, 1), legend: false }).length, 0, 'one kind needs no legend');
  eq(notesOf({ nodes: nodes.slice(0, 3), edges }).length, 0, 'three boxes need no note');
  eq(notesOf({ nodes }).length, 0, 'icons with no connector claim no flow');
  const pages = notesOf({ pages: [{ name: 'As is', nodes: [...nodes, note], edges }, { name: 'To be', nodes, edges, legend: false }] });
  eq(pages.join(' | ').replace(/:.*/, ''), 'pages[1].legend', 'a note on one page holds them; the legend is per page');
  for (const file of readdirSync(join(SKILL, 'assets', 'templates')).filter((f) => f.endsWith('.spec.json'))) {
    eq(notesOf(JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', file), 'utf8'))).length, 0, file);
  }
  // The eval case reads the file for the note, which nothing else did.
  const yaml = readFileSync(join(ROOT, 'evals', 'drawio', 'generate-architecture', 'case.yaml'), 'utf8').replace(/\r\n/g, '\n');
  const grader = new RegExp(yaml.match(/name: assumptions-on-the-canvas\n\s+target: .*\n\s+pattern: '([^']+)'/)[1]);
  assert(grader.test(builder.buildDiagram({ nodes: [...nodes, note], edges }).xml), 'the grader finds a note');
  assert(!grader.test(builder.buildDiagram({ nodes, edges }).xml), 'and fails a diagram without one');
});

// The agent had to run validate itself, then pick the keys to act on out of a
// dozen; the skill's list left out icons.missing (#437). The build validates
// what it wrote and ends with one list, empty when there is nothing to do.
test('build validates what it wrote and ends its report with one todo line per thing to act on (#437)', () => {
  const dir = join(TMP, 'p437');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const build = (spec, name) => {
    const specPath = join(dir, `${name}.json`);
    writeFileSync(specPath, JSON.stringify(spec));
    const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', 'build', specPath, '--out', join(dir, `${name}.drawio`), '--defaults'], { encoding: 'utf8' });
    eq(r.status, 0, `${name}: ${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  const report = build({
    nodes: [
      { id: 'q', kind: 'icon', icon: 'zqxwv plorbatron', label: 'Plorbatron', col: 0, row: 0 },
      { id: 'b', kind: 'wibble', label: 'B', col: 1, row: 0, style: 'fillColor=#f00' },
      { id: 'c', kind: 'box', label: 'Postgres', col: 2, row: 0 },
      { id: 'd', kind: 'box', label: 'VPC', col: 0, row: 1 },
      { id: 'e', kind: 'box', label: 'E', col: 1, row: 1 },
    ],
    edges: [{ from: 'q', to: 'b' }, { from: 'b', to: 'c', kind: 'zap' }],
  }, 'bad');
  const { todo } = report;
  assert(Array.isArray(todo), 'the report has a todo list');
  const lines = (prefix) => todo.filter((t) => t.startsWith(prefix));
  eq(lines('unknownKinds: ').length, 2, `the node and the edge kind: ${todo.join(' | ')}`);
  assert(lines('unknownKinds: ').some((t) => t.includes('nodes[1].kind') && t.includes('wibble') && t.includes('drawnAs box')), 'names the field, the value and what it drew');
  eq(lines('unknownFields: ').length, 1, 'the style field');
  assert(lines('unknownFields: ')[0].includes('nodes[1].style'), 'names it');
  eq(lines('looksLikeBoundary: ').length, 1, 'the VPC box');
  eq(lines('namesAProduct: ').length, 1, 'the Postgres box');
  assert(!lines('namesAProduct: ')[0].includes('replace'), 'the line leaves out the fragment to paste, which stays under its key');
  eq(lines('icons.missing: ').length, 1, 'the unresolved icon, which the skill\'s key list left out');
  assert(lines('icons.missing: ')[0].includes('node q'), 'names its node');
  eq(lines('notes: ').length, report.notes.length, 'every note');
  // validate's own warnings, as validate prints them, beside the build's keys. The
  // VPC box is both a warning and a looksLikeBoundary entry, and is listed once,
  // under the key, which names the spec node (#477).
  const validated = validator.validateFile(join(dir, 'bad.drawio'));
  assert(validated.warnings.length > 0, 'the fixture draws a box validate warns on');
  const restated = validated.warnings.filter((w) => w.includes(validator.RESTATED.looksLikeBoundary));
  eq(restated.length, 1, 'validate warns on the VPC box as well');
  eq(lines('validate warning: ').join('\n'), validated.warnings.filter((w) => !restated.includes(w)).map((w) => `validate warning: ${w}`).join('\n'),
    'every other validate warning, as printed');
  eq(report.validate, `PASS, ${validated.warnings.length} warning${validated.warnings.length > 1 ? 's' : ''}`, 'the verdict validate prints');
  eq(todo.length, validated.warnings.length - restated.length + 2 + 1 + 1 + 1 + 1 + report.notes.length, 'nothing else');

  // A validate error comes first, then warnings, then the build's keys.
  eq(todoLib.todoOf({ notes: ['n'], icons: { missing: [{ node: 'x', query: 'y' }] } }, { ok: false, errors: ['E'], warnings: ['W'] }).join('|'),
    'validate error: E|validate warning: W|icons.missing: node x, query y|notes: n', 'the order');
  eq(todoLib.verdict({ ok: false, errors: ['E'], warnings: [] }), 'FAIL', 'a failure');

  for (const file of readdirSync(join(SKILL, 'assets', 'templates')).filter((f) => f.endsWith('.spec.json'))) {
    const clean = build(JSON.parse(readFileSync(join(SKILL, 'assets', 'templates', file), 'utf8')), file.replace('.spec.json', ''));
    eq(JSON.stringify(clean.todo), '[]', `${file}: ${clean.todo?.join(' | ')}`);
    eq(clean.validate, 'PASS', file);
  }
});

// Every build validates itself (#437), so a box named for a boundary was listed
// twice: as validate's warning, then as the build's own key. `todo` is the one
// list a small model works through, and two lines read as two defects (#477).
test('todo lists a defect once: a validate warning the build already lists under its key is left out (#477)', () => {
  const dir = join(TMP, 'p477');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = {
    nodes: ['Web app', 'API', 'Queue', 'Postgres', 'Prod VPC'].map((label, i) => ({ id: ['web', 'api', 'queue', 'db', 'vpc'][i], kind: 'box', label, col: i, row: 0 })),
    edges: [{ from: 'web', to: 'api' }, { from: 'api', to: 'queue' }, { from: 'queue', to: 'db' }, { from: 'web', to: 'db' }],
  };
  writeFileSync(join(dir, 'five.json'), JSON.stringify(spec));
  const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', 'build', join(dir, 'five.json'), '--out', join(dir, 'five.drawio'), '--defaults'], { encoding: 'utf8' });
  eq(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  eq(report.todo.map((t) => t.split(':')[0]).join(), 'looksLikeBoundary,namesAProduct,notes', `one line per thing to fix: ${report.todo.join(' | ')}`);
  assert(report.todo[0].includes('node vpc'), 'the key\'s line names the spec node');
  eq(report.validate, 'PASS, 1 warning', 'validate itself still counts the box');
  assert(validator.validateFile(join(dir, 'five.drawio')).warnings.some((w) => w.includes(validator.RESTATED.looksLikeBoundary)), 'and still prints it');

  // todoOf: a warning a key restates is dropped only when that key lists something.
  const result = { errors: [], warnings: ['cell "a" is a plain box named like a boundary (vpc)', 'something else'] };
  const phrases = { looksLikeBoundary: 'is a plain box named like a boundary' };
  eq(todoLib.todoOf({ looksLikeBoundary: [{ node: 'a' }] }, result, phrases).join('|'), 'validate warning: something else|looksLikeBoundary: node a', 'the key\'s line stands for the warning');
  eq(todoLib.todoOf({ looksLikeBoundary: [] }, result, phrases).length, 2, 'a key that lists nothing leaves validate\'s warning the only report');
  eq(todoLib.todoOf({ looksLikeBoundary: [{ node: 'a' }] }, result).length, 3, 'no phrases, nothing dropped');
  // cap: ten entries and a count, as validate caps.
  eq(todoLib.cap(['a', 'b', 'c'], 2).join('|'), 'a|b|and 1 more', 'over the cap');
  eq(todoLib.cap(['a', 'b'], 2).join('|'), 'a|b', 'at the cap');
});

// GitHub shows neither a .drawio nor an .excalidraw, so a README got a preview
// that went stale, or nothing. --embed writes the picture with the whole file
// in it, as Draw.io's own -e export does: the SVG root's content attribute,
// the PNG's zTXt chunk. spec, analyze and validate read either (#439).
test('render --embed writes a .drawio.svg and .drawio.png holding the whole file, and spec, analyze and validate read them (#439)', () => {
  const dir = join(TMP, 'p439');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngChunks.crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0, 0]))), chunk('IEND', Buffer.alloc(0))]);
  const svg = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n'
    + '<svg xmlns="http://www.w3.org/2000/svg" width="10px" height="10px" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', ...args], { encoding: 'utf8' });
  const exportAs = (file, format, extra = [], wrote = format === 'png' ? png : svg) => {
    const calls = [];
    const lines = [];
    const result = renderer.render(renderer.parseArgs([file, '--embed', '--format', format, '--out-dir', dir, '--drawio-exe', '/drawio', ...extra]), {
      platform: 'win32', env: {}, isExecutable: (p) => p === '/drawio', log: (s) => lines.push(s),
      runner: (exe, args) => { calls.push(args); writeFileSync(args[args.indexOf('-o') + 1], wrote); return { status: 0 }; },
    });
    return { result, calls, lines };
  };

  // Two pages: one image per page, each holding every page.
  const file = join(dir, 'arch.drawio');
  writeFileSync(file, readFileSync(join(SKILL, 'assets', 'templates', 'as-is-to-be.drawio')));
  const text = readFileSync(file, 'utf8');
  assert(text.includes('\n') && text.includes('&quot;'), 'the file has line breaks and entities for the attribute to carry');
  for (const format of ['svg', 'png']) {
    const { result, calls, lines } = exportAs(file, format, ['--all']);
    assert(result.ok, `${format}: ${lines.join(' | ')}`);
    eq(result.pages.map((p) => basename(p.output)).join(' '), `arch.p0.drawio.${format} arch.p1.drawio.${format}`, `${format}: names`);
    assert(calls.every((args) => !args.includes('-e')), `${format}: the payload is Arkitect's, not left to the Desktop build`);
    assert(lines.every((l) => l.includes('with the file embedded')), `${format}: the log says so`);
    for (const { output } of result.pages) {
      const read = core.readDiagram(output);
      eq(read.image, format, `${basename(output)}: read as an image`);
      eq(read.text, text, `${basename(output)}: holds the file byte for byte`);
    }
  }
  const out = join(dir, 'arch.p1.drawio.png');
  const bytes = readFileSync(out);
  // Every chunk's CRC, checked against Node's own where it has one (22.2+).
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const body = bytes.subarray(at + 4, at + 8 + length);
    const crc = bytes.readUInt32BE(at + 8 + length);
    eq(crc, typeof zlib.crc32 === 'function' ? zlib.crc32(body) : pngChunks.crc32(body), `${body.toString('latin1', 0, 4)} CRC`);
    at += 12 + length;
  }
  assert(bytes.includes(chunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0, 0])))), 'the picture itself is untouched');
  const zt = bytes.indexOf('zTXtmxGraphModel\0\0', 0, 'latin1');
  assert(zt === 33 + 4, 'the zTXt chunk follows IHDR, keyed mxGraphModel, method 0');
  eq(decodeURIComponent(inflateSync(bytes.subarray(zt + 18, zt + 18 + bytes.readUInt32BE(zt - 4) - 14)).toString('latin1')), text,
    'Draw.io\'s encoding: the file URI-encoded, then zlib');

  // The readers, through the dispatcher.
  const spec = cli('spec', file).stdout;
  for (const image of ['arch.p0.drawio.svg', 'arch.p1.drawio.png']) {
    const printed = cli('spec', join(dir, image));
    eq(`${printed.status}|${printed.stdout === spec}`, '0|true', `${image}: spec prints the file's spec`);
    const checked = cli('validate', join(dir, image));
    eq(checked.status, 0, `${image}: validate passes: ${checked.stdout}`);
    assert(checked.stdout.includes(`read the diagram embedded in this ${image.endsWith('png') ? 'PNG' : 'SVG'}`), `${image}: and says what it read`);
    const analyzed = JSON.parse(cli('analyze', join(dir, image)).stdout).files[0];
    eq(`${analyzed.embeddedIn} ${analyzed.pages.length}`, `${image.slice(-3)} 2`, `${image}: analyze reads both pages`);
  }

  // One page: Draw.io's own name, with no page index.
  const one = join(dir, 'starter.drawio');
  writeFileSync(one, readFileSync(join(SKILL, 'assets', 'templates', 'starter-architecture.drawio')));
  eq(basename(exportAs(one, 'svg').result.pages[0].output), 'starter.drawio.svg', 'a one-page file');

  // Refused, and never half done.
  for (const format of ['pdf', 'jpg', 'xml']) {
    rejects(() => renderer.parseArgs([file, '--embed', '--format', format]), /--embed writes svg or png/);
  }
  const broken = exportAs(one, 'svg', [], 'not an image');
  assert(!broken.result.ok && /could not embed the file/.test(broken.lines[0]), `an export it cannot embed into fails: ${broken.lines}`);
  assert(!existsSync(join(dir, 'starter.drawio.svg.tmp')) && readFileSync(join(dir, 'starter.drawio.svg'), 'utf8').includes('content='),
    'and the previous image is put back');

  // An image that holds nothing says so.
  writeFileSync(join(dir, 'plain.png'), png);
  writeFileSync(join(dir, 'plain.svg'), svg);
  const plain = cli('validate', join(dir, 'plain.png'));
  assert(plain.status === 1 && plain.stdout.includes('a PNG with no diagram embedded in it'), plain.stdout);
  assert(cli('validate', join(dir, 'plain.svg')).stdout.includes('no diagram is embedded in it'), 'a plain SVG');
  // spec says what validate says (#479): the file is a picture holding nothing, not a diagram file
  // to edit in place, and the way on is the source it was rendered from.
  for (const [image, said] of [['plain.png', 'a PNG with no diagram embedded in it'], ['plain.svg', 'an SVG with no diagram embedded in it']]) {
    const none = cli('spec', join(dir, image));
    assert(none.status === 1 && none.stdout === '', `${image}: ${none.status} ${none.stdout}`);
    assert(none.stderr.includes(`${image} is ${said}: `), `${image}: ${none.stderr}`);
    assert(/open the .drawio it was rendered from, or rebuild it; render --embed writes an image that holds its source/.test(none.stderr), `${image}: ${none.stderr}`);
    assert(!/not built by Arkitect|Edit it in place/.test(none.stderr), `${image} is not sent to edit a picture in place: ${none.stderr}`);
  }
  rmSync(dir, { recursive: true, force: true });
});

// The same for Draw.io (#480): a rebuild over a file whose README picture was
// rendered with --embed names the picture when it holds another diagram, one
// note per format and one command, with --all for a picture per page.
test('a rebuild names an embedded README image that holds the diagram it replaced, and says nothing once it is rendered again (#480)', () => {
  const dir = join(TMP, 'p480');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'docs'), { recursive: true });
  const specPath = join(dir, 'spec.json');
  const spec = { title: 'T', nodes: [{ id: 'orders', kind: 'box', label: 'Orders' }, { id: 'worker', kind: 'box', label: 'Worker', col: 1 }], edges: [{ from: 'orders', to: 'worker' }] };
  const file = join(dir, 'docs', 'arch.drawio');
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'arkitect.mjs'), 'drawio', ...args], { encoding: 'utf8' });
  const build = (out = file) => {
    writeFileSync(specPath, JSON.stringify(spec));
    const r = cli('build', specPath, '--out', out, '--defaults');
    eq(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const stale = (report) => report.todo.filter((l) => l.includes('a different diagram than this build wrote'));
  // What render --embed writes, without Draw.io Desktop: any SVG or PNG, with the file in it.
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const picture = (name, format) => writeFileSync(join(dir, 'docs', name), core.embedDiagram(format === 'svg' ? svg : png, format, readFileSync(file, 'utf8')));

  eq(stale(build()).length, 0, 'no picture, no note');
  picture('arch.drawio.svg', 'svg');
  eq(stale(build()).length, 0, 'the same spec rebuilt is the picture it holds');
  spec.nodes.push({ id: 'dlq', kind: 'box', label: 'Dead letters', col: 2 });
  spec.edges.push({ from: 'worker', to: 'dlq' });
  const report = build();
  eq(stale(report).length, 1, JSON.stringify(report.todo));
  const note = stale(report)[0];
  assert(note.startsWith('notes: ') && note.includes('arch.drawio.svg') && report.notes.includes(note.slice(7)), note);
  assert(/drawio render \S*arch\.drawio --embed --format svg --out-dir \S*docs/.test(note) && !note.includes('--all'), 'it names the command that renders it again: ' + note);
  picture('arch.drawio.svg', 'svg');
  eq(stale(build()).length, 0, 'rendered again, the next build has no note');

  // A picture per format: one note for each.
  spec.nodes.push({ id: 'audit', kind: 'box', label: 'Audit', col: 3 });
  picture('arch.drawio.png', 'png');
  const both = stale(build());
  eq(both.length, 2, JSON.stringify(both));
  assert(both.some((l) => l.includes('arch.drawio.svg') && l.includes('--format svg')) && both.some((l) => l.includes('arch.drawio.png') && l.includes('--format png')), both.join('\n'));
  // Not another diagram's picture, and not one that holds no diagram.
  writeFileSync(join(dir, 'docs', 'arch.drawio.png'), png);
  eq(stale(build(join(dir, 'docs', 'other.drawio'))).length, 0, 'a picture is its own diagram\'s');
  eq(stale(build()).filter((l) => l.includes('png')).length, 0, 'a PNG that holds no diagram is left alone');

  // A file that grew to two pages is rendered as a picture per page with --all, so the
  // picture of one page is not what the command writes: said once, not as out of date.
  const pageSpec = { pages: [{ name: 'As is', nodes: spec.nodes.slice(0, 2), edges: spec.edges.slice(0, 1) }, { name: 'To be', nodes: spec.nodes.slice(0, 2), edges: spec.edges.slice(0, 1) }] };
  writeFileSync(specPath, JSON.stringify(pageSpec));
  const grown = JSON.parse(cli('build', specPath, '--out', file, '--defaults').stdout);
  const mismatch = grown.todo.filter((l) => l.includes('rendered when this file had'));
  eq(mismatch.length, 1, JSON.stringify(grown.todo));
  assert(mismatch[0].includes('arch.drawio.svg') && mismatch[0].includes('one page') && mismatch[0].includes('now has 2') && !mismatch[0].includes('render it again'), mismatch[0]);
  eq(stale(grown).length, 0, 'and it is not asked to render the same command again');
  picture('arch.p0.drawio.svg', 'svg');
  picture('arch.p1.drawio.svg', 'svg');
  eq(stale(JSON.parse(cli('build', specPath, '--out', file, '--defaults').stdout)).length, 0, 'a picture per page of this file is current');
  pageSpec.pages[1].nodes = [...pageSpec.pages[1].nodes, { id: 'audit', kind: 'box', label: 'Audit', col: 2 }];
  writeFileSync(specPath, JSON.stringify(pageSpec));
  const pages = stale(JSON.parse(cli('build', specPath, '--out', file, '--defaults').stdout));
  eq(pages.length, 1, JSON.stringify(pages));
  assert(pages[0].includes('arch.p0.drawio.svg') && pages[0].includes('arch.p1.drawio.svg') && pages[0].includes('hold a different') && pages[0].includes('--all --embed --format svg'), pages[0]);
  // And back to one page: the pictures of the pages belong to the other count.
  writeFileSync(specPath, JSON.stringify(spec));
  const shrunk = cli('build', specPath, '--out', file, '--defaults');
  const back = JSON.parse(shrunk.stdout).todo.filter((l) => l.includes('rendered when this file had'));
  eq(back.length, 1, shrunk.stdout);
  assert(back[0].includes('arch.p0.drawio.svg') && back[0].includes('several pages') && back[0].includes('now has 1'), back[0]);
  rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------- unplaced pages (#495)

// A spec with no coordinates was drawn as one pile at column 0, row 0. Which cell
// a node sits in was the one piece of geometry still typed by the model.
const unplacedChain = {
  title: 'T',
  nodes: [{ id: 'a', kind: 'box', label: 'Orders' }, { id: 'b', kind: 'box', label: 'Worker' }, { id: 'c', kind: 'box', label: 'Store' }],
  edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
};
const builtWarnings = (name, spec) => {
  const built = builder.buildDiagram(spec);
  const file = join(TMP, `${name}.drawio`);
  writeFileSync(file, built.xml);
  const checked = validator.validateFile(file);
  assert(checked.ok, `${name}: ${checked.errors.join('; ')}`);
  return { ...built, warnings: checked.warnings };
};
const stacked = (lines) => lines.filter((l) => /overlap|zero length|inside or across boundary/.test(l));

test('a page where no node gives a col or row is placed along its edges, and says where (#495)', () => {
  const built = builtWarnings('unplaced-chain', unplacedChain);
  eq(stacked(built.warnings).join(' | '), '', 'nothing is piled up');
  eq(built.report.layout, 'auto', 'the report says the builder placed it');
  eq(JSON.stringify(built.report.grid), JSON.stringify({ a: '0,0', b: '1,0', c: '2,0' }), 'and gives each node its col,row');
  const pinned = builder.buildDiagram({ ...unplacedChain, nodes: unplacedChain.nodes.map((n, i) => ({ ...n, col: i, row: 0 })) });
  const drawn = (xml) => xml.replace(/ arkitect-(?:spec|built)="[^"]*"/g, '');
  eq(drawn(built.xml), drawn(pinned.xml), 'copying the grid into the spec draws the same page');
  assert(!/&quot;col&quot;/.test(built.xml), 'the carried spec stays as written');
  const file = join(TMP, 'unplaced-chain.json');
  writeFileSync(file, JSON.stringify(unplacedChain));
  const printed = JSON.parse(buildCli(file, '--out', join(TMP, 'unplaced-chain-cli.drawio'), '--defaults').stdout);
  eq(printed.layout, 'auto', 'the CLI report carries it');
  eq(printed.grid.c, '2,0', 'with the grid');
  eq(JSON.stringify(printed.todo), '[]', 'and there is nothing to act on');
});

test('a page with any grid field, or a single node, is laid out as written (#495)', () => {
  const nodes = unplacedChain.nodes;
  for (const [what, spec] of [
    ['a node with a col', { ...unplacedChain, nodes: [{ ...nodes[0], col: 0 }, nodes[1], nodes[2]] }],
    ['a node with a row', { ...unplacedChain, nodes: [nodes[0], { ...nodes[1], row: 1 }, nodes[2]] }],
    ['a boundary with cols', { ...unplacedChain, boundaries: [{ id: 'z', label: 'Zone', cols: 2 }] }],
    ['one node', { nodes: [nodes[0]] }],
  ]) {
    const { report } = builder.buildDiagram(spec);
    assert(!('layout' in report) && !('grid' in report), `${what}: placed anyway`);
  }
});

test('an unplaced page keeps boundaries apart, ignores the edge that closes a loop, and puts unconnected nodes below (#495)', () => {
  const box = (id, parent) => ({ id, kind: 'box', label: id.toUpperCase(), ...(parent ? { parent } : {}) });
  const spec = {
    boundaries: [
      { id: 'app', label: 'Application' }, { id: 'data', label: 'Data' },
      { id: 'inner', label: 'Replicas', parent: 'data' }, { id: 'empty', label: 'Later' },
    ],
    nodes: [
      box('web'), box('api', 'app'), box('worker', 'app'), box('db', 'data'), box('replica', 'inner'), box('cache', 'data'), box('audit'),
      { id: 'note', kind: 'note', label: 'Assumes one region' },
    ],
    edges: [
      { from: 'web', to: 'api' }, { from: 'web', to: 'worker' }, { from: 'api', to: 'db' }, { from: 'worker', to: 'cache' },
      { from: 'db', to: 'replica' }, { from: 'api', to: 'audit' }, { from: 'replica', to: 'web', kind: 'async' },
    ],
  };
  const built = builtWarnings('unplaced-bounds', spec);
  eq(stacked(built.warnings).concat(stacked(built.report.notes)).join(' | '), '', 'no pile and no stray member');
  const cell = (id) => built.report.grid[id].split(',').map(Number);
  const across = ['web', 'api', 'db', 'replica'].map((id) => cell(id)[0]);
  assert(across.every((col, i) => !i || col - across[i - 1] >= 1), `columns follow the edges, past the loop back: ${across}`);
  eq(cell('worker')[0], cell('api')[0], 'two fed by one node share its next column');
  const lowest = Math.max(...['web', 'api', 'worker', 'db', 'replica', 'cache', 'audit'].map((id) => cell(id)[1]));
  assert(cell('note')[1] > lowest, `the unconnected note sits below the flow: ${built.report.grid.note}`);
  assert(built.report.grid.empty, 'a boundary that holds nothing gets a cell of its own');
  eq(new Set(Object.values(built.report.grid)).size, Object.keys(built.report.grid).length, 'one cell each');
});

test('nested boundaries side by side, and a name wider than its contents, get room across (#495)', () => {
  const nest = (n) => [{ id: `r${n}`, label: 'Region' }, { id: `v${n}`, label: 'VPC', parent: `r${n}` }, { id: `s${n}`, label: 'Subnet', parent: `v${n}` }];
  const nested = { boundaries: [...nest(1), ...nest(2)], nodes: [{ id: 'a', label: 'A', parent: 's1' }, { id: 'b', label: 'B', parent: 's2' }], edges: [{ from: 'a', to: 'b' }] };
  const built = builtWarnings('unplaced-nested', nested);
  eq(stacked(built.warnings).concat(stacked(built.report.notes)).join(' | '), '', 'three deep, side by side');
});

test('unplaced nodes with no edges wrap into a block, and an edge to a boundary ranks its members (#495)', () => {
  const nine = builder.buildDiagram({ nodes: Array.from({ length: 9 }, (_, i) => ({ id: `n${i}`, kind: 'box', label: `N${i}` })) });
  const cells = Object.values(nine.report.grid).map((c) => c.split(',').map(Number));
  eq(`${Math.max(...cells.map((c) => c[0]))},${Math.max(...cells.map((c) => c[1]))}`, '2,2', 'three by three, not one column of nine');
  const fan = builder.buildDiagram({
    boundaries: [{ id: 'pool', label: 'Pool' }],
    nodes: [{ id: 'lb', label: 'LB' }, { id: 'x', label: 'X', parent: 'pool' }, { id: 'y', label: 'Y', parent: 'pool' }],
    edges: [{ from: 'lb', to: 'pool' }],
  });
  eq(`${fan.report.grid.lb[0]}${fan.report.grid.x[0]}${fan.report.grid.y[0]}`, '011', 'both members come after the node that feeds their boundary');
});

test('an entry to paste from an auto-placed page carries no col or row, which would unplace the rest (#495)', () => {
  const { report } = builder.buildDiagram({ nodes: [{ id: 'q', kind: 'box', label: 'Snowflake' }, { id: 'p', kind: 'box', label: 'Prod VPC' }] });
  const pasted = [report.namesAProduct.find((e) => e.node === 'q')?.replace, report.looksLikeBoundary.find((e) => e.node === 'p')?.boundary];
  assert(pasted.every(Boolean), `both entries are listed: ${JSON.stringify([report.namesAProduct, report.looksLikeBoundary])}`);
  assert(pasted.every((e) => !['col', 'row', 'cols', 'rows'].some((k) => k in e)), JSON.stringify(pasted));
});

test('each page of an unplaced spec is placed on its own, and a placed page beside it is left alone (#495)', () => {
  const placed = { name: 'To be', nodes: [{ id: 'a', label: 'A', col: 0, row: 0 }, { id: 'b', label: 'B', col: 0, row: 1 }] };
  const { report } = builder.buildDiagram({ pages: [{ name: 'As is', nodes: unplacedChain.nodes, edges: unplacedChain.edges }, placed] });
  eq(report.layout, 'auto', 'one page was placed');
  eq(Object.keys(report.grid).join(' '), 'pages[0].a pages[0].b pages[0].c', 'and only its nodes are listed');
});

// -------------------------------------------------------------

finish(haveSources ? null : '(reference-diagram tests skipped: .analysis/sources.local.json not present)');
