# Install

Arkitect is one set of files that works three ways: a Claude Code plugin, a
toolkit any other agent drives, and a CLI. Pick the route your tool needs.

| route | for | command |
|---|---|---|
| [Plugin](#claude-code) | Claude Code | `claude plugin install arkitect@arkitect` |
| [npm](#npm) | the CLI, and adapters for other agents | `npm install -g arkitect` |
| [npx](#npm) | one command, nothing installed | `npx arkitect <engine> <command>` |
| [Clone](#clone) | contributing, running the tests | `git clone https://github.com/mouadja02/arkitect.git` |

## Requirements

Node.js 22 or newer. There are no npm dependencies to install. That is all an
agent needs to build, validate, analyze and edit diagrams in both engines.
Everything else is optional and only widens what the agent can see or what a
person can do by hand:

| | needed for |
|---|---|
| [Draw.io Desktop](https://github.com/jgraph/drawio-desktop/releases) | rendering `.drawio` to PNG or PDF, so the agent can look at the result; `--drawio-exe` or `DRAWIO_EXE` pins a build |
| Xvfb | Draw.io rendering on headless Linux (`sudo apt install -y xvfb`) |
| Edge, Chrome or Chromium | rendering `.excalidraw` to PNG, so the agent can look at the result; SVG needs nothing |
| Docker | the local Excalidraw app ([apps.md](apps.md)), where a person opens and edits a `.excalidraw` by hand |
| [Draw.io MCP server](#mcp) | an agent editing an existing `.drawio` over its pages |

**Not needed to draw a diagram:** Docker, the Excalidraw app, and any MCP
server. There is no Excalidraw MCP server. Without the Draw.io MCP, an edit to
a file Arkitect built goes through the spec it carries (`arkitect drawio spec
<file>`, change it, rebuild), and an edit to any other file through `analyze`
and a backed-up targeted edit; the MCP only makes a large hand-drawn file
easier to work on a page at a time. Without a renderer the agent can still
build and validate, but cannot look at the result, and says so in its report.

`arkitect doctor` says which of these it found.

## Claude Code

```bash
claude plugin marketplace add mouadja02/arkitect
claude plugin install arkitect@arkitect
claude plugin details arkitect          # expect: Skills (6)
```

Or clone into the skills directory, which is the same plugin without the
marketplace. Keep the folder name `arkitect`: it becomes the plugin id. Don't
do both.

```bash
git clone https://github.com/mouadja02/arkitect.git ~/.claude/skills/arkitect
```

It loads next session as `arkitect@skills-dir`; `/reload-plugins` picks it up
now.

| skill | runs |
|---|---|
| `arkitect-drawio`, `arkitect-excalidraw` | on their own, when a diagram is asked for |
| `learn-drawio-style`, `learn-excalidraw-style` | only when you type the command |
| `apply-drawio-style`, `apply-excalidraw-style` | only when you type the command |

The plugin also carries six hooks:

- `hooks/style-question.mjs`: when a prompt asks about a diagram's style, it
  adds one sentence saying a style carries over only through `/learn-*-style`,
  which records it, and `/apply-*-style`, which changes the build. It sends a
  reply that promises to remember the style back once (#265, #331).
- `hooks/build-route.mjs`: when a prompt names a `.drawio` or `.excalidraw`
  file or an Arkitect `*.spec.json`, it adds one sentence naming the skill to
  load first. A spec is Arkitect's when the file holds `nodes` or `pages`, or,
  before it exists, when the prompt calls it a diagram (#327, #355). A prompt
  that names no file but asks for a diagram ("draw ... architecture", "I want
  a diagram of ...", "I'd like an architecture diagram of ...") gets one
  sentence naming both skills and the engine rule; one asking for Mermaid,
  PlantUML, SVG or another format gets nothing (#371, #416). A later turn of
  that task, which names no file, gets a line too when the session's
  transcript shows diagram work and the skill is not in context: once per
  stretch, and on a resume or a compaction before the first prompt (#423).
- `hooks/report-check.mjs`: after a build, it sends a report back once when it
  is missing one of its headings, when no PNG was opened and its Render
  section describes a picture or doesn't say nothing saw it, or when it calls
  a validate warning intentional (#215, #328, #330). It reads only a reply
  naming a file the session built, by running a builder (#345, #373), whether
  in the command or in a script an earlier heredoc or here-string wrote
  (#410), and sends back one linking the hosted editor (#340).
- `hooks/diagram-read.mjs`: before a `Read` of a whole `.drawio`, `.dio` or
  `.excalidraw`, it refuses one the session has not analyzed, and one over
  64 KB at all, naming the analyze command to run, `--cells --labels` for a
  Draw.io file so no one greps it for a label and prints its artwork (#523).
  A line range passes (#342). A `Bash` or `PowerShell` command that prints a
  diagram with `cat`, `head`, `sed`, `grep` or another text tool is held to the
  same rule; once analyzed, printing part of a large one passes. Building,
  validating, copying, counting and redirecting pass, and so does a route it
  does not follow, such as `grep -r` on a folder, `find -exec` or a script
  (#533).
- `hooks/install-write.mjs`: before a shell command, `Write` or `Edit`, it
  refuses one that would write inside the plugin, which the next update
  replaces: a `mkdir`, a redirect or an `--out` after a `cd` into a skill
  folder, above all. Running a script from there passes, and so does
  everything when the project is the plugin itself (#404).
- `hooks/hosted-editor.mjs`: before a Draw.io MCP tool named `open_drawio_xml`,
  `open_drawio_csv` or `open_drawio_mermaid` runs, whichever server provides
  it, it asks you first. Those tools open app.diagrams.net with the diagram in
  the URL; the question names Draw.io Desktop and the VS Code extension as the
  local way. `list_pages`, `get_page`, `set_page` and `search_shapes` are not
  asked about (#487).

None reads anything but the prompt, a `*.spec.json` it names, the last reply,
the name and size of a diagram about to be read, the session's tool calls, the
shell command about to run, the path a command or edit is about to write and
the name of an MCP tool about to run.
None blocks a prompt.

## npm

Each release is published to npm with provenance, from 2.2.0 on.

```bash
npm install -g arkitect
arkitect doctor
arkitect excalidraw icon "postgres"
arkitect drawio build spec.json --out docs/arch.drawio
```

Or without installing anything:

```bash
npx arkitect drawio icon "snowflake"
npx arkitect excalidraw build spec.json --out docs/arch.excalidraw
```

The package carries the CLI, the six skills, every bundled icon pack and
library, the plugin manifest, the hooks and these docs (about 18 MB packed). It
does not carry the test suite, so `arkitect test` says to clone the repository.
It is a CLI and toolkit distribution: Claude Code installs the plugin through
the marketplace, not through npm.

Use a global install, not `npx`, for the agent adapters below: `install`
writes the absolute path of the package into each adapter, and `npx` runs from
a cache that can be cleared.

## Other agents

From the project you want diagrams in:

```bash
cd ~/my-project
arkitect install --all                 # every adapter
arkitect install cursor                # just one
arkitect install agents --print        # print the block, write nothing
```

Without npm, `node ~/arkitect/bin/arkitect.mjs install --all` does the same
from a clone.

| agent | writes | command |
|---|---|---|
| Codex | `AGENTS.md`, `.agents/skills/arkitect/SKILL.md` | `arkitect install codex` |
| Cursor | `.cursor/rules/arkitect.mdc`, `.cursor/commands/arkitect.md` | `arkitect install cursor cursor-command` |
| OpenCode | `AGENTS.md`, `.opencode/command/arkitect.md` | `arkitect install opencode agents` |
| GitHub Copilot | `.github/copilot-instructions.md` | `arkitect install copilot` |
| Kiro | `AGENTS.md` | `arkitect install kiro` |
| Qwen Code | `AGENTS.md` | `arkitect install qwen` |
| Antigravity | `AGENTS.md` | `arkitect install antigravity` |
| Pi | `AGENTS.md` | `arkitect install pi` |
| Gemini CLI | `GEMINI.md` | `arkitect install gemini` |
| anything else | `AGENTS.md` | `arkitect install agents` |

Each adapter is a short block pointing at [`AGENTS.md`](../AGENTS.md), the full
contract, with the absolute path of your install. A rerun replaces the fenced
`arkitect:begin … arkitect:end` block in place and leaves the rest of the file
alone. A file of its own, such as a Cursor rule or command, is skipped when
it exists; `--force` replaces it and first copies it beside itself as
`<file>.backup-<stamp>`, a name no host loads. An unknown adapter or option
exits 2 before anything is written; `arkitect install --help` lists them.

The Cursor and OpenCode command is `/arkitect`; it used to be `/diagram`, in `diagram.md`.
An install removes that file when an earlier Arkitect wrote it, and leaves,
and names, one that holds anything else, since that is the project's own.

### Codex

`install codex` also writes a skill. Codex picks it when a request matches, or
run it yourself: `$arkitect draw the ingestion pipeline as excalidraw`, or pick
it from `/skills`. It sends Codex to the chosen engine's guide, not through
`AGENTS.md` as well. Its paths are absolute, so it works from any folder. For
every project on the machine, install it in your user scope:

```bash
arkitect install codex-skill --dir ~
```

A rerun leaves an existing skill alone; `--force` replaces it after an
update. Arkitect no longer ships a custom prompt; one copied into
`~/.codex/prompts` by an older version still runs as `/prompts:diagram`.

### Cursor, Copilot

Cursor's rule has `alwaysApply: false`, so it loads only when the conversation
is about diagrams. Recent Cursor and VS Code builds also read `AGENTS.md`, so
adding `agents` to either command is harmless.

### Gemini CLI

Gemini CLI reads `GEMINI.md` from the project root by default. `install gemini`
writes the same short Arkitect pointer block there and preserves the rest of an
existing file outside its fenced markers.

### Checking it took

Ask for something small:

> Draw a three-box flow (API gateway, worker, Postgres) as Excalidraw and save
> it to `docs/smoke.excalidraw`.

A working setup builds, validates and renders the file and lists its
assumptions. Mermaid, or an apology, means the adapter is missing or points at
the wrong path.

## Clone

```bash
git clone https://github.com/mouadja02/arkitect.git
cd arkitect
node bin/arkitect.mjs doctor
node tests/run-tests.mjs               # offline; expected counts in testing.md
```

`npm link` from the clone puts `arkitect` on your `PATH`. A fresh clone skips a
few tests that need reference diagrams of your own; [testing.md](testing.md)
has the numbers to expect.

## MCP

The Draw.io MCP server is for editing existing files over pages; generation
does not need it. [apps.md](apps.md#drawio-mcp) has the per-host config and
the tools Arkitect allows.

## Update and remove

| route | update | remove |
|---|---|---|
| plugin | `claude plugin update arkitect` | `claude plugin uninstall arkitect` |
| skills folder | `git -C ~/.claude/skills/arkitect pull` | delete the folder |
| npm | `npm install -g arkitect@latest` | `npm uninstall -g arkitect` |
| adapters | `arkitect install --all --force` | delete the `arkitect:begin`…`arkitect:end` block |

Your learned style, fetched logos, built icons and installed libraries live in
`~/.arkitect/` (or `$ARKITECT_HOME`), outside every route, so no update or
removal touches them. Delete that folder to forget them. Anything cached under
`skills/*/assets/` before 2.1.0 is still read from there, and goes with the
plugin.
