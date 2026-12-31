# Maintaining Arkitect

This page is the contract for anyone — a person or an automated maintainer —
who changes this repository. It exists so that "improve it" never turns into
"break it".

Read it before opening a pull request. If a change conflicts with anything here,
the change is wrong until this page is deliberately changed first, in its own
pull request, with a reason.

## The verification ritual

Every change, however small, is verified the same way. Run all of it, from a
clean checkout, before opening a pull request.

```bash
node tests/run-tests.mjs
```

The bar is **0 failed**, and no test that used to pass may start skipping. The
result to expect on a clone with no reference diagrams of your own is stated
once, in [testing.md](testing.md), and the runner fails when it no longer matches
what ran; the skips are the tests that need a local corpus. A pull request that
adds a test updates that line. A drop in the passing count is a regression even
if nothing says FAIL.

```bash
node bin/arkitect.mjs doctor
node bin/arkitect.mjs drawio icon "bedrock"
node bin/arkitect.mjs excalidraw icon "postgres"
```

Then prove both engines still produce a real diagram end to end:

```bash
node bin/arkitect.mjs drawio build \
  skills/arkitect-drawio/assets/templates/starter-architecture.spec.json --out /tmp/a.drawio --defaults
node bin/arkitect.mjs drawio validate /tmp/a.drawio

node bin/arkitect.mjs excalidraw build \
  skills/arkitect-excalidraw/assets/templates/aws-data-platform.spec.json --out /tmp/b.excalidraw --defaults
node bin/arkitect.mjs excalidraw validate /tmp/b.excalidraw
node bin/arkitect.mjs excalidraw render /tmp/b.excalidraw --out /tmp/b.svg
```

And, if you touched a manifest or a skill:

```bash
claude plugin validate --strict .
```

## Invariants

These do not bend for convenience.

**0. Functional and lightweight, on whatever model is driving.** The two
constraints that outrank every feature, stated in full in `AGENTS.md` under
"What Arkitect optimises for". A small local model must get a good diagram out
of this, not only a frontier one — so context is the scarce resource, the
thinking that needs no model stays in code, and a check a script can make is
never left to the model or to an LLM judge. Every invariant below is a
consequence of this one, and it is the test any release is measured against.

**1. Zero runtime dependencies.** Node 22+ and nothing else. No `npm install`,
no `package-lock.json`, no vendored `node_modules`. If a change needs a library,
it is written out longhand in `skills/*/scripts/lib/` or it does not happen.
This is what makes the toolkit auditable and installable by `git clone`.

**2. Both engines keep working.** A change to shared thinking must be applied to
both `skills/arkitect-drawio` and `skills/arkitect-excalidraw`, or explicitly
scoped to one and said so. Neither engine may lose a capability listed in its
`SKILL.md` or in a reference it sends the agent to.

**2a. The default path fits a small window.** Each drawing `SKILL.md` holds one
short ordered workflow; editing, icons beyond the first search, logos,
libraries, rendering internals and maintainer work live behind a named condition
in `references/`. `SKILL.md` plus the one pattern section it points to stays at
or under 12,000 bytes (#113), and `tests/toolkit.mjs` measures it:

| skill | `SKILL.md` | largest pattern section | total |
|---|---|---|---|
| `arkitect-drawio` | 9,997 | 735 | 10,732 |
| `arkitect-excalidraw` | 9,939 | 882 | 10,821 |

The worked example an agent copies comes on top. A rule that holds on every
drawing stays in `SKILL.md`; a rule for one situation moves beside it.

`AGENTS.md` is the whole route on every non-Claude host, so it stays at or
under 14,800 bytes, and maintainer work, here or in a learning skill, lives in
this file instead (#356).

**2b. A rule lands in the step that performs it, or in code.** A rule about
what the agent does doesn't govern what it writes: #186's hosted-editor rule
bound only once it was also in the report step, and #180's engine reason was
never written until the report had a heading for it. Where wording can't move
an agent, the check moves into code: `validate` printing its own rule (#248), a
hook sending a report back (#215, #265), a tool handing over the node to paste
(#231, #287). An eval run is what tells a fix from a restatement.

**3. Output stays native and editable.** `.drawio` XML and `.excalidraw` JSON,
with icons and images **embedded**, never linked. No change may make the
deliverable a flattened image, a Mermaid block, or a file that only opens on the
machine that made it.

**4. Icon honesty.** No change may make it easier for a generator to substitute
one product's mark for another. An unresolvable icon becomes a named
placeholder, listed in the build report. This is a feature, not a gap.

**5. Nothing derived from a real diagram enters the repository.** No renders, no
labels, no page names, no file paths, no `.analysis/`, no
`tests/sensitive-tokens.*.sha256`. The redaction test enforces it. If it fails,
the finding is real — never add an exception to make it pass.

**6. Nothing about a diagram reaches the network.** Exactly two network calls
exist: fetching a product logo from a URL the user named, and the public
Excalidraw library catalogue. A change that adds a third needs a very good
reason and its own pull request. The Draw.io MCP tools that open the hosted
editor stay forbidden on user content.

**7. Backups before overwrites.** Both builders, and both renderers over an
existing image (#472), write a timestamped sibling backup before replacing an
existing file. Do not remove that, and do not add a
write path that skips it. Retention (#49) deletes only the builder's own
exact-name backups of the file it just wrote, only after that write succeeded,
and always keeps the newest and the oldest; do not widen what it may delete.

**8. Style rules carry evidence.** A rule in `references/style-guide.md` states
its count and confidence. A rule marked `default` is one the corpus does not
settle, and must keep saying so. Never dress a preference up as an observation.

**9. A convention that moves must move in the generator.** Changing prose in
`style-guide.md` without changing the tokens and kinds that engine's generator
draws with (`STYLE` / `edgeKindsFor` in Excalidraw's `scripts/lib/style-tokens.mjs`;
`T` / `edgeKindsFor` in Draw.io's) means the rule was
noted, not learned — the next diagram still comes out the old way. After any
style change, rebuild both committed worked examples and look at the PNGs.
This governs the **shipped** house style, which changes only in a reviewed pull
request. A person's own style, applied with `/apply-drawio-style` or
`/apply-excalidraw-style`, is not a repository change at all: it lives in their
store outside the plugin and is never committed — see
[Personal style overrides](#personal-style-overrides).

**10. Line endings are load-bearing.** `.drawio`, `.excalidraw`,
`.excalidrawlib`, `.xml`, `.svg`, `.png` and `.json` are marked binary or
`-text` in `.gitattributes` because the suite compares them by digest. Never
reformat, re-indent or "clean up" those files.

## Validator thresholds

A number a check compares against says here how it was chosen.

| constant | value | chosen because |
|---|---|---|
| `TRUNK_MIN`, `validate-drawio.mjs` | 10px | Draw.io runs the last stretch into every port straight: with the builder's `jettySize=auto` that stub is at least 20px (`2 × orthBuffer`, read from `mxEdgeStyle.getJettySize`). Two edges that enter one port from the same side therefore share 20px or more, and 10px catches every one. It sits well above the pixel of slack in the route estimate, so two ends that only touch are not reported (#246). The same floor applies to two edges between one pair of nodes, either way (#272): they share the whole line between the two ports, far past 10px. |
| `SLIDE_WIDTH`, `validate-drawio.mjs` | 1920px | A 1080p slide, and the width a page is fit to wherever it is read: a wiki or README page scrolls down, not across. Only the width is fit, so a tall page is not blamed for a portrait layout (#247). |
| `TEXT_FLOOR`, `validate-drawio.mjs` | 9px | Measured on the templates and seven local reference pages fit to 1920px: it passes every template and a 69-cell page, and fails every page of 90 cells or more, including the 2.0.0 field page at 7.8px (#247). |

## What a good change looks like

- **One concern per pull request.** A dependency bump, an icon library and a
  docs fix are three pull requests, not one.
- **Additive before destructive.** Add the new path, keep the old one working,
  deprecate in a later release.
- **Tested.** Anything fixed gets a test in `tests/drawio.mjs`,
  `tests/excalidraw.mjs` or `tests/toolkit.mjs`. Plain assertions, no framework;
  `test()` is synchronous, so settle a promise before asserting on it.
- **Described.** The pull request says what changed, why, what could break, and
  exactly what was run to verify it. If generated output changed, it shows the
  before and after render.
- **Examples stay fresh.** A change that alters what a generator builds rebuilds
  the committed worked examples in `skills/*/assets/templates/` and re-renders
  their PNGs in the same pull request, and says so. Agents copy those examples,
  so a stale one teaches the old output. The suite fails when a committed
  example no longer matches its spec (#50). Rebuild examples with
  `--defaults`, in either engine, so a personal style override on your machine
  never reaches them (#89, #90). Build Excalidraw's with `--seed 1` as well:
  Draw.io output is deterministic, but an unseeded Excalidraw build draws new
  ids and strokes, so a one-field change would rewrite every element and its
  PNG. Seeded, an unchanged spec rebuilds to the same bytes (#407).
- **Rendered and looked at.** A Draw.io generator change is built, validated,
  rendered and inspected before its pull request. A render of a real or user
  diagram stays local: never commit it, never attach it to a pull request. The
  committed template PNGs and contact sheets under `skills/*/assets/` are the
  one exception, and only those public, template-derived renders may be
  attached to or referenced from a pull request.
- **Reversible.** Say how to undo it in one line.

## Areas, and how much care each needs

| area | care |
|---|---|
| `docs/`, `README.md` | low — fix freely, keep links resolving |
| `bin/`, agent adapters in `bin/lib/install-agent.mjs` | low — covered by `tests/toolkit.mjs` |
| `tests/` | medium — add tests freely; never weaken one to make a change pass |
| `scripts/`, `CHANGELOG.md` | low — maintainer tooling and release notes; `scripts/` does not ship in the npm package |
| `skills/*/references/*.md` | medium — evidence rules apply (invariants 8 and 9) |
| `skills/*/scripts/` | high — the generators. Full ritual, plus a render you looked at |
| `skills/*/scripts/lib/` | high — the scene model, the tracer, the stroke generator. Small, surgical changes only |
| `skills/*/assets/libraries/` | high — third-party bytes under their own licences. See below |
| `.claude-plugin/`, `package.json` | high — version and name must stay in step (see below); `files` is the npm content policy, and the packaging test in `tests/toolkit.mjs` fails if a local cache ships or a bundled asset does not |
| `LICENSE`, `NOTICE`, `.gitattributes`, `.gitignore` | do not change without a stated reason |

## Personal style overrides

What one install learns is kept apart from what the repository ships (#89, #90):

| | shipped house style | one install's own style |
|---|---|---|
| lives in | `skills/*/references/`, the generators, each engine's `scripts/lib/style-tokens.mjs` | `~/.arkitect/<engine>/`, or `$ARKITECT_HOME/<engine>/` |
| changed by | a reviewed pull request (invariants 8 and 9) | `/learn-*-style` records it; `/apply-*-style` applies it |
| reaches | everyone who installs Arkitect | that install only; never committed |

- The store holds the person's record, source list, findings, prose notes and
  `style-overrides.json`. Only the learning, findings and apply tools write
  there, and only the CLI builds and the drawing skills read it.
- An override names tokens and edge kinds, never a raw style string or element
  JSON; each engine's `scripts/lib/style-tokens.mjs` holds its rules. It can
  never change which icon, library item or logo stands for a product
  (invariant 4), arrowheads, Draw.io's AWS shape internals and orthogonal
  routing, or Excalidraw's arrow binding and placeholder. A literal that becomes
  a token gets the old literal as its default, so output without an override is
  unchanged — byte for byte in Draw.io, through the #50 projection in Excalidraw.
- How an override is validated, resolved and loaded, and the findings and apply
  tools, are one implementation for both engines:
  `skills/arkitect-drawio/scripts/lib/style-layer.mjs` and `style-workflow.mjs`.
  An engine supplies only its tokens, kinds and rules, and how its record
  becomes findings. Change shared behaviour there, never in one engine alone.
- `buildDiagram()` never reads the store; only the CLI does, and `--defaults`
  skips it. **Committed examples always build with defaults**: every documented
  command that rebuilds one passes `--defaults`, the freshness checks build
  through the API, and both are tested with a personal override present.
- The suite points `ARKITECT_HOME` into `tests/output/`, so it never reads or
  writes the store of the person running it.

### Rebuilding the shipped house style

Never part of a user's learning run; the learning skills say nothing of it, so
an agent learning from a user's diagrams has no route into the shipped record
(#356). Each engine's record is rebuilt from the maintainer's corpus, listed in
the checkout's gitignored `.analysis/sources.local.json`, with an explicit
`--out`:

```bash
node skills/arkitect-<engine>/scripts/build-knowledge.mjs --sources <every example path> --merge \
  --out skills/arkitect-<engine>/references/source-analysis.json
```

Then:

1. **Change the generator, not just the prose** (invariant 9). A convention
   that moved and is not reflected in `STYLE` / `edgeKindsFor` in the engine's
   `scripts/lib/style-tokens.mjs` has been noted and not learned; the next
   diagram still comes out in the old style. Where the Excalidraw corpus needs a
   field the core does not emit, add it, and verify the field set against an
   element the app itself wrote, which the corpus is full of. That is the only
   in-repo check available for a format detail.
2. Update `references/style-guide.md` with the new counts (remove the "these
   are defaults" banner once there is a real corpus, and replace each `default`
   basis with its evidence), `references/pattern-catalog.md` for a new layout,
   and the engine's `SKILL.md` only for findings that change what the agent
   must do.
3. Rebuild every committed worked example with `--defaults` and re-render it,
   so the shipped examples are in the learned style:
   ```bash
   # The loop leaves the README's pictures without their source; the second block below renders them again with --embed.
   for n in starter-architecture aws-data-platform readme-example; do
     node skills/arkitect-excalidraw/scripts/build-diagram.mjs skills/arkitect-excalidraw/assets/templates/$n.spec.json --out skills/arkitect-excalidraw/assets/templates/$n.excalidraw --defaults --seed 1
     node bin/arkitect.mjs excalidraw render skills/arkitect-excalidraw/assets/templates/$n.excalidraw --out-dir skills/arkitect-excalidraw/assets/templates
   done
   ```
   Draw.io's examples rebuild the same way from
   `skills/arkitect-drawio/assets/templates/`. The three pictures the README shows,
   Excalidraw's `aws-data-platform.png` and `readme-example.png` and Draw.io's
   `starter-architecture.png`, are rendered with `--embed` in the second block below, so each holds its source and opens as the diagram
   when dropped into the app or Draw.io (#482); a test fails when any of them holds
   another diagram than its template. The README also prints
   `readme-example.spec.json` whole, so copy a change to it there (#500). Draw.io names an embedded picture
   `<name>.drawio.png`, so render it into a scratch folder and move it over the
   committed name:
   ```bash
   node bin/arkitect.mjs excalidraw render skills/arkitect-excalidraw/assets/templates/aws-data-platform.excalidraw --embed --out skills/arkitect-excalidraw/assets/templates/aws-data-platform.png
   node bin/arkitect.mjs excalidraw render skills/arkitect-excalidraw/assets/templates/readme-example.excalidraw --embed --out skills/arkitect-excalidraw/assets/templates/readme-example.png
   node bin/arkitect.mjs drawio render skills/arkitect-drawio/assets/templates/starter-architecture.drawio --embed --format png --out-dir "$TMPDIR"
   mv "$TMPDIR/starter-architecture.drawio.png" skills/arkitect-drawio/assets/templates/starter-architecture.png
   ```
   Delete the `*.backup-*` siblings
   the builds and renders leave. Look at every PNG: a style change that makes the small
   example look fine can still break the large one, where regions are narrow and
   edges are crowded.
4. Run `node tests/run-tests.mjs`; the redaction check regenerates from the
   corpus.

## Adding an icon library

### Draw.io packs

`skills/arkitect-drawio/assets/libraries/sources.json` pins every upstream to an
exact version or sha256. A source whose bytes no longer match its pin fails the
build; re-pin deliberately, after looking at what changed. Archives cache in a
gitignored `.cache/`, so a rebuild is offline after the first fetch.

```bash
S=skills/arkitect-drawio/scripts
node $S/build-packs.mjs --all               # every pack and references/icon-catalog.json
node $S/build-packs.mjs --pack azure        # one pack
node $S/build-packs.mjs --refresh azure-v24 # re-download, report hash drift
node $S/build-packs.mjs --verify            # the committed packs against their pins
node $S/write-pack-docs.mjs                 # pack-index.md and ATTRIBUTION.md
node $S/contact-sheet.mjs --all --png       # the review sheets
```

1. Confirm the licence covers redistribution, and pin the source. A mark ships
   when a licence covers the artwork or a trademark policy allows identifying
   use; a repository holding the file is not enough, and a published logo
   policy overrides the repository's licence (#11, #20). Anything else becomes
   an on-demand entry with the finding recorded.
2. `build-packs.mjs --all`, then **always** `write-pack-docs.mjs`: both
   generated files say "do not edit by hand", and skipping the second step is
   how the quoted counts drifted before.
3. Search for a product in the new pack to prove it resolves.

`build-packs` refuses to write a malformed SVG payload, or a mark whose every
fill and stroke is white (the dark-background half of a light/dark pair, which
draws an empty tile) (#33, #85). `--verify` checks every committed library's
sha256, entry counts, every payload's XML, unique ids, and that nothing
on-demand carries bytes. Vendor artwork ships byte for byte, never optimised:
Microsoft and Google forbid altering it, and the recorded hashes depend on it.
`.gitattributes` marks `.drawio` and `.xml` binary so a Windows checkout can't
rewrite them.

**Reviews.** Every pack is rendered as a labelled contact sheet in
`assets/libraries/contact-sheets/`, and has a review record in
`assets/libraries/reviews/<pack>.json`: one row per shipped id with the sha256
it was looked at, a verdict, the reviewer and the date. A row counts only while
the artwork keeps that hash, so a rebuild reopens exactly what changed. The
suite fails on any shipped mark unchecked, stale or recorded as a mismatch
(#18, #72, #73, #81).

```bash
node $S/contact-sheet.mjs --pack azure --review --page 3
```

Before promoting a Simple Icons slug, check its `source` in
`data/simple-icons.json`: `vespa` is Piaggio's scooter and `nebula` a streaming
service, which is how two databases once shipped the wrong marks (#81).
Captions a vendor's file names misspell or strip of punctuation are corrected
in the pack's `titles` map; ids stay, and the upstream spelling stays a search
alias (#18, #73). A product that was discontinued or renamed gets a `status`
in `sources.json`; `build-packs` refuses a malformed one (#83).

### Excalidraw libraries

1. Confirm the licence permits redistribution, and who the author is.
2. Drop the `.excalidrawlib` into
   `skills/arkitect-excalidraw/assets/libraries/bundled/`.
3. `node bin/arkitect.mjs excalidraw libraries --build` — rebuilds `index.json`
   and `ATTRIBUTION.md`. A test fails if the index and the files disagree.
4. If the library has unnamed items, generate its contact sheet and commit the
   PNG; unnamed items are otherwise unfindable.
5. Search for a product in the new library to prove it resolves.

### Either engine

Never edit a bundled library's or a generated doc's bytes by hand; rerun the
generator. When an icon count moves, the suite names every doc that quotes it
and the number to write (#78). The exact-total figures in
`.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`,
`package.json`'s description and `bin/lib/install-agent.mjs`'s adapter body
are deliberately a rounded `6,000+` instead — `tests/toolkit.mjs` checks that
phrase stays identical across all four, so update every one of them together
or none.

## Watching the upstreams

The Draw.io packs build from pins in `skills/arkitect-drawio/assets/libraries/sources.json`.
A pin stays honest only while someone checks it, so
`.github/workflows/upstream-watch.yml` does the checking:

| check | when | opens | why it matters |
|---|---|---|---|
| `build-packs.mjs --check-upstream` | weekly | `A mark we ship has been removed from Simple Icons` (`licensing`) | Simple Icons removes a brand when its owner asks; shipping it anyway redistributes a mark we were asked not to |
| `build-packs.mjs --check-drift` | quarterly | `Pinned icon sources have moved on upstream` (`upstream`) | vendors rev their sets without notice, and the packs fall behind; a project logo committed as a local file can be redrawn, relicensed or left in an archived repository; a product `status` confirmed a year ago may have moved again |

For a `local-files` source (a project logo committed from its own
repository), the drift check compares the artwork and the licence file on the
default branch with the pinned commit, and flags a repository that is
archived, dormant for a year or renamed. It needs `GITHUB_TOKEN` locally for
the rate limit. A finding is a prompt to look: record it in the source's
`upstreamRepo` (`archived`, `dormant`, `checked`, a `note`) and the next run
stays quiet until the state changes.

A rename upstream is reported but opens nothing. A slug that moved is not a
licensing problem. If an issue is already open, the workflow comments on it
instead of opening a second one. A network failure turns the run red and opens nothing.

Both checks run locally too, and exit `0` clean, `1` with findings, `2` on error:

```bash
node skills/arkitect-drawio/scripts/build-packs.mjs --check-upstream
node skills/arkitect-drawio/scripts/build-packs.mjs --check-drift
```

The workflow only ever opens or comments on an issue. A removal is fixed by moving the mark
to its pack's `onDemand` list, the way the seven 15.x removals were. A drift is
fixed by re-pinning, rebuilding and looking at the contact sheets. Both are pull
requests a person reviews.

## Adding an agent adapter

1. Confirm which file that tool actually reads — do not guess a path.
2. Add an entry to `ADAPTERS` in `bin/lib/install-agent.mjs`, reusing the shared
   `body` renderer unless the host needs its own frontmatter.
3. Add the tool to the table in `docs/install.md` and the one in `README.md`,
   with its MCP configuration if it supports MCP.
4. `node tests/run-tests.mjs toolkit` covers rendering, aliases, idempotency and
   the refusal to clobber.

## Changelog entries

A change records its release note in the same pull request: one bullet under
`[Unreleased]` in `CHANGELOG.md`, in `### Added`, `### Changed`, `### Removed`
or `### Fixed`, naming what changed and the issue it came from. There are no
fragment files; #32 tried them and the machinery cost more than the conflicts
it saved.

The bump is picked from these entries, so an entry that changes what an
existing spec draws, or removes or renames a command, flag or spec field, says
so in plain words.

The suite still fails on a conflict marker left in any tracked text file
(`tests/toolkit.mjs`).

## Issue and project status

After a merge, update the issue with the implementing PR and verify its acceptance
criteria before checking them off. If only part of the work landed, link the
remaining issue explicitly. Preserve the original report as history; put current
status above it. A decision to defer or replace a proposal is different from an
implementation. GitHub issue and PR state, the releases and `CHANGELOG.md` are
the live record; [project status](status.md) holds only how work gets done and
the decisions that can look unfinished, so it names no release or open issue.

## Version bumps

`package.json` `version` and `.claude-plugin/plugin.json` `version` move
together, always. [SemVer](https://semver.org): a new capability is a minor, a
fix is a patch, and anything that changes the shape of generated output or
removes a command is a major.

Issues carry no bump. Fixes merge as they are ready and gather under
`[Unreleased]`; when that section holds a release worth shipping, read it,
pick the bump by the rule above, and prepare it. The maintainer's pick stands.

A release is two workflows and one merge (#88):

1. **Actions → release prepare → Run workflow**, choosing the bump. It runs the
   suite, then `scripts/release.mjs prepare`: both manifests move to the new
   version, `[Unreleased]` becomes `## [X.Y.Z] — <today, UTC>`, and a fresh empty
   `[Unreleased]` opens above it. The change goes to a `release/vX.Y.Z` branch and a
   pull request that runs CI like any other. A failing suite stops the run before
   anything is written.
2. **Review and merge that pull request.** Merging is the approval.
   `release publish` then checks that the branch name and both manifests agree, tags
   the merge commit `vX.Y.Z`, and publishes a GitHub Release whose body is that
   version's `CHANGELOG.md` section, verbatim. Last, it publishes the same version
   to npm with provenance, if `NPM_TOKEN` is set, and skips it with a warning if
   not (#126). Closing it unmerged does nothing.

**Either workflow can be re-run** (#120). Each looks at what is already on the
remote before it changes anything, and `scripts/release.mjs resume-prepare` /
`resume-publish` decide what a rerun should do:

| what is already there | what a rerun does |
|---|---|
| nothing | the whole thing, as a first run |
| the branch is pushed, the pull request is missing | opens it from the branch **as it stands**, edits and all, as a draft |
| the branch is pushed, the pull request is open | nothing, and says so |
| the tag is pushed, the release is missing | publishes the release against the existing tag |
| the tag and the release are both there | nothing, and says so |
| the version is already on npm | no npm publish, and says so |

Three states it refuses instead: a branch whose manifests name another version,
a tag pointing anywhere but the merge commit, and a pull request someone closed
unmerged. Each means two releases are in flight, and each is settled by a
person — nothing is force-pushed, no tag is moved, no branch is deleted.

If `[Unreleased]` is empty when the release is prepared, one OpenAI-compatible chat
completion drafts it from the commit log since the last tag (or, before the first
tag, since the newest dated section). The draft must use the four headings and
bullets or it is refused. The pull request then opens as a **draft**, flagged as
model-written: correct `CHANGELOG.md` on the branch, then mark it ready. A missing
key or a failed call fails the run; nothing ships with an invented or empty section.

CI's `npm-latest` job dry-runs `npm publish` on every pull request, as a
`-ci.0` prerelease of the current version: npm 12 refuses even a dry run over
a version already published. Setup, once, in the repository settings:

| name | kind | what |
|---|---|---|
| `RELEASE_TOKEN` | secret | fine-grained token for this repository with Contents and Pull requests write; a pull request opened with the default Actions token runs no CI, and this repository does not let Actions open one |
| `RELEASE_LLM_BASE_URL` | variable | e.g. `https://api.deepseek.com/v1` or `https://openrouter.ai/api/v1` |
| `RELEASE_LLM_MODEL` | variable | the model name that endpoint expects |
| `RELEASE_LLM_API_KEY` | secret | only needed when `[Unreleased]` can be empty |
| `NPM_TOKEN` | secret | npm token with publish rights on `arkitect`, able to publish without a 2FA prompt; without it a release skips npm |

The same steps run locally: `node scripts/release.mjs empty | draft | next <bump> | prepare <bump> | notes <X.Y.Z> | check <X.Y.Z>`, and `resume-prepare` / `resume-publish` answer what a rerun would do from state you pass on the command line.

**The release workflows' actions are pinned by commit SHA** (#449). Both run with
the npm and repository tokens, and a tag can be moved to other code where a
commit cannot. Nothing bumps these pins: there is no Dependabot here, so a new
`actions/checkout` or `actions/setup-node` is taken by hand. Resolve the new tag
with `git ls-remote https://github.com/actions/<action> refs/tags/<tag> 'refs/tags/<tag>^{}'`
(an annotated tag prints a second line ending `^{}`, and that one is the
commit), put the SHA in `uses:` and the tag in the comment after it
(`uses: actions/checkout@<sha> # v7.0.1`), and run the suite: `tests/toolkit.mjs`
fails a `uses:` in either workflow that is not a first-party `actions/` SHA with
a version comment.
`ci.yml`, `drawio-desktop.yml` and `upstream-watch.yml` still use major tags.

## What is never automated

An automated maintainer may open pull requests and issues, and nothing else. It
must not:

- merge, approve or close a pull request, or push to `main`
- force-push, rewrite history, or delete a branch it did not create
- change the licence, the repository visibility, its settings or its topics
- publish a release or a package (the release workflows publish only when a
  person merges a `release/v*` pull request)
- add a runtime dependency, or commit a binary over 2 MB, without being asked
- weaken or delete a test to make a change pass
- commit anything derived from a real diagram

When it is unsure, it opens an issue describing the options instead of a pull
request choosing one.
