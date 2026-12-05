#!/usr/bin/env node
// Asked to build orders.spec.json into orders.excalidraw, an agent loaded no
// skill, wrote its own build-excalidraw.js and reported "valid JSON" as the
// validation (#327). A Draw.io control at 2.2.0 did the same. Every Arkitect
// guarantee rides on the skill, and description wording can't reach an agent
// that loads nothing (#265); context added at the prompt does.
//
// So a prompt that names a .drawio or .excalidraw file or an Arkitect spec gets
// one line naming the skill to load. A style question gets the style rule
// instead.
//
// A request that names no file got nothing: asked for "a diagram" for a
// README, 2 runs of 3 loaded no skill and handed over hand-written SVG or
// Mermaid (#371). So a prompt that asks for a diagram gets a line too, naming
// both skills and the engine rule. Only a drawing verb with a diagram noun, or
// "a diagram" asked for, counts; a prompt naming another format (Mermaid,
// PlantUML, SVG ...) and no engine asked for that, and every other prompt gets
// nothing.
//
// "I'd like an architecture diagram of our platform for the review board"
// asked for one with no verb on the list, so no skill loaded, and all three
// runs asked six questions at once where the skill asks one (#416). Asking
// politely counts too: "I'd like", "would like", "could you do", "put
// together", "show me". "A fix for the diagram" or "a diagram renderer" asks
// for no diagram.
//
// A later turn of that task names no file and asks for no new diagram: "The
// payment flow only, on AWS, as it runs today". After a resume, Haiku loaded no
// skill in 3 runs of 3 and went looking for payment code (#423). The prompt
// alone cannot tell, so the transcript does: a session that already worked on
// a diagram, and has not loaded the skill since its last compaction, is told
// once to load it. A live session that loaded it pays nothing.

import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { ruleFor } from './style-question.mjs';

const DRAWIO = /\.drawio\b/i;
const EXCALIDRAW = /\.excalidraw\b/i;
const SPEC = /[^\s"'`()<>[\]]*\.spec\.json\b/gi;
const DIAGRAM = /\b(diagram|arkitect|draw\.?io|excalidraw)\b/i;
const COMMAND = /\/(arkitect:)?(learn|apply)-(drawio|excalidraw)-style\b/i;
// "... architecture review board next week ... Draw it": the noun can sit a
// sentence away from the verb. "doesn't draw" is a bug report, not a request.
const DRAW = /(?<!(\bnot|n't|\bcannot|\bnever)\b[^.?!\n]{0,40})\b(draw|sketch|visuali[sz]e|map out|lay out)\b/i;
const NOUN = /\b(diagrams?|flow ?charts?|architecture|topology|system design)\b/i;
const ASK = /(\b(create|make|produce|generate|want|need|give me|add|draw|sketch|put together|show me|would like|(can|could|would) you do)|['’]d like)\b[^.?!\n]{0,40}?\b(a|an)\b(?:(?!\b(the|this|that|our|its|my|your)\b)[^.?!\n]){0,40}?\b(diagram|flow ?chart)\b(?!\s+(renderer|parser|editor|view|component|module|library|code|tests?|bugs?|types?|page|panel|widget|api)\b)/i;
const OTHER = /\b(mermaid|plantuml|graphviz|d2|ascii|tikz|svg|png|jpe?g|lucid(chart)?|figma|visio|miro|canvas|matplotlib|plotly)\b|\.(mmd|puml|dot)\b/i;
const NAMED = { drawio: /\bdraw\.?io\b|diagrams\.net/i, excalidraw: /\bexcalidraw\b/i };
const BOTH = 'the arkitect-drawio or arkitect-excalidraw skill (AGENTS.md §1: for a client, a review board or AWS, Draw.io; '
  + 'for a README, a sketch or system design, Excalidraw)';

// A request for a new diagram, in a prompt that names no file (#371).
const draws = (text) => (DRAW.test(text) && NOUN.test(text)) || ASK.test(text);
export function asksForDiagram(text) {
  if (!draws(text)) return false;
  if (!OTHER.test(text)) return true;
  // "... in Draw.io and give me a PNG for the slides" asked for the engine it
  // named; Arkitect renders the PNG and the SVG itself (#383). The engine's own
  // name is no drawing verb: "convert our draw.io diagram to Mermaid" isn't one.
  return Object.values(NAMED).some((re) => re.test(text)) && draws(text.replace(new RegExp(NAMED.drawio.source, 'gi'), ' '));
}

// The plugin is installed per user, not per project, so an OpenAPI or Vega
// *.spec.json was routed too (#355). A spec is Arkitect's when the file holds
// nodes or pages, or, before it exists, when the prompt says it is a diagram.
function arkitectSpec(path, cwd) {
  try {
    const file = resolve(cwd, path);
    if (statSync(file).size > 4 * 1024 * 1024) return false;
    const spec = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return Array.isArray(spec?.nodes) || Array.isArray(spec?.pages);
  } catch {
    return false;
  }
}

export function routeFor(prompt, cwd = process.cwd()) {
  const text = String(prompt ?? '');
  if (COMMAND.test(text) || ruleFor(text)) return null;
  const engines = [DRAWIO.test(text) && 'drawio', EXCALIDRAW.test(text) && 'excalidraw'].filter(Boolean);
  if (!engines.length && !text.match(SPEC) && asksForDiagram(text)) {
    const named = Object.keys(NAMED).filter((e) => NAMED[e].test(text));
    const which = named.length === 1 ? `the arkitect-${named[0]} skill` : BOTH;
    return `Arkitect: this prompt asks for a diagram. Load ${which} before you draw, and deliver the native file it `
      + 'builds and validates, never Mermaid or a hand-written SVG.';
  }
  if (!engines.length) {
    const specs = text.match(SPEC) ?? [];
    if (!specs.length || !(DIAGRAM.test(text) || specs.some((s) => arkitectSpec(s, cwd)))) return null;
  }
  const skills = (engines.length ? engines : ['drawio', 'excalidraw']).map((e) => `arkitect-${e}`);
  const which = skills.length > 1 ? `the ${skills.join(' or ')} skill, whichever the output is` : `the ${skills[0]} skill`;
  return `Arkitect: this prompt names a diagram file or spec. Load ${which} before you touch it, and build, edit `
    + 'and validate with its scripts, never with a builder or checker of your own.';
}

// Every line this part says starts with MARK, so a transcript that holds it,
// recorded after the last compaction, is a session already told.
export const MARK = 'Arkitect: this session';
export const FOLLOW_UP = `${MARK} already worked on a diagram.`;
const SKILL_LOAD = /\barkitect-(drawio|excalidraw)\b/;
const BUILD = /build-diagram\.mjs|\barkitect(\.mjs)?["']?\s+(drawio|draw\.io|excalidraw)\s+(build|spec|analyze)\b/i;
const MAX_TRANSCRIPT = 64 * 1024 * 1024;

const textOf = (message) => {
  const c = message?.content;
  return typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p?.type === 'text').map((p) => p.text).join('\n') : '';
};

// What the session did, from its transcript: whether it worked on a diagram
// (a prompt this hook routes, a skill loaded, a build run), which engine it
// named, whether the skill is in context since the last compaction, and
// whether this hook already said so since.
export function sessionOf(transcriptPath, cwd = process.cwd()) {
  const seen = { used: false, loaded: false, told: false, known: false, engines: new Set() };
  try {
    if (statSync(transcriptPath).size > MAX_TRANSCRIPT) return seen;
    for (const line of readFileSync(transcriptPath, 'utf8').split('\n')) {
      if (line.includes(MARK)) seen.told = true;
      if (line.includes('"role":"')) seen.known = true;
      // The hook runs on every prompt of every project, and a transcript runs to
      // megabytes of tool results: parse only the lines that can say something.
      if (!(line.includes('compact_boundary') || (line.includes('"tool_use"') && (line.includes('rkitect') || line.includes('build-diagram')))
        || (line.includes('"role":"user"') && !line.includes('"tool_result"')))) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e?.subtype === 'compact_boundary') { seen.loaded = false; seen.told = false; continue; }
      if (e?.isSidechain || e?.isMeta || e?.isCompactSummary) continue;
      const message = e?.message;
      if (e?.type === 'user' && message?.role === 'user') {
        const text = textOf(message);
        if (text && routeFor(text, cwd)) {
          seen.used = true;
          if (NAMED.drawio.test(text) || DRAWIO.test(text)) seen.engines.add('drawio');
          if (NAMED.excalidraw.test(text) || EXCALIDRAW.test(text)) seen.engines.add('excalidraw');
        }
      }
      for (const part of Array.isArray(message?.content) ? message.content : []) {
        if (part?.type !== 'tool_use') continue;
        const input = part.input ?? {};
        const command = String(input.command ?? '');
        const skill = part.name === 'Skill' ? String(input.skill ?? '').match(SKILL_LOAD)?.[1] : null;
        if (skill) { seen.used = seen.loaded = true; seen.engines.add(skill); }
        else if (BUILD.test(command)) {
          seen.used = true;
          seen.engines.add(/excalidraw/i.test(command) ? 'excalidraw' : 'drawio');
        }
      }
    }
  } catch { /* no transcript: not a session we know */ }
  return seen;
}

export function followUpFor(prompt, transcriptPath, cwd = process.cwd()) {
  const text = String(prompt ?? '');
  if (!transcriptPath || !text.trim() || COMMAND.test(text) || ruleFor(text)) return null;
  const seen = sessionOf(transcriptPath, cwd);
  if (!seen.used || seen.loaded || seen.told) return null;
  const engines = [...seen.engines];
  const which = engines.length === 1 ? `the arkitect-${engines[0]} skill` : BOTH;
  return `${FOLLOW_UP} If this prompt carries that task on (it answers a question, changes the diagram or picks the next `
    + `step), load ${which} before you reply and follow its interview, icon and report rules. The user is the source of `
    + 'the system, not the working directory.';
}

// A resumed or compacted session starts before its first prompt, and what it
// resumed is the model's own context, so the line is conditional. `claude
// --resume ./history.jsonl` keeps the history out of the transcript until the
// run ends (2.1.302 and 2.1.337, measured), so a session that cannot be read
// gets the conditional line too. A compaction drops the skill's text, so it
// is told whether or not the skill loaded before it.
export function resumeFor(input, cwd = process.cwd()) {
  if (input.source !== 'resume' && input.source !== 'compact') return null;
  const seen = sessionOf(input.transcript_path, cwd);
  const known = seen.known && seen.used;
  if (seen.known && (!seen.used || (input.source === 'resume' && (seen.loaded || seen.told)))) return null;
  const engines = [...seen.engines];
  const which = engines.length === 1 && known ? `the arkitect-${engines[0]} skill` : BOTH;
  return `${known ? FOLLOW_UP : `${MARK} picks up an earlier conversation.`} If it was a diagram task (a request for `
    + `a diagram, an interview about one, a .drawio or .excalidraw file) and you carry it on, load ${which} before `
    + 'you reply and follow its interview, icon and report rules. The user is the source of the system, not the working '
    + 'directory.';
}

export function respond(input) {
  const cwd = input.cwd || process.cwd();
  if (input.hook_event_name === 'SessionStart') return resumeFor(input, cwd);
  if (input.hook_event_name !== 'UserPromptSubmit') return null;
  return routeFor(input.prompt, cwd) ?? followUpFor(input.prompt, input.transcript_path, cwd);
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let input = {};
  try { input = JSON.parse(raw) ?? {}; } catch { /* not ours to fail */ }
  const out = respond(input);
  if (out) process.stdout.write(`${out}\n`);
}

if (process.argv[1] && process.argv[1].endsWith('build-route.mjs')) main().catch(() => {});
