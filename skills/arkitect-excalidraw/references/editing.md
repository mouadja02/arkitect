# Editing an existing scene

Read this before changing an `.excalidraw` file you did not just build, or
before writing any scene JSON by hand. Paths are relative to the skill; scripts
are in `scripts/`.

## Built by Arkitect: change its spec and rebuild

A scene Arkitect built carries its spec. Print it, change it, rebuild over the
scene; the builder keeps the style, routing, bindings and icons, and backs the
scene up:

```bash
node scripts/spec.mjs "<file>" --with-edits > edit.spec.json   # exit 1: no spec, read on
node scripts/build-diagram.mjs edit.spec.json --out "<file>"
```

`--with-edits` folds in what someone moved or relabelled in the app, and lists
what it could not carry. Put an added element in the spec; if it lists a colour
or size, edit in place instead. Give the build `--defaults` only if `spec.mjs`
had it too.
A rebuild draws library icons solid. Where the scene drew them hatched, `notes`
say which `fillStyle` keeps them: put it on every icon node and rebuild.

To switch engines, build the printed spec with the other engine's builder; its
report lists what it draws differently (#440).

## Never load the whole file

A scene with embedded images runs to megabytes of base64. Summarize it instead:

```bash
node scripts/analyze-excalidraw.mjs "<file>"            # structure and style tokens
node scripts/analyze-excalidraw.mjs "<file>" --cells    # a geometry row per spec entry, no text
node scripts/analyze-excalidraw.mjs "<file>" --images   # embedded image inventory
node scripts/analyze-excalidraw.mjs "<file>" --find "Checkout API"   # the shape a name belongs to
```

When the request names a component, `--find` gives the full id of its shape
(the box a label is bound to, or the mark a caption is grouped with); `--cells`
ids are shortened. Then make a targeted edit and re-validate with
`validate-excalidraw.mjs`.

## Back it up first

`build-diagram.mjs` backs up for you. Any other route means one command before
the first write:

```bash
node scripts/backup.mjs "<file>"      # --keep-backups N, 0 keeps all
```

It writes the same timestamped sibling the builder does and prunes to the same
retention. In your own code, `backupExisting()` from
`scripts/lib/excalidraw-core.mjs`.

## Keep bindings two-sided

An arrow and the shape it binds to each list the other. `repairBindings()` in
the core library fixes imported content; the validator fails a scene where one
side is missing.

## Match the scene, not the guide

If the existing diagram uses `roughness: 0` and sharp corners, or hatched
icons, so does your addition. Icons too: a scene of plain shapes stays plain,
and a new product is a plain shape even when it has a bundled mark. Offer the
icon in the report as a note, never in the scene. Say in the report that you
followed the file rather than the guide.

## Hand-written JSON

A narrow exception: only when the spec format genuinely cannot express what you
need, or for a targeted edit like this one — never the way a new scene gets
built. Read `excalidraw-format.md` first, particularly the parts about relative
arrow points and two-sided bindings.
