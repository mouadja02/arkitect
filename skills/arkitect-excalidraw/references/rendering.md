# Rendering and the real app

Read this when a render fails or looks off, when the user wants the diagram as
an image in a README, or when they want to see or edit the scene in Excalidraw
itself. The everyday command is in `SKILL.md`
step 7. Paths are relative to the skill; scripts are in `scripts/`.

## The preview

```bash
node scripts/render-excalidraw.mjs "path/to/architecture.excalidraw" --out-dir .analysis/renders --width 2200
node scripts/render-excalidraw.mjs "path/to/architecture.excalidraw" --out preview.png
node scripts/render-excalidraw.mjs "path/to/architecture.excalidraw" --format svg --out preview.svg
```

`--out-dir` writes `<name>.png` with a local Edge, Chrome or Chromium, on any OS;
pin one with `--browser` or `ARKITECT_BROWSER`. With none installed it says so and
exits 1: install one, or fall back to `--format svg`, which needs no browser, and
say that you could not look at a PNG. Inside another sandbox or a container the
browser may be unable to build its own sandbox; the error then says so and
names `--no-sandbox`, which is the diagnosed failure that flag exists for. `--out` picks the format by extension. The
Windows helper `./scripts/render-excalidraw.ps1 -Path … -OutDir …` keeps its
parameters and is a thin adapter over this renderer, so browser discovery and
`ARKITECT_BROWSER` are the same here as there. A PNG that does not come out
exits non-zero, leaves the previous preview untouched and writes the SVG instead,
rather than reporting a stale image as rendered (#157).

The PNG is geometry-faithful, not pixel-faithful: Excalidraw's fonts are not
installed outside the app, so text is substituted and runs a little wide, and
fills are flat. Judge layout from it, not typography. An SVG is not a preview
in that sense at all — it is markup, which you read rather than see, so it
settles nothing about spacing, collisions or how the diagram reads. `--style clean`
(`-Style clean` in the PowerShell helper) drops the hand-drawn stroke and is
easier to read when the question is whether something collides.

For a README, add `--embed`: with `--format svg` (or a PNG) it writes
`<name>.excalidraw.svg`, the preview holding the scene byte for byte, as the
app's own export with "Embed scene" writes one. GitHub shows it; dropped onto
the app or the local container it opens as the scene; `spec`, `analyze` and
`validate` read it. The picture keeps the preview's substituted fonts and flat
fills; the scene inside is exact. It is a deliverable the user asked for, so it
goes where they say, not into `.analysis/`.

## The local container

The ground truth for appearance: the real app, the real fonts, the real renderer.
Open it when the user wants to see or edit the real thing, and before claiming a
scene looks right in Excalidraw itself. It needs Docker. `<skill>` below is this
skill's folder, as `SKILL.md` names it, so each command runs from the project.

```bash
docker compose -f "<skill>/../../docker/docker-compose.yml" up -d     # http://127.0.0.1:3000
docker compose -f "<skill>/../../docker/docker-compose.yml" down
```

Once it is up, open that address (`open` on macOS, `xdg-open` on Linux,
`Start-Process` in PowerShell) and drag the `.excalidraw` file onto the canvas.
Built icons are a library to drag in too,
`~/.arkitect/excalidraw/icons/house.excalidrawlib` (under `$ARKITECT_HOME` when
set). On Windows a helper does these steps:

```powershell
& "<skill>/scripts/excalidraw-docker.ps1" -Open -Path scene.excalidraw
& "<skill>/scripts/excalidraw-docker.ps1" -Library   # reveal the house icon library
& "<skill>/scripts/excalidraw-docker.ps1" -Status    # also -Up, -Down
```

It is the same static app as excalidraw.com, served on 127.0.0.1 under a policy
that lets the page reach the container only, so the app's Share, collaboration
and AI tools cannot upload anything drawn. Scenes live in the browser and in
the files on disk. Two
consequences: there is no server-side save (the `.excalidraw` file is the source
of truth), and the app cannot open a file off the disk by itself, which is why
the file is dragged in; `-Open` reveals it in Explorer for that.

## Renders and pull requests

A render of a real or user scene stays local — never commit it, never attach it
to a PR, never upload it. The one exception is an `--embed` image the user asked
for, committed to their own repository. The committed template PNGs under `assets/templates/`
are the only renders that belong in the repository; refresh them in the same PR
whenever generator output changes (see `docs/maintenance.md`).
