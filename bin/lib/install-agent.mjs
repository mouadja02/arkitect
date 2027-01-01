// Wire Arkitect into whatever coding agent a project uses.
//
//   arkitect install                 what would be written, and where
//   arkitect install cursor          write the Cursor rule into this project
//   arkitect install --all           every adapter this repo knows about
//   arkitect install agents --print  print it instead of writing it
//
// Every adapter is the same short pointer block wearing the file name and
// frontmatter its host expects. It carries the absolute path of this Arkitect
// checkout so the agent can find the scripts, the skills and the icon
// libraries from any project on the machine.
//
// Writes are idempotent: the block is fenced by markers and replaced in place,
// so re-running after an update refreshes it without touching anything else in
// the file.

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseCli, UsageError } from '../../skills/arkitect-drawio/scripts/lib/drawio-core.mjs';
import { backupExisting } from '../../skills/arkitect-drawio/scripts/lib/backups.mjs';

export const BEGIN = '<!-- arkitect:begin -->';
export const END = '<!-- arkitect:end -->';

// What every adapter says. `read` is where the workflow lives: AGENTS.md for
// most hosts; for the Codex skill, one engine guide (#303).
const intro = (root, read) => `## Arkitect — editable architecture diagrams

Arkitect is installed at \`${root}\`. It draws **native, editable** diagrams:
\`.drawio\` (Draw.io / diagrams.net) and \`.excalidraw\` (Excalidraw). Never hand
over a screenshot or Mermaid as the final artifact when a real diagram was asked
for.

${read} In short:

- **Draw.io** for formal solution architecture, AWS-heavy designs, client-facing
  decks. **Excalidraw** for system design, block diagrams, flows, README art.
- **Resolve icons first** — 6,000+ bundled: 18 Draw.io packs (AWS, Azure, GCP
  and curated non-AWS packs, not AWS alone) plus 1,162 Excalidraw library items.
  Never substitute one product's mark for another; use a named placeholder and
  say so.
- **Generate from a spec**, validate, render, and *look at the PNG* before
  calling it done. Save the report, check it with \`report\`, and send the whole
  report as your final reply.
- **Nothing is uploaded.** Diagrams stay local; only a public product logo or
  the public Excalidraw catalogue ever leaves the machine, and never with
  anything from the diagram in the query.

\`\`\`bash
node "${join(root, 'bin', 'arkitect.mjs')}"                       # every command
node "${join(root, 'bin', 'arkitect.mjs')}" drawio icon "bedrock" --compact
node "${join(root, 'bin', 'arkitect.mjs')}" drawio build spec.json --out docs/arch.drawio
node "${join(root, 'bin', 'arkitect.mjs')}" excalidraw icon "postgres" --compact
node "${join(root, 'bin', 'arkitect.mjs')}" excalidraw build spec.json --out docs/arch.excalidraw
node "${join(root, 'bin', 'arkitect.mjs')}" report report.md --png-viewed   # exit 1: fix what it names
\`\`\`
`;

const body = (root) => intro(root, `Read \`${join(root, 'AGENTS.md')}\` for the full contract before drawing.
Where the \`arkitect\` skill is loaded (Codex), its engine guide is that contract.`);

const cursorRule = (root) => `---
description: Draw editable Draw.io and Excalidraw architecture, system and flow diagrams with Arkitect
globs:
alwaysApply: false
---

${body(root)}`;

const command = (root) => `---
description: Draw an editable architecture, system or flow diagram (Draw.io or Excalidraw)
---

Draw the diagram the user asked for using Arkitect, installed at \`${root}\`.

Read \`${join(root, 'AGENTS.md')}\` first — it is the contract — and follow
its §2, the report in step 8 included, checked with
\`node "${join(root, 'bin', 'arkitect.mjs')}" report <saved report>\`.

$ARGUMENTS
`;

// The command was /diagram until #401, a generic name a host, an extension or
// the project itself can hold too. An install removes the `diagram.md` an
// earlier Arkitect wrote, recognised by its body under any install path; any
// other `diagram.md` is the project's own and stays as it is.
const EARLIER_COMMANDS = [command, (root) => `---
description: Draw an editable architecture, system or flow diagram (Draw.io or Excalidraw)
---

Draw the diagram the user asked for using Arkitect, installed at \`${root}\`.

Read \`${join(root, 'AGENTS.md')}\` first — it is the contract — and follow
its §2, the report in step 8 included.

$ARGUMENTS
`, (root) => `---
description: Draw an editable architecture, system or flow diagram (Draw.io or Excalidraw)
---

Draw the diagram the user asked for using Arkitect, installed at \`${root}\`.

Read \`${join(root, 'AGENTS.md')}\` first — it is the contract. Then:

1. Choose the engine: Draw.io for formal solution architecture, Excalidraw for
   system design and flows. Say which you chose.
2. Resolve every icon before laying out. Never substitute one product's mark for
   another.
3. Write a spec, build it, validate it, render it, and look at the PNG.
4. Report the file path, your assumptions, and anything you could not resolve.

$ARGUMENTS
`].map((render) => new RegExp(`^${render('\u0000').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  .replace(/\\\\|\//g, '[\\\\/]').replace(/\u0000/g, '[^`"\\n]+')}$`));
export const earlierCommand = (text) => EARLIER_COMMANDS.some((re) => re.test(String(text).replace(/\r\n/g, '\n')));

// Codex discovers skills in .agents/skills of the repository, or of the user's
// home for every project (#127). The engine guides are written for Claude Code
// and name their scripts under ${CLAUDE_PLUGIN_ROOT}, which Codex never sets,
// so the skill says what that means here rather than leave a model to guess.
const codexSkill = (root) => `---
name: arkitect
description: Draw editable Draw.io (.drawio) and Excalidraw (.excalidraw) architecture, system, component and flow diagrams, or edit an existing .drawio or .excalidraw file, with Arkitect.
---

${intro(root, `Choose the engine, then read its guide below and follow it; it is the whole
workflow, so read nothing else first.`)}
## Engine guides

- Draw.io: \`${join(root, 'skills', 'arkitect-drawio', 'SKILL.md')}\`
- Excalidraw: \`${join(root, 'skills', 'arkitect-excalidraw', 'SKILL.md')}\`

Every path in a guide is relative to its own folder, and \`\${CLAUDE_PLUGIN_ROOT}\`
in a guide means \`${root}\`. Run its commands from the project folder, with
the dispatcher above or the script's full path; never from the guide's folder,
where a relative \`--out\` lands inside the install and an update replaces it.

The learning and apply skills (\`learn-drawio-style\`, \`learn-excalidraw-style\`,
\`apply-drawio-style\`, \`apply-excalidraw-style\`) run only when the user asks
for them by name.
`;

export const ADAPTERS = {
  agents: {
    file: 'AGENTS.md',
    hosts: 'Codex, Kiro, Qwen Code, OpenCode, Antigravity, Pi, Amp, Jules, most others',
    render: body,
    merge: true,
  },
  gemini: {
    file: 'GEMINI.md',
    hosts: 'Gemini CLI',
    render: body,
    merge: true,
  },
  cursor: {
    file: join('.cursor', 'rules', 'arkitect.mdc'),
    hosts: 'Cursor',
    render: cursorRule,
    merge: false,
  },
  'cursor-command': {
    file: join('.cursor', 'commands', 'arkitect.md'),
    hosts: 'Cursor (/arkitect)',
    render: command,
    merge: false,
    legacy: join('.cursor', 'commands', 'diagram.md'),
  },
  copilot: {
    file: join('.github', 'copilot-instructions.md'),
    hosts: 'GitHub Copilot (VS Code, JetBrains, copilot coding agent)',
    render: body,
    merge: true,
  },
  opencode: {
    file: join('.opencode', 'command', 'arkitect.md'),
    hosts: 'OpenCode (/arkitect)',
    render: command,
    merge: false,
    legacy: join('.opencode', 'command', 'diagram.md'),
  },
  'codex-skill': {
    file: join('.agents', 'skills', 'arkitect', 'SKILL.md'),
    hosts: 'Codex ($arkitect)',
    render: codexSkill,
    merge: false,
  },
};

// An alias names one adapter or several.
export const ALIASES = {
  codex: ['agents', 'codex-skill'],
  kiro: 'agents',
  qwen: 'agents',
  antigravity: 'agents',
  pi: 'agents',
  generic: 'agents',
  all: '--all',
};

function upsert(existing, block) {
  const fenced = `${BEGIN}\n${block.trimEnd()}\n${END}\n`;
  if (!existing) return fenced;
  const i = existing.indexOf(BEGIN);
  const j = existing.indexOf(END);
  if (i !== -1 && j > i) return existing.slice(0, i) + fenced.trimEnd() + existing.slice(j + END.length);
  return `${existing.trimEnd()}\n\n${fenced}`;
}

// Once the new command is in place, the old name goes only if an earlier
// Arkitect wrote it.
function migrate(target, adapter) {
  const old = adapter.legacy && join(target, adapter.legacy);
  if (!old || !existsSync(old)) return;
  if (earlierCommand(readFileSync(old, 'utf8'))) {
    unlinkSync(old);
    console.log(`remove ${adapter.legacy}   (an earlier Arkitect's /diagram; the command is /arkitect now)`);
  } else {
    console.log(`keep   ${adapter.legacy}   (not written by Arkitect: your own /diagram, left as it is)`);
  }
}

export function install(root, argv) {
  let parsed;
  try {
    parsed = parseCli(argv, {
      switches: ['--all', '--print', '--force'],
      values: { '--dir': (value) => {
        if (!value.trim() || value.startsWith('-')) throw new UsageError('--dir needs a path');
        return resolve(value);
      } },
    });
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(error.message + '\nRun arkitect install --help for usage.');
    return 2;
  }
  const target = parsed.options.dir ?? process.cwd();
  const names = parsed.positionals.flatMap((name) => Object.hasOwn(ALIASES, name) ? ALIASES[name] : name);
  // Validate the whole request before writing even the first adapter.
  const unknown = names.filter((name) => name !== '--all' && !Object.hasOwn(ADAPTERS, name));
  if (!parsed.help && unknown.length) {
    console.error('unknown adapter(s) ' + unknown.map((name) => JSON.stringify(name)).join(', ')
      + '. Known: ' + Object.keys(ADAPTERS).join(', '));
    return 2;
  }
  const chosen = parsed.help ? [] : parsed.options.all || names.includes('--all')
    ? Object.keys(ADAPTERS) : [...new Set(names)];

  if (!chosen.length) {
    console.log('usage: arkitect install <adapter...> [--all] [--print] [--force] [--dir <path>]\n');
    console.log(`Writes into ${target}\n`);
    const w = Math.max(...Object.keys(ADAPTERS).map((k) => k.length));
    for (const [name, a] of Object.entries(ADAPTERS)) {
      console.log(`  ${name.padEnd(w)}  ${a.file.padEnd(34)} ${a.hosts}`);
    }
    console.log('\naliases: ' + Object.entries(ALIASES).filter(([, v]) => v !== '--all')
      .map(([k, v]) => `${k} -> ${[v].flat().join(' + ')}`).join(', '));
    console.log('\nClaude Code needs none of these - it loads Arkitect as a plugin:');
    console.log('  claude plugin marketplace add mouadja02/arkitect');
    console.log('  claude plugin install arkitect@arkitect');
    return 0;
  }

  // Writing the pointer block into Arkitect's own checkout would append a copy
  // of itself - with an absolute local path - to the contract file it points at.
  if (resolve(target) === resolve(root) && !parsed.options.print) {
    console.error('refusing to install into the Arkitect checkout itself.');
    console.error('Run this from the project you want diagrams in:');
    console.error(`  cd ~/my-project && node ${join(root, 'bin', 'arkitect.mjs')} install --all`);
    console.error('Or pass --dir <path>, or --print to see the block without writing it.');
    return 2;
  }

  for (const name of chosen) {
    const adapter = ADAPTERS[name];
    const block = adapter.render(root);
    if (parsed.options.print) {
      console.log(`----- ${adapter.file} -----\n${block}`);
      continue;
    }
    const path = join(target, adapter.file);
    const exists = existsSync(path);

    if (exists && !adapter.merge && !parsed.options.force) {
      console.log(`skip   ${relative(target, path) || adapter.file}  (exists - pass --force to replace)`);
      migrate(target, adapter);
      continue;
    }

    const content = adapter.merge
      ? upsert(exists ? readFileSync(path, 'utf8') : '', block)
      : block;

    // --force replaced a project's own file with no copy left (#401). The
    // backup's name ends past the extension, so no host loads it as a command
    // or a rule; a file already holding this block needs none.
    const backup = exists && !adapter.merge && readFileSync(path, 'utf8') !== content
      ? backupExisting(path, { inert: true }) : null;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    const verb = !exists ? 'write ' : adapter.merge ? 'update' : 'replace';
    console.log(`${verb} ${relative(target, path) || adapter.file}   (${adapter.hosts})`);
    if (backup) console.log(`backup ${relative(target, backup)}   (the file it replaced)`);
    migrate(target, adapter);
  }

  if (!parsed.options.print && chosen.includes('agents')) {
    console.log('\nCodex, Kiro, Qwen Code, Antigravity and Pi read AGENTS.md from the project root - which is what was just written.');
  }
  if (!parsed.options.print && chosen.includes('gemini')) {
    console.log('\nGemini CLI reads GEMINI.md from the project root - which is what was just written.');
  }
  if (!parsed.options.print && chosen.includes('codex-skill')) {
    console.log('Codex runs the skill as $arkitect, or picks it from its description. For every');
    console.log(`project at once: node ${join(root, 'bin', 'arkitect.mjs')} install codex-skill --dir ~`);
  }
  return 0;
}
