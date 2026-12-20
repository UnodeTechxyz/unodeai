import { expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import type { AgentConfig } from '../types';
import { ChatViewProvider } from '../views/ChatViewProvider';
import { context, installActivatedExtension, pumpWhile, requests, workspace } from './support/activatedHarness';
import { recordedChatScreen, recordPanels } from './support/setupGuidePage';

vi.setConfig({ testTimeout: 30_000 });

// Stored shapes from 1.0.0 (b8b2cf2484336059f89ba1d2109fd290a578633e): PersistenceManager's
// StoredRosterMember, ChatHistoryMessage, FirstUseRecord and the Workbench's MirrorRecordV1.
// Seed the memento directly so no current-version serializer can normalize the fixture before activation.
const roster = [
  { id: 'baseline-pm', name: 'Project Manager', role: 'pm', roleTemplateKey: 'pm' },
  { id: 'baseline-generalist', name: 'Generalist', role: 'custom', roleTemplateKey: 'generalist' },
  { id: 'baseline-reviewer', name: 'Reviewer', role: 'reviewer', roleTemplateKey: 'reviewer' },
  { id: 'baseline-solo', name: 'Solo', role: 'solo', roleTemplateKey: 'solo' },
] as const;
const pm = roster[0].id;
const sent = 'Upgrade marker: inspect the project.';
const draft = 'Upgrade marker: ask about the test setup.';
const refused = 'The model provider returned an error. This turn did not finish normally.';
const model = 'claude-opus-5-5';
const ts = '2026-12-18T12:00:00.000Z';
const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
await state.update('roam.agents', roster.map((member): AgentConfig => ({
  ...member, skill: member.roleTemplateKey, systemPrompt: 'Help with the project.', systemPromptSource: 'custom',
  autoApprove: false, backend: 'openai-compat', provider: { providerId: 'unode', apiKeySecretName: 'UNODE_API_KEY' },
  model, route: { routeVersion: 1, kind: 'openai-compatible', connectionId: 'unode', modelId: model },
})));
await state.update(`roam.chat.${pm}`, [
  { role: 'user', text: sent, ts, seq: 1, turnEpoch: 1, requestId: 'first-use:baseline-start' },
  // 1.0.0 persisted the provider interruption, while its HTTP status and diagnostics were live-only.
  { role: 'agent', text: refused, ts, seq: 2, turnEpoch: 1, fromName: roster[0].name, isError: true, turnFinal: true, turnId: 'baseline-turn',
    interruption: { schemaVersion: 1, kind: 'provider-error', phase: 'before-response', retry: 'not-retryable', attempts: 1 } },
]);
await state.update('unode.firstUse.v1', {
  text: '', revision: 2, connectionId: 'unode',
  start: { startId: 'baseline-start', phase: 'accepted', kind: 'team', connectionId: 'unode', textRevision: 1,
    startedAt: ts, receiverAgentId: pm, requestId: 'first-use:baseline-start' },
});
await state.update('unode.chatDraftMirror.v1', {
  version: 1, seq: 6, adopted: true, selectedAgentId: pm,
  drafts: { [pm]: { text: draft, seq: 6, epoch: 1 } },
  incarnations: Object.fromEntries(roster.map((agent, index) => [agent.id, { epoch: index + 1, adoptsUntagged: false }])),
  sent: { [pm]: { seq: 5, revision: 1 } },
});

const panels = recordPanels(host);
let chat!: ChatViewProvider;
installActivatedExtension(host, ready => { chat = ready.chatProvider; }, { agents: 'stored' });

it('restores the 1.0.0 roster, sent message, 401 error and unsent Workbench draft', async () => {
  await host.commands.get('unode.openWorkbench')!();
  const panel = panels.find(candidate => candidate.viewType === ChatViewProvider.workbenchViewType);
  expect(panel).toBeDefined();
  const screen = recordedChatScreen(panel!, { readable: true });
  const input = screen.page().elements.get('input') as HTMLTextAreaElement;
  await pumpWhile(() => input.value !== draft || !screen.transcript().includes(sent), screen.pump);
  expect(chat.currentState().agents.map(({ id, name, role }) => ({ id, name, role }))).toEqual(
    roster.map(({ id, name, role }) => ({ id, name, role })),
  );
  expect(chat.currentState().selectedAgentId).toBe(pm);
  const rows = screen.page().elements.get('transcript')!.children;
  expect(rows.filter(row => String(row.className).split(' ').includes('error'))).toHaveLength(1);
  expect(screen.transcript()).toContain(refused);
  expect(screen.transcript()).toContain('Original error details');
  expect(screen.transcript()).not.toContain(draft);
  expect(screen.page().body.classList.contains('first-use')).toBe(false);
  expect(screen.page().elements.get('firstUseReady')?.hidden).toBe(true);
  expect(requests).toHaveLength(0);
});
