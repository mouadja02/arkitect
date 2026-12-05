#!/usr/bin/env node
// A report after a build drops headings about one run in three, sometimes all
// of them for ones it made up (#215). And with no PNG to look at, since a
// sandbox or a missing browser leaves only an SVG, the Render section still
// says the layout is "clean" or the SVG "confirms spacing": both cases in the
// 3.0.0 batch. SKILL.md step 9 says both things already; wording has not moved
// either, as it did not for #265.
//
// So on Stop, in a session that ran an Arkitect build, a reply naming the file
// that build wrote is checked for the six headings the report needs (Engine is
// asked for only when the user named no engine); when no PNG was opened, for a
// Render section that describes the picture anyway or doesn't say nothing saw
// it; for a validate warning explained away; and for a link to the hosted
// editor. Any of them sends the reply back once, saying what to fix. Any other
// session is not read past its last reply.

import { readFileSync } from 'node:fs';
import { lastReply } from './style-question.mjs';

export const HEADINGS = ['File', 'Assumptions', 'Icons', 'Validation', 'Render', 'Deviations'];
const heading = (name) => new RegExp(`\\*\\*${name}\\b|#+\\s*\\**${name}\\b`);
// A build by script, by the dispatcher's path, or by the installed or npx
// `arkitect` with any engine alias: docs/install.md teaches the last two, and
// the check used to skip them (#301).
// The script counts only when it is run: `git add`, `grep` or `sed -n` on
// build-diagram.mjs counted as a build too, and a commit message's "--out" gave
// a file named "replaces" (#373). A quoted path may hold a space, as a home
// folder like "/Users/Jane Doe" does (#382). A shell variable holding the
// dispatcher's path is the dispatcher: `A=…/bin/arkitect.mjs; node $A drawio
// build …` built a diagram whose report then went unchecked.
const BUILD = /(\bnode(\.exe)?["']?\s+(-\S+\s+)*|(^|[;&|(]|\bdo\b|\bthen\b)\s*)("[^"\n]*|'[^'\n]*|["']?[^\s"';&|]*)build-diagram\.mjs\b|(\barkitect(@[\w.-]+|\.mjs)?|\$\{?\w+\}?)["']?\s+(drawio|draw\.io|dio|excalidraw|excali|ex)\s+build\b/;
const SHELLS = ['Bash', 'PowerShell'];
// What a reply says when it describes a picture: "Layout is clean", "SVG
// confirms structure and spacing". A sentence that is validate's finding, or
// that says nothing was seen, is what the report should say, so it passes.
// "Layout from SVG shows horizontal flow ... All elements properly positioned,
// labels adjacent to arrows" got through the first list (#328).
const SEEN = /\b(clean(ly)?|confirm(s|ed)?|legible|readable|looks?|spacing|clarity|well[- ]spaced|tidy|balanced|neat|crisp|reads well|layout|laid out|position(ed|ing)?|placement|placed|adjacent|align(ed|ment)?|arranged|overlap(s|ping)?|properly|correct(ly)?|shows?\b[^.]*\bflow)\b/i;
const VALIDATE = /\bvalidat(e|ed|es|ion|or)\b/i;
const LOOK = '(see|seen|saw|view|viewed|look|looked|inspect|inspected|inspection|open|opened)';
const UNSEEN = new RegExp(`(\\b(not|never|cannot|unable|nobody|nothing)\\b|n't\\b)[^.]*\\b${LOOK}\\b|\\b${LOOK}\\b[^.]*\\b(not possible|unavailable|impossible)\\b`, 'i');
const FAILED = /\b(fail(s|ed|ure)?|unavailable|blocked|refused|denied|skipped)\b/i;

export function describesThePicture(section) {
  return String(section).split(/(?<=[.!?])\s+|\n+/)
    .map((s) => (!VALIDATE.test(s) && !UNSEEN.test(s) ? s.match(SEEN)?.[0] : null)).find(Boolean) ?? null;
}

// A word list keeps missing new ways of describing a picture, so with no PNG
// opened the section must also say so, or that the render failed (#328).
export const admitsUnseen = (section) => UNSEEN.test(String(section)) || FAILED.test(String(section));

// A warning validate printed is a defect still in the drawing, even when the
// spec may not change; replies named both and went on to call them
// "intentional per spec" and "not errors" (#330).
const EXCUSE = /\b(intentional(ly)?|by (design|spec)|expected|acceptable|harmless|cosmetic|minor|benign|false positives?|ignor(e|ed|able))\b|\b(not|n't)\b[^.]{0,20}\b(errors?|defects?|problems?|issues?|bugs?)\b/i;
const NO_WARNINGS = /\b(no|0|zero|without)\s+(\w+\s+)?warnings?\b/gi;

// A report linked "Draw.io Desktop" to www.draw.io, the web app (#340). The
// eval cases grade `no-hosted-editor` with this same pattern (#186); a test
// keeps the two identical.
export const HOSTED = /app\.diagrams\.net|viewer\.diagrams\.net|diagrams\.net\/\?|\/\/(?:www\.)?draw\.io/;
export const DESKTOP = 'https://github.com/jgraph/drawio-desktop/releases';

const ABOUT_A_WARNING = /\bwarn(ing|ings|s|ed)?\b|\boverlap|\bborder\b|\bdefects?\b/i;
const sentences = (text) => String(text).split(/(?<=[.!?])\s+|\n+/);

// Every sentence of the Validation section, and any other about a warning.
export function excusesAWarning(reply) {
  const validation = sectionOf(reply, 'Validation');
  if (!/\bwarn(ing|ings|s|ed)?\b/i.test(validation.replace(NO_WARNINGS, ''))) return null;
  return [...sentences(validation), ...sentences(reply).filter((s) => ABOUT_A_WARNING.test(s))]
    .map((s) => s.match(EXCUSE)?.[0]).find(Boolean) ?? null;
}

// The files a build command wrote, by basename, from `--out x` or `--out=x`.
// A variable in the directory (`$SP/a.drawio`) leaves the name as it is. One
// in the name is read from the same command, `OUT=docs/a.drawio; ...` or
// `for n in a b; do ... --out $n.drawio`; one set elsewhere can't be read
// here, so it stands for any file, as every build did before #345. Both made a
// `*` that sent back a status message naming no built file (#373). Its folder
// still says something: `--out out/$n.drawio` with `n=$(basename ...)` stands
// for any `.drawio` in out/, `out/*.drawio`, and a reply quoting docs/arch.drawio
// is not a report of it (#395). A folder held in a variable set in the same
// command, `S=scratch/tpl; ... --out "$S/$n.drawio"`, is read like a name and
// stands for tpl/ (#397).
const VAR = /\$\{?(\w+)\}?|%(\w+)%/g;
function valuesOf(name, command) {
  const loop = command.match(new RegExp(`\\bfor\\s+${name}\\s+in\\s+([^;\\n]+?)\\s*;?\\s*do\\b`));
  if (loop) return loop[1].trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ''));
  const set = command.match(new RegExp(`(?:^|[;&|\\s])\\$?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s;&|]+))`));
  return set ? [set[1] ?? set[2] ?? set[3]] : null;
}
// The last folder of a path, its variables read from the command; one with a
// variable left in it is returned as it is and stands for any folder.
function folderOf(dir, command) {
  for (const [ref, a, b] of [...dir.matchAll(VAR)]) {
    const values = valuesOf(a ?? b, command);
    if (values?.length !== 1) return dir;
    dir = dir.replace(ref, values[0]);
  }
  return dir.split(/[\\/]/).filter(Boolean).pop() ?? '';
}
export function outsOf(command) {
  const text = String(command);
  const outs = [];
  for (const m of text.matchAll(/--out(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"'`;&|)]+))/g)) {
    const path = (m[1] ?? m[2] ?? m[3]).split(/[\\/]/);
    let names = [path.pop()];
    const dir = folderOf(path.pop() ?? '', text);
    for (const [ref, a, b] of names[0].match(VAR) ? [...names[0].matchAll(VAR)] : []) {
      const values = valuesOf(a ?? b, text)?.map((v) => v.split(/[\\/]/).pop());
      if (!values || values.some((v) => /[$%]/.test(v))) {
        const named = dir && !/[$%]/.test(dir) && dir !== '.' && dir !== '..';
        names = named ? names.map((n) => `${dir}/${n.replace(VAR, '*')}`) : ['*'];
        break;
      }
      names = names.flatMap((n) => values.map((v) => n.replace(ref, v)));
    }
    // `--out docs/` names a folder: no file to match, and '' matched every reply.
    for (const n of names) if (n && !outs.includes(n)) outs.push(n);
  }
  return outs;
}
export const outOf = (command) => outsOf(command)[0] ?? null;

// What a shell runs of a command, for BUILD and outsOf() to read. A build
// command quoted in text builds nothing, yet a heredoc writing a test script,
// a `node -e` string and a commit message each counted, `--out the` became a
// built file, and `--out $C/$n.drawio` became any file, so every later reply
// naming a diagram was sent back (#400). So a heredoc's body, a commit message
// and any other quoted string of more than one word are dropped. Kept: the
// body of `bash -c`, `pwsh -Command` or `cmd /c`, and of a heredoc fed to a
// shell, which the shell does run; a quoted `--out` value; and a quoted path,
// "/Users/Jane Doe/.../build-diagram.mjs" (#382): its first word holds a
// folder and no word is an option. A script a heredoc writes and the next line
// runs is not read, so that session goes unchecked.
const SH = '(?:ba|z|da|k)?sh|pwsh|powershell';
const FED = new RegExp(`(^|[|(\\s])(${SH})(\\.exe)?(\\s|$)`, 'i');
const RUNS = new RegExp(`(^|[|(&;\\s])((?:ba|z|da|k)?sh(\\.exe)?(\\s+-[a-z]+)*\\s+-[a-z]*c[a-z]*`
  + '|(pwsh|powershell)(\\.exe)?(\\s+-\\w+)*?\\s+-(c|command)|cmd(\\.exe)?\\s+\\/[ck])\\s*$', 'i');
const MESSAGE = /\bgit\b[^;&|\n]*\bcommit\b[^;&|\n]*\s(-[a-z]*m|--message)(\s+|=)$/i;
const OUT_VALUE = /--out(=|\s+)$/;

function heredocsOf(text) {
  const out = [];
  const pending = [];
  for (const line of text.split('\n')) {
    if (pending.length) {
      const bare = line.replace(/\r$/, '');
      if ((pending[0].dash ? bare.replace(/^\t+/, '') : bare) === pending[0].end) pending.shift();
      else if (pending[0].keep) out.push(line);
      continue;
    }
    out.push(line);
    for (const m of line.matchAll(/(?<!<)<<(-?)[ \t]*\\?(["']?)([A-Za-z_][\w.-]*)\2/g)) {
      const pipeline = line.slice(0, m.index).split(/;|&&|\|\|/).pop() + line.slice(m.index).split(/;|&&|\|\|/)[0];
      pending.push({ end: m[3], dash: m[1] === '-', keep: FED.test(pipeline) });
    }
  }
  return out.join('\n');
}

// Where the quoted string opening at `i` ends (the index of its closing
// quote), and its text with the shell's escapes undone.
function quoted(text, i, powershell) {
  const here = powershell && text[i] === '@' ? text.slice(i).match(/^@(["'])\r?\n([\s\S]*?)\r?\n\1@/) : null;
  if (here) return { end: i + here[0].length - 1, body: here[2] };
  const q = text[i];
  let body = '';
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    if (powershell && c === q && text[j + 1] === q) { body += c; j++; continue; }
    if (c === q) return { end: j, body };
    if (q === '"' && (powershell ? c === '`' : c === '\\' && /["\\$`]/.test(text[j + 1] ?? ''))) { body += text[++j] ?? ''; continue; }
    body += c;
  }
  return null;
}

export function runOf(command, { powershell = false } = {}) {
  const text = powershell ? String(command) : heredocsOf(String(command));
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === (powershell ? '`' : '\\')) { out += text.slice(i, i + 2); i++; continue; }
    const opens = c === '"' || c === "'" || (powershell && c === '@' && /^@["']\r?\n/.test(text.slice(i, i + 4)));
    const q = opens ? quoted(text, i, powershell) : null;
    if (!q) { out += c; continue; }
    const before = text.slice(text.lastIndexOf('\n', i - 1) + 1, i);
    const words = q.body.trim().split(/\s+/);
    const shell = before.match(RUNS);
    if (shell) out += ` ${runOf(q.body, { powershell: /pwsh|powershell/i.test(shell[2]) })} `;
    else if (MESSAGE.test(before)) out += '""';
    else if (words.length < 2 || OUT_VALUE.test(before) || (/[\\/]/.test(words[0]) && !words.some((w) => w.startsWith('-')))) {
      out += text.slice(i, q.end + 1);
    } else out += '""';
    i = q.end;
  }
  return out;
}

// What the session did, from its transcript: a build, the files it wrote, and
// a PNG opened.
export function sessionOf(transcriptPath) {
  const seen = { built: false, viewed: false, outs: [] };
  try {
    for (const line of readFileSync(transcriptPath, 'utf8').split('\n')) {
      if (!line.includes('"tool_use"')) continue;
      try {
        const e = JSON.parse(line);
        for (const part of (e.message ?? e).content ?? []) {
          if (part?.type !== 'tool_use') continue;
          const command = SHELLS.includes(part.name)
            ? runOf(part.input?.command ?? '', { powershell: part.name === 'PowerShell' }) : '';
          if (BUILD.test(command)) {
            seen.built = true;
            for (const out of outsOf(command)) if (!seen.outs.includes(out)) seen.outs.push(out);
          }
          if (part.name === 'Read' && /\.png$/i.test(String(part.input?.file_path ?? ''))) seen.viewed = true;
        }
      } catch { /* one bad line is not ours to fail */ }
    }
  } catch { /* no transcript: nothing to check */ }
  return seen;
}

// One section: from its heading to the next report heading.
export function sectionOf(reply, name) {
  const text = String(reply ?? '');
  const at = text.search(heading(name));
  if (at < 0) return '';
  const rest = text.slice(at + name.length + 2);
  const ends = HEADINGS.filter((h) => h !== name).map((h) => rest.search(heading(h))).filter((n) => n >= 0);
  return rest.slice(0, ends.length ? Math.min(...ends) : undefined);
}
export const renderSection = (reply) => sectionOf(reply, 'Render');

// `arkitect report --draft` leaves one marker under each heading only the
// agent can write, and a draft sent with one still in it is not a report
// (#387). The headings holding one, in order.
export const FILL_IN = '<!-- fill in';
export function unfilled(reply) {
  const text = String(reply ?? '');
  const starts = ['File', 'Engine', ...HEADINGS.slice(1)].map((h) => [h, text.search(heading(h))]).filter(([, at]) => at >= 0);
  const names = [];
  for (let at = text.indexOf(FILL_IN); at >= 0; at = text.indexOf(FILL_IN, at + 1)) {
    const under = starts.filter(([, s]) => s <= at).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'no heading';
    if (!names.includes(under)) names.push(under);
  }
  return names;
}

// Each problem with a report, as a sentence to send back. `unseen` says how
// the check knows no PNG was looked at: the hook reads the session, the
// portable command takes the agent's word (#302).
export function problems(reply, { viewed, unseen = 'no PNG was opened in this session' }) {
  const out = [];
  const missing = HEADINGS.filter((h) => !heading(h).test(String(reply ?? '')));
  if (missing.length) {
    out.push(`the report has no ${missing.join(', ')} heading${missing.length > 1 ? 's' : ''}: write it under **File**, `
      + '**Engine** (only when the user named no engine), **Assumptions**, **Icons**, **Validation**, **Render** and '
      + '**Deviations**, each even when it is one line');
  }
  const left = unfilled(reply);
  if (left.length) {
    out.push(`the report still holds a "${FILL_IN} …" line under ${left.join(', ')}: replace each with what it asks for`);
  }
  const render = renderSection(reply);
  const said = describesThePicture(render);
  if (!viewed && said) {
    out.push(`${unseen}, so nothing has seen the diagram, but Render says "${said}": say what `
      + "was rendered and that you haven't seen it, and give spacing and crossings only as validate's findings");
  } else if (!viewed && render.trim() && !admitsUnseen(render)) {
    out.push(`${unseen}, so nothing has seen the diagram, and Render doesn't say so: say what `
      + "was rendered and that you haven't seen it, and give spacing and crossings only as validate's findings");
  }
  const excuse = excusesAWarning(reply);
  if (excuse) {
    out.push(`Validation calls a warning "${excuse}", but a warning validate printed is a defect still in the drawing, `
      + 'even when the spec could not change: name each one as a defect still there, with its ids, and drop "'
      + `${excuse}"`);
  }
  const hosted = String(reply ?? '').match(HOSTED)?.[0];
  if (hosted) {
    out.push(`the reply links ${hosted}, the hosted editor, and a diagram dropped into it leaves the machine: link `
      + `Draw.io Desktop's releases page, ${DESKTOP}, or name the VS Code extension instead`);
  }
  return out;
}

// A reply is a report of a build only when it names a file that build wrote: a
// status message that mentions "an existing `.drawio`" hours after a build run
// to reproduce a bug is not one, and no honest rewrite could satisfy the check
// (#345).
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const END = '(?![\\w.-]*\\w)';
// `out/*.drawio` is named by out/starter.drawio, or by starter.drawio in a
// reply that also names out/ (#395).
function namesInFolder(text, out) {
  const [dir, name] = out.split('/');
  const file = name === '*' ? '[\\w.-]+\\.(drawio|excalidraw)' : name.split('*').map(escape).join('[\\w.-]+');
  const folder = `(^|[^\\w.-])${escape(dir)}[\\\\/]`;
  return new RegExp(`${folder}${file}${END}`, 'i').test(text)
    || (new RegExp(`(^|[^\\w.\\\\/-])${file}${END}`, 'i').test(text) && new RegExp(folder, 'i').test(text));
}
export function namesABuiltFile(reply, outs) {
  const text = String(reply ?? '');
  // Any file still means a file: "an existing `.drawio`" names none (#373).
  return outs.some((out) => (out === '*' ? /[\w)-]\.(drawio|excalidraw)\b/.test(text)
    : out.includes('*') ? namesInFolder(text, out)
      : new RegExp(`(^|[^\\w.-])${escape(out)}${END}`, 'i').test(text)));
}

// The reply is what the person reads, so the reply is what is checked, and the
// message says so: "write the whole report again" was taken for "rewrite the
// saved file", and the reply that followed was a summary pointing at it (#517).
// A reply that links a saved report which passes `arkitect report` is not taken
// in its place: the person is left holding a pointer, and the hook would be
// opening whatever path a reply names. It still blocks once, as a second block
// on `stop_hook_active` could loop.
export function respond(input) {
  if (input.hook_event_name !== 'Stop' || input.stop_hook_active) return null;
  const reply = input.last_assistant_message ?? lastReply(input.transcript_path);
  if (!/\.(drawio|excalidraw|json)\b/.test(String(reply ?? ''))) return null;
  const session = sessionOf(input.transcript_path);
  if (!session.built || !namesABuiltFile(reply, session.outs)) return null;
  const found = problems(reply, session);
  if (!found.length) return null;
  return JSON.stringify({ decision: 'block', reason: `Arkitect: ${found.join('; and ')}. Put the whole report in your reply, under every heading, not only in a saved file.` });
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let input = {};
  try { input = JSON.parse(raw) ?? {}; } catch { /* not ours to fail */ }
  const out = respond(input);
  if (out) process.stdout.write(`${out}\n`);
}

if (process.argv[1] && process.argv[1].endsWith('report-check.mjs')) main().catch(() => {});
