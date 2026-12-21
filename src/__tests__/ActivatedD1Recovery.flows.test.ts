import { afterEach, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TeamTools } from '../backend/TeamTools';
import { MessageBus } from '../bus/MessageBus';
import { TaskResumeRefs } from '../host/TaskResumeRefs';
import { RunLedger } from '../observability/RunLedger';
import { SessionManager } from '../session/SessionManager';
import { parseChatWebviewInboundMessage } from '../views/chatWebviewProtocol';
import type { WebviewElement } from '../views/__tests__/support/webviewBoot';
import { type chatScreen, elsewhere, installActivatedExtension, lastToolResult, latestUser, pumpWhile, replies, scripts, workspace } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

let screen: ReturnType<typeof chatScreen>;
installActivatedExtension(host, ready => { screen = ready.screen; });
afterEach(() => vi.restoreAllMocks());

function find(node: WebviewElement, matches: (element: WebviewElement) => boolean): WebviewElement | undefined {
  if (matches(node)) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children as WebviewElement[]) {
      const found = find(child, matches);
      if (found) return found;
    }
  }
}

it('admits only opaque task recovery commands through the webview allowlist', () => {
  const command = { command: 'recoverDelegationAttempt', handle: 'host-handle', action: 'retry' };
  expect(parseChatWebviewInboundMessage(command).ok).toBe(true);
  expect(parseChatWebviewInboundMessage({ ...command, action: 'continue' }).ok).toBe(true);
  expect(parseChatWebviewInboundMessage({ ...command, instruction: 'Change the task' }).ok).toBe(false);
  expect(parseChatWebviewInboundMessage({ ...command, action: 'other' }).ok).toBe(false);
});

it.each([['retry', 0], ['retry', 60], ['continue', 0], ['continue', 60],
  ['stale-continue', 0], ['stale-continue', 60], ['stale-retry', 0], ['stale-retry', 60],
  ['held-failure', 0], ['held-failure', 60]] as const)(
  'responds to a %s recovery click after the task settles (%i ms)', async (action, delayMs) => {
    const prompt = `D1 recovery ${action} ${delayMs}.`;
    const instruction = `${prompt} ${'word '.repeat(900)} Keep the original suffix.`;
    const workerReply = `Worker result for ${prompt}`;
    let handle: string | undefined;
    const dispatches = vi.spyOn(RunLedger.prototype, 'recordDelegationDispatched');
    const settle = RunLedger.prototype.recordResultSettlement;
    const ledger = vi.spyOn(RunLedger.prototype, 'recordResultSettlement');
    const retryCase = action === 'retry' || action === 'stale-retry' || action === 'held-failure';
    const source = join(elsewhere, `retry-${action}-${delayMs}.txt`);
    const requiredInput = `required-${action}-${delayMs}.txt`;
    if (retryCase) {
      writeFileSync(source, 'Optional source for the synthetic access request.');
      writeFileSync(join(workspace, requiredInput), 'Required input the first worker leaves unread.');
    }
    if (action === 'held-failure') {
      ledger.mockImplementation(function (this: RunLedger, identity, state) {
        const dispatch = dispatches.mock.calls.find(([event]) => event.handle === identity.ref.handle)?.[0];
        settle.call(this, identity, dispatch?.instruction === instruction ? 'failed' : state);
      });
    }
    const send = MessageBus.prototype.send;
    vi.spyOn(MessageBus.prototype, 'send').mockImplementation(function (this: MessageBus, from, to, type, payload, priority, correlationId) {
      if (!retryCase && from === 'dev' && to === 'pm' && type === 'task.complete' && payload.instruction === workerReply) {
        return send.call(this, from, to, 'task.partial', { ...payload,
          metadata: { ...payload.metadata, stopped: true, stopReason: 'step-safety-limit' } }, priority, correlationId);
      }
      return send.call(this, from, to, type, payload, priority, correlationId);
    });
    const originalEligibility = SessionManager.prototype.canRecoverDelegationExecution;
    const eligibility = vi.spyOn(SessionManager.prototype, 'canRecoverDelegationExecution');
    let stale = false;
    eligibility.mockImplementation(function (this: SessionManager, agent, candidate) {
      return !(stale && candidate === handle) && originalEligibility.call(this, agent, candidate);
    });
    const issuedRefs = vi.spyOn(TaskResumeRefs.prototype, 'retryRef');
    const refAtSettlement = vi.spyOn(TaskResumeRefs.prototype, 'atSettlement');
    const retry = vi.spyOn(TeamTools.prototype, 'retryAdmittedTask');
    const teamRuns = vi.spyOn(TeamTools.prototype, 'run');
    const reservations = vi.spyOn(TaskResumeRefs.prototype, 'reserve');
    const { promise: grantSettled, resolve: releaseWorker } = Promise.withResolvers<void>();
    const { promise: pmGate, resolve: releasePm } = Promise.withResolvers<void>();
    let refusedRead: string | undefined;
    let continued = false;
    scripts.set('dev-model', async request => {
      if (retryCase && !refusedRead) {
        const result = lastToolResult(request);
        if (!result) return { calls: [{ name: 'read_file', args: { path: source } }] };
        refusedRead = result;
        await grantSettled;
        if (action === 'held-failure') return { calls: [{ name: 'read_file', args: { path: source } }] };
      }
      if (typeof latestUser(request) === 'string' && String(latestUser(request)).includes('[HOST CONTINUATION]')) continued = true;
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      return { text: continued ? `Continued ${prompt}` : workerReply };
    });
    scripts.set('pm-model', async request => {
      const result = lastToolResult(request);
      if (result && latestUser(request) === prompt) {
        handle = /Handle: ([\w-]+)/.exec(result)?.[1] ?? handle;
        if (retryCase) await pmGate;
      }
      if (latestUser(request) !== prompt || result) return { text: `PM handled ${prompt}` };
      return { calls: [{ name: 'dispatch_task', args: { agent: 'dev', instruction,
        contract: { version: retryCase ? 2 : 1, objective: prompt, expected_deliverable: 'A short answer.',
          effects: { read_files: [], expected_file_effect: 'none' },
          inputs: retryCase ? [{ input_id: 'required', kind: 'workspacePath', path: requiredInput, purpose: 'Use the required input.',
            required: true, freshness: 'current', provenance: { kind: 'workspace', source_refs: [] } }] : [],
          constraints: [], dependencies: [],
          required_capabilities: { version: 1, capabilities: retryCase ? ['read'] : [] }, execution_strategy: 'delegate-required' },
      } }] };
    });
    await screen.select('pm');
    await screen.send(prompt);
    try {
      if (retryCase) {
        const pickerKey = 'vscode.window.showQuickPick';
        const previousPicker = host.overrides[pickerKey];
        host.overrides[pickerKey] = async (items: Array<{ label: string }>) => items.find(item => item.label === 'Read — For this request');
        const grant = () => find(screen.page().elements.get('transcript')!, node => node.textContent === 'Grant access');
        try {
          await pumpWhile(() => !refusedRead || !grant(), screen.pump, { deadlineMs: 8_000 });
          screen.page().dispatchElementEvent(grant()!, 'click');
          await pumpWhile(() => !screen.transcript().includes(`File retry-${action}-${delayMs}.txt — Read access granted`),
            screen.pump, { deadlineMs: 4_000 });
        } finally {
          releaseWorker();
          host.overrides[pickerKey] = previousPicker;
        }
      }
      await pumpWhile(() => !handle || !ledger.mock.calls.some(([identity]) => identity.ref.handle === handle),
        screen.pump, { deadlineMs: 10_000 });
      const row = () => find(screen.page().elements.get('transcript')!, node => node.id === `delegation-attempt-${handle}`);
      const inRow = (text: string) => row() && find(row()!, node => node.textContent === text);
      if (action === 'held-failure') {
        await pumpWhile(() => !inRow('Task failed') || !refAtSettlement.mock.results.some(result => /rr-/.test(result.value ?? '')),
          screen.pump, { deadlineMs: 4_000, detail: () => screen.transcript() });
        expect(inRow('Try again')).toBeUndefined();
        expect(inRow('Continue task')).toBeUndefined();
        return;
      }
      const button = () => inRow(retryCase ? 'Try again' : 'Continue task');
      await pumpWhile(() => !button(), screen.pump, { deadlineMs: 4_000, detail: () => screen.transcript() });
      stale = action === 'stale-continue';
      if (action === 'stale-retry') {
        const index = issuedRefs.mock.calls.findLastIndex(([id, candidate], index) =>
          id === 'pm' && candidate === handle && typeof issuedRefs.mock.results[index].value === 'string');
        const refs = issuedRefs.mock.contexts[index];
        const ref = issuedRefs.mock.results[index]?.value as string;
        expect(ref).toMatch(/^rr-/);
        const held = refs.reserve(ref, 'pm', { queuedStart: true });
        if (!held.ok) throw new Error(held.reason);
        try {
          screen.page().dispatchElementEvent(button()!, 'click');
          await pumpWhile(() => !screen.transcript().includes('Could not start a new attempt.'), screen.pump, { deadlineMs: 4_000 });
          expect(retry).not.toHaveBeenCalled();
        } finally { held.reservation.release(); }
        const coordinator = teamRuns.mock.contexts[teamRuns.mock.calls.findIndex(([name, args]) =>
          name === 'dispatch_task' && args.instruction === instruction)];
        const result = await coordinator.run('dispatch_task', { agent: 'dev', instruction, resume_ref: ref });
        const replacement = /Handle: ([\w-]+)/.exec(result)?.[1];
        expect(replacement, result).toBeDefined();
        await pumpWhile(() => !inRow('Open new attempt'), screen.pump, { deadlineMs: 6_000 });
        expect(screen.transcript()).not.toContain('Could not start a new attempt.');
        await pumpWhile(() => !ledger.mock.calls.some(([identity]) => identity.ref.handle === replacement),
          screen.pump, { deadlineMs: 6_000 });
        return;
      }
      const existing = replies('pm').length;
      const clicked = button()!;
      if (action === 'continue') {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const originalContinue = TeamTools.prototype.continueStoppedTask;
        const continuation = vi.spyOn(TeamTools.prototype, 'continueStoppedTask').mockImplementation(async function (
          this: TeamTools, ...args
        ) {
          await held;
          return originalContinue.apply(this, args);
        });
        try {
          screen.page().dispatchElementEvent(clicked, 'click');
          await screen.pump();
          expect.soft(replies('pm').slice(existing)).toContain('Continuing task…');
          expect.soft(button()?.disabled).toBe(true);
          screen.page().dispatchElementEvent(clicked, 'click');
          screen.page().postedMessages.push({ command: 'recoverDelegationAttempt', handle, action: 'continue' });
          await screen.pump();
          expect.soft(continuation).toHaveBeenCalledTimes(1);
          expect.soft(screen.transcript()).not.toContain('Could not continue this task.');
        } finally { release(); }
      } else screen.page().dispatchElementEvent(clicked, 'click');
      if (action === 'retry') {
        await pumpWhile(() => !retry.mock.calls.length, screen.pump, { deadlineMs: 4_000 });
        expect(replies('pm').slice(existing)).toContain('Starting a new attempt…');
        expect(retry.mock.calls[0][1] === instruction, 'I1 recovery uses the original instruction bytes').toBe(true);
        expect(retry.mock.calls[0][2]).toMatch(/^rr-/);
        await pumpWhile(() => !reservations.mock.results.some(result => result.value?.ok) || !replies('pm').slice(existing).includes('New attempt started.'),
          screen.pump, { deadlineMs: 6_000 });
        const replacement = dispatches.mock.calls.find(([dispatch]) => dispatch.replacesHandle === handle)?.[0];
        expect(replacement?.instruction).toBe(instruction);
        await pumpWhile(() => !ledger.mock.calls.some(([identity]) => identity.ref.handle === replacement?.handle),
          screen.pump, { deadlineMs: 6_000 });
      } else if (action === 'stale-continue') {
        await pumpWhile(() => !screen.transcript().includes('Could not continue this task.'), screen.pump, { deadlineMs: 4_000 });
        expect(continued).toBe(false);
      } else {
        await pumpWhile(() => !continued || !replies('pm').slice(existing).includes('Task continued.'),
          screen.pump, { deadlineMs: 6_000 });
      }
    } finally {
      releasePm();
      if (retryCase && handle) await pumpWhile(() => !replies('pm').includes(`PM handled ${prompt}`),
        screen.pump, { deadlineMs: 6_000 });
    }
  });
