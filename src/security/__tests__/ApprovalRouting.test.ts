import { describe, expect, it, vi } from 'vitest';
import { commandApprovalWithReview, reviewPendingApproval } from '../ApprovalRouting';
import { reviewApproval, type ApprovalReviewer } from '../ApprovalReview';
import { TaskContext } from '../../host/ApprovalTaskContext';
import { commandShellIdentity } from '../../backend/CommandShell';
import { gateShellCommand } from '../../backend/ShellCommandGate';
import { CommandPolicy } from '../../backend/CommandPolicy';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { ProjectCommandApprovals } from '../../settings/ProjectCommandApprovals';

function fixture(backend: 'claude' | 'api', reviewer: ApprovalReviewer) {
  const task = new TaskContext('current', [{ requestId: 'earlier', at: 1, text: 'Prepare a report.' },
    { requestId: 'current', at: 2, text: 'Continue.' }]);
  const human = vi.fn(async () => ({ allow: false }));
  let live = true;
  let approve = true;
  const request = commandApprovalWithReview({ route: { reviewer, taskContext: () => task }, backend, human,
    captureCurrent: () => () => live, mayReview: () => approve, timeoutMs: () => 10_000 });
  return { request, task, human, stop: () => { live = false; }, ask: () => { approve = false; } };
}

const context = { shell: commandShellIdentity('bash', 'direct-fallback') };

it('keeps the member’s actual push key through policy reloads and unrelated folder grants', () => {
  const source = readFileSync('src/extension.ts', 'utf8');
  const start = source.indexOf('    const askMemory = {');
  const end = source.indexOf('    const commandReview:', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const policy = new CommandPolicy('ask');
  const wiring = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const state = { decisions: new Set<string>() };
  const build = new Function('agentCommandPolicy', 'approvalState', 'packageSessionApprovals', `
    let nativePathAccessRevision = 0;
    let memberScope = 'original';
    const conversationId = () => 'conversation';
    const personFullFileAccessRevision = () => memberScope;
    ${wiring}
    return { memory: askMemory, grantOther: () => { nativePathAccessRevision++; },
      editThisMember: () => { memberScope = 'changed'; } };
  `);
  const { memory, grantOther, editThisMember } = build(policy, state, new Set());
  const key = memory.currentConversation();
  state.decisions.add('saved push');
  policy.reload('ask', []);
  grantOther();
  expect(memory.currentConversation()).toBe(key);
  expect(state.decisions.has('saved push')).toBe(true);
  editThisMember();
  expect(memory.currentConversation()).not.toBe(key);
  expect(state.decisions.size).toBe(0);
});

it('runs a project-approved install even though saving the rule reloads the live policy', async () => {
  const policy = new CommandPolicy('ask');
  const state = new Map<string, unknown>();
  const store = new ProjectCommandApprovals({ get: <T>(key: string) => state.get(key) as T | undefined,
    update: async (key, value) => { state.set(key, value); } }, () => process.cwd());
  const memory = { currentConversation: () => 'member conversation', asking: () => true,
    decisions: new Set<string>(), packageSession: new Set<'package-network'>() };
  const human = vi.fn(async () => {
    expect(await store.approve({ grammar: 'posix', template: 'npm install' })).toBe(true);
    policy.reload('ask', { project: store.list() });
    return { allow: true };
  });
  const requestApproval = commandApprovalWithReview({ backend: 'api', human, route: { taskContext: () => undefined, reviewer: vi.fn() },
    captureCurrent: () => { const revision = policy.approvalRevision; return () => revision === policy.approvalRevision; },
    captureHumanCurrent: () => { const revision = policy.revocationRevision; return () => revision === policy.revocationRevision; },
    timeoutMs: () => 10_000, mayReview: () => false, askMemory: memory });
  const run = () => gateShellCommand({ ...context, command: 'npm install left-pad', roots: process.cwd(), cwd: process.cwd(),
    source: 'model', commandPolicy: policy, requestApproval });
  expect(await run()).toMatchObject({ ok: true });
  expect(await run()).toMatchObject({ ok: true });
  expect(human).toHaveBeenCalledOnce();
  expect(memory.packageSession.size).toBe(0);
});

it('does not grant the window an install approval when Run and continue withdraws the original call', async () => {
  const packageSession = new Set<'package-network'>();
  const human = vi.fn().mockResolvedValueOnce({ allow: false, withdrawn: true, noteOrigin: 'host' })
    .mockResolvedValue({ allow: true, nativeOnce: true });
  const requestApproval = commandApprovalWithReview({ backend: 'claude', human,
    route: { taskContext: () => undefined, reviewer: vi.fn() },
    captureCurrent: () => () => true, timeoutMs: () => 10_000, mayReview: () => false,
    askMemory: { asking: () => true, currentConversation: () => 'fixture', decisions: new Set(), packageSession } });
  const run = (command: string) => gateShellCommand({ ...context, command, roots: process.cwd(), cwd: process.cwd(),
    source: 'native', commandPolicy: new CommandPolicy('ask'), requestApproval });
  expect(await run('npm install fixture')).toMatchObject({ ok: false, reason: 'approval-withdrawn' });
  expect(packageSession.size).toBe(0);
  expect(await run('npm ci')).toMatchObject({ ok: true });
  expect(human).toHaveBeenCalledTimes(2);
});

it('asks a second member for the same push even when both share the package session', async () => {
  const packageSession = new Set<'package-network'>();
  const human = vi.fn(async () => ({ allow: true }));
  const forMember = () => commandApprovalWithReview({ backend: 'api', human,
    route: { taskContext: () => undefined, reviewer: vi.fn() },
    captureCurrent: () => () => true, timeoutMs: () => 10_000, mayReview: () => false,
    askMemory: { asking: () => true, currentConversation: () => 'first', decisions: new Set(), packageSession } });
  const push = { ...context, outward: [{ kind: 'push' as const, executable: 'git', segmentIndex: 0,
    destination: 'https://example.invalid/repo', content: 'prepared', ordinaryPushRef: 'refs/heads/example' }] };
  const first = forMember();
  const second = forMember();
  const command = 'git push origin example';
  expect((await first(command, push)).allow).toBe(true);
  expect((await first(command, push)).allow).toBe(true);
  expect((await second(command, push)).allow).toBe(true);
  expect(human).toHaveBeenCalledTimes(2);
});

it('tells the reviewer which earlier outward effect succeeded without replacing the current decision', async () => {
  const task = new TaskContext('follow-up');
  const earlierSuccessfulOutwardActions = [{ requestId: 'earlier', effects: [{ kind: 'publish' as const,
    executable: 'npm', segmentIndex: 0, destination: 'https://registry.example.invalid', content: 'fixture@1.0.0' }] }];
  const send = vi.fn<Parameters<typeof reviewApproval>[1]>().mockResolvedValue('{"decision":"allow"}');
  const result = await reviewPendingApproval({ route: { taskContext: () => task, previousOutwardActions: () => earlierSuccessfulOutwardActions,
    reviewer: request => reviewApproval(request, send) }, proposal: { command: 'npm publish' }, facts: {}, current: () => true,
    deadline: Date.now() + 10_000 });
  expect(JSON.parse(send.mock.calls[0][0].transcript)).toMatchObject({
    currentRequestId: 'follow-up', facts: { earlierSuccessfulOutwardActions },
  });
  expect(result?.apply()).toEqual({ decision: 'allow' });
  expect(result?.apply()).toBeUndefined();
});

it('does not send while review is off or apply an answer after the review preference changes', async () => {
  const task = new TaskContext('task');
  let authority: object | undefined;
  const reviewer = vi.fn<ApprovalReviewer>(async () => {
    authority = {};
    return { decision: 'allow' };
  });
  const request = { route: { taskContext: () => task, reviewAuthority: () => authority, reviewer },
    proposal: { command: 'npm test' }, facts: {}, current: () => true, deadline: Date.now() + 10_000 };
  expect(await reviewPendingApproval(request)).toBeUndefined();
  expect(reviewer).not.toHaveBeenCalled();
  authority = {};
  expect(await reviewPendingApproval(request)).toBeUndefined();
  expect(reviewer).toHaveBeenCalledOnce();
});

describe.each(['claude', 'api'] as const)('the %s host approval route', backend => {
  it('reuses a human yes when the reviewer hands off an ordinary main push', async () => {
    const human = vi.fn().mockResolvedValueOnce({ allow: false, noteOrigin: 'human' }).mockResolvedValue({ allow: true, noteOrigin: 'human' });
    const reviewer = vi.fn<ApprovalReviewer>().mockResolvedValue({ decision: 'ask', reason: 'Confirm the destination.' });
    const task = new TaskContext('push-task');
    const request = commandApprovalWithReview({ backend, human, mayReview: () => true, captureCurrent: () => () => true,
      timeoutMs: () => 10_000, route: { taskContext: () => task, reviewer },
      askMemory: { asking: () => false, remembersPushes: () => true, currentConversation: () => 'one', decisions: new Set() } });
    const push = { ...context, outward: [{ kind: 'push' as const, executable: 'git', segmentIndex: 0,
      destination: 'https://example.invalid/repo', content: 'prepared', ordinaryPushRef: 'refs/heads/main' }] };
    expect((await request('git push origin main', push)).allow).toBe(false);
    expect((await request('git push origin main', push)).allow).toBe(true);
    expect((await request('git push origin main', push)).allow).toBe(true);
    expect(human).toHaveBeenCalledTimes(2);
    expect(reviewer).toHaveBeenCalledTimes(2);
    expect(human.mock.calls[0][1].conversationApproval).toContain('Push main to https://example.invalid/repo?');
    expect(human.mock.calls[0][1].warning).toContain('Confirm the destination.');
  });

  it('shares ordinary installs across conversations but keeps pushes in their own conversation', async () => {
    let conversation = 'first';
    const ref = 'refs/heads/feature/dev';
    const root = process.cwd();
    const human = vi.fn(async () => ({ allow: true, nativeOnce: true as const, noteOrigin: 'human' as const }));
    const reviewer = vi.fn<ApprovalReviewer>();
    const request = commandApprovalWithReview({ backend, human, mayReview: () => false, captureCurrent: () => () => true,
      timeoutMs: () => 10_000, route: { taskContext: () => undefined, reviewer },
      askMemory: { asking: () => true, currentConversation: () => conversation, decisions: new Set(), packageSession: new Set() } });
    const network = { ...context, conversationDecision: 'package-network' as const };
    await request('npm install', network);
    await request('npm ci', network);
    expect(human).toHaveBeenCalledTimes(1);
    expect(human).toHaveBeenLastCalledWith('npm install', expect.objectContaining({
      packageSessionApproval: 'Your yes also covers later ordinary package installs by all team members until this window is reloaded.',
    }));
    const push = { ...context, cwd: root, outward: [{ kind: 'push' as const, executable: 'git', segmentIndex: 0,
      destination: 'https://example.invalid/repo', content: 'prepared', ordinaryPushRef: ref }] };
    await request('git push origin feature/dev', push);
    expect((await request('git push origin feature/dev', push)).approvalCurrent?.()).toBe(true);
    expect(human).toHaveBeenCalledTimes(2);
    await request('git push --force origin feature/dev', { ...push, outward: [{ ...push.outward[0], ordinaryPushRef: undefined }] });
    expect(human).toHaveBeenLastCalledWith('git push --force origin feature/dev', expect.not.objectContaining({
      conversationApproval: expect.anything(),
    }));
    await request('git push origin feature/other', { ...push, outward: [{ ...push.outward[0], ordinaryPushRef: 'refs/heads/feature/other' }] });
    conversation = 'second';
    await request('npm ci', network);
    expect(human).toHaveBeenCalledTimes(4);
    await request('git push origin feature/dev', push);
    expect(human).toHaveBeenCalledTimes(5);
    expect(reviewer).not.toHaveBeenCalled();
  });

  it('leaves a network denial with only the rejected command', async () => {
    const human = vi.fn().mockResolvedValueOnce({ allow: false, noteOrigin: 'human' })
      .mockResolvedValue({ allow: true, nativeOnce: true, noteOrigin: 'human' });
    const request = commandApprovalWithReview({ backend, human, mayReview: () => false, captureCurrent: () => () => true,
      timeoutMs: () => 10_000, route: { taskContext: () => undefined, reviewer: vi.fn() },
      askMemory: { asking: () => true, currentConversation: () => 'one', decisions: new Set(), packageSession: new Set() } });
    const network = { ...context, conversationDecision: 'package-network' as const };
    expect((await request('npm install', network)).allow).toBe(false);
    expect((await request('npm install', network)).allow).toBe(true);
    expect((await request('npm ci', network)).allow).toBe(true);
    expect(human).toHaveBeenCalledTimes(2);
  });

  it('lets a pending outward command reach the reviewer without requiring scope or cwd', async () => {
    const reviewer = vi.fn<ApprovalReviewer>(async () => ({ decision: 'allow' }));
    const h = fixture(backend, reviewer);
    const answer = await h.request('npm publish', { ...context, singleUse: true, forcePrompt: true, outward: [], outwardUnknownReason: 'Unknown registry.' });
    expect(answer.allow).toBe(true);
    expect(h.human).not.toHaveBeenCalled();
    expect(reviewer).toHaveBeenCalledWith(expect.objectContaining({ currentRequestId: 'current', taskMessages: h.task.taskMessages,
      proposal: { command: 'npm publish', cwd: undefined }, facts: expect.objectContaining({ route: backend, outwardUncertainty: 'Unknown registry.' }) }));
    h.stop();
    expect(answer.approvalCurrent?.()).toBe(false);
  });

  it('keeps dangerous deletes and explicit Ask with the person', async () => {
    const reviewer = vi.fn<ApprovalReviewer>();
    const h = fixture(backend, reviewer);
    await h.request('rm -rf scratch', { ...context, dangerous: true });
    await h.request('cat "$CODEX_HOME/config.toml"', context);
    h.ask();
    await h.request('npm install -g acme-cli', { ...context, installNote: 'Machine install.' });
    expect(h.human).toHaveBeenCalledTimes(3);
    expect(reviewer).not.toHaveBeenCalled();
  });

  it('returns advice twice and asks the person after another return in the same request', async () => {
    const h = fixture(backend, async () => ({ decision: 'return-to-agent', advice: 'Use a local fixture.' }));
    const shell = { ...context, command: 'node --run smoke', roots: process.cwd(), cwd: process.cwd(),
      source: 'model' as const, commandPolicy: new CommandPolicy('ask'), requestApproval: h.request };
    for (let i = 0; i < 2; i++) {
      const outcome = await gateShellCommand(shell);
      expect(outcome).toMatchObject({ ok: false, message: 'Command not run. Approval reviewer advice: Use a local fixture.' });
      expect(outcome).not.toHaveProperty('userNote');
    }
    await gateShellCommand(shell);
    expect(h.human).toHaveBeenCalledExactlyOnceWith(shell.command, expect.objectContaining({ warning: expect.stringContaining('Use a local fixture.') }));
  });

  it('redacts a secret in user wording and keeps a secret in the exact command local', async () => {
    const secret = 'test-synthetic-secret-4321';
    const send = vi.fn<Parameters<typeof reviewApproval>[1]>(async () => '{"decision":"allow"}');
    const reviewer = vi.fn<ApprovalReviewer>(request => reviewApproval(request, send));
    const h = fixture(backend, reviewer);
    h.task.add({ requestId: 'current', at: 3, text: `Set password="${secret}" and test.` });
    expect((await h.request('npm test', context)).allow).toBe(true);
    expect(send.mock.calls[0][0].transcript).toContain('[redacted]');
    expect(send.mock.calls[0][0].transcript).not.toContain(secret);
    expect((await h.request(`tool password="${secret}"`, context)).allow).toBe(false);
    expect(reviewer).toHaveBeenCalledTimes(1);
    expect(h.human).toHaveBeenCalledTimes(1);
  });
});
