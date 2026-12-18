import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { reviewedCredentialMetadata } from './cliCredentialMetadata';

// The boundary scan reads the whole source tree (about 2 s locally). On a CI runner it crossed the warm mutation
// worker's 5 s budget, so this file's baseline was not green there.
vi.setConfig({ testTimeout: 30_000 });

function productionSources(directory: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') result.push(...productionSources(absolute));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      result.push(absolute);
    }
  }
  return result;
}

describe('CLI credential/configuration read boundary', () => {
  const backendFile = 'src/backend/CodexBackend.ts';
  const metadataSource = readFileSync(backendFile, 'utf8');
  const metadata = (text: string, file = backendFile) => reviewedCredentialMetadata(
    ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true), file);

  it('admits the exact reviewed metadata sites only in the designated backend', () => {
    expect(metadata(metadataSource).size).toBeGreaterThan(0);
    expect(metadata(metadataSource, 'src/backend/Other.ts').size).toBe(0);
  });

  it('invalidates the metadata exception if home is read or aliased', () => {
    const publish = 'this.publishCodexControlHome(path.resolve(this.workspaceRoot, home));';
    expect(metadataSource.split(publish)).toHaveLength(2);
    for (const extra of ['readFile(home);', 'const copy = home;']) {
      expect(metadata(metadataSource.replace(publish, `${publish} ${extra}`)).size).toBe(0);
    }
  });

  it('invalidates the metadata exception if its publisher starts reading credentials', () => {
    const original = "this.controlFiles = [{ kind: 'codex-config'";
    expect(metadataSource.split(original)).toHaveLength(2);
    const changed = metadataSource.replace(original, `readFile(path.join(home, 'auth.json')); ${original}`);
    expect(metadata(changed).size).toBe(0);
  });

  it('does not admit a different home initializer or publication target', () => {
    for (const [from, to] of [
      ["environmentValue(environment, 'CODEX_HOME', process.platform) || path.join(", "environmentValue(environment, 'CODEX_HOME', process.platform) ?? path.join("],
      ['this.publishCodexControlHome(path.resolve(this.workspaceRoot, home))', 'this.publishCodexControlHome(home)'],
    ]) {
      expect(metadataSource.split(from)).toHaveLength(2);
      expect(metadata(metadataSource.replace(from, to)).size).toBe(0);
    }
  });

  it('pins each reviewed installation-location lookup and rejects a changed function or file', () => {
    for (const [file, count] of [
      ['src/backend/cliRuntime.ts', 4], ['src/backend/codexCliPath.ts', 1],
      ['src/backend/posixCliDiscovery.ts', 2], ['src/office/platform/PosixOfficeExport.ts', 1],
      ['src/office/platform/SystemFontPlatform.ts', 1],
    ] as const) {
      const source = readFileSync(file, 'utf8');
      expect(metadata(source, file).size, file).toBe(count);
      expect(metadata(source, 'src/backend/Other.ts').size, file).toBe(0);
      expect(metadata(source.replace(/homedir\(\)/g, 'changed(homedir())'), file).size, file).toBe(0);
    }
  });

  it('allows one home lookup for startup diagnostic display and rejects a path-building change', () => {
    const file = 'src/backend/codexStartupStderr.ts';
    const source = readFileSync(file, 'utf8');
    expect(metadata(source, file).size).toBe(1);
    expect(metadata(source, 'src/backend/Other.ts').size).toBe(0);
    expect(metadata(source.replace('home = homedir()', "home = path.join(homedir(), 'fixture')"), file).size).toBe(0);
    expect(metadata(source.replace("line.replace(this.home, '~')", "path.join(home, 'fixture')"), file).size).toBe(0);
  });

  it('has no unreviewed credential-path construction beyond location-only security metadata', () => {
    const findings: string[] = [];
    for (const file of productionSources(path.resolve(process.cwd(), 'src'))) {
      const text = readFileSync(file, 'utf8');
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const relativeFile = path.relative(process.cwd(), file).split(path.sep).join('/');
      const allowedMetadata = reviewedCredentialMetadata(source, relativeFile);
      const visit = (node: ts.Node): void => {
        if (allowedMetadata.has(node)) return;
        if (
          ts.isCallExpression(node)
          && ts.isPropertyAccessExpression(node.expression)
          && node.expression.name.text === 'homedir'
        ) {
          findings.push(`${path.relative(process.cwd(), file)}: homedir()`);
        }
        if (
          ts.isCallExpression(node)
          && ts.isIdentifier(node.expression)
          && node.expression.text === 'homedir'
          && relativeFile !== 'src/security/RepositoryCliConfig.ts'
        ) {
          findings.push(`${path.relative(process.cwd(), file)}: homedir()`);
        }
        if (
          ts.isPropertyAccessExpression(node)
          && node.name.text === 'CODEX_HOME'
        ) {
          findings.push(`${path.relative(process.cwd(), file)}: CODEX_HOME`);
        }
        if (ts.isStringLiteralLike(node) && /^(?:auth\.json|config\.toml)$/i.test(node.text.trim())) {
          findings.push(`${path.relative(process.cwd(), file)}: ${node.text}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(findings).toEqual([]);
  }, 30_000); // parses every production source: 3-4 s alone, over the 5 s default under parallel load

  it('allows only the A9 canonical home comparison and revokes it for a read, alias or changed initializer', () => {
    const file = 'src/backend/localReadScope.ts'; const text = readFileSync(file, 'utf8');
    const check = (body: string, filename = file) => reviewedCredentialMetadata(ts.createSourceFile(filename, body, ts.ScriptTarget.Latest, true), filename);
    expect(check(text).size).toBe(1); expect(check(text, 'src/backend/Other.ts').size).toBe(0);
    const declaration = 'const home = accessPhysicalPath(homedir());'; expect(text.split(declaration)).toHaveLength(2);
    for (const extra of ['readFile(home);', 'const alias = home;']) expect(check(text.replace(declaration, declaration + extra)).size).toBe(0);
    expect(check(text.replace(declaration, 'const home = readFile(homedir());')).size).toBe(0);
  });
});
