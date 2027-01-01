#!/usr/bin/env node
// Print the spec a .drawio file was built from, to change and rebuild (#388).
// Draw.io Desktop rewrites agent="arkitect-drawio" on save and keeps the spec.
import { specCli } from './lib/spec-cli.mjs';
import { specOf, isArkitectDrawio, withEdits } from './build-diagram.mjs';
import { loadStyleOrWarn, resolveStyle } from './lib/style-tokens.mjs';
import { readDiagram, noDiagramIn, SVG_ROOT } from './lib/drawio-core.mjs';

// An SVG with no diagram in it reads as the SVG's own markup: a picture holding nothing, as a PNG does.
const read = (file) => {
  const { text, image } = readDiagram(file);
  return image || !SVG_ROOT.test(text.slice(0, 4096)) ? { text, image } : { text: '', image: 'svg' };
};
const savedSince = (text) => !/<mxfile\b[^>]*\bagent="arkitect-drawio"/.test(text.slice(0, 4096));
const fold = (text, defaults) => withEdits(text, { style: defaults ? resolveStyle() : loadStyleOrWarn(false) });
process.exit(specCli(process.argv.slice(2), { specOf, fold, savedSince, isOurs: isArkitectDrawio, kind: 'drawio', noneIn: noDiagramIn, read }));
