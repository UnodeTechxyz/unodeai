import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeAll, expect, it, vi } from 'vitest';
import { OpenAICompatBackend } from '../backend/OpenAICompatBackend';
import { TaskInputResolver } from '../backend/TaskContract';
import { MessageBus } from '../bus/MessageBus';
import { PersistenceManager } from '../state/PersistenceManager';
import type { AgentConfig } from '../types';
import { allowActivatedFixtureCommand } from './support/activatedCliIsolation';
import {
  agent, type chatScreen, context, installActivatedExtension, lastToolResult, latestUser, pumpWhile, replies, requests, scripts, sibling, workspace,
} from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
// Trust transitions can wait on the active request, its continuation, and the rendered notice.
vi.setConfig({ testTimeout: 60_000 });
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

const trustListeners: Array<() => void> = [];
host.overrides['vscode.workspace.onDidGrantWorkspaceTrust'] = (listener: () => void) => {
  trustListeners.push(listener);
  return { dispose() {} };
};

let screen: ReturnType<typeof chatScreen>;
let readNotices: (id: string) => string[];
const trustKey = 'vscode.workspace.isTrusted';
const exactFile = path.join(sibling, 'exact-file.txt');
beforeAll(() => { host.overrides[trustKey] = false; });
installActivatedExtension(host, (ready) => {
  screen = ready.screen;
  readNotices = (id) => (ready.chatProvider.loadHistory(id) as Array<{ text: string; runtimeNotice?: boolean }>)
    .filter((message) => message.runtimeNotice).map((message) => message.text);
}, {
  agents: [
    agent('backend-api-engineer', 'dev', 'Backend & API Engineer', 'trust-model'),
    { ...agent('solo', 'exact', 'Exact file grant', 'exact-model'), folderAccess: [{ path: exactFile, permission: 'readwrite' }] },
    agent('pm', 'pm', 'PM', 'pm-model'),
    agent('senior-dev', 'continuation-dev', 'Continuation Dev', 'continuation-model'),
    agent('senior-dev', 'answer-dev', 'Answer Dev', 'answer-model'),
    agent('senior-dev', 'failure-dev', 'Failure Dev', 'failure-model'),
  ],
});

function grantTrust() {
  host.overrides[trustKey] = true;
  expect(trustListeners.length).toBeGreaterThan(0);
  for (const listener of trustListeners) listener();
}

it('grants a running API agent its configured write and command tools', async () => {
  const vscode = await import('vscode');
  await vscode.workspace.getConfiguration('unode').update('commandApproval', 'all', vscode.ConfigurationTarget.Global);
  const writeMarker = path.join(workspace, 'trust-write.txt');
  const commandMarker = path.join(workspace, 'trust-command.txt');
  const command = 'node -e "require(\'fs\').writeFileSync(\'trust-command.txt\', \'written by the command\')"';
  allowActivatedFixtureCommand(command, workspace);
  const calls = [
    { name: 'write_file', args: { path: path.basename(writeMarker), content: 'written by the file tool' } },
    { name: 'run_command', args: { command } },
  ];
  const send = async (message: string, reply: string, grantDuringTurn = false) => {
    const results: string[] = [];
    scripts.set('trust-model', (request) => {
      const toolResult = lastToolResult(request);
      if (toolResult) results.push(toolResult);
      if (grantDuringTurn && !toolResult) grantTrust();
      const next = calls[results.length];
      return next ? { calls: [next] } : { text: reply };
    });
    await screen.send(message);
    await pumpWhile(() => !replies('dev').includes(reply), screen.pump);
    return results.join('\n');
  };

  await screen.select('dev');
  const restricted = await send('Try both tools before trust.', 'Restricted turn finished.');
  expect(restricted).toContain('write_file refused: trust');
  expect(restricted).toContain('run_command refused: trust');
  expect(restricted).toContain('Workspace Trust turned off write_file. Open Manage Workspace Trust in VS Code to trust the folder.');
  expect(restricted).toContain('You can still read and analyze files.');
  expect(fs.existsSync(writeMarker)).toBe(false);
  expect(fs.existsSync(commandMarker)).toBe(false);

  const inFlight = await send('Try both tools as trust is granted.', 'In-flight turn finished.', true);
  expect(readNotices('dev')).toContain('Backend & API Engineer will use the trusted folder from its next request.');
  expect(inFlight).toContain('write_file refused: trust. This agent will use the trusted folder from its next request.');
  expect(fs.existsSync(writeMarker)).toBe(false);
  const trusted = await send('Try both tools after trust.', 'Trusted turn finished.');
  expect(trusted).not.toMatch(/refused: (trust|capability)/);
  expect(fs.readFileSync(writeMarker, 'utf8')).toBe('written by the file tool');
  expect(fs.readFileSync(commandMarker, 'utf8')).toBe('written by the command');
  const nextRequest = requests.find((request) => latestUser(request).includes('Try both tools after trust.'));
  expect(nextRequest?.messages.some((message) => message.role === 'user' && String(message.content).includes('Try both tools before trust.'))).toBe(true);
});

it('re-resolves an outside exact-file grant without granting the neighboring file', async () => {
  host.overrides[trustKey] = false;
  const neighbor = path.join(sibling, 'neighbor.txt');
  fs.writeFileSync(exactFile, 'original exact file');
  fs.writeFileSync(neighbor, 'original neighboring file');
  const calls = [
    { name: 'read_file', args: { path: exactFile } },
    { name: 'write_file', args: { path: exactFile, content: 'updated exact file' } },
    { name: 'write_file', args: { path: neighbor, content: 'must not be written' } },
  ];
  const send = async (message: string, reply: string) => {
    const results: string[] = [];
    scripts.set('exact-model', (request) => {
      const result = lastToolResult(request);
      if (result) results.push(result);
      const call = calls[results.length];
      return call ? { calls: [call] } : { text: reply };
    });
    await screen.send(message);
    await pumpWhile(() => !replies('exact').includes(reply), screen.pump);
    return results;
  };

  await screen.select('exact');
  const restricted = await send('Check the granted file in Restricted Mode.', 'Restricted exact-file turn finished.');
  expect(restricted[0]).not.toContain('original exact file');
  expect(restricted[1]).toContain('write_file refused: trust');
  expect(fs.readFileSync(exactFile, 'utf8')).toBe('original exact file');

  grantTrust();
  const trusted = await send('Use the saved exact-file grant.', 'Trusted exact-file turn finished.');
  expect(trusted[0]).toContain('original exact file');
  expect(fs.readFileSync(exactFile, 'utf8')).toBe('updated exact file');
  expect(fs.readFileSync(neighbor, 'utf8')).toBe('original neighboring file');
});

function textContract(objective: string) {
  return {
    version: 1, objective, expected_deliverable: 'A short recommendation.',
    effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], constraints: [], dependencies: [],
    required_capabilities: { version: 1, capabilities: [] }, execution_strategy: 'delegate-required',
  };
}

it.each([
  { situation: 'the coordinator is already answering', worker: 'continuation-dev', model: 'continuation-model', personAnswers: false },
  { situation: 'the coordinator still owns the waiting delegation', worker: 'answer-dev', model: 'answer-model', personAnswers: true },
])('delivers an owed task continuation once after trust is granted when $situation', async ({ worker, model, personAnswers }) => {
  host.overrides[trustKey] = false;
  const sent = vi.spyOn(MessageBus.prototype, 'send');
  const terminal = vi.spyOn(TaskInputResolver.prototype, 'reviewObservationForAttempt');
  const starts = vi.spyOn(OpenAICompatBackend.prototype, 'start');
  const workerStarts = () => starts.mock.contexts.filter((backend) => (backend as OpenAICompatBackend).agentId === worker).length;
  const messages = () => sent.mock.results.map((result) => result.value);
  const objective = `Explain which format the ${worker} report should use.`;
  const waiting = `Waiting for the ${worker} format.`;
  let handle = '';
  let exchange = '';
  let attemptId = '';
  let allowAnswer!: () => void;
  const answerAllowed = new Promise<void>((resolve) => { allowAnswer = resolve; });
  const continuationInputs: string[] = [];
  const terminalCountsAtDelivery: number[] = [];
  const terminalCount = () => terminal.mock.calls.filter(([id]) => id === attemptId).length;
  try {
    scripts.set('pm-model', async (request) => {
      const said = latestUser(request);
      const tool = lastToolResult(request);
      if (said.includes('on a running task arrived.')) {
        if (tool) return { text: 'I told the teammate.' };
        exchange = /exchange (exchange-[0-9a-f]{8})/.exec(said)?.[1] ?? '';
        if (personAnswers) return { text: 'I asked about the format.' };
        await answerAllowed;
        return { calls: [{ name: 'reply_to_task', args: { handle, exchange_id: exchange, text: 'Use a table.' } }] };
      }
      if (said.includes('Give the teammate the format.')) {
        return tool ? { text: 'I told the teammate.' }
          : { calls: [{ name: 'reply_to_task', args: { handle, exchange_id: exchange, text: 'Use a table.' } }] };
      }
      if (said.includes('Async delegation result')) return { text: 'I received the recommendation.' };
      if (tool) {
        handle = /Handle: ([^\s.]+)/.exec(tool)?.[1] ?? '';
        return { text: 'The teammate is considering the format.' };
      }
      return { calls: [{ name: 'dispatch_task', args: { agent: worker, instruction: objective, contract: textContract(objective) } }] };
    });
    scripts.set(model, (request) => {
      const said = latestUser(request);
      if (said.includes('[Continuation of your assigned task]')) {
        continuationInputs.push(said);
        terminalCountsAtDelivery.push(terminalCount());
        return { text: 'The report should use a table.' };
      }
      return lastToolResult(request) ? { text: waiting }
        : { calls: [{ name: 'send_message', args: { target: 'coordinator', message: 'Table or list?', kind: 'question' } }] };
    });
    await screen.select('pm');
    await screen.send(objective);
    await pumpWhile(() => !exchange || !replies(worker).includes(waiting)
      || (personAnswers && !replies('pm').includes('I asked about the format.')), screen.pump);
    expect(exchange).toMatch(/^exchange-/);
    const assignment = messages().find((message) => message?.type === 'task.assign' && message.correlationId === handle);
    attemptId = assignment?.payload.taskAttempt?.attemptId ?? '';
    expect(attemptId).not.toBe('');
    expect(terminalCount()).toBe(0);
    expect(workerStarts()).toBe(1);

    grantTrust();
    expect(readNotices('pm')).toContain("PM will use the trusted folder on its next request after its team's work finishes.");
    if (personAnswers) await screen.send('Give the teammate the format.');
    else allowAnswer();
    await pumpWhile(() => !continuationInputs.length && !terminalCount(), screen.pump);
    expect(terminalCountsAtDelivery.length ? terminalCountsAtDelivery : [terminalCount()],
      'terminal callbacks already fired before the continuation reached the model').toEqual([0]);
    expect(continuationInputs).toEqual([expect.stringContaining('Answer: Use a table.')]);
    expect(workerStarts(), 'worker launches after the trust grant').toBe(2);
    const results = () => messages().filter((message) => message?.from === worker && message.correlationId === handle
      && (message.type === 'task.complete' || message.type === 'task.partial' || message.type === 'system.error'));
    await pumpWhile(() => !results().length, screen.pump);
    expect(continuationInputs).toHaveLength(1);
    expect(terminalCount()).toBe(1);
    expect(results()).toEqual([expect.objectContaining({ to: 'pm', type: 'task.complete',
      payload: expect.objectContaining({ instruction: 'The report should use a table.' }) })]);
    // Each case starts its coordinator under Restricted Mode.
    await host.commands.get('unode.agentStop')!('pm');
  } finally {
    allowAnswer();
    starts.mockRestore();
    sent.mockRestore();
    terminal.mockRestore();
  }
});

it('returns a correlated error for a delegation queued behind a failed trust refresh', async () => {
  host.overrides[trustKey] = false;
  const sent = vi.spyOn(MessageBus.prototype, 'send');
  const messages = () => sent.mock.results.map((result) => result.value);
  const originalStop = OpenAICompatBackend.prototype.stop;
  let reportStop!: () => void;
  const stopCanFinish = new Promise<void>((resolve) => { reportStop = resolve; });
  let stopBegan = false;
  const stop = vi.spyOn(OpenAICompatBackend.prototype, 'stop').mockImplementation(async function (this: OpenAICompatBackend) {
    const outcome = await originalStop.call(this);
    if (this.agentId !== 'failure-dev') return outcome;
    stopBegan = true;
    await stopCanFinish;
    return { stopped: false, detail: 'Fixture could not confirm cleanup.' };
  });
  try {
    const objective = 'Prepare the recommendation behind the refresh.';
    scripts.set('failure-model', () => ({ text: 'The restricted worker is ready.' }));
    scripts.set('pm-model', (request) => lastToolResult(request) || latestUser(request).includes('Async delegation result')
      ? { text: 'I read the delegation update.' }
      : { calls: [{ name: 'dispatch_task', args: { agent: 'failure-dev', instruction: objective, contract: textContract(objective) } }] });
    await screen.select('failure-dev');
    await screen.send('Start the worker in Restricted Mode.');
    await pumpWhile(() => !replies('failure-dev').includes('The restricted worker is ready.'), screen.pump);
    const firstRequestCount = requests.filter((request) => request.model === 'failure-model').length;

    grantTrust();
    await pumpWhile(() => !stopBegan, screen.pump);
    await screen.select('pm');
    await screen.send(objective);
    const findAssignment = () => messages().find((message) => message?.type === 'task.assign' && message.to === 'failure-dev');
    await pumpWhile(() => !findAssignment(), screen.pump);
    const assignment = findAssignment()!;
    const errors = () => messages().filter((message) => message?.type === 'system.error'
      && message.from === 'failure-dev' && message.correlationId === assignment.correlationId);
    reportStop();
    await pumpWhile(() => !readNotices('failure-dev').some((notice) => notice.includes('could not apply Workspace Trust')), screen.pump);
    expect(readNotices('failure-dev')).toContain('UnodeAi could not apply Workspace Trust to this agent. Stop and restart this agent to try again.');
    expect(errors()).toEqual([expect.objectContaining({ to: 'pm', payload: expect.objectContaining({
      instruction: expect.stringContaining('could not apply Workspace Trust'),
      metadata: expect.objectContaining({ isError: true, startRefused: true }),
    }) })]);
    expect(requests.filter((request) => request.model === 'failure-model')).toHaveLength(firstRequestCount);
  } finally {
    reportStop();
    stop.mockRestore();
    sent.mockRestore();
  }
});

it('uses the original and copied saved team on both sides of Workspace Trust', async () => {
  const ref = { scope: 'workspace' as const, slug: 'trust-fixture' };
  const copy = 'trust-copy';
  const storage = new PersistenceManager(context as never, undefined, () => workspace);
  await storage.saveTeamToLibrary(ref, 'Trust fixture', [
    agent('senior-dev', 'saved-dev', 'Saved developer', 'saved-trust-model'),
    { ...agent('senior-dev', 'saved-off', 'Saved Off', 'saved-off-model'), executePreference: 'deny', publicSearch: 'off' },
  ]);
  const teamDir = path.join(workspace, '.unode', 'teams');
  fs.copyFileSync(path.join(teamDir, `${ref.slug}.json`), path.join(teamDir, `${copy}.json`));
  const prior = host.overrides['vscode.window.createQuickPick'];
  const open = async (slug: string) => {
    type Pick = { ref?: { slug: string } };
    host.overrides['vscode.window.createQuickPick'] = () => {
      let accept: () => void;
      return {
        items: [] as Pick[], selectedItems: [] as Pick[],
        onDidAccept(callback: () => void) { accept = callback; },
        onDidHide() {}, onDidTriggerItemButton() {}, hide() {}, dispose() {},
        show() {
          this.selectedItems = this.items.filter(item => item.ref?.slug === slug);
          expect(this.selectedItems).toHaveLength(1);
          accept();
        },
      };
    };
    const loaded = await host.commands.get('unode.openSavedTeam')!() as AgentConfig[];
    expect(loaded.find(member => member.id === 'saved-off')).toMatchObject({ executePreference: 'deny', publicSearch: 'off' });
    expect(loaded.find(member => member.id === 'saved-off')?.allowedTools).not.toContain('execute');
    await screen.select('saved-dev');
  };
  const tryTools = async (name: string, permitted: boolean) => {
    const write = `${name}-write.txt`;
    const run = `${name}-command.txt`;
    const command = `node -e "require('fs').writeFileSync('${run}', 'command')"`;
    allowActivatedFixtureCommand(command, workspace);
    const marker = `finished ${name}`;
    const results: string[] = [];
    const calls = [{ name: 'write_file', args: { path: write, content: 'file tool' } }, { name: 'run_command', args: { command } }];
    scripts.set('saved-trust-model', request => {
      const result = lastToolResult(request);
      if (result) results.push(result);
      const call = calls[results.length];
      return call ? { calls: [call] } : { text: marker };
    });
    await screen.send(`Try both saved tools for ${name}.`);
    await pumpWhile(() => !replies('saved-dev').includes(marker), screen.pump);
    if (permitted) {
      expect(fs.readFileSync(path.join(workspace, write), 'utf8')).toBe('file tool');
      expect(fs.readFileSync(path.join(workspace, run), 'utf8')).toBe('command');
    } else {
      expect(results.join('\n')).toMatch(/write_file refused: trust[\s\S]*run_command refused: trust/);
      expect(fs.existsSync(path.join(workspace, write))).toBe(false);
      expect(fs.existsSync(path.join(workspace, run))).toBe(false);
    }
  };
  const vscode = await import('vscode');
  await vscode.workspace.getConfiguration('unode').update('commandApproval', 'all', vscode.ConfigurationTarget.Global);
  try {
    host.overrides[trustKey] = false;
    await open(copy);
    await tryTools('restricted-copy', false);
    grantTrust();
    await tryTools('trusted-copy', true);
    await open(ref.slug);
    await tryTools('trusted-original', true);
  } finally {
    host.overrides[trustKey] = true;
    host.overrides['vscode.window.createQuickPick'] = prior;
  }
});
