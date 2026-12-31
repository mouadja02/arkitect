#!/usr/bin/env node
// Editing a .drawio, an agent read the whole file with Read straight after
// references/editing.md told it to run the analyzer (#342). A diagram with
// embedded icons runs to megabytes, and one Read of it fills the window;
// wording has not held this before (#265), so the rule is held here.
//
// So before a Read of a .drawio, .dio or .excalidraw with no line range, the
// file must have been analyzed in this session, and a large one is never read
// whole. Either refusal names the analyze command to run. A Read with `limit`
// (a line range) and every other file pass through untouched.
//
// The analyzer listed ids and edges but no labels, so asked which services feed
// an event bus, agents went to grep for them, and a grep -o on a cell printed
// the artwork its style holds: the whole-file payload, through the back door
// (#523). A Draw.io file is analyzed with --labels, and the refusal says grep
// and cat do what Read does.
//
// Saying so did not hold a small model: one opened a diagram with head -c, one
// with grep -o, and neither ever analyzed it (#533). So a shell command that
// prints a diagram with a text tool is held to the same rule. Only what is
// printed counts: building, validating, copying, counting or redirecting the
// file passes, and so does anything `printsOf` cannot follow, because a wrong
// refusal costs more than a miss.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokens } from './install-write.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIAGRAM = /\.(drawio|dio|excalidraw)$/i;
// A file this size is a few hundred lines of XML or JSON with nothing embedded;
// anything with one icon in it is past it.
export const LARGE = 64 * 1024;
const SHELLS = ['Bash', 'PowerShell'];
// The edit eval's `analyzed-instead-of-reading` grader matches the same (#368).
// A shell variable holding the dispatcher's path is the dispatcher:
// `A=…/bin/arkitect.mjs; node $A drawio analyze …` analyzed the file.
export const ANALYZE = /analyze-(drawio|excalidraw)\.mjs|(\barkitect(@[\w.-]+|\.mjs)?|\$\{?\w+\}?)["']?\s+(drawio|draw\.io|dio|excalidraw|excali|ex)\s+analyze\b/;

export function analyzeCommand(file) {
  const engine = /\.excalidraw$/i.test(file) ? 'excalidraw' : 'drawio';
  const script = join(ROOT, 'skills', `arkitect-${engine}`, 'scripts', `analyze-${engine}.mjs`);
  return `node "${script}" "${file}"${engine === 'drawio' ? ' --page 0' : ''} --cells${engine === 'drawio' ? ' --labels' : ''}`;
}

// Whether a shell command in this session analyzed a file with this name.
export function analyzedIn(transcriptPath, file) {
  const name = basename(String(file));
  try {
    for (const line of readFileSync(transcriptPath, 'utf8').split('\n')) {
      if (!line.includes('"tool_use"')) continue;
      try {
        const e = JSON.parse(line);
        for (const part of (e.message ?? e).content ?? []) {
          const command = String(part?.input?.command ?? '');
          if (part?.type === 'tool_use' && SHELLS.includes(part.name) && ANALYZE.test(command) && command.includes(name)) return true;
        }
      } catch { /* one bad line is not ours to fail */ }
    }
  } catch { /* no transcript: nothing analyzed */ }
  return false;
}

// Tools that pass text on; the ones in STDIN_ONLY never open a file they name.
const READER = /^([ef]?grep|rg|sed|[gm]?awk|cat|tac|nl|head|tail|less|more|bat|strings|cut|tr|fold|sort|uniq|tee|base64|xxd|od|hexdump|get-content|gc|type|select-string|sls|select-object|select|out-string|out-host)$/i;
const STDIN_ONLY = /^(tee|tr|select-object|select|out-string|out-host)$/i;
const GREP = /^([ef]?grep|rg)$/i;
// Their first bare word is a pattern or a program, unless an option gave it.
const SCRIPTED = /^([ef]?grep|rg|sed|[gm]?awk|select-string|sls)$/i;
const GIVES_SCRIPT = /^(-[a-zA-Z]*[ef]|--(regexp|expression|file)(=.*)?|-[Pp]attern)$/;
// They print a part of what they are given, not all of it.
const NARROWS = /^([ef]?grep|rg|[gm]?awk|head|tail|cut|select-string|sls|select-object|select)$/i;
// An option whose value is the next word, so that word is not a file.
const VALUED = [[GREP, /^-[a-zA-Z]*[efmABCdDgt]$/], [/^sed$/i, /^-[a-zA-Z]*[efl]$/], [/^[gm]?awk$/i, /^-[fFv]$/], [/^(head|tail)$/i, /^-[nc]$/], [/^cut$/i, /^-[bcdf]$/]];
const PS_VALUED = /^-(totalcount|head|first|tail|last|skip|encoding|delimiter|readcount|context|pattern|include|exclude|filter|property)$/i;
const PS_PART = /^-(totalcount|head|first|tail|last)$/i;
// grep -c, -l, -L and -q print no line of the file.
const COUNTS = /^(-[^-efmABCdDgt]*[clLq]|--(count|files-with-matches|files-without-match|quiet|silent)$)/;
const LEADING = /^(do|then|else|if|while|until|!|time|sudo|command|env|export|[({]+)$/;

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

// The diagrams a shell command prints, each `{ file, whole }`. Follows a cd, a
// variable, a for loop, and a glob in the last part of a path.
export function printsOf(command, cwd, { powershell = false } = {}) {
  const vars = new Map([['HOME', [homedir()]]]);
  let dir = cwd;
  // A word with its variables filled in: one spelling per value, and none when
  // a value is unknown.
  const expand = (word) => {
    let words = [String(word).replace(/^~(?=[/\\]|$)/, homedir())];
    for (const [name, values] of vars) {
      const use = new RegExp(`\\$(\\{${name}\\}|${name}(?!\\w))`, 'g');
      words = words.flatMap((w) => (w.search(use) < 0 ? [w] : values.map((v) => w.replace(use, () => v))));
    }
    return words.filter((w) => !w.includes('$'));
  };
  const at = (p) => resolve(dir, process.platform === 'win32' ? p.replace(/^\/([a-zA-Z])(?=\/)/, '$1:') : p);
  const diagrams = (word) => expand(word).flatMap((w) => (powershell ? w.split(',') : [w])).flatMap((w) => {
    // `(cat a.drawio)` leaves its bracket on the last word.
    const path = [at(w), at(w.replace(/[)}]+$/, ''))].find(isFile);
    if (path) return [path];
    const name = basename(at(w));
    if (!/[*?]/.test(name)) return [];
    const glob = new RegExp(`^${name.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
    try { return readdirSync(dirname(at(w))).filter((n) => glob.test(n)).map((n) => join(dirname(at(w)), n)).filter(isFile); } catch { return []; }
  }).filter((p) => DIAGRAM.test(p));

  const out = [];
  // One pipeline. What a stage reads reaches the context only when every later
  // stage passes text on and none sends it to a file.
  const run = (stages) => {
    let read = [];
    for (const seg of stages) {
      const words = [];
      const files = [];
      let kept = true;
      for (let i = 0; i < seg.length; i++) {
        const { op, word } = seg[i];
        if (word === '#') break;
        if (op === undefined) { words.push(word); continue; }
        const target = seg[i + 1]?.word;
        if (target === undefined) continue;
        if (op === '<' && seg[i - 1]?.op !== '<<') files.push(target);
        if (/^[1&]?>>?$/.test(op) && !/^\/dev\/(stdout|stderr|tty)$/.test(target)) kept = false;
        i++;
      }
      while (words.length && LEADING.test(words[0])) words.shift();
      if (words[0] === 'for' && /^\w+$/.test(words[1] ?? '') && words[2] === 'in') {
        vars.set(words[1], words.slice(3).flatMap((w) => (/[*?]/.test(w) ? diagrams(w) : expand(w))));
        return;
      }
      if (powershell && /^\$\w+$/.test(words[0] ?? '') && words[1] === '=') { vars.set(words[0].slice(1), expand(words[2] ?? '')); return; }
      while (/^\w+=/.test(words[0] ?? '')) { const [name, ...value] = words.shift().split('='); vars.set(name, expand(value.join('='))); }
      if (!words.length) return;
      const name = words[0].replace(/^[({]+/, '').replace(/^.*[/\\]/, '').replace(/\.exe$/i, '');
      const args = words.slice(1);
      if (/^(cd|pushd|set-location|sl|chdir|push-location)$/i.test(name)) {
        const [next] = expand(args.find((a) => !a.startsWith('-')) ?? homedir());
        if (next) dir = at(next);
        return;
      }
      // In bash, `type` says what a command is.
      if (!READER.test(name) || (/^type$/i.test(name) && !powershell)) return;
      const sed = /^sed$/i.test(name);
      if (sed && args.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a))) return;
      if (GREP.test(name) && args.some((a) => COUNTS.test(a))) return;
      if (args.some((a) => /^-quiet$/i.test(a))) return;
      const valued = powershell ? PS_VALUED : VALUED.find(([tool]) => tool.test(name))?.[1];
      const bare = args.filter((a, i) => !a.startsWith('-') && !valued?.test(args[i - 1] ?? ''));
      if (SCRIPTED.test(name) && !args.some((a) => GIVES_SCRIPT.test(a))) bare.shift();
      if (!STDIN_ONLY.test(name)) files.push(...bare);
      const part = NARROWS.test(name) || (sed && args.some((a) => /^(-[a-zA-Z]*n|--quiet$|--silent$)/.test(a)))
        || (powershell && args.some((a) => PS_PART.test(a)));
      read = [...read, ...files.flatMap(diagrams).map((file) => ({ file, whole: true }))].map((r) => ({ ...r, whole: r.whole && !part }));
      if (!kept) return;
    }
    out.push(...read);
  };

  let stages = [[]];
  const list = tokens(command, { powershell });
  for (let i = 0; i < list.length; i++) {
    const { op } = list[i];
    // `2>&1` arrives as `2>`, `&` and `1`: not a file, and not the end of a command.
    if (/>$/.test(op ?? '') && list[i + 1]?.op === '&' && /^(\d|-)$/.test(list[i + 2]?.word ?? '')) { i += 2; continue; }
    if (op === '|') stages.push([]);
    else if (['&&', '||', ';', '\n', '&'].includes(op)) { run(stages); stages = [[]]; } else stages.at(-1).push(list[i]);
  }
  run(stages);
  return out;
}

// The refusal of a shell command, or null to let it run.
function shellRefusal(input) {
  const command = String(input.tool_input?.command ?? '');
  for (const { file, whole } of printsOf(command, input.cwd || process.cwd(), { powershell: input.tool_name === 'PowerShell' })) {
    const { size } = statSync(file);
    const analyzed = (ANALYZE.test(command) && command.includes(basename(file))) || analyzedIn(input.transcript_path, file);
    if (analyzed && !(whole && size > LARGE)) continue;
    return `Arkitect: this would print ${basename(file)} (${Math.max(1, Math.round(size / 1024))} KB)${analyzed ? ' whole' : ' before it is analyzed'}, `
      + 'embedded artwork and all, so it was not run. Nothing else is blocked and the shell still works. '
      + `Run \`${analyzeCommand(file)}\` instead and take ids and names from its output${analyzed ? '; print only the lines you edit' : ''}.`;
  }
  return null;
}

// The refusal, as a sentence, or null to let the call through.
export function refusalFor(input) {
  if (input.hook_event_name !== 'PreToolUse') return null;
  if (SHELLS.includes(input.tool_name)) return shellRefusal(input);
  if (input.tool_name !== 'Read') return null;
  const file = String(input.tool_input?.file_path ?? '');
  if (!DIAGRAM.test(file) || input.tool_input?.limit) return null;
  let size;
  try { size = statSync(resolve(input.cwd || process.cwd(), file)).size; } catch { return null; }
  const run = analyzeCommand(file);
  if (size > LARGE) {
    return `Arkitect: ${basename(file)} is ${Math.round(size / 1024)} KB, and a whole Read of it would fill the context with `
      + `embedded artwork. Run \`${run}\` for its ids and geometry${/\.excalidraw$/i.test(file) ? '' : ', edges and labels'} `
      + 'instead; cat and grep print the artwork as well, so never use them on it. Then make a targeted, backed-up '
      + 'edit; read a line range with offset and limit only for the lines you edit.';
  }
  if (!analyzedIn(input.transcript_path, file)) {
    return `Arkitect: analyze ${basename(file)} before reading it. Run \`${run}\` first (references/editing.md); after `
      + 'that, a file this small may be read whole.';
  }
  return null;
}

export function respond(input) {
  const reason = refusalFor(input);
  return reason ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) : null;
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let input = {};
  try { input = JSON.parse(raw) ?? {}; } catch { /* not ours to fail */ }
  const out = respond(input);
  if (out) process.stdout.write(`${out}\n`);
}

if (process.argv[1] && process.argv[1].endsWith('diagram-read.mjs')) main().catch(() => {});
