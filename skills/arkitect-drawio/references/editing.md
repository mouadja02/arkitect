# Editing an existing diagram

Read this before changing a `.drawio` file you did not just build, or before
writing any XML by hand. Paths are relative to the skill; scripts are in
`scripts/`.

## Built by Arkitect: change its spec and rebuild

A file Arkitect built carries its spec. Print it, change it, rebuild over the
file; the builder keeps the style, routing and icons, and backs the file up:

```bash
node scripts/spec.mjs "<file>" --with-edits > edit.spec.json   # exit 1: no spec, read on
node scripts/build-diagram.mjs edit.spec.json --out "<file>"
```

`--with-edits` folds in what someone moved or relabelled in an editor, and lists
what it could not carry. Put an added cell in the spec; if it lists a colour,
size or route, edit in place instead. Give the build `--defaults` only if
`spec.mjs` had it too.

To switch engines, build the printed spec with the other engine's builder; its
report lists what it draws differently (#440).

## Never load the whole file

Reference pages run 4–7 MB because of embedded images; loading one wholesale
blows the context.

- With the Draw.io MCP server, call `list_pages` first for the page inventory.
  `get_page`/`set_page` are only safe when the page is small.
- For anything large, work page-scoped with the local scripts (pages are 0-based):
  ```bash
  node scripts/analyze-drawio.mjs "<file>" --page 0 --cells --labels  # ids, edges, labels, geometry
  node scripts/analyze-drawio.mjs "<file>" --page 0 --images  # embedded image inventory
  node scripts/analyze-drawio.mjs "<file>" --find "Checkout API"  # the cell a name belongs to
  ```
  `--cells --labels` answers "what connects to what": each row has its label,
  and an edge its `src` and `tgt`; an edge's own caption is the row under it.
  A bare `--cells` has no labels. When the request names a component, `--find`
  gives its full id, page and geometry; never guess an id from `--cells`. Then
  make a targeted edit and re-validate with `validate-drawio.mjs --page N`.
- `cat`, `head`, `sed` and `grep` on the file are a whole Read by another name:
  an image cell's label is empty and its `style` is the artwork, so `grep -o`
  on a cell prints it, and cutting the line afterwards is too late. Get a
  label from `--labels` or `--find`, never from the file.
- Never call `open_drawio_xml`, `open_drawio_csv` or `open_drawio_mermaid` on
  anything derived from the user's diagrams — those open the hosted editor and
  would send private architecture off the machine.

## Back it up first

`build-diagram.mjs` backs up for you. Any other route — MCP `set_page`, a script,
a hand edit — means one command before the first write:

```bash
node scripts/backup.mjs "<file>"      # --keep-backups N, 0 keeps all
```

It writes the same timestamped sibling the builder does and prunes to the same
retention. In your own code, `backupExisting()` from `scripts/lib/backups.mjs`.

## Match the file, not the guide

If the existing diagram uses rounded corners or a different palette, so does your
addition. Icons too: a file of plain boxes stays plain, and a new product is a
plain box even when it has a bundled mark (#366), whatever AGENTS.md §4 or
`validate`'s info line says about icons for named products. Offer the mark in
the report as a note ("`databases/redis` exists if you want the file moved to
icons"), never in the file. Say in the report that you followed the file.

## Hand-written XML

A narrow exception: only when the spec format genuinely cannot express what you
need, or for a targeted edit like this one — never the way a new diagram gets
built.

- Copy the exact style strings from `style-guide.md`.
- Embedded icons must use the comma-only data URI form
  (`data:image/svg+xml,<base64>`), because `;` terminates a draw.io style.
- Get an icon's cell, style or data URI straight into a file:
  `find-icon.mjs --cell databases/redis --label "Redis" --x 440 --y 340 > cell.xml`
  (or `--style`, `--data`; an id or a confident product name). Never read the
  bytes into the conversation.
- Embed, never link: a `remote-url` image breaks for everyone else and fails
  validation.
