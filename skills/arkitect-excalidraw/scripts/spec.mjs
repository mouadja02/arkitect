#!/usr/bin/env node
// Print the spec a scene was built from, to change and rebuild (#388). It
// rides on the first node's customData, which the app keeps through a save,
// and on a copy's, so deleting that node keeps it (#408).
import { specCli } from '../../arkitect-drawio/scripts/lib/spec-cli.mjs';
import { specOf, changedSince, isArkitectScene, withEdits } from './build-diagram.mjs';
import { loadStyleOrWarn, resolveStyle } from './lib/style-tokens.mjs';
import { readSceneText, noSceneIn } from './lib/excalidraw-core.mjs';

const fold = (text, defaults) => withEdits(text, { style: defaults ? resolveStyle() : loadStyleOrWarn(false) });
process.exit(specCli(process.argv.slice(2), {
  specOf, fold, savedSince: changedSince, isOurs: isArkitectScene, kind: 'excalidraw', noneIn: noSceneIn, read: readSceneText,
}));
