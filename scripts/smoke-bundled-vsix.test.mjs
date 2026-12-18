import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parseSmokeArgs, smokeVersionPreload } from './smoke-bundled-vsix.mjs';

describe('bundled smoke version', () => {
  it('keeps stable and the optional positional VSIX by default', () => {
    expect(parseSmokeArgs([])).toEqual({ version: 'stable', requestedVsix: undefined });
    expect(parseSmokeArgs(['build/test.vsix'])).toEqual({ version: 'stable', requestedVsix: 'build/test.vsix' });
  });

  it('accepts an exact version with either the default or explicit VSIX', () => {
    expect(parseSmokeArgs(['--vscode-version=1.93.0'])).toEqual({ version: '1.93.0', requestedVsix: undefined });
    expect(parseSmokeArgs(['build/test.vsix', '--vscode-version', '1.93.1']))
      .toEqual({ version: '1.93.1', requestedVsix: 'build/test.vsix' });
  });

  it('rejects incomplete or repeated version options', () => {
    for (const args of [['--vscode-version'], ['--vscode-version=1.93'], ['--vscode-version=stable'],
      ['--vscode-version=1.93.0', '--vscode-version=1.93.1']]) {
      expect(() => parseSmokeArgs(args)).toThrow(/--vscode-version/);
    }
  });

  it('rejects unknown options and extra VSIX paths', () => {
    expect(() => parseSmokeArgs(['--other'])).toThrow(/Unexpected argument/);
    expect(() => parseSmokeArgs(['one.vsix', 'two.vsix'])).toThrow(/Unexpected argument/);
  });

  it('reports the extension host version and fails an exact-version mismatch', () => {
    const messages = [];
    const context = { require: () => ({ version: '1.93.1' }), console: { log: (text) => messages.push(text) } };
    runInNewContext(smokeVersionPreload('stable'), { ...context });
    runInNewContext(smokeVersionPreload('1.93.1'), { ...context });
    expect(messages).toEqual(['smoke: running VS Code 1.93.1', 'smoke: running VS Code 1.93.1']);
    expect(() => runInNewContext(smokeVersionPreload('1.93.0'), { ...context })).toThrow(/expected VS Code 1\.93\.0/);
  });
});
