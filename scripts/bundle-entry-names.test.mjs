import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bundleEntryNames } from './bundle-entry-names.mjs';

describe('bundle entry names (package-bundle)', () => {
  it('keeps an entry that follows a comment line', () => {
    const config = "entryPoints: {\n  extension: 'src/extension.ts',\n  // a note about the next entry: it runs as a hook\n  'image/shim': 'src/image/shim.ts',\n  'a/b': X, /* block */ 'c/d': Y,\n},";
    expect(bundleEntryNames(config)).toEqual(['extension', 'image/shim', 'a/b', 'c/d']);
  });

  it('packages every entry the real esbuild config builds, the image decode worker included', () => {
    const config = readFileSync(new URL('../esbuild.config.mjs', import.meta.url), 'utf8');
    const names = bundleEntryNames(config);
    expect(names).toContain('content/ImageDecodeWorker');
    // v0.9.111 (presence-only design §3.4): the native image guard shim is gone from the build.
    expect(names).not.toContain('image/nativeImageGuardShim');
    // Each key line in the block is one entry; none is dropped by the parser.
    const block = config.match(/entryPoints:\s*\{([\s\S]*?)\}/)[1];
    const keyLines = block.split('\n').filter((line) => /^\s*'?[\w./-]+'?\s*:/.test(line));
    expect(names).toHaveLength(keyLines.length);
  });

  it('returns undefined for a config without an object-form entryPoints', () => {
    expect(bundleEntryNames("entryPoints: ['src/extension.ts'],")).toBeUndefined();
  });
});
