import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { storeUserInitiatedProviderKey } from '../UserInitiatedProviderKeyStore';

describe('user-initiated provider-key storage', () => {
  it('stores, asks for the connection coefficient, then invalidates derived data in that order', async () => {
    const events: string[] = [];
    await storeUserInitiatedProviderKey({
      secretName: 'UNODE_API_KEY',
      value: 'not-retained',
      connectionId: 'unode',
      storeSecret: async () => { events.push('store'); },
      promptForPriceMultiplier: async (connectionId) => { events.push(`price:${connectionId}`); },
      onCredentialChanged: async (secretName, connectionId) => { events.push(`changed:${secretName}:${connectionId}`); },
    });

    expect(events).toEqual([
      'store',
      'price:unode',
      'changed:UNODE_API_KEY:unode',
    ]);
  });

  it('keeps an arbitrary non-provider secret silent and out of credential-derived refreshes', async () => {
    const promptForPriceMultiplier = vi.fn();
    const onCredentialChanged = vi.fn();
    const storeSecret = vi.fn(async () => {});

    await storeUserInitiatedProviderKey({
      secretName: 'GITHUB_TOKEN',
      value: 'not-retained',
      storeSecret,
      promptForPriceMultiplier,
      onCredentialChanged,
    });

    expect(storeSecret).toHaveBeenCalledOnce();
    expect(promptForPriceMultiplier).not.toHaveBeenCalled();
    expect(onCredentialChanged).not.toHaveBeenCalled();
  });
});


it('initializes the replacement at list price through the host completion boundary', async () => {
  const source = ts.createSourceFile('extension.ts', readFileSync('src/extension.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const host: Record<string, unknown> = {
    queueProviderKeyUpdate: (update: () => Promise<void>) => update(),
    storeUserInitiatedProviderKey,
    writeConnectionPriceCoefficient: async (id: string, coefficient: number) => {
      expect(key).toBe('replacement');
      coefficients[id] = coefficient;
    },
    handleCredentialChanged: async () => { expect(coefficients.unode).toBe(1); },
  };
  let key = 'old';
  const coefficients: Record<string, number> = { unode: 0.25, roam: 0.4 };
  for (const name of ['providerKeyFollowUpPorts', 'persistUserInitiatedProviderKey']) {
    const declaration = source.statements.find((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === name);
    expect(declaration).toBeDefined();
    const code = ts.transpileModule(declaration!.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    host[name] = new Function('host', 'with (host) { ' + code + '; return ' + name + '; }')(host);
  }
  const persist = host.persistUserInitiatedProviderKey as (input: object) => Promise<void>;
  await persist({ connectionId: 'unode', secretName: 'UNODE_API_KEY', value: 'replacement',
    storeSecret: async () => { key = 'replacement'; } });
  expect(key).toBe('replacement');
  expect(coefficients).toEqual({ unode: 1, roam: 0.4 });
});
