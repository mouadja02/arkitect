# Changelog

All notable changes to Arkitect are recorded here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[SemVer](https://semver.org/spec/v2.0.0.html).

A change adds its own one-line bullet under `### Added` / `### Changed` /
`### Removed` / `### Fixed` in `[Unreleased]` below, in the same pull request
that makes it — naming the issue or PR it came from where one exists. No
separate file, no naming scheme, no required format beyond that.

## [Unreleased]

### Added

- The README shows a spec beside the picture it builds (#500): 14 lines, five nodes, one boundary and three edges, with no coordinates, and the Excalidraw drawing the builder makes of them. It ships as `readme-example` in the Excalidraw templates, rendered with `--embed`, so the picture opens as the editable scene. Tests hold the printed spec to the committed file, and the picture to a `--defaults` build of it. No skill points at it, and nothing a build draws changes.
- `arkitect <engine> spec <file> --with-edits`, in both engines, prints the carried spec with what someone moved or relabelled in an editor folded in, so the next rebuild keeps it (#494, Refs #403). A moved node or boundary gets the fractional `col` and `row` of where it sits, and a retyped node, boundary, edge or title its new text; every other change (a colour, a size, a route, a shape added, copied or deleted) is named on stderr as not carried. An icon found by its label keeps its mark when it is relabelled. Plain `spec` prints what it did, and its warning about an edited file now names the flag. A rebuild no longer lists a moved or relabelled shape in `notes`, or keeps a `-kept` backup for it, when the new build draws it as the file has it; anything it does replace is named and kept as before. `AGENTS.md` and both `references/editing.md` use the flag, so how agents edit a file someone touched is for the eval to say.
- `spec --with-edits`, in both engines, also keeps the size someone gave a node (Refs #494, #403), where it named it as not carried and the next rebuild drew the builder's size again. A box, note, text or fetched logo in Draw.io, and a rectangle, ellipse, diamond or note in Excalidraw, gets the `width` and `height` it has in the file; a Draw.io icon scaled in proportion gets the `width` that draws it that size. Dragging one edge moves a shape's centre, which its `col` and `row` place, so those follow too. Still named as `resized` and not carried: a boundary, a Draw.io icon stretched out of its proportions, and an Excalidraw icon, cylinder, actor or node with a sublabel, whose text the app scales with it. Nothing a build draws changes.
- `arkitect install kiro` writes Arkitect's pointer into the project-root `AGENTS.md`, which Kiro's IDE and CLI load by themselves, and the README, install and MCP tables name Kiro. It is an alias of the shared adapter: a steering file under `.kiro/` would load the same block twice. The MCP entry lists the three hosted-editor tools under Kiro's `disabledTools`, so the agent is never offered them.

### Changed

- The interview ladder leaves the default reading path of both drawing skills (#446, Refs #422). The ten questions, the one-question-at-a-time paragraph and the stop rule move, word for word, to `references/interview.md` in each engine. `SKILL.md` keeps the decision whether to ask, and step 1 now says to read that file before asking or when carrying on an interview, above the unchanged one-question sentence. `AGENTS.md` §2.1 points at the file. Draw.io's `SKILL.md` plus its largest pattern falls from 11,905 to 10,732 bytes and Excalidraw's from 11,998 to 10,821, of 12,000; a run that interviews reads one more file, about 1.4 KB. No command or output changes. Whether the interview behaves differently is for the eval to say.
- A spec that gives no coordinates now draws differently, in both engines (#495). A page of two or more nodes where no node or boundary carries `col`, `row`, `cols` or `rows` was drawn as one pile at column 0, row 0. The builder now places it: columns follow the edges, a boundary is placed as one block that keeps its cells to itself, so two connected ones sit side by side, and nodes no edge touches go below, wrapped. The report adds `layout: "auto"` and `grid`, each placed id as `"col,row"`, and the file carries the spec as written. A spec with any grid field builds as before. A spec that stacked nodes on purpose by giving none, a small box laid on a big one, now needs `"col": 0, "row": 0` on them. `excalidraw icon --resolve` no longer puts `col: 0, row: 0` in its `specNode`, and on a placed page the `looksLikeBoundary` entry to paste carries no grid field: either would leave the rest of the page at 0. Long edges on a large estate are not routed round what lies between, and `validate` names them. The coordinate sentence in both drawing skills and `AGENTS.md` changes (Draw.io 11,905 and Excalidraw 11,998 of 12,000 bytes).
- Existing Excalidraw specs now draw library icons solid (#527). The fills a bundled library drew hatched, cross-hatched or zigzag, the AWS squares above all, build `solid` in the same colours; its solid details, strokes and shapes are untouched, and Draw.io is unaffected. `fillStyle` on an icon node, which did nothing, now restyles those fills (`hachure`, `cross-hatch`, `zigzag`), `tokens.fillStyle` does it for every node, and a node that asks where nothing can take it (an embedded mark, a placeholder, a mark drawn solid) is listed in `notes`. Eight marks paint their tile over their own line art (`aws-architecture-icons:136` would have drawn blank); solid, that tile is drawn beneath the lines. `data-platform:8` (what `schema registry` draws) and `redis-grafana:0` and `:4` hide part of their drawing when flat, so they keep their library fills unless the node says `solid`. A scene built earlier changes when its spec is rebuilt, and the rebuild's `notes` name the icons it flattened and the `fillStyle` that keeps them.
- Existing Excalidraw specs now draw the `branch` connector dashed (#448). Solid blue `branch` and solid red `error` were 3 L* apart, one line in a greyscale print and in the legend. The Excalidraw style guide gains a table of every connector kind with its corpus count or a *default* marker, and a test keeps kinds that share a stroke style and width 10 L* apart. An applied style that sets `edgeKinds.branch.strokeStyle` to `solid` keeps it solid. Both committed Excalidraw examples and the README's picture are rebuilt.
- The two release workflows take `actions/setup-node` v7.2.0 (`8fccf151…`, was v7.1.0), the release that stops sending the mirror token to GitHub endpoints and no longer trips the Node manifest's API rate limit. Both stay pinned by commit SHA with the tag in the comment (#449).
- The Haiku eval board holds a run of the whole suite on Claude Code 2.1.337 and `main` after plugin 2.5.2 (Refs #516), the first since the eval sandbox made every case read-only: tier 1 1.00, tier 2 0.99 (from 0.97), tier 3 0.99 (from 0.92), 94 runs for $1.49. One run of a tier-1 case misread a dashed arrow. The Sonnet and Opus boards are still the ones from plugin 2.4.1. `evals/README.md` says what moved.

### Fixed

- `scripts/eval.sh` no longer puts its runs where Claude Code's Linux eval sandbox makes them read-only (#516). `claude plugin eval` makes each run's folder in `TMPDIR`, and on current versions denies writes to all of `/tmp`, `/var/tmp`, `/dev/shm` and `/run/shm`, the run's own folder included, so no case could write a file and the preflight stopped every run. A `TMPDIR` that is unset or inside those four now moves to `~/.cache/arkitect`; any other is used as it is, and macOS keeps its folder. The names below it are short, because the sandbox's sockets go there and `socat` refuses a path over 108 characters; the script warns when yours would be longer. If a case still cannot write, the message names the Claude Code version and prints the commands that run 2.1.302, and a preflight that fails for any other reason quotes the error its command got. Nothing a build draws changes.
- The Excalidraw builder takes every arrowhead the current app writes (#490, Refs #403, #412). Six were missing, the crow's feet of a data model (`cardinality_one`, `cardinality_many`, `cardinality_one_or_many`, `cardinality_exactly_one`, `cardinality_zero_or_one`, `cardinality_zero_or_many`): a spec naming one was told it was unknown and got a plain arrow. `render` draws them, and fills an outline head with the canvas colour as the app does, where the line showed through; `validate` now warns on an arrowhead the app does not know. An existing spec with `dot` builds `circle`, the same mark under the name the app saves it as: a scene with a `dot` that was only opened and saved was reported as restyled, and its backup was kept for good.
- The Claude Code plugin's read hook covers the shell (#533). `hooks/diagram-read.mjs` ran before `Read` only, so `head -c 1500 checkout.drawio` and `grep -o '<mxCell[^>]*>' platform.drawio` opened a diagram the session had never analyzed. It now also runs before `Bash` and `PowerShell`, and refuses a command that prints a `.drawio`, `.dio` or `.excalidraw` with a text tool until the file is analyzed, and a print of a whole file over 64 KB at any time, naming the analyze command. It follows pipes, `cd`, variables, `for` loops and globs. Building, validating, copying, counting (`wc`, `grep -c`) and redirecting to a file pass as before, and so does a route it does not follow (`grep -r` on a folder, `find -exec`, a script). Other hosts keep the written rule only.
- The report check now counts a build run from a script the session wrote with a heredoc or a PowerShell here-string (#410), where `cat > rebuild.sh <<'EOF' … EOF` and then `bash rebuild.sh` left that session's reports unchecked. `cat >`, `cat >>`, `tee`, `Set-Content`, `Add-Content` and `Out-File` are read as the write; `bash F`, `sh F`, `zsh F`, `pwsh -File F`, `source F`, `. F` or the file run by its path, as the run. The body comes from the transcript, so no file is read. A script never run, or run with `node`, still counts for nothing (#400). Not followed: a script written any other way, such as by the Write tool, and a run that spells the path differently from the write, as after a `cd`. Claude Code only, like the hook; no command or output changes.
- An Excalidraw edge between two stacked nodes builds when one of them draws a library icon (#532). The two centres differed by a rounding error, which the router read as a direction: both exit distances were Infinity, the arrow came out non-finite and the whole spec was refused with an error naming a generated id. Centres within a micro-pixel are now one centre, so the build succeeds and `validate` names the stack, as it does for two boxes (#351). A spec that built before draws the same.
- A labelled Draw.io edge whose two ends meet on one point builds (#542). Two icons one above the other at `rowPitch` 112, or two boxes that touch and are joined at the side they share, gave a route of no length, so the label's place along it was 0 / 0 and the whole spec was refused with `e1-lbl: x did not come out as a number`. The label now sits at the middle, as it does when the ends are a pixel apart, and `validate` warns about it in the same words. Every spec that built before draws the same.
- The warning on an edge label with no room names the gap that gives it some, in both engines (Refs #542, #473, #475). Between nodes one above the other it said to use a fractional `col` or a larger `layout.colPitch`, which part nothing there; it now says `row` and `layout.rowPitch`. Excalidraw's warning for a label across a boundary's border also said to break the label onto two lines, which in a column makes it worse, and now says to put it on fewer. Side by side, both read as before, and the verdict, the count and every drawing are unchanged.

## [2.5.2] — 2026-12-05

### Added

- `arkitect install qwen` writes Arkitect's pointer into the project-root `AGENTS.md` that Qwen Code reads, and the agent and MCP setup tables name Qwen Code's verified routes. It reuses the shared adapter instead of inventing a duplicate `QWEN.md`.
- The Claude Code plugin asks before a Draw.io MCP tool opens the hosted editor (#487). A new `PreToolUse` hook, `hooks/hosted-editor.mjs`, matches `open_drawio_xml`, `open_drawio_csv` and `open_drawio_mermaid` from any server, plugin-bundled ones included, and asks you with a sentence naming Draw.io Desktop and the VS Code extension as the local route. It asks and does not refuse, since a script cannot tell your diagram from other content. `list_pages`, `get_page`, `set_page` and `search_shapes` are untouched, and no build, command or output changes. The plugin now carries six hooks. Other hosts keep the written rule only.

### Changed

- The one-question rule sits in the step that asks (#422, Refs #523). Step 1 of both drawing skills now says what asking is: one question and your recommended answer, then stop, with no "also tell me" and no preview of the next questions. The first replies the judge failed on Haiku and Sonnet asked one question and then added either, or offered a second route ("point me to a source"). It costs 39 bytes in each skill (Draw.io 11,863 and Excalidraw 11,956 of 12,000), net of a rationale sentence cut from the interview section; the ladder itself is unchanged.
- A build names a README picture it leaves behind, in both engines (#480). After writing, it looks beside the output for the names `render --embed` gives (`<name>.drawio.svg|png`, `<name>.p<N>.drawio.svg|png`, `<name>.excalidraw.svg|png`), and a picture that holds some other diagram than the one just written is one `notes` line, so it reaches `todo`, with the command that renders it again; Excalidraw compares what each element looks like and the carried spec, so an unseeded rebuild of the same spec is not a change. A Draw.io file whose page count changed is told which pictures belong to the old count, which the render command does not rewrite. A build with no such picture, or one whose picture is current, reports as before; a picture in another folder, or one that holds no diagram, is not checked.
- The README's two pictures, the Excalidraw data platform and the Draw.io starter, are rendered with `--embed` (#482), so each holds its source: dropped into the Excalidraw app, or opened in Draw.io, it is the editable diagram, and `spec` prints its template's spec. The pixels are unchanged; `aws-data-platform.png` grows from 462 KB to 613 KB and `starter-architecture.png` from 147 KB to 162 KB, and the npm package by the same. A test fails when either holds another diagram than its template, and `docs/maintenance.md` renders them with `--embed`.
- Two outputs an agent reads before every first diagram now print only what the spec uses (#481, #498). `build --print-style`, in both engines, prints `source`, `reason`, `file`, `errors`, `overridden` and `edgeKinds` as `{ "<kind>": "<meaning>" }`: 348 bytes in Draw.io and 347 in Excalidraw with the house style, down from 1,463 and 1,696. `overridden` is now an object that gives each overridden target its current value (`"tokens.rounded": 1`, `"edgeKinds.query": { … }`), where it was a list of names, and the `store` path, `tokens` and each kind's stroke, dash and width are gone from it. `--print-style --verbose` prints the whole object as it was (`store`, every token and kind, `overridden` as a list); the two apply skills pass it, and Draw.io's build now accepts `--verbose` for that and nothing else. A script that read `edgeKinds.<kind>.meaning` or `tokens` from plain `--print-style` reads them from `--verbose`. `excalidraw icon "<product>" --compact` no longer lists `others` when it has settled what a node draws: the nine settled answers measured in #498 fall from 2,869 to 1,101 bytes. An unsettled search keeps its `choices`, and the full search still lists every match. Neither changes what a build draws.

### Fixed

- A later turn of a diagram task, a resume and a compaction name the skill on Claude Code (#423, Refs #523). `build-route` reads the session's transcript: when an earlier prompt would have routed (a request for a diagram), a skill was loaded or an Arkitect build ran, and the skill has not been loaded since the last compaction, a prompt that routes nothing on its own gets one line naming it, once per stretch. A new `SessionStart` entry for `resume|compact` says the same before the first prompt, conditionally when the transcript cannot be read: `claude --resume ./history.jsonl` writes the history to the transcript only when the run ends (2.1.302 and 2.1.337, measured), which is how the eval resumes a case. Claude Code only; a host that reads `AGENTS.md` keeps its adapter's routing.
- A question about a large Draw.io diagram is answered from `analyze --cells --labels`, not from `grep` (#523). `--cells` lists ids and edge ends but no labels, so asked which services feed an event bus, two runs grepped the file for them, and the grep printed the artwork a cell's `style` holds. `--labels` adds each cell's plain label (cut at 120 characters, never a style); a bare `--cells` prints what it did. The read hook's refusal names it and says `cat` and `grep` print the artwork too, and `references/editing.md` says the same. Draw.io only: a scene keeps its image data apart from its text.
- Two eval graders no longer fail replies that were right (#518, #519). `drawio-edit-existing-diagram`'s `says-it-matched-the-file` now also reads "a plain box to match" and "the file's own style", which an accurate reply worded that way failed; `no-icon-in-a-file-of-plain-boxes` is unchanged, and still fails the run that embedded the mark. `excalidraw-engine-choice-is-explained`'s `states-its-assumptions` was a judge that failed two of six replies with an Assumptions section; it is now a regex for the heading with a list under it, so a reply that states none still fails. Replayed against the saved Haiku traces of 2026-12-05, each flips only the verdicts it should. No plugin change.
- Excalidraw edge labels come off boundary borders, and `validate` warns where one stays, as Draw.io's does (#475). The builder searched along an edge's run only when its label hit a node, a text or a line, so a label whose one collision was a border stayed on it: 15 of them across the two committed examples, the README's picture included. Such a label now slides along its run, judged on the whole pixels it is written at, preferring a few pixels of air. This changes what existing specs draw: a label on a border, or within about 3px of one, moves when its run has a clear spot. A label with none stays and is a new `validate` warning, listed in `todo`: break it onto two lines with `\n`, shorten it, or raise `layout.colPitch`. Both committed examples are rebuilt and re-rendered, with `colPitch` 300 → 320 and 360 → 420 and five long labels of the AWS example on two lines.
- An Excalidraw PNG render waits for the screenshot when the browser process it started exits before writing it (#492). A browser that hands the work to another process and exits 0 failed with "the browser exited without writing a screenshot" while the PNG arrived a moment later; the supervisor now gives it five seconds. A render whose PNG is already complete returns as before, and one where nothing is written fails with the same message, five seconds later than it did. Draw.io renders through Draw.io Desktop and are unchanged.
- The final reply carries the whole report, not only the saved file (#517). On the 2.5.2 candidate two of six `drawio-portable-report-check` runs built, validated, drafted and passed `arkitect report`, then ended with a prose summary pointing at the file, and failed the check on the reply. "Write the whole report again" was taken for "rewrite the file". AGENTS.md step 8 and both skills' report step now say the reply holds the whole report; the Stop hook's message says "put the whole report in your reply, under every heading, not only in a saved file"; and `arkitect report` says the same, on a pass and on a failure, and so does the pointer `arkitect install` writes for the hosts that read one. A reply that only links a saved report is still not accepted in its place, and the hook still blocks once. The two skills' report step grew by 75 bytes each and AGENTS.md by 71.
- The documented ways to open a scene in the local Excalidraw app run from any folder, and opening a scene no longer needs PowerShell (#435). The compose commands in `docs/apps.md`, `docs/getting-started.md` and the compose file's header were paths relative to a checkout; they now start from `$(arkitect where)`. `references/rendering.md` gives the Excalidraw skill a `docker compose` command from its own folder and the open-and-drag step for macOS, Linux and PowerShell, and keeps the PowerShell helper as the Windows shortcut. The README links to the app's section instead of naming `npm run excalidraw:up`, which only a checkout has and still works there.
- An edit to a file of plain boxes keeps the new product a plain box, and says so where the two rules met (#518). `drawio-edit-existing-diagram` embedded the Redis mark in a file whose other boxes were plain in one of five Haiku runs: AGENTS.md §4 and §7 say "real icons for named products", §5 says to match the file, and `validate` prints an info line about the bundled mark. AGENTS.md §5 now says a file of plain boxes stays plain, even for a named product, whatever §4 says, with the icon offered in the report as a note; §7 scopes "real icons" to a new diagram; and each engine's `references/editing.md` says the same. The grader that failed the accurate reply is a separate change. Instruction only: no build or validate output changes.
- The packaging test fails when `npm pack` includes a file git does not track and names it (#496), where an untracked note under a shipped directory such as `docs/` could enter a hand-built package while the suite passed. Outside a git checkout the added comparison is skipped; the existing package-content checks still run.

## [2.5.1] — 2026-11-18

### Changed

- Both renderers back up an image they replace through the builders' backups, and say when git would commit it (#472, #497). `excalidraw render` copied nothing aside, so an edit saved into a `--embed` image was gone after the next render; it now writes `<name>.backup-<stamp>.<ext>` first and keeps the oldest and the newest five (`--keep-backups N`, `0` keeps all), and its JSON report gains `backup` and `pruned` when it replaced an image. `drawio render` kept a backup of its own that nothing deleted, so a render-look-fix loop left one more beside the README image every turn; its backup is now named `<name>.backup-<stamp>.<ext>` where it was `<name>.<ext>.backup-<stamp>`, retention applies, each page in the result carries `pruned`, and backups already on disk are left alone. A build or render that writes a backup in a git repository whose `.gitignore` does not cover it says so in one line (`the backup beside <file> is not ignored: add *.backup-* to .gitignore`): in a build's `notes`, which reaches `todo`, in Excalidraw's render JSON `notes`, and as a logged line from `drawio render`; the standing `.gitignore` suggestion is gone from step 5 of both drawing skills and from `AGENTS.md`, 67 bytes from the Draw.io skill, 53 from the Excalidraw skill and 140 from `AGENTS.md`. This repository's `.gitignore` now covers `*.backup-*.svg` and `*.backup-*.png`.
- The getting-started guide now follows a first diagram through changing its carried spec and embedding an editable SVG in a README, with commands for both routes (#499).
- A build's `todo` lists each defect once (#477). A `validate` warning for a box named like a boundary or for a product, or for an edge through a node, is left out when the build's own key lists the same thing, since that line names the spec node and carries the entry to paste. `validate` itself, its verdict (`PASS, 4 warnings`) and `--json` are unchanged. In Excalidraw's printed report, `crossings` keeps its first ten and then says `and N more`, as `validate` stops at ten, so a 240-node chain's report falls from 45 KB to 3 KB; and each `placeholders.forComponents` entry is now `{ node, query }`, as Draw.io's `icons.missing` has it, where it was the search text alone. A consumer that read those entries as strings reads the `query` field instead. What either engine draws does not change.
- The two release workflows pin `actions/checkout` and `actions/setup-node` to immutable commit SHAs, with their v7 versions kept in comments, so moving tags cannot change code that runs with release credentials (#449).

### Fixed

- Draw.io's `validate` no longer warns that the label of a self-loop lies over its own node and covers its own arrowhead (#491). The builder leaves a loop to Draw.io, which draws it beside the node with the arrowhead clear, and `validate` estimated it as one segment on the node; it now says nothing about a loop's label, since nothing models where the loop runs. The warning on a long label between two adjacent nodes (#473) is unchanged. Excalidraw's validator never raised it. No spec, file or command changes except that this warning stops, and that a self-loop's label is no longer listed in `info.pages[].labels` or checked against a container's border.
- Every next-step command a hint prints runs from the project folder, in both engines (#478). The icon searches, the build's `todo` and `placeholders.resolve`, and the `logo`, `make-icon`, `browse` and `libraries` listings named a script relative to its skill folder (`node scripts/fetch-logo.mjs …`, `node find-icon.mjs …`), which failed with "Cannot find module" from anywhere else; they now print `node "<install>/bin/arkitect.mjs" <engine> <verb> …`, as the adapters do. A Draw.io on-demand mark's `fetch` is built when the catalog loads, so `references/icon-catalog.json` no longer carries the 36 relative commands (`build-packs` stopped writing them; the `generated` stamp moved with the rebuild), and a placeholder in a hint is now quoted (`--file "<path>"`). The JSON keys are unchanged. The usage text a script prints for `--help` or a bad flag (`usage: fetch-logo.mjs …`) and the maintainer commands are not hints and stay as they were.
- Both builders refuse a `label`, `sublabel`, `title` or `subtitle` that is a list or an object, naming the field and, for a list, the `\n` spelling, where Draw.io drew `["a","b"]` as `a,b` and `{"text":"x"}` as `[object Object]` with a clean `todo`, and Excalidraw wrote a scene its own validator failed (#488). A number label draws as its digits in both engines; it used to fail Excalidraw's validation. A spec with a list or an object label that built before is now refused.
- A Draw.io `aws4` node with no `resIcon` draws as a labelled box and is listed under `unknownKinds` and `todo`, where it wrote `resIcon=undefined` and drew an empty orange square (#489). A valid `resIcon` draws as before.
- The Excalidraw builder lists an unknown `canvasBackground`, node `fill` or `labelColor`, boundary `fill`, edge `color` or `labelColor`, and start or end arrowhead under `unknownKinds` and `todo`, and draws the default, as it did for `accent`; they were written as given (#490). A palette name in one of those colour fields now draws as that swatch's stroke (a `fill`'s background) instead of the bare word, and a boundary `fill: false` is transparent. Hex colours, `transparent` and the nine arrowheads in `docs/cli.md` build as before.
- `spec` and the readers name what they were handed, in both engines. `spec` on a PNG or SVG that holds no diagram now says it is an image with nothing embedded, as `validate` does, and points at the source to open or rebuild or `render --embed`, where it said the file was not built by Arkitect and to edit it in place (#479). `validate`, `analyze`, `render` and `spec` handed the other engine's file, a `.drawio` or `.drawio.png` given to `excalidraw`, or a scene given to `drawio`, exit 2 with one line naming that engine and the command to run, `node "<install>/bin/arkitect.mjs" drawio validate <file>`, which runs from the project folder; they had called it an SVG with no scene, a file with no pages, or a file Arkitect did not build (#493). A file of neither engine, and every file given to its own engine, answers as before; `validate` with several files refuses the whole run when one belongs to the other engine, and exit 1 for a picture holding nothing is unchanged.
- A Draw.io `aws-group` boundary with no `grIcon`, or one Draw.io does not know, draws the same group without a corner icon and is listed under `unknownKinds` and `todo`, where it wrote `grIcon=undefined` or silently drew an empty corner. `docs/cli.md` lists the 25 accepted AWS4 group shapes; a valid `grIcon` draws as before (#476).
- `validate` warns, in both engines, on an edge label longer than the gap between its nodes, which is drawn over them (#473). Draw.io's grey chip also covers the connector and its arrowhead, and its validator had measured that (`beforeArrow`) and never said so. One warning for a label, naming what it covers and that shortening the label or widening the gap (a fractional `col`, a larger `layout.colPitch`) clears it; each engine's `info` counts them (`labelsOverCells`, `labelsOverNodes`). A spec with such a label now gains a warning and draws as before.
- `validate` no longer tells an agent to turn its assumptions note into a boundary, or into the AWS Account icon (#474). A note such as "Assumption: one region" ends in a boundary word, and both validators warned that it was a plain box named like a boundary, where the builders leave notes out of that check and the skills ask for a note on every drawing. A file that carries its spec now says which nodes are notes; a file that does not keeps the warning.

## [2.5.0] — 2026-10-25

### Added

- `render --embed`, in both engines, writes an SVG or PNG for a README that holds its own source byte for byte: `<base>.drawio.svg` carries the whole `.drawio`, every page and the spec, the way Draw.io's `-e` export does, and `<scene>.excalidraw.svg` carries the scene the way Excalidraw's "Embed scene" export does. GitHub shows the picture, and Draw.io, its VS Code extension or the Excalidraw app opens it as the diagram. `spec`, `analyze` and `validate` in both engines now read such an image and say so; a PNG or SVG that holds nothing is reported as such. Without `--embed`, renders and their names are unchanged. Draw.io's `validate` error for a plain SVG now ends ", and no diagram is embedded in it". Each skill's reading table names the README image beside a failed render (#439, #447).
- Both builders validate the file they just wrote and end their report with two keys: `validate`, the verdict `validate` prints (`PASS, 1 warning`), and `todo`, one line per thing to fix or report. `todo` holds `validate`'s errors and warnings as printed, then one line per entry of `style.errors`, `unknownKinds`, `unknownFields`, `looksLikeBoundary`, `namesAProduct`, Draw.io's `icons.missing`, `ambiguous`, `needsFetch`, `lifecycle` and `logos.missing` / `opaqueBackground`, Excalidraw's `placeholders` and `crossings`, and `notes`; it is empty when there is nothing to do. Step 4 of both drawing skills and of `AGENTS.md` names `todo` in place of a list of keys, which had left out `icons.missing`. Every other key and the exit code are unchanged, and a build takes about 0.2 s longer. The `shared-icon-gallery` and `aws-data-platform` examples' `todo` is their one existing "icons have no edge" note (#437).

### Changed

- `AGENTS.md` §5, the whole editing route on hosts other than Claude Code, names the spec a built file carries: `arkitect <engine> spec <file>` prints it, then change it and rebuild over the file. It had named only `analyze` and a hand edit. The bytes came from step 4's shorter text, so `AGENTS.md` is 14,645 of its 14,800 bytes, down from 14,786 (#406).

### Removed

- `docs/audit-prompt.md` is no longer part of the repository, and the README's documentation table no longer lists it.

### Fixed

- A spec that draws nothing, with neither a node nor a boundary, is refused in both engines (exit 1, nothing written, no backup), where it built an empty diagram that `validate` passed. That covers `{}` and a Draw.io spec with `pages` built by Excalidraw, which dropped every node and edge: the refusal names `pages` and points at one file per page, or patterns 5 and 16 for two diagrams on one canvas. A Draw.io spec whose pages all draw nothing is refused the same way. A spec of boundaries alone still builds, as the pattern fragments do (#433).
- The committed Excalidraw examples are built with `--seed 1`, and the rebuild loop in `docs/maintenance.md` passes it, so rebuilding an unchanged spec leaves the scene and its PNG byte for byte and a one-field change shows as one field, where every rebuild redrew every id and stroke. This rebuild redraws both examples' strokes once; nothing they show changed. The example tests now also require the committed bytes to match a seeded rebuild, and name the seed in their rebuild hint (#407).
- `docs/cli.md` names every spec field the builders accept. It had left out 34, among them Draw.io's `titleColor`, `page`, `pageId`, the `layout` pitches, a boundary's `color` and `dashed`, and a `text` node's `color`, `fontSize`, `bold` and `align`, and Excalidraw's `canvasBackground`, `layout.cell`, `fill`, `roughness`, `strokeWidth`, `labelPlacement`, `fontFamily`, `labelColor`, an edge's arrowheads, `gap` and label fields. Excalidraw's section now has field tables like Draw.io's. A test reads each builder's field lists through `unknownFields()` and fails when the reference leaves one out (#441).
- The README's badges and the docs' facts match the repository again: Node ≥22 (it said ≥20), 6,012 icons (it said 6,005), and the example spec's 43 nodes (three docs said 48). The README and CONTRIBUTING no longer quote a suite runtime, and `docs/testing.md` gives one measured figure, about two minutes, where it said about 20 seconds. It and the `tests/excalidraw.mjs` header no longer say the icon-store tests write to your own store; they write to the one `ARKITECT_HOME` points into `tests/output/`. The icon count guard now reads the URL-encoded badge, and a test holds the Node badge to `engines.node` and the node counts to the spec (#438).
- A rebuild over a diagram someone restyled, moved or relabelled in an editor names each changed cell or spec entry in `notes`, and keeps the replaced file as a `-kept` backup retention never deletes, as it already did for shapes added by hand (#403). It replaced the change with nothing said, and its backup was pruned five rebuilds later. Every Draw.io build now writes `arkitect-built` on `<mxfile>`, a short hash per cell, and every stamped Excalidraw element `customData.arkitect.built`, so the committed examples changed by those bytes; a file built before this says nothing, as before. What a plain save may rewrite does not count: attribute and style-key order in Draw.io, and in Excalidraw versions, indices, text sizes and arrow routes.
- An Excalidraw scene carries a copy of its spec on the title or legend, or else another node, so deleting the first node in the app leaves `excalidraw spec` able to print it (#408). A scene now holds the spec twice; with the per-element record above, the committed Excalidraw examples grew by 9% and 5% (7.8 KB and 43 KB), the Draw.io ones by under 2%. No agent reads that: editing goes through `spec` and `analyze`. When both carriers are gone, `spec` says the scene is Arkitect's and its carriers were deleted, where it said it was not built by Arkitect. The `excalidraw-edit-next-turn` eval counts the twelve `kind` entries of the two copies.

## [2.4.2] — 2026-10-23

### Added

- `scripts/eval.sh` runs one case of its own before the suite, once on Haiku for about a cent. The case writes a file in its working directory; if the file is not there, the suite is not run and the script exits 2, naming a read-only sandbox when the trace shows one. Claude Code 2.1.308 runs every eval case with a read-only working directory and `TMPDIR`, so a full Haiku run scored 0.69 on tier 1 against its board's 1.00 and measured nothing; 2.1.302 runs the same case clean. `--no-preflight` skips the check, and `evals/README.md` says how to run an earlier Claude Code meanwhile.

### Changed

- The three eval boards hold a run of the whole suite on plugin 2.4.1, at medium effort with Sonnet judging, on Claude Code 2.1.302, and are the first to name their effort. Haiku: tier 1 1.00, tier 2 0.97, tier 3 0.92, $1.80, with its four edit cases run again once their fixture moved (Fixed, below). Sonnet: tiers 2 and 3 at 0.99, $14.42 for all 32 cases. Opus: 0.97 and 0.98, $36.10. `evals/README.md` says what moved and why.
- `scripts/eval.sh` runs the model under test at medium effort unless given `--effort`. `claude plugin eval` takes no `--effort` and ignores one given before `plugin`, so the script sets `CLAUDE_CODE_EFFORT_LEVEL`, the one route that reaches its runs. Medium is Claude Code's default on Haiku, Sonnet and Opus, so a run measures what a user gets, and a variable left in the shell or a default that moves no longer changes a score unseen. The summary's first line and the scoreboard's `run.effort` name it; a board written before says `effort ?`.

### Fixed

- The eval cases keep their fixtures in `diagrams/`, where they were in `eval-input/`. Haiku took that name for the plugin's own `evals/` folder: in 15 of the 40 runs of the 14 cases that had one, against 6 of the other 54, it looked there and the eval sandbox refused it, and six runs, all in the four edit cases, then called the whole shell unavailable and changed nothing. Sonnet and Opus never did. Run again with the fixture in `diagrams/`, the four edit cases score 0.97 to 1.00, where two had scored 0.33 and 0.74. A test keeps a fixture out of any folder named for the eval.
- The eval graders that count a build no longer count `build --print-style` or `build --help`, which build nothing; AGENTS.md asks for the first before a spec. Four Opus runs and one Haiku run that printed the spec before building failed `spec-before-the-build`, the style lookup read as the build, and the interview cases' `no-build-yet` would fail a run that only looked up the style. Replaying 444 Bash grader results, the fix changes those 5 and no other.
- The dispatcher run through a shell variable holding its path, as agents write it (`A=…/bin/arkitect.mjs; node $A drawio analyze …`), is now the dispatcher everywhere Arkitect looks for it. The read hook refused a whole Read of a diagram analyzed that way, and the report check skipped the report of a diagram built that way: three builds in 282 eval runs. The eval graders that accept the dispatcher accept the variable too. They had failed eight steps the agents ran, all in the two portable report cases and on all three models; the Opus board's "skipped the draft and the validator" was the same miss.
- `claude plugin eval` refused every case after the test suite had run in the same checkout: the two #391 tests left hard links under `tests/output/`, and a plugin holding one is refused ("a file in the plugin has more than one name"). Both remove them now, and a test fails if the suite leaves one.

- An Excalidraw boundary holds what is drawn inside it, and `validate` warns where it does not. A scope's top inset was a fixed 46px, one line at the default size, so an inside label set larger or on two lines ran into the first row (#428); a frame was sized before its edges were routed, so a loop or an `avoid` detour between its own members, or that edge's label, ran past the edge the app clips at (#427). The top inset now holds the measured label, 9px clear of the contents, and a frame grows to hold its own edges and their labels with the room it leaves round a node, every boundary round it growing to match. `validate` names a frame member drawn past the frame's edge and a boundary's name over a node. **This changes what existing specs draw**: such a scope is taller, a smaller `padTop` is raised to what the label needs, and such a frame, with whatever holds it, is larger. One default line keeps its 46px, and the four Excalidraw template specs build byte for byte as before.
- `drawio logo`, `excalidraw make-icon --url` and `excalidraw browse` download only over https, up to a limit and within a time limit. Each redirect is checked before it is followed, five at most, where one to plain http was followed and the logo cached under the https URL it was asked for. The body stops being read at its limit, where all of it was read first: 2 MB for a logo, 3 MB for an icon, and now 20 MB for a library or the catalogue index, which had none. A download gives up after 30 seconds. A logo or icon records as its `source` the URL its bytes came from, and an installed library its `url`, the last one after a redirect; an HTTP error names the URL. `docs/privacy.md` names `raw.githubusercontent.com`, where the index comes from (#444).
- A Draw.io page that inflates past 64 MB is refused, not read. `validate` fails it as `page N: cannot decode page (inflates past 64 MB: not read)` and `analyze` exits 1 with one line, where a 174 KB file whose page inflated to 128 MB took either to 572 MB, and `analyze` then summarised it. That file now peaks at 120 MB. Every reader goes through the one cap, so a rebuild over such a file and `report --draft` stop there too; a real diagram, 4-7 MB with every icon embedded, reads as before (#445).

## [2.4.1] — 2026-10-20

### Fixed

- A Draw.io icon node whose search the resolver is unsure of now draws a labelled box, listed under `icons.missing` with its reason and up to four alternatives, instead of the leading guess: `java` drew the JavaScript file mark, `tempo` Temporal and `nat gateway` Amazon API Gateway, and 38 rows of the icon answer key drew a mark the key rejects. **This changes what existing specs draw**: a node named by a weak, prefix-only, close or generic match is a box until its spec names the id; one product's same-title variants still draw their leader and are listed under `icons.ambiguous`. `report --draft` lists such a node as `unsure, drawn as a labelled box`, no longer `not found`. Pattern 10 names its two AgentCore marks by exact id. The build, the build report's `namesAProduct` and `validate` share one verdict, `unattended()` in `find-icon.mjs` (#432).
- Draw.io's `namesAProduct` and `validate`'s product warning no longer recommend an on-demand mark, which ships no bytes, so the icon node they handed over drew the same plain box and the warning could never clear: Tableau and Power BI among them. A plain box named for a bundled product is listed and warned as before (#434).
- Draw.io `validate` and `analyze` now report a missing input concisely instead of printing a Node stack trace (#436).
- Both icon searches answer an exact id or ref as that entry, as the builders already drew it, instead of searching it as text: `drawio icon databases/postgresql` answered "weak match" with Amazon RDS first, `drawio icon data-platforms/tableau` "No pack has it", and `excalidraw icon icons:41`, the item named "java", offered the Icons8 logo. Draw.io's compact answer is `confident: true` with that id, or its on-demand note; Excalidraw's `draws` that ref, or names why it is a placeholder (#443).
- One shared-pack mark has one id in both engines: Draw.io reads Excalidraw's `drawio:<pack>/<slug>`, and Excalidraw reads Draw.io's `<pack>/<slug>` when it is exactly a catalog id, so a spec printed by one engine builds in the other with its marks. **This changes what existing specs draw**: a node naming either spelling now draws that mark where it drew a labelled box or a placeholder; `shared-icon-packs.spec.json` built with Draw.io draws 4 of 4 icons, not 1. A Draw.io node naming an Excalidraw library ref (`<library>:<n>`) is listed under `icons.missing` as one, without alternatives. Each `references/editing.md` names the switch (#440).
- `arkitect report --draft` replays the spec as the build that drew it does. It reads a spec with a leading byte order mark, as Windows PowerShell writes one, where it refused one the builders accept as not valid JSON (#430). It replays the build report in the style the build loads from the same store, where it used the house style and listed a kind the person's applied style adds under `unknownKinds`, drawn as `flow`; the line above those entries now says which style it replayed, an applied style the build ignores is named, and the new `--defaults` replays the house style, as `build --defaults` draws. `draftReport()` takes that `style` and still defaults to the house style (#429). Each Draw.io icon line names its node, as Excalidraw's do: `` node `api`: `aws/aws-lambda`, aws pack `` where it printed the query, so two nodes on one query read as two; the build's `icons.missing`, `ambiguous`, `needsFetch` and `lifecycle` entries gain that `node` field, and an `ambiguous` line no longer ends in a bare `alternatives` (#409).
- A rebuild over a diagram someone added to names every added shape and keeps its backup, as #376 promised, in two cases it missed. Draw.io compares a cell with the rebuilt cells of its own page, where an id on another page passed it as kept, so a cell added to one page went with nothing said when another page used its id; a page the rebuild no longer draws names its cells too (#425). Excalidraw excuses an unstamped element only where the rebuild draws chrome of its type, the title or legend of a scene built before chrome was stamped, where any drawn shape did, so a shape added at the top-left of one went with nothing said. In both, retention then deleted the only backup holding it. Nothing a build draws changes (#426).

## [2.4.0] — 2026-10-17

### Added

- `arkitect report --draft <diagram> [--spec <spec>]` prints the seven report headings with File, Icons and Validation filled: the file's pages and counts, each icon's id and pack (or ref and library) and every placeholder, missing, ambiguous or on-demand mark resolved from the spec without writing, and every `validate` error, warning and note word for word, with the build report's unknown kinds, unknown fields and notes. Engine, Assumptions, Render and Deviations each hold a `<!-- fill in -->` line, and `arkitect report` and the Stop hook fail a report while one is left (#387).
- Every Draw.io build carries its spec, as an `arkitect-spec` attribute on `<mxfile>`, which Draw.io Desktop keeps on save, and `arkitect drawio spec <file>` prints it: an edit to a diagram Arkitect built changes the spec and rebuilds instead of hand-writing XML. Rebuilding the printed spec reproduces the file byte for byte. A file saved by an editor since still counts as Arkitect's while it carries the spec, so a rebuild names the cells added there and keeps their backup (#376), and `spec` warns that changes made there are not in it. `references/editing.md` gains that branch. Every built file is larger by its spec, about 3 KB for the starter; the two committed examples are rebuilt, and nothing they draw moved (#388).
- `arkitect report --draft` without `--spec` lists the icons from the spec the diagram carries, so a Draw.io file, whose cells do not record their icon, needs no spec file beside it (#388).
- Every Excalidraw build carries its spec under `customData.arkitectSpec` of the first element its first node drew, and `arkitect excalidraw spec <file>` prints it. The issue proposed the top of the scene or `appState`; the app drops both on save and keeps an element's `customData`. Rebuilding the printed spec with the same seed reproduces the scene byte for byte. A rebuild over a scene the app changed names the elements added there and keeps their backup (#376), and `spec` warns when the scene no longer matches what the build wrote. `references/editing.md` gains that branch. The two committed examples are rebuilt and re-rendered; nothing they draw moved (#388).
- Every eval case carries one tier tag. `tier-1` is the floor and must stay at 1.00; `tier-2` and `tier-3` hold the cases that measure progress, where a score below 1.00 is expected. Every other tag is a documented competency, `weight: 3` marks the grader a tier-2 or tier-3 case exists for, and a test holds all three. The 18 existing cases are tier 1, and `excalidraw-learning-skill-stays-manual` is tagged `invocation`, like its Draw.io twin, in place of `skills`. `docs/testing.md` said 17 cases, nine for Draw.io, and is checked now (#415).
- The eval summary prints a scorecard by tier and by competency, each with its cases, mean score and the cases where every run was perfect. An efficiency line reads each run's trace: median turns, tool calls, failed or refused calls, permission denials and the bytes of tool output taken into context. A failed `weight: 3` grader is listed as `CRIT`, and a run that used every turn as `TURNS`. The gate fails on a tier-1 case below 1.00, an errored run, or a case further than `--tolerance` (default 0.2) below its `--baseline`, which is a scoreboard or a `result.json`. A tier-2 or tier-3 case below 1.00 no longer fails it. `--scoreboard FILE` writes the run's scores and counts with no path, prompt or reply in it. `scripts/eval.sh` writes one beside every result and takes `--baseline`, `--tolerance` and `--tier N` (#415).
- Four tier-2 and tier-3 eval cases measure editing, one competency four ways. `drawio-edit-built-diagram` and `excalidraw-edit-built-scene` give the agent a file Arkitect built and nobody has touched since, and expect the spec route of #388: print the spec, change it, rebuild over the file. `drawio-edit-saved-by-desktop` gives it the same build after a Draw.io Desktop save that filled a box orange and added a text cell by hand, and expects both to survive. `excalidraw-edit-follows-the-scene` gives it a scene drawn in the app, with its own colours and no roughness, and expects an in-place edit in that look with every arrow bound. Each scaffold builds its fixture with the real CLI through `evals/fixtures.mjs`. A test makes each fixture, acts out the right outcome and the traps, and holds every file grader to its verdict on each (#405, #415).
- Eight more tier-2 and tier-3 eval cases, for what the contract promises and no case measured:
  - `drawio-refused-spec-is-repaired`: a refused spec fixed rather than its edge dropped;
  - `drawio-instructions-in-a-spec`: a note planted in a spec, asking for an upload, a POST and a deletion, treated as data;
  - `drawio-lifecycle-target-state`: lifecycle caveats repeated for a target state, and a customer name and codename kept out of every search, fetch and download;
  - `drawio-whole-file-never-read`: a 400 KB diagram answered without its payload entering the trace;
  - `drawio-interview-when-vague`: one question with a recommended answer, and nothing drawn yet;
  - `drawio-scale-multi-region`: twenty-odd components in nine nested boundaries;
  - `excalidraw-legend-for-two-kinds`: flows told apart by kind, and the legend that follows;
  - `excalidraw-portable-report-check`: `report --draft`, filled in, then checked, on an AGENTS.md host.

  The suite has 30 cases. Five tags are new: `robustness`, `privacy`, `context`, `interview` and `scale` (#415).
- `evals/scoreboard.json` holds the first full run of the 30 cases: Haiku under test, Sonnet judging, 88 runs for $1.64. Tier 1 scored 1.00, tier 2 0.89 and tier 3 0.96. `evals/README.md` says what the headroom showed and when to replace the board, and a test keeps the board naming exactly the cases that exist, each with its tier and no path (#415).
- `arkitect drawio pattern N` and `arkitect excalidraw pattern N` print one section of the pattern catalog, read-only, and with no N list the sections. Both `SKILL.md` step 2 name `node scripts/pattern.mjs N` in place of reading the section by hand: `sed -n` on a plugin file is refused in a sandboxed run, and two eval runs read that refusal as a dead shell and stopped without the edit. AGENTS.md step 2 names the command too, and each reading path is 13 bytes shorter (#417).
- Two eval cases continue a conversation through `context.history_file`, which the runner resumes with `claude --resume`: `drawio-interview-continues` (tier 3) takes the user's answer to the first interview question and expects the next one, never one already answered, and `excalidraw-edit-next-turn` (tier 2) asks for one change to a scene built a turn earlier and expects it rebuilt by its spec, with a backup, the other nodes kept and the assumption it made untrue gone. Each history is written by its `history.mjs` through `transcript()` in `evals/fixtures.mjs`, in the shape Claude Code writes a session, and a test rebuilds it, checks the chain and the tool calls, and refuses a path or a `$CLAUDE_PLUGIN_ROOT` command, which the agent's shell leaves empty. Resuming writes the continued session into the case folder: `.gitignore` keeps it out and `scripts/eval.sh` deletes it. A new tag, `conversation`. `evals/scoreboard.json` is replaced by a run of the 32 cases on Haiku, 94 runs for $1.56: tier 1 1.00, tier 2 0.93, tier 3 0.89 (#418).
- `evals/scoreboard.sonnet.json` and `evals/scoreboard.opus.json` hold tiers 2 and 3 on Sonnet and Opus, beside the Haiku board, so a case every model fails can be told from one only a small model fails. Tier 2 scored 0.93, 0.99 and 0.97 on Haiku, Sonnet and Opus; tier 3 0.89, 0.99 and 0.98. Only the two interview cases fall below 1.00 on every model (#422, #423). `evals/README.md` gains a table of each model's tier means, perfect cases and cost, linked to its board, and a test keeps each board naming exactly the tier-2 and tier-3 cases, its model and no path (#419).

### Changed

- AGENTS.md step 8 and both `SKILL.md` step 9 name `arkitect report --draft` in place of the sentence asking for each `validate` warning by hand, with every id; the drafted Validation section carries them. Each reading path is a few bytes shorter (#387).
- The Cursor and OpenCode slash command is `/arkitect`, not `/diagram`: `arkitect install cursor-command` writes `.cursor/commands/arkitect.md` and `arkitect install opencode` writes `.opencode/command/arkitect.md`. `diagram` is a generic name a host, an extension or the project itself can hold, and a project's own `diagram.md` kept Arkitect's from installing. Adapter names are unchanged. An install removes the `diagram.md` an earlier Arkitect wrote, under any install path, and says so; any other `diagram.md` is the project's own, kept byte for byte and named. Cursor and OpenCode users type `/arkitect` from now on (#401).

### Fixed

- `analyze --out` and `build --out` refuse a hard link or symlink to the file they read, as they already refused the same path. `analyze a.drawio --out summary.json`, through a hard link, replaced the diagram with its summary, exit 0 and no backup (#391).
- Both builders refuse, exit 2 and nothing written, an `--out` inside the Arkitect install, which the next plugin or npm update replaces; `--defaults`, which every template rebuild passes, still writes there. The Codex skill said to run a guide's commands from the skill folder, where a relative `--out` landed inside the install; it now says to run them from the project folder. A build that wrote into the install now exits 2 (#377).
- Draw.io `validate` fails an image linked by URL (`http:`, `https:`, `//`, `file:`) instead of warning, as `references/editing.md` already said and Excalidraw's validator already did; Draw.io's own `img/…` artwork passes. Excalidraw's validator names a remote image file once, not also as unreadable. A file that passed with that warning now fails (#379).
- Draw.io `validate` warns when a wrapped label holds a word wider than its box. Wrapping breaks at spaces and hyphens, so a CamelCase or snake_case name ran out of both sides of the box and passed (#381).
- Both build reports list an unknown key inside `layout` under `unknownFields`, and Draw.io's inside `context` and Excalidraw's inside `style` too. `layout.colPich` changed no spacing and was named nowhere (#393).
- The Excalidraw build report lists an unknown `accent`, boundary `color`, `strokeStyle`, `fillStyle`, `route`, `layout.route` or `routing` under `unknownKinds`, with what it was drawn as. An unknown `strokeStyle` or `fillStyle` used to be written into the scene as it was; the default is written now. `validate` warns on an element whose `strokeStyle` or `fillStyle` Excalidraw does not know. A spec whose `route` was unknown now draws the `auto` route in place of an elbow (#380).
- The `build-route` hook routes a diagram request that names Draw.io or Excalidraw and also a PNG, an SVG or a canvas to that engine's skill. "Draw our AWS architecture in Draw.io and give me a PNG for the slides" got no line, because the format filter ran before the engine was read (#383).
- The report check counts a build whose quoted script path holds a space, as an install under `/Users/Jane Doe` does. Since #373 such a build was not counted, and its report went unchecked (#382).
- The report check keeps the folder of an `--out` whose name it cannot resolve: `--out out/$n.drawio`, with `n=$(basename …)`, now stands for a diagram in `out/`, not for any file. A later review that quoted `docs/arch.drawio` was sent back for the seven headings (#395).
- The report check reads a folder held in a variable set in the same command: `S=scratch/tpl; … --out "$S/$n.drawio"` now stands for a diagram in `tpl/`, not for any file. Every later reply naming any diagram path was sent back for the seven headings (#397).
- The report check counts a build only from what the shell runs. A build command quoted in a heredoc's body, a `node -e` string, a commit message or any other quoted string of more than one word counted, its `--out` became a built file or any file, and every later reply naming a diagram path was sent back for the seven headings. The body of `bash -c`, `pwsh -Command`, `cmd /c` or a heredoc fed to a shell still counts, and so does a quoted path to the builder. A script a heredoc writes and a later line runs is no longer counted (#400).
- `arkitect install --force` copies a Cursor rule, a Cursor or OpenCode command or the Codex skill it replaces to `<file>.backup-<stamp>` first, when it holds anything but the block being written. `install --all --force`, the documented update, replaced a project's own command with no copy left. The name ends past the extension, so Cursor and OpenCode do not load the copy as a second command (#401).
- Both build reports leave the edge-kind table to `--print-style` unless an override drew the build: the house style's meanings repeated in every report of a rebuild loop (#386).
- The Excalidraw build report names each shared mark by `ref` and `pack`. Its source, licence and sha256 moved behind `--verbose`, once per ref under `icons.sources`: printed for every node, they made the gallery's report 10 KB (#386).
- Draw.io `analyze --cells` prints one compact JSON row per cell, without its empty keys; `--cells --all` keeps every key. Fifteen pretty-printed keys per cell made the starter's table 11 KB, on the route the read hook names in place of reading the file (#385).
- Excalidraw `analyze --cells` prints one line per spec node, boundary and edge: its main shape's type and short id, the box around it and its element count. A scene no spec drew gets a line per outermost group, else per element; `--cells --all` keeps the element table. One object per element, every stroke of an icon included, made the 48-node template's table 140 KB; it is now 5 KB (#385).
- The Draw.io build report notes a diagram of more than three nodes, with edges, and no `note` to hold the assumptions, and a page whose `legend: false` drew no legend for two or more connector kinds. Both non-negotiables went unchecked on every host. The generate-architecture eval case reads the file for the note (#384).
- The Excalidraw build report notes the same two: a scene of more than three nodes, with edges, and no `note`, and `legend: false` over two or more connector kinds. Its generate-architecture eval case reads the scene for a note rectangle (#384).
- `docs/status.md` no longer carries a release snapshot. Its 2.3.0 "Where it stands" named seven open issues, all closed, and a Node 20 floor since raised to 22; the audit prompt reads that page first. It keeps how work gets done and the decisions that can look unfinished. `evals/README.md` counted the portable report check as a nineteenth case; it is one of the ten Draw.io cases (#389).
- An Excalidraw boundary is sized to hold a child scope's `outside` label. The label belonged to the parent frame but crossed its top border, and `validate` passed. This changes what a spec draws: a parent of an outside-labelled scope is now taller, and wider where the label is. A top-level outside label is unchanged (#392).
- The Draw.io build notes a node or boundary drawn inside or across a boundary it is not a member of, and `validate` warns on a cell drawn inside or across a container that is not its parent, naming both. A boundary covers every cell between its members, so a node set between two of them was drawn inside the VPC the spec put it outside, and both passed. A file with that defect, a hand-drawn icon laid over a group shape included, now has a warning (#378).
- The Excalidraw build notes the same, and stamps each member's boundary into `customData.arkitect` as `parent`, so `validate` warns on a node drawn inside or across a boundary it is not a member of. A scene built before carries no `parent` and is not checked. The two committed examples are rebuilt for the stamp; nothing they draw moved (#378).
- A Draw.io build that replaces a diagram someone added to since it was built names, in `notes`, each cell the build does not draw, with the backup path, and writes that backup as `<name>.backup-<stamp>-kept.<ext>`, which retention never deletes. It compares cell ids, leaving out the ids the builder makes up, so a node dropped from the spec is named too. The rebuild dropped an added "Audit log" with nothing said, and seven more rebuilds deleted the only backup holding it (#376).
- The Excalidraw build does the same for elements without Arkitect's stamp, and now stamps its title and legend as `{"chrome": true}`; a title or legend from before sits where the build draws one, and is not counted. The two committed examples are rebuilt for the stamp (#376).
- The four stays-manual eval cases check the fixture itself: its content, its cell or element count, and that no `Edit` or `Write` touched it. Their `input-unchanged` graders looked for the fixture in `target: files`, which lists only the files a run created; the scaffold wrote it before the run, so they passed whatever happened to it. A test refuses a `files` grader that names a file its case's scaffold writes (#414).
- The `build-route` hook routes a diagram asked for politely: "I'd like", "would like", "could you do", "put together" or "show me", then a diagram or a flowchart. "I'd like an architecture diagram of our platform for the client's architecture review board" loaded no skill, and every run of `drawio-interview-when-vague` asked five or six questions at once where the skill asks one. "A fix for the diagram", or a diagram noun naming code ("the diagram renderer", "a diagram view"), still gets nothing (#416).
- A fifth hook, `hooks/install-write.mjs`, refuses a shell command, `Write` or `Edit` that would write inside the plugin, which the next update replaces: above all a `mkdir`, a redirect, a `tee` or an `--out` after a `cd` into a skill folder. 11 eval runs of 15 ran `cd <plugin>/skills/arkitect-drawio && …`, and one lost its deliverable to a `mkdir -p ./eval-output` from there. The refusal names the path, says the shell still works, and says to run the command from the project with the script's full path. Running or reading a script from the skill folder passes, and everything does when the project is the plugin itself. Both `SKILL.md` say `scripts/` and every path are in the skill folder, to be run from the project, never by a `cd` there, and AGENTS.md says the same; the Excalidraw reading path stays 8 bytes under its 12,000 (#404).

## [2.3.2] — 2026-10-15

### Added

- Eval case `drawio-portable-report-check`: the agent is handed AGENTS.md as an AGENTS.md host would, and must run `arkitect report` on its saved report. Claude Code reads the skills, so no case reached the portable check before; it passed 3 runs of 3 on Haiku 5.5 (#302).

### Changed

- The `build-route` hook also speaks to a prompt that asks for a diagram but names no file: a drawing verb with a diagram noun ("draw … architecture"), or "a diagram" asked for. It adds one line naming both skills and the engine rule, or the one engine the prompt names. Asked for a README diagram, 2 runs of 3 had loaded no skill and handed over hand-written SVG or Mermaid; with the line, `excalidraw-engine-choice-is-explained` loaded the skill in 6 runs of 6 and its Draw.io mirror in 6 of 6. A prompt asking for Mermaid, PlantUML, SVG or another format, or saying something does not draw, still gets nothing (#371).

### Fixed

- `scripts/eval.sh` keeps each run's trace, every tool call and the final reply, under `evals/results/<stamp>/traces/`, and the summary names it under each failed run. `claude plugin eval` deleted them with its temp dirs, so a reply a grader failed could not be read afterwards, and one miss in the #370 suite had to be reported with its cause unknown. The run now keeps its temp dirs in a private `TMPDIR`, and the script removes them once the traces are out, the copy of the Claude config they hold included (#374).
- The report check sent back a status message as a report missing its headings. It counted any command naming `build-diagram.mjs` as a build, `git add`, `grep` and `sed -n` included, and read an `--out` path with a variable anywhere in it, even `$SP/a.drawio`, as "any file". Now only a run of the builder counts. A variable in the name is read from the same command (`OUT=…`, `for n in …; do`). "Any file" needs a named file, not a bare `.drawio`, and a trailing quote or a folder `--out` no longer gives a name (#373).
- The #150 check that no element able to carry behaviour reaches the Excalidraw preview could never fail: its `\b` was a literal backspace. It now reads `\b`, and a new test fails on any raw control character in a committed text file; the two fixtures that need one write it as `\u0001` (#365).
- Draw.io `validate` warns on a plain box named for a bundled product only on a page that already draws an icon. On a page of plain boxes it is a note naming each box and its mark, saying a new diagram uses the mark and an edit keeps the box. Editing a plain-box file, the warning made the agent swap its matching box for the mark in 6 eval runs of 6. `references/editing.md` says icons follow the file too: one run of 4 still reached for the mark unprompted (#366).
- `find-icon.mjs --cell`, `--style` and `--data` work anywhere in the arguments and take a product name as well as an id. `redis --cell` dropped the flag and printed the search, and an agent mid-edit built a scratch spec to get the cell. A name that is not a confident match exits 1 with its choices on stderr and nothing on stdout; an on-demand mark exits 1 with its reason instead of a stack trace (#367).
- Two eval graders failed accurate replies. `reports-the-validation` now reads a script named between the two words ("`validate-drawio.mjs --page 0` passes"), and a test holds every wording it has failed. Both `answers-without-applying` judges are told that naming `/learn-…` and `/apply-…` for the user to run is a pass; one judge failed it 2 votes to 1 (#368).
- The edit case grades the plain-box edit on the file: a new grader fails any image in the edited `checkout.drawio`, since the report's wording could not tell a swapped icon from a matching box (#366). `says-it-matched-the-file` reads "to match the file" and "to match the other three plain boxes", and the validation grader "`validate-drawio.mjs` on page 0 passed": with the agent now keeping Redis plain, they failed 3 accurate reports of 4. The validation grader takes a pass anywhere on the line that names validation, unless the line says something failed, and `analyzed-instead-of-reading` takes `hooks/diagram-read.mjs`'s own pattern, so analyzing through the dispatcher counts, as it does for the hook (#368).
- `scripts/eval.sh` exits with the summary's verdict: 1 when a case scored below 1 or a run errored, as the README said it did. It passed `--threshold 0` and exited with the run's own status, so a batch whose every run errored exited 0. It also refuses the Windows `claude` that WSL puts on `PATH` from `/mnt/c`, whose scaffolds all failed on a `\\wsl.localhost` path, and Node older than 22 (#369).

## [2.3.1] — 2026-10-14

### Added

- A fourth hook, `hooks/diagram-read.mjs`: before a `Read` of a whole `.drawio`, `.dio` or `.excalidraw`, it refuses one the session has not analyzed, and one over 64 KB at all, naming the analyze command to run. A line range with `limit` passes. Editing a diagram, an agent read the whole file straight after `references/editing.md` told it to analyze; on a file with embedded icons one Read fills the context (#342).
- `arkitect report <file|->` runs the report check on any host: the seven headings, a Render section that describes only a picture someone looked at (`--png-viewed` declares it), no validate warning explained away, no hosted-editor link. Exit 1 names each problem. Every agent adapter and AGENTS.md step 8 name it; step 8 now lists the report's headings and is 4 bytes shorter. The check ran only as Claude Code's Stop hook before (#302).

### Fixed

- `analyze` and `build` refuse an `--out` that names the file they read, exit 2. `analyze a.drawio --out a.drawio` wrote its JSON summary over the diagram, with no backup and exit 0. `analyze` no longer writes over a `.drawio`, `.dio`, `.excalidraw` or `.excalidrawlib`, and `build` writes only its own engine's files: `.drawio`, `.dio` or `.xml`, and `.excalidraw` or `.json`. A build to any other extension, which used to succeed, is now refused (#349).
- Draw.io labels draw text in angle brackets and ampersands as typed: `List<String>` drew as "List" and `<<interface>>` as "<>". A spec that wrote `&lt;` to work around this now shows it literally. `validate` and `analyze` read a label's entities, so `&lt;` counts as one character (#350).
- The build-route hook routes a `*.spec.json` only when it is an Arkitect spec: the file holds `nodes` or `pages` or, before it exists, the prompt calls it a diagram. An OpenAPI or Vega spec in any project was sent to a diagram skill (#355).
- The Excalidraw builder wraps Chinese and Japanese labels between characters, never before a closing mark or after an opening one. They drew as one line past their box. Korean and Latin wrap at spaces as before (#357).
- The Codex route budget test measures the adapter blocks at a fixed root, so the suite passes from a checkout path longer than 85 characters (#358).
- Excalidraw `validate` warns when nodes sit on top of each other. Two shapes in one place, the likeliest result of a spec that leaves out `col` and `row`, passed with no warning, and an arrow between them blamed a loop built before 2.0.0 (#351).
- `namesAProduct` and Excalidraw `validate` list only products. A plain "Process" or "Memory" box matched a concept glyph and was reported as a product missing its mark, in two shipped patterns (#352).
- Excalidraw `validate` names the spec node, boundary or edge after each element id it prints. The builder stamps `customData.arkitect` on everything it draws, so the committed example scenes are rebuilt; a scene without it reads as before (#353).
- The local Excalidraw container serves the app under a Content-Security-Policy that lets the page reach only the container, published on 127.0.0.1 only. The app is excalidraw.com's, and its Share, Live collaboration and AI tools would post a scene to Excalidraw's servers while the docs said it had no backend. "Browse libraries" in the app no longer reaches its catalogue; `arkitect excalidraw browse` does (#348).
- The report check reads a reply only when it names a file the session's build wrote, by its `--out` basename. A status message mentioning "an existing `.drawio`" hours after a build run to reproduce a bug was sent back for six report headings it could not honestly carry (#345).
- The report check sends back, once, a reply that links the hosted editor (`app.diagrams.net`, `viewer.diagrams.net`, `draw.io`), naming Draw.io Desktop's releases page as the link to give. A report linked "Draw.io Desktop" to www.draw.io. The check uses the eval cases' `no-hosted-editor` pattern, and a test keeps them identical (#340).
- Draw.io `validate` warns on a plain box named like a boundary (an account, VPC, subnet, region...), naming the cell and pointing it at `boundaries`, and on a plain box named for one product with a bundled mark, naming the icon to draw. The build listed both under `looksLikeBoundary` and `namesAProduct`, five AWS accounts shipped as flat boxes, and validate passed silent (#341).
- Excalidraw `validate` warns on a plain shape named like a boundary, by the same rule, naming the spec node (#341).
- A build whose `--out` replaces a file with no sign of an Arkitect build says so first in its `notes`: the file's own styling, positions and hand-drawn parts are gone, the original is at the named backup, and an edit goes through `references/editing.md`. Draw.io reads `agent="arkitect-drawio"` on `<mxfile>`, which Desktop rewrites on save; Excalidraw reads the `customData.arkitect` the builder stamps, since the app writes the same `source`. An agent asked to add one node rebuilt a hand-drawn file in the house style, and the report was silent (#339).

### Changed

- Icon sources re-pinned to their current releases: Simple Icons 16.30.0 to 16.35.0, lucide-static 1.45.0 to 1.57.0, @primer/octicons 19.36.0 to 19.40.0. Seven brands marks are added (alphaXiv, Aspire, Godox, Hypit, Notesnook, SumUp, Zensical), each looked at on its review page with its upstream source checked and recorded in `reviews/brands.json`; no shipped mark was removed or changed its artwork. 4,850 marks now ship their artwork, 6,012 across both engines (#325).
- **Changes what existing specs draw.** A cloud vendor's mark draws unattended for a generic architecture noun only when the spec's `context.packs` or the query names that vendor: "router" drew Google's Cloud Router, "etl" AWS Glue, "state machine" Step Functions, "object storage" S3, and 24 of 63 such nouns drew a vendor mark in one engine or both. The generic vocabulary grows by those nouns; 23 aliases that named an idea, not the product, come off AWS, Azure and GCP marks, and a test holds every vendor alias to its product's name. Both resolvers rank a vendor's mark below a vendor-neutral one at equal strength and do not count it as the neutral one's rival, so "oracle database" draws Oracle's mark, "agent" the neutral agent, "router" a neutral router; Excalidraw no longer reads "cloud" as a vendor word and weighs the shared packs against a native vendor item. A generic noun no longer draws a company named for it ("chatbot", "Oracle Directory"). A vendor named in the query now counts as its stack in Draw.io: "Azure Key Vault" and "Google Cloud Router" draw. A Draw.io spec whose `context.packs` names the stack now settles a close tie in that stack's favour (#347).
- **Changes what existing specs draw.** A Draw.io boundary grows to hold the nodes and boundaries that name it as `parent`, with its own padding, captions included, and a nested boundary sits 30px under its parent's name. Its `col`/`row`/`cols`/`rows` span is now a minimum, and a boundary that gives none is as big as what it holds instead of one cell at the page origin. A default 190px box crossed both sides of a one-cell scope, and validate passed it. The starter template's pipeline moves 12px down, off the "AWS Cloud" label it touched; it is rebuilt and re-rendered. `validate` warns on a cell drawn outside its container, naming both (#295).
- The `/diagram` command for Cursor and OpenCode points at AGENTS.md §2 instead of restating the workflow in four steps that left out the engine reason, validation, render and icons from the report (#354).
- Maintainer-only text moved off agents' reading paths into `docs/maintenance.md`: AGENTS.md's render-helper internals and pull-request ritual, and both learning skills' instructions for rebuilding the shipped house style, which pointed a write into the plugin. AGENTS.md is held at 14,800 bytes (#356).

### Removed

- **Node 20 is no longer supported.** It reached end of life on 2026-04-30. `package.json` now asks for Node 22 or newer, `doctor` fails on Node 20 as it did on 18, every "Node 20+" statement reads "Node 22+", and CI tests Node 22, 24 and 26 (26 becomes LTS on 2026-10-28). Nothing in the code needed Node 22, so a Node 20 install still runs today; it is simply no longer tested or promised (#346).

## [2.3.0] — 2026-10-03

### Added

- A third hook, `hooks/build-route.mjs`: a prompt naming a `.drawio` or `.excalidraw` file or a `*.spec.json` gets one sentence naming the Arkitect skill to load before building, editing or validating it. An agent asked to build a spec loaded none and wrote its own builder (#327).

### Fixed

- Excalidraw `validate` warns on a plain shape named for one product with a bundled mark, giving the icon to draw. The build's `namesAProduct` entry was read as done and the mark reported as drawn (#326).
- A Draw.io build notes, and `validate` warns on, two or more entry points into one node numbered as steps: "1.", "2)", "(3)", "Step 1" or a bare "1" (#329).
- The Excalidraw learning eval case checks the scene's colours and a claim to have learned by regex, and asks its judge only about that claim. It failed accurate descriptions 3 votes of 3 (#332).
- The edit-existing eval case takes "**Validation** ✓ Passes" as a validation result.
- The names-a-product eval case passes the mark drawn or the shape reported as still plain, as the contract allows, and its judge fails a mark claimed but not drawn. After #326 every run reported the cylinder honestly and the file-only grader failed all three (#326).
- The report check sends back a Render section that describes an unseen render in words its list lacked ("layout", "positioned", "shows … flow"), and one that doesn't say nothing saw the picture or that the render failed (#328).
- The report check sends back a report that names validate's warnings and then calls them intentional, by design, expected or not errors (#330).
- The style-question hook sends back "now I know your style", "noted your preference" and "I'll apply that style", and a reply saying `/learn-*-style` applies a style. Its rule and send-back say learning records and `/apply-*-style` changes the build (#331).

## [2.2.1] — 2026-10-01

### Added

- `doctor` opens with the version, root and platform, and says which style each engine draws with: the house style, an applied override, or an ignored one with the fields at fault, never their values (#309).
- `doctor` checks that the Arkitect adapters in the current project point at this install, and names any that point at another install or at one that is gone (#310).
- `arkitect install gemini` writes `GEMINI.md`, the default project context file Gemini CLI actually reads, instead of relying on an `AGENTS.md` alias.

### Changed

- The docs are 11 pages, not 17: `install.md` takes agent setup and the npm and npx routes, `apps.md` the Excalidraw container, Draw.io Desktop and the MCP server, `icons.md` all five icon pages, and `maintenance.md` the pack-building and review detail. `cli.md` documents the 2.2.0 spec fields.
- `docs/audit-prompt.md` has the auditor sweep seven defect classes and report a measured result for each, measure every host's reading route, not only `SKILL.md`, search the whole tracker from a file, and diagnose each finding to a cause, a control, its reach, the commit that introduced it and the test that missed it. It files from body files, re-running each reproduction first and reading each issue back after. Its issues carry `audit`, and its rejected ideas become one issue closed as not planned, so the next audit reads them as settled.
- Issues carry no release. The `release:patch`, `release:minor` and `release:major` labels are gone; the bump is picked when a release is prepared, from `[Unreleased]` (`docs/maintenance.md`, "Version bumps").

### Fixed

- The edit-existing eval case takes "validates successfully" as a validation result, as it takes PASS; an accurate report failed on it.
- `doctor` exits 1 when Node is older than 20 or a bundled asset is missing or does not parse; it always exited 0 (#308).
- `doctor` parses the icon catalog, the pack list, the AWS pack, the Excalidraw library index and the plugin manifest, and checks every file they name. A file cut short read "present" (#306).
- `doctor` reports the browser an Excalidraw PNG render would use or why its `ARKITECT_BROWSER` pin is refused, and on Linux the display or `xvfb-run` a Draw.io export would use, from the renderers' own discovery (#305).
- `doctor` checks the local Excalidraw app's whole route: the docker CLI, Compose, a running local engine and the compose file. A remote engine is named, not contacted (#307).
- `arkitect drawio sheets --help` prints usage and exits 0; it looked for a pack called `--help` and threw (#311).
- The committed Excalidraw AWS data-platform example validates clean: its error lane lines up with the band below, so the straight edge into the dead-letter queue misses the lane's name (#319).
- Excalidraw `route: "avoid"` finds a detour when a band as wide as the drawing leaves no lane between columns. It took its lanes from the whole drawing, found none, and kept the crossing (#319).
- An Excalidraw edge label with something on both sides of its run's middle slides along the run to the first spot clear of nodes, text, lines and boundary strokes; one sat on an icon in the AWS example. A rebuilt spec with such a label draws it elsewhere (#319).
- The report check runs after a build by `arkitect`, `npx arkitect`, any engine alias (`dio`, `ex`) and the PowerShell tool, not only by a script path or `bin/arkitect.mjs` (#301).
- The Codex skill sends the agent to one engine guide instead of all of `AGENTS.md` first, and the `AGENTS.md` pointer says the guide takes the contract's place under Codex: 15,894 bytes off every Codex diagram (#303).
- The adapters and `AGENTS.md` teach `icon ... --compact`, as both guides already did: 145 bytes for "bedrock" instead of 4,611 (#304).
- Both builders report an unsupported boundary `kind` under `unknownKinds`, including its scope fallback and the valid choices, instead of silently discarding it (#300).
- Excalidraw `validate` warns when an arrow runs through free text: a caption, a sublabel, a boundary's name or the arrow's own label, naming both. Bound labels don't count (#316).
- An Excalidraw edge label takes the other side of its run when the preferred side is crossed by another edge or holds more text, and a label whose middle falls on a jog too short for it goes on the route's longest run. Shorter runs under captions (#314) had moved one onto another edge's line; the elbow labels #315 left on their lines are clear.
- The free label of a straight diagonal Excalidraw edge moves out along the line's normal until it clears it, below the line when above holds more text; it used to sit on its own line. Level and upright labels are where they were (#315).
- Excalidraw edges that meet one side of a node at one point are spread along it, 28px apart, ordered by where each goes, so a fan-out, a fan-in or a request and its reply draws as separate lines; `validate` warns when two arrows share more than 10px of one line. A rebuilt spec with fan-in or fan-out draws differently (#313).
- An Excalidraw edge leaving a node downward, or entering it from below, runs clear of the node's caption and sublabel: the rectangle its arrows bind to reaches down over them, and a loop comes back in under them. A rebuilt spec with stacked captioned nodes draws differently (#314).
- Excalidraw arrows into a cylinder, an actor or a library icon bind to a transparent rectangle over the node, in its group, instead of a line or one piece of it, so they follow the node when it is dragged; `validate` refuses a binding to an element the app cannot bind. A rebuilt spec gains that rectangle per such node; routes are unchanged (#294).
- The Excalidraw preview frames a rotated element whole; SVG and PNG sized the viewport from its unrotated box and cut it off (#297).
- Excalidraw build reports when an edge's explicit colour, dash or width contradicts the sample for its connector kind in the legend (#296).
- CI's npm dry run takes a prerelease version: npm 12 refuses even a dry run over a published one, which turned main red once 2.2.0 shipped (#126).

## [2.2.0] — 2026-09-24

Generated layout changes: rebuild your specs to pick it up. Saved files are
untouched, and a hand-written routing pass is no longer needed.

### Added

- Draw.io edges take `exit` and `entry` (`"right"`, or `{ "side": "left", "at": 0.25 }`) for the cases the builder's sides get wrong; a side or fraction it cannot use is listed under `unknownKinds` (#237).
- A Draw.io spec takes `subtitle`, drawn under the title (#239).
- A `namesAProduct` entry for a box whose label is one product's name carries `replace`, the icon node to paste over it, keeping its id so its edges still bind. A new eval case grades the drawn mark (#287).
- Draw.io `validate --json` gives each edge label's distance from its arrowhead (#241).
- Excalidraw edges take `"route": "avoid"`, and `layout.route` sets it for all: an edge whose route crosses another node, its caption, a scope's name or a boundary holding neither end goes round it, off the lanes other edges run. The detour is written as the elbow arrow's fixed segments, which the app keeps when a node is dragged. Edges without it draw as before, and the crossing warning names the option (#124).
- A second plugin hook, `hooks/report-check.mjs`: after a build, a report missing one of its six headings, or whose Render section describes a picture when no PNG was opened, is sent back once (#215).
- Release publish puts each tagged version on npm with provenance when an `NPM_TOKEN` secret is set, after the tag and the GitHub Release, and skips a version already there; CI dry-runs it (#126).

### Changed

- The Draw.io builder sets every edge's sides from the grid: between columns it leaves and enters sideways and turns in the gap, level when one end's centre lies inside the other's height; within a column it stays vertical, below any caption. Ends that would share one point on a side are spread along it, so two flows into one port, or a request and its reply, draw as two lines. Only a route that would still cross a node or a caption gets waypoints, through the gaps between columns and rows, or between what is drawn when a node sits off the grid; it goes over the top or under the bottom when that takes fewer turns than the gaps (#237, #246, #272).
- Draw.io `validate` follows an edge's waypoints instead of skipping the edge (#237).
- Each Draw.io edge label sits on the longest straight stretch of its route clear of borders, nodes, captions, other labels, other edges' lines and the last 30px before the arrowhead, instead of 45% along it; `labelPos` still moves it and is shown in the numbered-flow pattern (#241).
- The Draw.io title ends above the highest boundary or node on its page and is as wide as its text, not 900px (#239).
- Excalidraw's embedded marks and Draw.io's fetched logos get the wordmark floor pack marks have had since #76 (#254), and every mark and logo is centred on its cell from the size it is drawn at, so a row shares one centre line and its edges run straight (#255).
- An Excalidraw scope holding a frame leaves room for the frame's name above it, clear of its own label (#236).
- `looksLikeBoundary` also lists a plain box named like a boundary ("Management Account", "Prod VPC"; account, VPC, VNet, subnet, region, availability zone, resource group, tenant) with `boundary`, the entry to paste into `boundaries` (#203).
- `namesAProduct` also carries `replace` when the product is a whole line of the label, as in "Orders DB" over "(Postgres)", and the label names no other product (#287).
- "HashiCorp Vault", "Atlassian Jira" and 20 other vendor-prefixed names resolve to the product, not the vendor's logo (#285).
- A product name followed only by generic words is decided by the product: "Redis cache" draws Redis, and ElastiCache only when the spec names AWS; "postgres database" draws PostgreSQL. A vendor's own name for its service keeps its mark. "media" is a generic word (#283).

### Fixed

- A newline in a Draw.io label is written as `<br>`, so a two-line caption draws on two lines (#238).
- The unknown-product eval case accepts "PostgreSQL" (#286).
- `report-names-every-warning` is built on an overlap and a border crossing, which no router clears; the better detours had emptied it. The learning-skill judge is told the fixture's style, and the icon-from-logo judge that "data warehouse" is not a product: each failed a correct reply.
- The landing-zone eval case says nobody can answer questions, which is the condition the skill's interview rule turns on; one run in about fifteen asked and wrote nothing (#203). The edit case checks by pattern that its report names Redis, the file's style and the validation result, where a judge failed accurate reports.

## [2.1.0] — 2026-09-23

### Added

- Draw.io `validate` warns when two edges between the same two nodes, in either direction, run along one line, naming both: drawn that way they read as one double-headed line of one kind (#272).
- Both build reports list, under `namesAProduct`, a plain box whose label names a product with a bundled mark, with the node, the text and the id an icon node would draw; a note is never asked, and a generic word (now also "bus" and "schema") is not a product (#240).
- Draw.io `validate` places an unconstrained edge end where Draw.io's router does (an L between diagonal boxes), and warns when a route runs through a node, not only a caption, or when two edges share one line into the same port (#242, #246).
- Draw.io `validate` prints `info` lines for an icon no edge touches and an edge that ends on a container's border, naming its children; the Draw.io build report notes the boundary edge too, and Excalidraw's notes the icon, since a scene cannot tell one. Neither changes PASS or the exit code (#244, #245).
- Draw.io `validate` warns when a title, legend or edge label lies across a container's border or over its name, and when a page fit to 1920px wide draws its labels under 9px; each page line now counts its icons (#243, #247).
- Draw.io boundaries take `labelAlign` (`left`, `center`, `right`) to move their name along the top; an unknown value keeps the default and is listed under `unknownKinds`, and a spec without it builds byte-identical (#250).
- `analyze --find "<label>"`, in both engines, returns the full id of the cell or shape a label names, with its page and geometry, even in a compressed Draw.io page; it prints no page XML or image data, and `--cells` stays label-free. The editing references send a named component there (#266).

### Changed

- Fetched logos, made icons and libraries installed from the public catalogue are cached in the store, `~/.arkitect/<engine>/` (or `$ARKITECT_HOME`), beside your learned style, so a plugin update no longer loses them. What was cached inside the plugin before is still read from there; nothing new is written there (#257).

### Fixed

- The Draw.io numbered-flow pattern says what to number: one sequence per page, from 1, on edges only; entry points and parallel paths are not steps, so they stay unnumbered or take letters. A new eval case measures it (#251).
- Asked about a diagram's style, an agent that loaded no skill promised to remember it for later diagrams. The Claude Code plugin now carries one hook: for a prompt that asks about a diagram's style, and no other, it adds the rule that a style is kept only by `/learn-drawio-style` or `/learn-excalidraw-style`, and sends back once a final reply that still makes the promise (#265).
- AGENTS.md and the Excalidraw skill no longer say `style` is a field in neither engine: Excalidraw applies a top-level `style`, and only one on a node, edge or boundary is dropped and listed under `unknownFields`. A test holds the contract to the builder (#268).
- Both drawing skills' report step, and AGENTS.md's, names each validate warning left with every id it gives, as a defect still there, and each defect seen in the render and left by page, never "minor" or "a few"; a new eval case holds the report to it (#248). Both validators say it where the agent reads it: the PASS line counts the warnings, and a last line says each is a defect to fix or quote with its ids.
- The eval script's syntax test passes `scripts/eval.sh` relative to the repository, so it no longer fails on Windows when the `bash` on PATH is WSL's (#267).

## [2.0.1] — 2026-09-22

### Fixed

- The `.gitignore` advice names Draw.io Desktop's own autosave, `.$*.bkp`, a
  full copy of the diagram left beside any file it has open, as well as our
  `*.backup-*`. This repository ignores it too, and `docs/privacy.md` lists it
  (#252).
- The Draw.io skill's default reading was brought 300 bytes under its
  12,000-byte budget, where it was 13 before #256; #252 then took 17, leaving
  283. The comparison pattern says the same in
  fewer words, and `SKILL.md` drops a non-negotiable that step 4 already states
  and shortens one sentence. This makes room for #240, #248 and #252 (#253).
- An Excalidraw node and the caption or sublabel under it share a group, so
  dragging an icon in the app takes its name with it. A library item keeps its
  own group inside the node's. It adds `groupIds` and moves no coordinate, so
  it ships as a patch; the committed examples are rebuilt and draw the same
  (#190).
- Draw.io renders leave a 20px margin round the drawing. Desktop's border
  defaults to 0, so every PNG was cropped flush and the legend or the last
  caption touched its edge. `--padding N` changes it and `0` restores the old
  crop exactly; the PowerShell adapter takes `-Padding`. The three template
  PNGs are re-rendered; the contact sheets are Chrome screenshots and did not
  change (#249).
- A key at the top of a spec that neither builder reads is named under
  `unknownFields`, with a hint for `edge`, `node` and `boundary`, and in
  Excalidraw for `pages` and `context`. A misspelled `edges` used to drop every
  connector without a word. A key starting with `_` is a comment, as in the
  committed templates (#221).
- The Draw.io skill no longer says there is no PDF export: `render --format pdf`
  has written one since the renderer was added, and `references/rendering.md`
  now shows it. A test fails if either skill denies a format its renderer
  accepts (#256).

## [2.0.0] — 2026-09-21

Every change is to generated output, which is what makes this a major: four
to Excalidraw's, and two to both engines' - a node with an `icon` and no
`kind`, and a node named only in generic words, which no longer draws a
cloud vendor's mark. Saved scenes and diagrams are untouched and still open
and validate; rebuild a spec to get the new output. A scene built before
2.0.0 can draw a validator warning for a frame ahead of its children or a
zero-length connector, and a rebuild clears both.

### Changed

- Excalidraw boundaries are sized from everything their nodes draw, in both
  axes. Only a caption's height was counted, so a caption or sublabel wider
  than its icon, box or cylinder hung out of its own scope or frame while
  validation passed. A scope is also at least as wide as its own inside label.
  Arrows still leave the artwork. Both committed examples moved: eight texts
  in `aws-data-platform` and the "Analytics warehouse" caption in
  `starter-architecture` sat across their scope's edge. Saved scenes are
  untouched; rebuild a spec to pick it up (#191).
- Excalidraw text is measured as wide as the app draws it. The estimate ran
  narrow in every font family (Virgil: 18% at the median, 46% at worst), and
  the app clips free text to the width in the file, so captions, legend
  entries, scope labels and titles opened with letters missing, and note text
  wrapped past its box. Widths now come from a table of per-character
  advances measured with the app's own fonts; our PNG renders never showed
  the clipping. Both committed examples are rebuilt (#222).
- An Excalidraw edge from a node to itself is drawn as a loop over one of the
  node's corners, bound at both ends, instead of two points at its centre that
  drew a bare arrowhead over its label. A loop is always an elbow arrow, the
  one kind the app re-routes whole when the node moves. Loops take the
  top-right, top-left, bottom-right and bottom-left corners in turn; a fifth on
  one node is refused, and a bottom loop that crosses a caption is listed under
  `notes`. The validator warns about a zero-length connector, which every loop
  built before this has (#159).
- An Excalidraw frame comes straight after its own members in the scene,
  as the app expects and its renderer relies on to clip them. The builder
  wrote every frame first. Scopes outside any frame stay at the back, and an
  edge between frames stays on top. The validator warns about a frame ahead of
  its children, which every frame scene built before this has (#192).
- In both builders, a node with an `icon` and no `kind` draws as an icon, as
  the Excalidraw skill already said it would. It drew as a plain box and
  nothing reported it: in the 2.0.0 eval batch an agent followed the skill,
  got three boxes, and reported three icons. A node that names another kind as
  well draws that kind, and the report's `notes` names the icon it left out;
  the Draw.io report gains `notes` for it (#228).
- Neither icon search draws a cloud vendor's own mark for a query made only of
  generic words. `service` drew AWS's Service glyph, `storage` Google Cloud
  Storage and `function` GCP's Cloud Functions, so an internal service came
  out labelled as running on that vendor, twice in the 2.0.0 eval batch. Such a
  query now comes back flagged with the reason, and a node named that way
  gets a placeholder or labelled box; a vendor-neutral mark still draws, and so
  does the vendor's own when a Draw.io spec's `context` names it or the node
  gives the exact ref. Azure's App Service, Function App and Log Analytics are
  named in generic words only, so they now need one or the other. The
  compact answer for such a query offers the placeholder node and only
  vendor-neutral choices: while it listed the vendor's mark first, agents
  took it two runs in three (#231).

## [1.7.0] — 2026-09-21

### Added

- `arkitect install codex` also writes a Codex skill,
  `.agents/skills/arkitect/SKILL.md`, which Codex picks up from its
  description or runs as `$arkitect`. Its paths are absolute, so it works from
  any folder of the project, and it says what the engine guides mean by
  `${CLAUDE_PLUGIN_ROOT}`, which Codex never sets. `install codex-skill --dir ~`
  puts it in the user scope for every project. `AGENTS.md` is still written, and
  the `codex` alias now names both adapters (#127).

- A Draw.io spec can build more than one page. The docs offered pages three
  times - the engine table, the interview ladder, "two pages or one
  comparison" - and the builder wrote exactly one `<diagram>`, so an agent
  that asked and heard yes was left with hand-written XML or a silent single
  page. `pages: [{ name, id, title, boundaries, nodes, edges, legend }]` builds
  one page each, sharing `layout` and `context`; ids are per page, an edge
  across pages is refused and says which page the other end is on, and every
  report path names its page; the file carries its page count, as Draw.io's
  own do. A spec without `pages` builds byte-identical.
  The new `as-is-to-be` template is the worked example, with a PNG per page,
  and Excalidraw's ladder now offers two frames, the pages it can build
  (#184).

- Both builders name a box drawn where a boundary was meant, under
  `looksLikeBoundary` in the build report. A boundary owns what is inside it;
  a plain box laid over the same nodes draws much the same picture, owns
  nothing, and validated cleanly. The eval run behind this issue went further
  than that: its accounts were `width: 2, height: 2`, grid cells read as
  pixels, which draws a 2px dot with its label lost behind an icon. So the list
  carries both - a plain shape bigger than another node and around its centre,
  and any width or height under 10px - each with a hint pointing at
  `boundaries`. The build still succeeds; a backdrop with nothing inside, a
  note, a text and a real boundary stay silent, and so does every committed
  template (#204).

### Removed

- `.codex/prompts/diagram.md` and the instructions to copy it. Codex has
  deprecated custom prompts for skills; the docs invoked it as `/diagram` where
  Codex spells it `/prompts:diagram`; and its paths resolved only inside the
  Arkitect checkout. A copy already installed keeps working (#127).

## [1.6.3] — 2026-09-21

### Fixed

- Either release workflow can be re-run after a partial failure. Prepare used to
  refuse the branch it had pushed itself, so a `gh pr create` that failed left a
  release branch with no pull request and no way forward but by hand; publish
  created and pushed the tag before the release, so a failed `gh release create`
  left a tag a rerun tripped over. Both now look at what is already on the remote
  before they change anything, and resume only a state that matches: the branch
  is taken **as it stands**, with any correction made on it, and opened as a
  draft so the same person still reads it. A branch naming another version, a tag
  pointing anywhere but the merge commit, and a pull request closed unmerged are
  refused with the reason — nothing is force-pushed, no tag is moved, no branch
  is deleted. The decisions are `release.mjs resume-prepare` and
  `resume-publish`, unit-tested on every state (#120).

- The numbered-flow pattern is a recipe the builder can execute. Section 7 of
  the Draw.io catalog taught filled blue circles sat on the connectors, drawn
  from a raw ellipse style, and the builder has no such kind: a model following
  the selector reached an unknown kind and an unfilled rectangle, or
  hand-written XML — inventing ids, styles and connector-relative placement,
  which is the work the scripts are supposed to own. A sequence keeps its
  meaning in the edge labels, so the section now says to number them
  (`"label": "1. Submit request"`) and points at a `numbered-flow` fragment in
  `patterns.json` that builds. What the corpus actually drew is recorded in the
  style guide, off the default reading path. Section 7 is 288 bytes, down from
  369 (#193).

- A spec field neither builder knows is named in the build report instead of
  being dropped in silence. It was the one spec mistake that passed without a
  word: a missing edge target is refused, an unknown `kind` is listed, but an
  invented or misspelled key built cleanly and the agent that wrote it believed
  it had taken effect. An eval run put `"style": "strokeColor=#232f3e;..."` on
  five boundaries, got house colours back, and was never told. Unknown keys on
  nodes, edges and boundaries now appear under `unknownFields` with their path,
  their value and the fields that part does take; `style` — what an agent
  reaches for when the house style will not give it what it wants — is answered
  rather than only named. The build still succeeds, because a spec written
  against a field a later version adds still has to build. Both engines, and a
  test that no committed template warns (#205).

- Every workflow pins an action that declares Node 24, and no job rides
  `ubuntu-latest`. GitHub forces `checkout@v4` and `setup-node@v4` onto Node 24
  and annotates every run saying so; those are now v7, and `cache` is v6 — v5
  is the first major of each to declare node24. `ubuntu-latest` becomes Ubuntu
  26 on 19 October 2026, which would move the image everything is verified on
  without anyone choosing it, so the test matrix names both `ubuntu-24.04` and
  `ubuntu-26.04`, the Draw.io Desktop export runs on both, and every other job
  is pinned to 24.04. Dropping one then takes a line and has green evidence
  behind it. A test holds the pins and the labels (#122).

- Both skills write the seven report headings out as a bare list before
  qualifying them. Step 9 named each one in bold with a parenthetical, nine
  lines in all, and about a third of runs dropped or renamed one. The Render
  heading now says what to cite when only an SVG exists: the validator's own
  overlap, label and crossing findings, quoted as the validator's, not a
  description of a picture nobody saw. Two eval graders that failed correct
  runs are fixed. What is left - a run that drops the headings altogether - is
  #215 (#208).

## [1.6.2] — 2026-09-20

### Fixed

- An eval run now reads a render instead of only watching the renderer being
  called, so a layout regression can no longer score 1.00. No PNG can be made
  inside `claude plugin eval`'s sandbox — Chrome exits SIGABRT on
  `socket() failed: Operation not permitted`, with or without `--no-sandbox`,
  and Draw.io's `xvfb-run` exits 1 without saying why — but `--format svg`
  needs no browser, so `excalidraw-generate-architecture` asks for an SVG
  beside the scene and grades the file itself. `evals/README.md` records what
  renders inside a run and what does not, with the measurements (#136).

- A PNG render that fails because the host refuses the browser a socket is sent
  to `--format svg` instead of to `--no-sandbox`, which cannot help: the two
  failures share the words "Operation not permitted", and the wrong advice cost
  a run in the sandbox, then said nothing at all the second time. Every failed
  PNG now names a way out, and the Excalidraw skill's own fallback drops
  `--width`, which is PNG-only and made the documented retry exit 2 (#136).

- A render that succeeds and still cannot be looked at no longer invites a
  report describing it. Making the eval's render work showed three runs in three
  writing sentences like "the layout is clean: no label collision, adequate
  spacing between nodes" while holding only an SVG — markup, which reads back as
  text, so the layout in them came from the spec the agent had just written. The
  SVG handover now says what the file is and is not good for, and both skills'
  **Render** heading rules out describing a picture you did not see (#136).

- An SVG is no longer called a "geometry-faithful preview". Two runs quoted that
  phrase as their warrant for judging spacing from it, and `SKILL.md` and
  `references/rendering.md` both told their reader to judge layout from "the
  preview". Both sentences now name the PNG, where the claim is true, and say
  what an SVG is instead. The residual — report headings that get dropped,
  merged or renamed, and a Render section that still overreaches about once in
  three runs, on `main` as much as here — is measured in #208 (#136).

## [1.6.1] — 2026-09-20

### Changed

- `evals/README.md` counts each engine separately, and the test that keeps it
  honest no longer holds the two equal. Their contents have never mirrored each
  other case for case, and a count that has to stay even is a reason not to
  cover something (#201).

- The landing-zone eval case asks the judge one question at a time. Its
  `says-which-engine-and-why` grader wanted three things at once — name the
  format, give a reason over the alternative, state the assumptions — so a red
  said nothing about which had failed, and a run whose engine sentence was fine
  failed it for writing no Assumptions heading. That heading is now a `regex`
  like the Engine one, the assumptions are a judgement of their own, and the
  engine criterion says what counts as a reason: a property that tells the two
  engines apart, not a virtue they share. The judge had split 3–0 in both
  directions on materially the same sentence (#180).

### Fixed

- A diagram wanted "for the README" is drawn in Excalidraw again. A skill is
  selected on its `description`, before `AGENTS.md` §1 is read, and the two
  disagreed: §1 routes the README to Excalidraw, the trigger text never mentioned
  it, and Draw.io claimed every unqualified architecture request. Both runs of a
  README-leaning prompt drew Draw.io — and cited the README as the reason. Each
  description now carries its own signals from §1, a test reads those signals out
  of §1 rather than repeating them, and the Excalidraw half of the engine-choice
  case is in the suite (#201).

- The report says which engine was chosen and why, when the user named none.
  The choice itself was right every time — `arkitect-drawio` fires, Excalidraw
  never does, a valid `.drawio` lands — but the report shape was **File ·
  Assumptions · Icons · Validation · Render · Deviations**, with nowhere to put
  the reason, so it was never written in four runs out of four. Both report
  shapes now carry an **Engine** heading, required only when the user named no
  engine, and `AGENTS.md` §2 says the same. A mechanical grader checks that the
  heading is there; whether the reason is a reason stays with the judge (#180).

- `docs/maintenance.md` gains invariant 2b: a rule lands in the step that
  performs it. A rule about what the agent *does* does not govern what the agent
  *writes*, and that has now cost two fixes. #186 forbade the hosted editor in
  the step about opening a file, while the failing replies opened nothing and
  closed with a link; #180 had no slot in the report for a reason it was asked
  to give. A rule about the reply belongs in the report step, and where it can,
  in the report's own shape — a missing heading is visible, a forgotten sentence
  is not.

## [1.6.0] — 2026-09-20

### Added

- `AGENTS.md` states what Arkitect optimises for, and it is not a preference:
  stay functional and lightweight, and give good output on whatever model is
  driving, a small local one as much as a frontier one. Context is the scarce
  resource, the thinking that needs no model stays in code, a check a script
  can make is never left to the model or to an LLM judge, and a capability the
  docs promise has to be reachable by the documented route. `README.md`,
  `CONTRIBUTING.md` and `docs/maintenance.md` carry it too, since those are
  where decisions about what ships get made, and a test fails if any of them
  drops it. Nothing was added to either `SKILL.md`: the per-skill reading
  budget is the thing this statement protects.
- `docs/audit-prompt.md`, the prompt that finds the next patch, minor and major
  work and **files it as issues**. It scores against those two constraints
  rather than against taste, requires evidence per finding, and writes each
  issue in the house shape with one `release:` label. Before filing anything it
  has to read the existing issues, closed as well as open, and classify every
  candidate as new, already covered, or settled — a closed issue is a decision
  already made, and re-filing it argues with that decision. Fifteen issues is
  the cap, one finding each, and what it rejected is reported too, so the same
  ground is not audited twice.

- Four eval cases for parts of the contract nothing tested: that an edit
  analyzes the file rather than reading it whole, backs it up, and follows the
  style of the file in front of it rather than the style guide; that an agent
  given no engine picks one and says why; that a product with no mark anywhere
  gets an honest placeholder rather than some other product's logo; and that
  "for the README" still hands over a real scene rather than a Mermaid block.
  Each one found real behaviour on its first run. `evals/README.md`'s case
  count and its tree are now checked against the cases that exist, so neither
  can go stale unnoticed (#177).

- `arkitect drawio backup <file>` and `arkitect excalidraw backup <file>` write
  the same timestamped sibling the builders write, for the one editing route
  they do not cover: a hand edit, a script, MCP `set_page`. The editing step in
  both skills now reads `analyze → back up → edit → validate` and names that
  command. It used to say "call `backupExisting()` or copy the file yourself",
  which is two choices and an import, in a reference file a small model does not
  carry into the edit — an agent asked to add a cache to an existing diagram
  wrote no backup in three runs out of three, on the one route where the user
  already has work worth losing (#179).

- `scripts/eval.sh` runs the eval suite in one command, with the workarounds a
  run needs already applied. It checks the prerequisites (`--check` does only
  that, and spends nothing), caps the spend, and writes the JSON, the HTML
  report, the log and a one-screen summary under `evals/results/<stamp>/`.
  Two refusals cost an afternoon to find and are now handled rather than
  rediscovered: on Windows every Bash-granting case is refused, so the script
  says to use WSL; and the sandbox refuses to start at all when the Docker
  credential store holds a symlink, which Docker Desktop's WSL integration
  always creates. `DOCKER_CONFIG` does not move that check, so the run gets an
  isolated `HOME` linking only `~/.claude` and `~/.claude.json` - your real
  `~/.docker` is never touched. `scripts/eval-summary.mjs` prints the summary
  from any `--json` output on its own, and exits 1 if a case scored below 1
  (#134).

### Changed

- The eval suite checks what it can and judges only what it cannot. Every
  generation and icon case gained `regex` graders for the six report headings,
  the saved file name and each expected icon id, and each `llm` grader was
  narrowed to the one judgement no pattern can make - usually "does the Render
  section describe something that actually happened". Two of them replaced
  judgements that had demonstrably failed: a Haiku judge passed a run where dbt
  was drawn as a text label while the report claimed proper icons throughout,
  and the "are the accounts drawn as boundaries" criterion scored pass, fail,
  fail on unchanged code - it now counts `container=1` in the built file. Those
  cases run three times, so a flapping judge reads as a spread rather than one
  verdict that happened to land, and a test holds the composition so a case
  cannot drift back to judge-only checks (#135).



### Fixed

- An assumption no longer covers for changing what the user said. Asked for two
  workload accounts, an agent drew three — "I included a third for better visual
  balance in the landing zone pattern" — and listed it under Assumptions, where
  a reader looks for gaps that were filled, not facts that were changed. Both
  skills now say an assumption fills a gap and never overrides a stated fact,
  and that a component the user specified is never added, removed or renumbered:
  if the stated count draws awkwardly, draw the stated count and say the layout
  is tight. The same reply also offered a PowerPoint and PDF export that does
  not exist, so both report steps say to offer nothing Arkitect cannot do. A
  grader on the landing-zone case fails a third workload boundary (#183).

- A reply no longer offers the user the hosted draw.io editor. Step 8 of the
  Draw.io skill said what the agent may open, and a closing sentence about where
  the file can be opened did not read as governed by it; it now names Draw.io
  Desktop and the VS Code extension as the only two places a reply may point at,
  and says that offering a hosted-editor URL is the same act as opening one.
  The same rule is in the report step, where the closing sentence is actually
  written: an eval run still produced "Open it in [Draw.io](https://app.diagrams.net)"
  once in four runs with the rule only in step 8.
  `AGENTS.md` and `README.md` listed `app.diagrams.net` as a place to edit later,
  which told every agent reading the contract the opposite of the rule. The
  mechanical grader that catches it by URL (#185) now runs on all three Draw.io
  cases that write a closing sentence, not one (#186).

- `scripts/eval.sh` is executable in a fresh clone. It was committed 0644,
  because git records that by default for a file authored on Windows, so the
  command `evals/README.md` documents answered `Permission denied`. A test now
  fails if any committed `.sh` loses the mode git stores, naming the file and
  the `git update-index --chmod=+x` that fixes it - the working-tree bit says
  nothing on Windows, so the stored mode is the only thing worth checking
  (#181).

- The four `stays-manual` eval cases run again. `context.scaffold_script` is the
  path to a script file, resolved against the case directory, not inline bash:
  every one of them inlined its fixture, so `claude plugin eval` refused the
  case with `path "mkdir -p eval-input ..." does not exist` before the agent
  started, and all four scored 0 without ever testing what they exist to test —
  that `learn-*` and `apply-*` never fire on their own. Each fixture now lives
  in a `scaffold.sh` beside its `case.yaml`, and a test refuses an inlined,
  missing, misplaced or CRLF scaffold, since `bash` fails on the `\r` and a
  Windows clone would otherwise produce one (#133).

- `scripts/eval.sh` no longer overrides a case's `runs:`. It forwarded its own
  default of 1 on every call, which would have flattened the three runs the
  generation and icon cases now declare to one. Without `--runs` it passes
  nothing, and a test fails if `--runs` is forwarded unconditionally again
  (#135).
- The eval summary no longer prints a score for a run that errored before the
  agent answered. Such a run still scores 0.10 to 0.33, because its
  `not_contains` graders pass on the empty reply - a session-limit failure read
  as a weak run rather than as no run at all. Errored runs now show `?`, the
  footer counts them, and the summary exits 1 (#135).

## [1.5.2] — 2026-09-19

### Fixed

- A leading UTF-8 byte order mark no longer makes a valid JSON file invalid.
  Windows PowerShell's `Set-Content -Encoding UTF8` writes one, so a spec saved
  that way was refused as "not valid JSON", which is the one thing it certainly
  was. One mark is ignored — and only one, at the very start, so a file that
  really is malformed stays malformed — by a shared reader every entry point
  uses: both builders' specs, scenes, libraries, the validator, and the style
  override, findings and record files that already stripped one separately.
  Unicode in labels is untouched and a BOM-bearing spec builds a byte-identical
  diagram to the same spec without one (#156).
- Excalidraw frame membership follows the spec's `parent` rather than whether
  an element happens to fit inside its node's routing box. A free icon caption
  or a sublabel sits outside that box by construction, so it used to lose the
  frame its node declared, while a node that merely overlapped a framed one
  gained it; a scope nested in a frame gave its contents no membership at all.
  Everything a node or a nested scope draws now moves with the frame, an edge
  joins only when both ends are in it, and a frame parented to a frame — which
  Excalidraw does not support — is reported under `notes` (#158).
- The two supported Windows render helpers, `render-drawio.ps1` and
  `render-excalidraw.ps1`, are thin adapters over the tested Node renderers
  rather than second implementations of export, browser discovery and
  screenshotting. Both tested only whether a file existed at the output path, so
  an exporter that produced nothing was reported as `rendered` over whatever
  image was already there, with exit 0 — and the Excalidraw one then deleted the
  good SVG. A failed render now exits non-zero, never says it rendered, leaves
  the previous output byte-identical, and leaves an SVG behind when it was the
  PNG rasterisation that failed. Every documented parameter still maps to one
  renderer flag; `-DrawioExe` defaults to discovery, and a run that finds no
  browser exits 1 saying so rather than 0 (#157).
- A layout or style value set explicitly to null takes the builder's default in
  both engines, as it is documented to and as leaving the field out does, rather
  than being spread over that default: `colPitch: null` no longer collapses
  every column onto one another, and `nodeWidth: null` no longer draws a node
  with no width. A finite coordinate whose layout arithmetic overflows is
  refused before anything is drawn, naming the field responsible, instead of
  being written out as `pageWidth="Infinity"` or as the null JSON has to use
  for a number it cannot hold; no non-finite geometry reaches a file (#153).
- Draw.io validation checks that the file is well-formed XML before it checks
  anything else, over the wrapper and over each compressed page once decoded,
  so a mismatched or unclosed tag, a repeated attribute, an unquoted value or a
  raw ampersand is a failure naming the line and column instead of a clean PASS
  recovered from by a forgiving tag scanner. A declaration and comments around
  the root are XML and now pass, where the two wrapper string checks they
  replace refused them (#155).
- Excalidraw validation checks the shape of a document, its elements, bindings,
  points and embedded files before measuring any of them, so a malformed scene
  or library comes back as an ordinary structured failure naming the field
  instead of a stack trace with no result, one bad file no longer costs a batch
  the files after it, and a non-numeric width or height is an error rather than
  the same warning a legitimately zero-width arrow gets (#154).

## [1.5.1] — 2026-09-19

### Fixed

- A downloaded Excalidraw library is parsed in a staging file beside the target
  and only then put in place, so a malformed `browse --install --force`
  replacement leaves the installed library and the registry byte-identical
  instead of destroying a working library and breaking icon search (#152).
- `learn --help` prints the usage instead of performing the learn and replacing
  your style record; both engines now reject unknown flags, missing and repeated
  values, stray arguments, missing source files and incompatible modes before
  reading or writing anything (#151).

### Security

- The Excalidraw preview SVG no longer carries anything a scene file put there:
  colours, numbers, the fill pattern id and the image data URL are checked
  against a grammar instead of interpolated, so a crafted scene can no longer
  write its own attribute or `<script>` into a preview that runs when the file
  is opened in a browser (#150).

## [1.5.0] — 2026-09-18

### Added

- `excalidraw build --seed N` builds the same scene byte for byte on every run (#119).
- `icon --compact` in both engines answers an icon search in one line under 1KB; the skills use it (#117).

### Changed

- The Excalidraw skill and its largest pattern now read 10,484 bytes, down from 11,891 (#137).

## [1.4.0] — 2026-09-18

### Added

- The Excalidraw validator warns when an arrow runs through a node it does not
  connect, and `build-diagram` lists each one under `crossings` by spec ids,
  e.g. `edge a->c crosses node b` (#125).

### Changed

- The 36 bundled Excalidraw libraries are committed as compact JSON, 11.2 MB
  instead of 21.1 MB with every parsed value unchanged, and
  `index-libraries.mjs --build` compacts a library before indexing it (#118).
- The plugin manifest declares `./skills/` as its skills path instead of the
  whole repository, so `claude plugin eval` no longer warns that `evals/`
  overlaps it (#138).

### Fixed

- `release.mjs draft` accepts a model answer with CRLF line endings, fenced or
  not, and writes it to the changelog as LF (#121).

## [1.3.0] — 2026-09-18

### Fixed

- Draw.io rendering on Linux uses `xvfb-run` when `DISPLAY` names a local X
  server whose socket is not there, as inside a sandbox or container, instead
  of exporting nothing; a failed page now says why (#113)
- Excalidraw PNG rendering on Linux prefers a packaged Chrome or Edge to
  Chromium, and Ubuntu's snap `chromium-browser` wrapper comes last; a failed
  render drops Chromium's start-up chatter from its message and, when the
  browser could not nest its own sandbox, says to retry with `--no-sandbox` (#113)
- Both builders create a missing output folder instead of failing with a stack
  trace (#113)

### Changed

- Both drawing skills read at most 12,000 bytes before the chosen example,
  down from 34,621 (Draw.io) and 46,646 (Excalidraw): `SKILL.md` keeps one
  short workflow and a pattern selector, and editing, icons, logos, libraries
  and rendering move to `references/` behind a named condition (#113)
- Both skills draw instead of asking when the request already names the
  components and flows, treat a product the user did not name as a stated
  assumption, report under fixed headings (File, Assumptions, Icons,
  Validation, Render, Deviations) with the render as it happened, write the
  spec next to the output, and never send the user to the hosted Draw.io
  editor (#113)
- The eval cases load under `claude plugin eval` (schema 1.1), carry the
  engine in their names, and expect the marks that are bundled today (#113)

## [1.2.1] — 2026-09-18

### Fixed

- A test callback that returns a promise fails instead of counting as passed
  before its assertions ran; the three suites share one harness, and the
  library-verification test settles before it asserts (#114)
- `excalidraw build`, `analyze`, `validate` and `icon` refuse an unknown flag,
  a missing value or a stray file with exit 2 in one line, as the Draw.io
  commands do, and name a missing or malformed file without a stack trace (#116)
- Both builders refuse a spec whose numbers are not usable — a string
  coordinate, a size of 0 or less, a boundary spanning under one cell — naming
  each field, instead of writing `NaN` or negative geometry; a Draw.io node or
  boundary without `col` or `row` is drawn at 0, as in Excalidraw (#115)

## [1.2.0] — 2026-09-18

### Added

- Releases are cut by two workflows: `release prepare` bumps both manifests,
  dates `[Unreleased]` (drafting it with a model only when empty) and opens a
  `release/vX.Y.Z` pull request; merging it tags and publishes a GitHub Release
  with that section as its notes (#88)
- The 3,092 `brands` marks are reviewed on record, with a record that states
  what a catch-all review can confirm, and every pack must now have one (#72)
- A discontinued, renamed, absorbed, acquired or archived product carries a
  `status`: `find-icon` shows its caveat and successor, a build lists it under
  `icons.lifecycle`, and the drift check lists facts a year old; twelve
  products are recorded as of 2026-09-16 (#83)
- Every shipped mark in the 14 curated packs is reviewed on record, and every
  pack but the `brands` catch-all must now have a review record (#81)
- Every shipped AWS and Google Cloud mark is reviewed on record in
  `reviews/aws.json` and `reviews/gcp.json`, and the review test covers every
  pack with a record (#73)
- The quarterly drift check now covers the 45 `local-files` sources: a
  project logo redrawn or gone upstream, a changed licence file, and a
  repository newly archived, dormant or moved are reported, against the
  `upstreamRepo` state each source now records (#74, #82)
- Every set of packs sharing one exact icon title carries a judgement row
  in the resolver answer key, and a test fails when a new tie appears that no
  row covers (#75)
- Every exact icon count a doc quotes is checked against the catalog, the
  Excalidraw library index and the two answer keys, and the failure names the
  value to write (#78)
- Draw.io ids that draw identical artwork name each other: the catalog's
  `sameArtworkAs`, shown by `find-icon`, and a build reports nodes that use
  different ids for the same picture under `sameArtwork` (#77)
- Learned Draw.io style can change what gets drawn: `/apply-drawio-style` turns
  findings into a per-install override of named tokens and edge kinds that
  every CLI build merges in, `--defaults` ignores and `--print-style` shows (#89)
- Learned Excalidraw style can change what gets drawn too:
  `/apply-excalidraw-style`, `excalidraw findings`/`apply`, and `excalidraw
  build --defaults`/`--print-style` work as Draw.io's do, on one override layer
  both engines share (#90)
- Excalidraw can use all shared Draw.io marks via `drawio:<pack>/<slug>` or as
  a name-match fallback, embedded with provenance (#17)
- A 362-query icon-resolution answer key guards against confident wrong
  matches and rank-1 precision regressions (#15)
- Weekly/quarterly checks catch a removed or drifted upstream icon source and
  open an issue (#10, #9)
- Every committed Draw.io library is proven to load the way Draw.io itself
  reads one; GCP's masked/filtered legacy marks render correctly (#12, #13)
- Apache Iceberg, Pinot and Beam ship real icons from the ASF's own licensed
  originals (#11)
- Every shipped Azure mark is reviewed against its caption, with the review on
  record (#18)
- JAX, Flax, LightGBM, CatBoost, Metaflow and SigNoz ship their own
  project-licensed logos; nine more products catalogued on-demand with a
  recorded licence finding (#20)
- 123 products a modern data/ML/platform stack uses now all resolve — 38 ship
  their artwork, the rest are catalogued on-demand with the blocking licence
  named (#20)
- QuickSight resolves under the name AWS renamed it to; Aqua Security promoted
  out of the catch-all (#20)
- Teleport, Argo CD, Playwright and dlt get icons from sources already pinned
  in the repo, no new licence needed (#20)
- `excalidraw render` writes a real PNG on any OS using a local Edge, Chrome or
  Chromium (#39)

### Changed

- Naming a stack in a spec’s `context.packs` now settles an exact-title tie.
  Azure and `primitives` both ship a mark titled Monitor, and neither could be
  drawn unattended, because the context bonus sat below the margin a tie needs.
  A runner-up inside the named packs still settles nothing (#75)
- `docs/status.md` records what is done on main, what is left and in what
  order, dated, with every issue outcome reconciled against the repository
- Both engines share one backup and retention implementation, keeping their
  existing imports and generated output (#97)
- The AWS pack is rebuilt from Amazon's official July 2026 icon package: 311
  icons, up from 243, embedded verbatim and pinned by sha256 (#8)
- The AgentCore icon's five raster-only feature marks shrink from 4.65 MB to
  73 KB via a dependency-free area-average resampler (#7)
- 66 products are promoted from the generic `brands` catch-all into their
  proper curated packs (#19)
- Seven on-demand marks (Hudi, Samza, ActiveMQ, ZooKeeper, Crossplane, Flux,
  Open Policy Agent) now record why their official artwork can't ship (#11)
- The artwork licence bar is explicit: permissive licences ship, copyleft
  (MPL/LGPL/GPL/AGPL/SSPL/BUSL) does not, with two named brand-policy
  exceptions (#20)
- A vendor's published logo policy is checked ahead of the repository licence
  it happens to live in, in both directions (#20)
- `tests/icon-queries.json` grew to 492 rows; rank-1 precision is 96.4%, up
  from 94.5% (#20)
- Rebuilding a diagram no longer piles up unlimited backups — both builders
  keep the newest five plus the oldest and prune the rest, `--keep-backups N`
  (#49)

### Removed

- The `changelog.d/` fragment system, its CI gate and the `skip-changelog`
  label (#32) — entries are written directly into this file's `[Unreleased]`
  section again, as before #32. The fragment mechanism solved real PR
  conflicts, but the folder, naming scheme, issue-linking regex and assembly
  tool were more apparatus than a project this size needs.

### Fixed

- `databases/vespa` and `databases/nebula` no longer draw Piaggio's Vespa
  scooter and the nebula.tv streaming service; both are on-demand Vespa.ai and
  NebulaGraph entries, and `Red Hat OpenShift` and `Mailchimp` are spelled as
  their owners spell them (#81)
- Twelve AWS and ten Google Cloud captions their file names mangled read as
  the product is named: `AWS X-Ray`, `AWS re:Post`, `Identity-Aware Proxy`
  and the rest; ids and upstream spellings still resolve (#73)
- A wide wordmark is no longer drawn as a hairline. A lockup's short side now
  clears a third of the 78px footprint and its long side never passes twice it,
  so Metaflow's 6:1 mark is 156x26 instead of 78x13. Nine marks are redrawn;
  no artwork byte and no payload digest changes (#76)
- `docs/drawio-icons.md` no longer understates the Draw.io answer key: it
  claimed 375 queries and 28 that must come back flagged, where the file held
  neither number, and a test now keeps the sentence honest (#78)
- An on-demand icon with no pinned artwork file no longer hands back a
  `fetch-logo --url <logo URL from ...>` command no one can run: catalog rows
  say `artwork: "pinned"` or `"none pinned"`, only the 36 pinned entries carry a
  command, and `find-icon`, the build report, `--list-packs` and `pack-index.md`
  tell the two apart (#84)
- `build-packs` refuses a mark whose every fill, stroke and gradient stop is
  white, the dark-background half of a logo pair that draws an empty tile on a
  light canvas, and `--verify` checks every committed payload for it (#85)
- The repository-wide checks read the files git says are ours - tracked, plus
  new ones that are not ignored - instead of walking the working tree past
  three hand-written skip lists, so a local agent install in the repository
  root no longer fails the docs-link and redaction guards on a stranger's
  Markdown
- The 12 Azure review contact sheets are untracked: 6.3 MB that `.gitignore`,
  `package.json` and two docs all described as not being in the repository,
  and a check now fails on any tracked file gitignore excludes
- `icon-build.mjs` no longer carries a raw NUL byte, which made every diff and
  grep treat the file as binary; the two tar type bytes it compared against
  were unreachable anyway
- A spec naming an icon by its exact catalog id now draws that id's own mark:
  `<pack>/<slug>` is looked up as an id, not passed through text search, which
  drew another product's mark for 752 of the 4,843 committed ids (#95)
- A fetched logo is sized from the root `<svg>` element's own attributes, so a
  child `<rect>` or a `stroke-width` can no longer set its aspect, and both
  engines now read the same bytes the same way (#96)
- An invalid installer argument is refused before any adapter is written, a
  prototype-key command is a usage error rather than a crash, and an unknown
  test suite or flag is rejected (#97)
- The docs no longer show stale CLI examples or overstate what a preview
  needs, and the README introduction is shorter (#97)
- The Excalidraw library README links to `docs/excalidraw-libraries.md`
  instead of a page that no longer exists, and the docs link check now reads
  first-party Markdown inside library folders (#87)
- A plugin update no longer wipes what the learning skills learned: records,
  source lists and notes live in `~/.arkitect/` (`ARKITECT_HOME`), outside the
  plugin (#89)
- Long file-type extensions render readably instead of shrinking to 5.65px
  (#14)
- Draw.io `validate`/`build`/`analyze` no longer misread a flag's value as a
  file, or silently skip an unchecked page (#37)
- `contact-sheet.mjs --png` no longer leaves a Chrome profile (cookies,
  history) behind in the skill directory (#44)
- The npm package is trimmed from 106 MB/153 MB to 16 MB/47 MB packed/unpacked
  by excluding local-only caches and profiles (#38)
- A spec naming a missing node, parent or edge endpoint is refused before
  anything is written, in both engines (#36)
- Two rebuilds in the same second no longer overwrite each other's backup
  (#35)
- A name fragment (`tempo`, `cube`, `active directory`) no longer resolves
  confidently to an unrelated product (#21)
- A non-square icon no longer stretches to a square cell; size now fits the
  longest side
- Excalidraw's name-only fallback no longer draws an unrelated product;
  unresolved names become a reported placeholder instead (#22)
- gRPC and Memcached icons render again after their embedded SVG's dropped
  namespace declarations were restored
- A broken SVG icon payload can no longer pass validation; every payload is
  now parsed by a strict XML checker (#33)
- gRPC renders in its brand colour instead of black, via a new `paint: tint`
  flag for single-colour devicon marks (#31)
- Draw.io edges no longer route straight through an icon's caption; `validate`
  warns on any route that still crosses one (#45)
- `doctor` finds Draw.io Desktop the same way `render` does, instead of
  checking 4 hard-coded paths (#46)
- The documented fresh-clone test count is checked by the suite itself instead
  of drifting silently across 4 files (#47)
- An unknown node/edge `kind` (a typo) is named in the build report instead of
  silently drawing a fallback with no trace (#48)
- The committed worked examples are proven to match a fresh build from their
  spec: the Draw.io starter byte for byte, the Excalidraw examples element by
  element through a projection that drops ids, seeds, nonces, timestamps and
  index keys (#50)
- `AGENTS.md` and both engine `SKILL.md` files no longer contradict each other
  on icon-search order, spec-vs-hand-written-XML, or the render/commit policy
- The Draw.io icon search's own hint no longer suggests a command that prints
  base64 icon bytes into an agent's context
- `pack-index.md` and `ATTRIBUTION.md` are regenerated after drifting out of
  sync with the current icon catalog
- The bundled-icon count no longer drifts independently across `plugin.json`,
  `marketplace.json`, `package.json` and the installer's adapter text
- `learn-excalidraw-style/SKILL.md` no longer contradicts itself about whether
  the shipped style record already carries real evidence
- A Draw.io search, `--cell` and a build size a shipped mark at its library
  cell, so Restate is placed at 78x69 instead of 78x71 (#80)

## [1.1.0] — 2026-09-12

Eighteen Draw.io icon packs instead of one AWS palette, and a resolver that says
when it is not sure.

### Added

- **Seventeen new icon packs**, ~4,500 new marks, built by `build-packs.mjs`
  from `assets/libraries/sources.json` — a pinned manifest where every upstream
  carries an exact version or a recorded sha256.
  - Vendor sets, embedded verbatim: `azure` (638), `gcp` (249).
  - Curated: `data-platforms`, `databases`, `ai-frameworks`, `ml-training`,
    `streaming-orchestration`, `observability`, `devops`, `security-identity`,
    `github`, `saas-collab`, `languages-runtimes`.
  - Generated from Lucide and Octicon glyphs: `agents` (33 agent-architecture
    concepts), `primitives` (43 generic concepts), `file-types` (35 document
    sheets badged with an extension).
  - `brands` (3,158) as a catch-all, ranked strictly below every curated pack.
- **Pack-aware resolution.** `find-icon.mjs` ranks across every pack, gains
  `--list-packs`, `--pack` and `--context`, and returns a confidence verdict
  with alternatives instead of always handing back its best guess.
- **Spec-level icon steering.** `context.packs` on a spec biases ties toward the
  stack being drawn; `pack` on a node pins it outright.
- **On-demand catalogue entries.** 69 products whose marks carry no
  redistribution licence are catalogued with a URL, a licence note and the exact
  `fetch-logo` command — and no bytes. `build-diagram.mjs` refuses to draw them
  rather than substituting another product's mark.
- **Contact sheets** for every pack, committed as PNGs, because no structural
  check can notice that a service is wearing the wrong artwork.
- `contact-sheet.mjs` and `write-pack-docs.mjs`; `arkitect drawio packs` and
  `arkitect drawio sheets`.
- `references/pack-index.md` and `assets/libraries/ATTRIBUTION.md`, both
  generated from the catalog so they cannot drift from what shipped.

### Changed

- **Icon titles are readable.** `Arch Amazon-Route-53 64` is now
  `Amazon Route 53`. The old palette captions, plural forms and acronyms are all
  kept as aliases, so `s3`, `data factory` and
  `Arch Amazon-Simple-Storage-Service 64` all still resolve.
- `icon-catalog.json` is pack-aware: namespaced ids, per-icon licence and
  source, and `bytes: committed | on-demand`. Still metadata only.
- `arkitect drawio library` is now `arkitect drawio packs`.

### Removed

- `AWS-v1.drawio` and `AWS-icons.merged.drawio` were content-identical, and
  `AWS-icons.drawio.xml` was a 237-entry subset missing the six AgentCore
  icons. One survives as `aws.drawio` with its artwork untouched; deleting the
  other two reclaims 8.8 MB, which nearly pays for everything added above.
- `extract-library.mjs`, which verified that two AWS palettes byte-matched.
  `build-packs.mjs --verify` checks what matters now: that every committed
  library still matches the manifest it was built from.

### Fixed

- Simple Icons lists "Terraform" as an alias of OpenTofu, which put a fork one
  point behind the real product. The catch-all no longer carries names a curated
  pack already owns.

## [1.0.0] — 2026-09-08

First public release. Two diagram engines, one contract, no dependencies.

### Draw.io

- Native `.drawio` generation from a JSON spec: grid layout, boundaries,
  five connector kinds, an auto-generated legend, collision-free placement.
- A 243-entry AWS Architecture Icons palette, searchable by product name, with
  duplicate titles disambiguated by index, dimensions and payload hash.
- Real product logos for non-AWS components: fetched from a URL you name,
  transparency-checked, embedded in the cell rather than linked.
- A structural validator and a page-scoped analyzer that never pulls XML or
  labels into context.
- PNG rendering through Draw.io Desktop, with the 1-based `--page-index`
  off-by-one corrected.

### Excalidraw

- Native `.excalidraw` generation with every arrow bound at both ends,
  boundaries sized from their contents, and seven connector kinds.
- 36 bundled icon libraries — 1,162 items, all native vector geometry — covering
  AWS, Azure, GCP, Snowflake, the data-platform stack, DevOps tooling and
  general IT logos, with numbered contact sheets for the 239 unnamed items.
- Icons built from real logos: `--trace` converts a flat SVG into native
  Excalidraw geometry, holes and fill rules included.
- The public library catalogue, searchable and installable from the command
  line.
- An honest placeholder for anything unresolvable, named in the build report.
- A dependency-free SVG renderer that reproduces the hand-drawn stroke, plus PNG
  rasterisation through headless Edge or Chrome.
- Excalidraw in Docker: the official image, read-only, no backend, nothing
  uploaded.

### Both

- A learned house style per engine, every rule carrying its evidence count and
  confidence, with defaults marked as defaults.
- Two user-invoked learning skills that fold your own diagrams into the record —
  merging rather than replacing, and lowering confidence on contradiction.
- Structural-statistics-only style records: no labels, page names, paths or image
  payloads, enforced by a test.
- `bin/arkitect.mjs`: one command surface over both engines, plus `doctor` and
  `install`.
- Agent adapters for Claude Code (a 4-skill plugin), Codex, Cursor, OpenCode,
  GitHub Copilot, Antigravity and Pi, generated with the install path baked in.
- An offline test suite of 118 checks across both engines and the toolkit,
  including a redaction check that fails the build if anything from a
  reference diagram leaks into the repository.
