import { expect, it } from 'vitest';
import type { ConnectionResolver } from '../../routes/ConnectionRegistry';
import type { ConnectionProfile } from '../../routes/RouteContracts';
import { CUSTOM_GATEWAY_ID, CUSTOM_GATEWAY_SECRET_REF, customGatewayResolver } from '../../routes/__tests__/customGatewayFixture';
import type { CustomGatewayProfileV1 } from '../CustomGatewayProfile';
import { CustomGatewayKeyRevisions } from '../CustomGatewayKeyRevisions';

const first: CustomGatewayProfileV1 = { schemaVersion: 1, connectionId: CUSTOM_GATEWAY_ID,
  revision: 1, state: 'active', displayName: 'Fixture Gateway', endpointBase: 'https://gateway.example/v1',
  billingKind: 'custom-account', secretRef: CUSTOM_GATEWAY_SECRET_REF };
const second = { ...first, revision: 2, secretRef: CUSTOM_GATEWAY_SECRET_REF.replace(/1+$/, '2'.repeat(32)) };
const cleared = { ...second, revision: 3, secretRef: undefined };
const pasted = { ...first, revision: 4, secretRef: CUSTOM_GATEWAY_SECRET_REF.replace(/1+$/, '3'.repeat(32)) };
const registry = (profile: CustomGatewayProfileV1) => customGatewayResolver({
  revision: profile.revision, endpoint: profile.endpointBase, secretRef: profile.secretRef,
  includeSecret: profile.secretRef !== undefined,
});

it('rebinds multiple turn snapshots through consecutive local replacements, removal and paste', () => {
  const edits = new CustomGatewayKeyRevisions();
  const firstMember = registry(first);
  const secondMember = registry(second);
  edits.record(first, second);
  const liveCleared = registry(cleared);
  edits.record(second, cleared);
  expect(edits.registryForTurn(CUSTOM_GATEWAY_ID, firstMember, liveCleared)).toBe(liveCleared);
  edits.record(cleared, pasted);
  const livePasted = registry(pasted);
  expect(edits.registryForTurn(CUSTOM_GATEWAY_ID, firstMember, livePasted)).toBe(livePasted);
  expect(edits.registryForTurn(CUSTOM_GATEWAY_ID, secondMember, livePasted)).toBe(livePasted);
  expect(edits.registryForTurn('unode', firstMember, livePasted)).toBe(firstMember);
});

it('keeps a pin across edits from another window and across revision gaps even at the original endpoint', () => {
  const edits = new CustomGatewayKeyRevisions();
  const bound = registry(first);
  expect(edits.registryForTurn(CUSTOM_GATEWAY_ID, bound, registry(second))).toBe(bound);
  edits.record(first, second);
  edits.record(cleared, pasted);
  expect(edits.registryForTurn(CUSTOM_GATEWAY_ID, bound, registry(pasted))).toBe(bound);
  const secondRef = registry({ ...second, secretRef: first.secretRef });
  const local = new CustomGatewayKeyRevisions();
  local.record(first, second);
  expect(local.registryForTurn(CUSTOM_GATEWAY_ID, bound, secondRef)).toBe(bound);
});

it('keeps a pin when the endpoint, API kind, or other profile authority differs', () => {
  const edits = new CustomGatewayKeyRevisions();
  edits.record(first, second);
  const bound = registry(first);
  const live = registry(second);
  expect(edits.registryForTurn(CUSTOM_GATEWAY_ID, bound, registry({
    ...second, endpointBase: 'https://different.example/v1',
  }))).toBe(bound);
  const current = live.connectionProfile(CUSTOM_GATEWAY_ID)!;
  for (const change of [
    { kind: 'claude-headless' }, { backendKind: 'claude' }, { authKind: 'claude-cli' },
    { billingKind: 'subscription' }, { availability: 'unavailable' }, { id: 'custom:other' },
    { capabilities: { ...current.capabilities, worktrees: !current.capabilities.worktrees } },
  ] as Array<Partial<ConnectionProfile>>) {
    const changed: ConnectionResolver = {
      revision: live.revision, profiles: live.profiles,
      connectionProfile: id => id === CUSTOM_GATEWAY_ID ? { ...current, ...change } : live.connectionProfile(id),
    };
    expect(edits.registryForTurn(CUSTOM_GATEWAY_ID, bound, changed)).toBe(bound);
  }
});
