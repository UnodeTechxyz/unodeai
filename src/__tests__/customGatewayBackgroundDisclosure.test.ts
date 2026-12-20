import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const file = resolve(process.cwd(), 'src', 'extension.ts');
const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);

describe('custom gateway background-request disclosure', () => {
  it('states the actual background policy in the final modal before the profile is saved', () => {
    const declaration = source.statements.find((statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === 'addCustomGateway');

    expect(declaration?.body).toBeDefined();
    const body = declaration!.body!.getText(source);
    expect(body).toContain('modal: true');
    expect(body).toContain('Saving sends nothing and allows no background requests.');
    expect(body).toContain('Models, balances and other metadata load only when you ask. Not tested yet. Click Test after saving.');
    expect(body.indexOf('showInformationMessage')).toBeLessThan(body.indexOf('customGatewayProfileStore.add'));
  });
});
