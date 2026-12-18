import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { AUTHORITY_SETTING_KEYS } from '../AuthoritySettings';

const keys = new Set<string>(AUTHORITY_SETTING_KEYS);
function directAuthorityReads(file: string, source: string): string[] {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  const unodeConfigs = new Set<string>();
  const isUnodeConfig = (expression: ts.Expression): boolean =>
    ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression)
    && expression.expression.name.text === 'getConfiguration'
    && !!expression.arguments[0] && ts.isStringLiteralLike(expression.arguments[0])
    && expression.arguments[0].text === 'unode';
  function aliases(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && isUnodeConfig(node.initializer)) unodeConfigs.add(node.name.text);
    ts.forEachChild(node, aliases);
  }
  aliases(ast);
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const target = node.expression;
      const member = ts.isPropertyAccessExpression(target) ? target.name.text
        : ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression) ? target.argumentExpression.text : undefined;
      const receiver = ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target) ? target.expression : undefined;
      const key = node.arguments[0];
      const literal = key && ts.isStringLiteralLike(key);
      const directUnode = receiver && (isUnodeConfig(receiver) || ts.isIdentifier(receiver) && unodeConfigs.has(receiver.text));
      const authorityWrapper = file.endsWith('extension.ts') && receiver && ts.isCallExpression(receiver)
        && ts.isIdentifier(receiver.expression) && receiver.expression.text === 'makeConfigStore' && member === 'get';
      if (!authorityWrapper && member && ['get', 'inspect'].includes(member) && key
        && (literal ? keys.has(key.text.replace(/^unode\./, '')) : directUnode)) {
        violations.push(file + ':' + (ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return violations;
}

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.name === '__tests__') return [];
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? sources(file) : /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) ? [file] : [];
  });
}

describe('authority settings source ratchet', () => {
  it('detects direct get and inspect, including aliased configurations', () => {
    for (const key of AUTHORITY_SETTING_KEYS) {
      expect(directAuthorityReads('fixture.ts', `const cfg = vscode.workspace.getConfiguration('unode'); cfg.get<string>('${key}'); cfg.inspect('${key}');`)).toHaveLength(2);
    }
    expect(directAuthorityReads('fixture.ts', "const cfg = vscode.workspace.getConfiguration('unode'); const key = 'autonomy'; cfg.get(key); cfg['get']('autonomy');")).toHaveLength(2);
    expect(directAuthorityReads('fixture.ts', "readUnodeSetting(config, 'autonomy', 'review'); config.get('logLevel');")).toEqual([]);
  });
  it('has no direct literal authority-key reads outside the authority reader', () => {
    const files = sources(path.join(process.cwd(), 'src')).filter(file => path.basename(file) !== 'AuthoritySettings.ts');
    expect(files.flatMap(file => directAuthorityReads(file, readFileSync(file, 'utf8')))).toEqual([]);
    expect(readFileSync(path.join(process.cwd(), 'src/extension.ts'), 'utf8')).toContain('get: <T>(key: string, fallback: T) => configuredSetting<T>(key, fallback)');
  });
});
