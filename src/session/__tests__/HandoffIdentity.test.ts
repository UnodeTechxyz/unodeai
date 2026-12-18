import { describe, expect, it } from 'vitest';
import { handoffNeedsChoice, nativeHandoffDestinationLine, resolveHandoffIdentity } from '../HandoffIdentity';
import { handoffDigest } from '../../history/HandoffRecords';

describe('S1b resolved handoff identities', () => {
  it('requires choice for each ordered backend pair and a different same-kind connection or endpoint', () => {
    const kinds = ['claude', 'codex', 'openai-compat'] as const;
    const identities = kinds.map(kind => resolveHandoffIdentity(kind, kind, 'https://api.example.test/v1'));
    for (const source of identities) {
      for (const target of identities) {
        expect(handoffNeedsChoice(source, target)).toBe(source.backend !== target.backend);
      }
    }
    const api = identities[2];
    expect(handoffNeedsChoice(api, resolveHandoffIdentity('openai-compat', 'second', 'https://api.example.test/v1'))).toBe(true);
    expect(handoffNeedsChoice(api, resolveHandoffIdentity('openai-compat', api.connectionId, 'https://api.example.test/v2'))).toBe(true);
    expect(handoffNeedsChoice(api, { ...api, account: 'host-known' })).toBe(true);
    expect(handoffNeedsChoice(null, api)).toBe(true);
  });

  it('does not compare presentation labels or claim native endpoint authority', () => {
    const first = resolveHandoffIdentity('codex', 'opaque', 'https://first.example.test');
    const second = resolveHandoffIdentity('codex', 'opaque', 'https://second.example.test');
    expect(first).toEqual({ backend: 'codex', connectionId: 'opaque', account: 'native-unobservable',
      destination: handoffDigest(JSON.stringify(['codex', 'opaque', 'native-cli-configured'])) });
    expect(second).toEqual(first);
    expect(handoffNeedsChoice(first, second)).toBe(false);
    const renamed = { ...first, displayName: 'Renamed CLI' };
    const original = { ...first, displayName: 'Original CLI' };
    expect(handoffNeedsChoice(original, renamed)).toBe(false);
    expect(nativeHandoffDestinationLine('Renamed CLI')).toBe("Destination: Renamed CLI - the endpoint is set by that CLI's own configuration; UnodeAi cannot observe it.");
  });
});
