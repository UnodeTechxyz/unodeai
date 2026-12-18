// The output names of esbuild.config.mjs's object-form entryPoints, read from its source text for package-bundle.mjs.
// v0.9.111: a line comment between two entries hid the next entry from the comma-anchored match, so its output was
// built but never packaged. Comments are removed first, then every `name:` key at the start of an entry is taken.

/** The keys of the first `entryPoints: { ... }` block, or undefined when the config has no object form. */
export function bundleEntryNames(configText) {
  const block = configText.match(/entryPoints:\s*\{([\s\S]*?)\}/);
  if (!block) return undefined;
  const body = block[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  return [...body.matchAll(/(?:^|,)\s*'?([\w./-]+)'?\s*:/g)].map((match) => match[1]);
}
