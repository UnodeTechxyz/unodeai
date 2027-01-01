import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { WebviewElement } from '../views/__tests__/support/webviewBoot';
import { RunLedger } from '../observability/RunLedger';
import { PersistenceManager } from '../state/PersistenceManager';
import { TurnOutcomeAccumulator } from '../session/turnOutcomeReceipt';
import {
  type chatScreen, elsewhere, installActivatedExtension, lastToolResult, latestUser, pumpWhile, replies, scripts, workspace,
} from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
// The running request waits for the refusal, the grant receipt, and the retried read.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let screen: ReturnType<typeof chatScreen>;
installActivatedExtension(host, (ready) => { screen = ready.screen; });

const descendants = (node: WebviewElement): WebviewElement[] => {
  const children = Array.isArray(node.children) ? node.children as WebviewElement[] : [];
  return children.flatMap(child => [child, ...descendants(child)]);
};

const textContract = (objective: string) => ({ version: 1, objective, expected_deliverable: 'A short answer.',
  effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], constraints: [], dependencies: [],
  required_capabilities: { version: 1, capabilities: [] }, execution_strategy: 'delegate-required' });

describe('outside file access through activation', () => {
  it('withdraws the teammate’s Grant access action when its assignment ends', async () => {
    const file = 'ended-assignment.txt';
    const target = path.join(elsewhere, file);
    fs.writeFileSync(target, 'Outside this project.');
    const prompt = `Read the delegated fixture ${file}.`;
    const reply = 'I need access to continue.';
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    scripts.set('dev-model', async request => {
      if (!lastToolResult(request)) return { calls: [{ name: 'read_file', args: { path: target } }] };
      await held;
      return { text: reply };
    });
    scripts.set('pm-model', request => latestUser(request) === prompt && !lastToolResult(request)
      ? { calls: [{ name: 'dispatch_task', args: { agent: 'dev', instruction: prompt, contract: textContract(prompt) } }] }
      : { text: 'Assigned the work.' });
    const pickerKey = 'vscode.window.showQuickPick';
    const previous = host.overrides[pickerKey];
    const picker = vi.fn();
    host.overrides[pickerKey] = picker;
    const card = () => descendants(screen.page().elements.get('transcript')!).find(node =>
      String(node.className).includes('outcome-repair') && descendants(node).some(child => String(child.textContent).includes(target)));
    const cardHas = (label: string) => !!card() && descendants(card()!).some(node => node.textContent === label);
    try {
      await screen.select('pm');
      await screen.send(prompt);
      await screen.select('dev');
      await pumpWhile(() => !cardHas('Grant access'), screen.pump, { deadlineMs: 8_000 });
      release();
      await pumpWhile(() => !replies('dev').includes(reply), screen.pump, { deadlineMs: 8_000 });
      await screen.pump();
      expect(cardHas('This assignment has ended.')).toBe(true);
      expect(cardHas('Grant access')).toBe(false);
      expect(picker).not.toHaveBeenCalled();
    } finally {
      release();
      host.overrides[pickerKey] = previous;
    }
  });

  it.each([0, 60])('offers a named file at request start and continues the original request after a grant (%i ms)', async delayMs => {
    const target = path.join(elsewhere, `named-${delayMs}.txt`);
    fs.writeFileSync(target, 'Named fixture.');
    const prompt = `Explain the file at "${target}".`;
    let turns = 0;
    scripts.set('dev-model', async request => {
      if (latestUser(request) === prompt) turns++;
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      return { text: `Named fixture reply ${delayMs}/${turns}` };
    });
    const pickKey = 'vscode.window.showQuickPick';
    const previous = host.overrides[pickKey];
    host.overrides[pickKey] = async (items: Array<{ label: string }>) => items.find(item => item.label === 'Read — For this session');
    const firstWarning = host.warnings.length;
    const accessCard = () => descendants(screen.page().elements.get('transcript')!)
      .filter(node => String(node.className).includes('outcome-repair'))
      .find(node => descendants(node).some(child => String(child.textContent).includes(target)));
    const action = (label: string) => {
      const card = accessCard();
      return card && descendants(card).find(node => node.textContent === label);
    };
    try {
      await screen.select('dev');
      await screen.send(prompt);
      await pumpWhile(() => !action('Grant access') || !host.warnings.slice(firstWarning).some(line =>
        line.includes('Dev needs access.') && line.includes(target)), screen.pump, { deadlineMs: 8_000 });
      await pumpWhile(() => !replies('dev').includes(`Named fixture reply ${delayMs}/1`), screen.pump, { deadlineMs: 8_000 });
      screen.page().dispatchElementEvent(action('Grant access')!, 'click');
      await pumpWhile(() => !action('Continue'), screen.pump, { deadlineMs: 8_000 });
      expect(turns).toBe(1);
      screen.page().dispatchElementEvent(action('Continue')!, 'click');
      await pumpWhile(() => !replies('dev').includes(`Named fixture reply ${delayMs}/2`), screen.pump, { deadlineMs: 8_000 });
      expect(turns).toBe(2);
    } finally {
      host.overrides[pickKey] = previous;
    }
  });

  it.each([[0, true], [60, true], [0, false], [60, false]] as const)(
    'completes a shared grant (%i ms, via notice after Decline: %s)', async (delayMs, declineFirst) => {
    const file = `grant-${delayMs}-${declineFirst}.txt`;
    const target = path.join(elsewhere, file);
    fs.writeFileSync(target, 'Delegated fixture accessible after grant.');
    const prompt = `Read the delegated fixture ${file}.`;
    const finishText = `Read confirmed for ${prompt}`;
    let refusal: string | undefined;
    let retry: string | undefined;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const read = { calls: [{ name: 'read_file', args: { path: target } }] };
    scripts.set('dev-model', async request => {
      const result = lastToolResult(request);
      if (!result) {
        if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
        return read;
      }
      if (refusal === undefined) {
        refusal = result;
        await held;
        return read;
      }
      retry = result;
      return { text: finishText };
    });
    scripts.set('pm-model', request => latestUser(request) === prompt && !lastToolResult(request)
      ? { calls: [{ name: 'dispatch_task', args: { agent: 'dev', instruction: prompt, contract: textContract(prompt) } }] }
      : { text: `PM handled ${prompt}` });
    const warningKey = 'vscode.window.showWarningMessage';
    const pickKey = 'vscode.window.showQuickPick';
    const oldWarning = host.overrides[warningKey];
    const oldPicker = host.overrides[pickKey];
    let answerNotice!: (choice: string | undefined) => void;
    const notice = new Promise<string | undefined>(resolve => { answerNotice = resolve; });
    const warning = vi.fn(async (text: string) => text.includes(target) ? notice : undefined);
    let finishPick!: (choice: { label: string } | undefined) => void;
    const pick = new Promise<{ label: string } | undefined>(resolve => { finishPick = resolve; });
    const picker = vi.fn(async (_items: Array<{ label: string }>) => pick);
    if (declineFirst) picker.mockResolvedValueOnce(undefined);
    host.overrides[warningKey] = warning;
    host.overrides[pickKey] = picker;
    const card = () => descendants(screen.page().elements.get('transcript')!).find(node =>
      String(node.className).includes('outcome-repair') && descendants(node).some(child => String(child.textContent).includes(target)));
    const button = (label: string) => card() && descendants(card()!).find(node => node.textContent === label);
    try {
      await screen.select('dev');
      await screen.select('pm');
      await screen.send(prompt);
      await pumpWhile(() => !refusal || !button('Decline') || !warning.mock.calls.some(([line]) => line.includes(target)),
        screen.pump, { deadlineMs: 8_000 });
      if (declineFirst) {
        screen.page().dispatchElementEvent(button('Decline')!, 'click');
        await pumpWhile(() => !button('Grant access') || !descendants(card()!).some(node => node.textContent === 'Access declined.'),
          screen.pump, { deadlineMs: 4_000 });
        screen.page().dispatchElementEvent(button('Grant access')!, 'click');
        await pumpWhile(() => !picker.mock.calls.length || !button('Grant access'), screen.pump, { deadlineMs: 4_000 });
        expect(descendants(card()!).some(node => node.textContent === 'Access declined.')).toBe(true);
        expect(button('Decline')).toBeUndefined();
        answerNotice('Grant access');
      } else {
        screen.page().dispatchElementEvent(button('Grant access')!, 'click');
      }
      const picks = declineFirst ? 2 : 1;
      await pumpWhile(() => picker.mock.calls.length < picks, screen.pump, { deadlineMs: 4_000 });
      expect(picker).toHaveBeenCalledTimes(picks);
      finishPick(picker.mock.calls.at(-1)![0].find(item => item.label === 'Read — For this request'));
      await pumpWhile(() => !screen.transcript().includes(`File ${file} — Read access granted`),
        screen.pump, { deadlineMs: 4_000 });
      release();
      await pumpWhile(() => retry === undefined || !replies('dev').includes(finishText), screen.pump, { deadlineMs: 8_000 });
      expect(retry).toContain('Delegated fixture accessible after grant.');
    } finally {
      answerNotice(undefined);
      finishPick(undefined);
      release();
      host.overrides[warningKey] = oldWarning;
      host.overrides[pickKey] = oldPicker;
    }
  });

  it.each([0, 60])('reports a failed save with its row outside the selected chat (%i ms)', async delayMs => {
    const prompt = `Save failure fixture ${delayMs}.`;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let handle: string | undefined;
    const save = PersistenceManager.prototype.saveResultMailboxEntry;
    const saved = vi.spyOn(PersistenceManager.prototype, 'saveResultMailboxEntry').mockImplementation(function (this: PersistenceManager, entry, ...args) {
      return entry.ref.handle === handle ? Promise.resolve(undefined) : save.call(this, entry, ...args);
    });
    scripts.set('dev-model', async () => {
      await held;
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      return { text: `Completed ${prompt}` };
    });
    scripts.set('pm-model', request => {
      const result = lastToolResult(request);
      if (result) handle ??= /Handle: ([\w-]+)/.exec(result)?.[1];
      return latestUser(request) === prompt && !result
        ? { calls: [{ name: 'dispatch_task', args: { agent: 'dev', instruction: prompt, contract: textContract(prompt) } }] }
        : { text: `PM handled ${prompt}` };
    });
    const existing = replies('pm').length;
    try {
      await screen.select('pm');
      await screen.send(prompt);
      await pumpWhile(() => !handle, screen.pump, { deadlineMs: 8_000 });
      await screen.select('writer');
      expect(descendants(screen.page().elements.get('transcript')!).some(node => node.id === `delegation-attempt-${handle}`)).toBe(false);
      release();
      await pumpWhile(() => !saved.mock.calls.some(([entry]) => entry.ref.handle === handle), screen.pump, { deadlineMs: 8_000 });
      await pumpWhile(() => !replies('pm').slice(existing).includes('The result could not be saved for recovery.'),
        screen.pump, { deadlineMs: 4_000 });
    } finally {
      release();
      saved.mockRestore();
    }
  });

  it.each([0, 60])('shares the delegated missing-parent offer and opens only one explicit folder choice (%i ms)', async (delayMs) => {
    const root = fs.mkdtempSync(path.join(elsewhere, 'd1-temp-'));
    const target = path.join(root, 'icii_cp', 'show.py');
    const prompt = `Check the D1 fixture ${delayMs}.`;
    let refusal: string | undefined;
    let releaseWorker!: () => void;
    const held = new Promise<void>(resolve => { releaseWorker = resolve; });
    scripts.set('dev-model', async request => {
      if (!lastToolResult(request)) {
        if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
        return { calls: [{ name: 'read_file', args: { path: target } }] };
      }
      refusal = lastToolResult(request);
      await held;
      return { text: `Finished ${prompt}` };
    });
    scripts.set('pm-model', request => {
      if (latestUser(request) !== prompt || lastToolResult(request)) return { text: `Dispatch handled ${prompt}` };
      return { calls: [{ name: 'dispatch_task', args: {
        agent: 'dev', instruction: prompt,
        contract: { version: 1, objective: prompt, expected_deliverable: 'A short answer.',
          effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], constraints: [], dependencies: [],
          required_capabilities: { version: 1, capabilities: [] }, execution_strategy: 'delegate-required' },
      } }] };
    });
    const pickKey = 'vscode.window.showQuickPick';
    const previousPick = host.overrides[pickKey];
    let closePicker!: () => void;
    const pickerWait = new Promise<undefined>(resolve => { closePicker = () => resolve(undefined); });
    const picker = vi.fn(async (_items: Array<{ label: string; detail: string }>, _options: { title: string }) => pickerWait);
    host.overrides[pickKey] = picker;
    const accessCard = () => descendants(screen.page().elements.get('transcript')!).find(node =>
      String(node.className).includes('outcome-repair') && descendants(node).some(child => String(child.textContent).includes(target)));
    const grantButton = () => {
      const button = descendants(accessCard()!).find(node => node.textContent === 'Grant access');
      expect(button).toBeDefined();
      return button!;
    };
    try {
      await screen.select('pm');
      await screen.send(prompt);
      await pumpWhile(() => !refusal, screen.pump);
      await screen.select('dev');
      await pumpWhile(() => !accessCard(), screen.pump, { deadlineMs: 4_000 });
      const workerClick = grantButton();
      await screen.select('pm');
      await pumpWhile(() => !accessCard(), screen.pump, { deadlineMs: 4_000 });
      expect.soft(descendants(screen.page().elements.get('transcript')!).some(node =>
        node.dataset.delegationLive === 'true' && !!node.dataset.startedAt), 'F4 working row live clock').toBe(true);
      expect(descendants(accessCard()!).some(node => String(node.textContent).includes('existing parent folder'))).toBe(true);
      screen.page().dispatchElementEvent(grantButton(), 'click');
      await pumpWhile(() => !picker.mock.calls.length, screen.pump);
      await screen.select('dev');
      screen.page().dispatchElementEvent(workerClick, 'click');
      await pumpWhile(() => replies('dev').includes('This file access choice is no longer available. Check the current access card.') === false,
        screen.pump, { deadlineMs: 4_000 });
      expect(picker.mock.calls).toHaveLength(1);
      const [items, options] = picker.mock.calls[0];
      expect(options.title).toBe('The agent asked for a file in a folder that does not exist yet.');
      expect(items).toEqual([{ label: 'Grant folder access', detail: `Grant Read access to the existing folder ${root}. This includes its other files.` }]);
      closePicker();
      await pumpWhile(() => !screen.transcript().includes('Access still needed.'), screen.pump);
      releaseWorker();
      await pumpWhile(() => !replies('dev').includes(`Finished ${prompt}`), screen.pump);
    } finally {
      closePicker();
      releaseWorker();
      host.overrides[pickKey] = previousPick;
    }
  });

  it.for([[0, false, false], [60, false, false], [0, true, false], [60, true, false], [0, false, true]] as const)(
    'keeps a PM memo and renders partial delivery once (%i ms, unknown execution %s, redirect %s)', async ([delayMs, unknown, redirect], context) => {
    const prompt = `Inventory the three D1 outputs ${delayMs}/${unknown}/${redirect}.`;
    const memo = `d1-memo-${delayMs}-${unknown}.txt`;
    const folder = redirect ? 'delivered' : '';
    const files = [1, 2, 3].map(n => path.join(folder, `d1-output-${delayMs}-${unknown}-${n}.txt`));
    if (redirect) fs.mkdirSync(path.join(workspace, folder));
    const terminal = `Finished writing the first file for ${prompt}`;
    let dispatch: string | undefined;
    let workerResult: string | undefined;
    scripts.set('dev-model', async request => {
      const result = lastToolResult(request);
      if (!result) return { calls: [{ name: 'write_file', args: { path: files[0], content: 'One delivered result.' } }] };
      workerResult = result;
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      return { text: terminal };
    });
    scripts.set('pm-model', request => {
      if (latestUser(request) !== prompt) return { text: 'Reviewed the incomplete results.' };
      const result = lastToolResult(request);
      if (!result) return { calls: [{ name: 'write_file', args: { path: memo, content: 'Memo delivered by the PM.' } }] };
      if (result.includes('Handle:')) { dispatch = /Handle: ([\w-]+)/.exec(result)?.[1]; return { text: `Dispatched ${prompt}` }; }
      return { calls: [{ name: 'dispatch_task', args: {
        agent: 'dev', instruction: prompt,
        contract: { version: 2, objective: prompt, expected_deliverable: 'Three files.',
          outputs: files.map((file, index) => ({ output_id: `out-${index}`, path: path.join(workspace, file), kind: 'file', required: true })),
          effects: { read_files: [], expected_file_effect: 'create' }, inputs: [], constraints: [], dependencies: [],
          required_capabilities: { version: 1, capabilities: ['write'] }, execution_strategy: 'delegate-required' },
      } }] };
    });
    const finish = TurnOutcomeAccumulator.prototype.finish;
    const gap = vi.spyOn(TurnOutcomeAccumulator.prototype, 'finish').mockImplementation(function (this: TurnOutcomeAccumulator, turn) {
      if (unknown && dispatch && turn.correlationId === dispatch && turn.agentId === 'dev') this.unjoinedHostDecision();
      return finish.call(this, turn);
    });
    const settles = vi.spyOn(RunLedger.prototype, 'recordResultSettlement');
    const open = vi.fn(async (uri: { fsPath: string }) => ({ uri }));
    const show = vi.fn(async () => undefined);
    const oldOpen = host.overrides['vscode.workspace.openTextDocument'];
    const oldShow = host.overrides['vscode.window.showTextDocument'];
    host.overrides['vscode.workspace.openTextDocument'] = open;
    host.overrides['vscode.window.showTextDocument'] = show;
    try {
      await screen.select('pm');
      await screen.send(prompt);
      await pumpWhile(() => !dispatch || !workerResult || !settles.mock.calls.some(([identity]) => identity.ref.handle === dispatch)
        || !replies('dev').includes(terminal), screen.pump, { deadlineMs: 10_000 });
      const row = () => descendants(screen.page().elements.get('transcript')!)
        .filter(node => node.id === `delegation-attempt-${dispatch}`);
      await pumpWhile(() => !row().some(item => descendants(item).some(node => node.textContent === 'Partially delivered')),
        screen.pump, { deadlineMs: 4_000 });
      expect(row()).toHaveLength(1);
      const contents = () => descendants(row()[0]).map(node => node.textContent).join(' | ');
      expect(contents()).toContain('1 of 3 files delivered.');
      if (unknown) {
        const unknownOutcome = 'Tool outcome unknown. Check the affected files before repeating the command.';
        await pumpWhile(() => !row()[0] || !contents().includes(unknownOutcome), screen.pump, { deadlineMs: 4_000 });
        expect(contents()).toContain(unknownOutcome);
        expect(contents()).toContain('Check the files, then ask the Project Manager to finish the remaining work.');
        expect(contents()).not.toMatch(/Try again|Continue task/);
      }
      expect(fs.readFileSync(path.join(workspace, memo), 'utf8')).toBe('Memo delivered by the PM.');
      expect(files.map(file => fs.existsSync(path.join(workspace, file)))).toEqual([true, false, false]);
      const buttons = descendants(row()[0]).filter(node => node.textContent === 'Open file');
      expect(buttons).toHaveLength(1);
      screen.page().dispatchElementEvent(buttons[0], 'click');
      await pumpWhile(() => !show.mock.calls.length, screen.pump, { deadlineMs: 4_000 });
      expect(open.mock.calls.map(([uri]) => uri.fsPath)).toEqual([path.join(workspace, files[0])]);
      const editedPath = path.join(workspace, files[0]);
      fs.writeFileSync(editedPath, 'The user edited the delivered result in place.');
      const editWarnings = host.warnings.length;
      screen.page().dispatchElementEvent(buttons[0], 'click');
      await pumpWhile(() => show.mock.calls.length < 2 && host.warnings.length === editWarnings,
        screen.pump, { deadlineMs: 4_000 });
      expect(host.warnings.slice(editWarnings)).not.toContain('File is no longer available.');
      expect(open).toHaveBeenCalledTimes(2);
      const replacementPath = `${editedPath}.replacement`;
      fs.writeFileSync(replacementPath, 'The user saved the delivered result by replacing it.');
      fs.renameSync(replacementPath, editedPath);
      const replacementWarnings = host.warnings.length;
      screen.page().dispatchElementEvent(buttons[0], 'click');
      await pumpWhile(() => show.mock.calls.length < 3 && host.warnings.length === replacementWarnings,
        screen.pump, { deadlineMs: 4_000 });
      expect(host.warnings.slice(replacementWarnings)).not.toContain('File is no longer available.');
      expect(open).toHaveBeenCalledTimes(3);
      expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ fsPath: editedPath }));
      fs.unlinkSync(editedPath);
      const warnings = host.warnings.length;
      screen.page().dispatchElementEvent(buttons[0], 'click');
      await pumpWhile(() => !host.warnings.slice(warnings).includes('File is no longer available.'), screen.pump, { deadlineMs: 4_000 });
      expect(open).toHaveBeenCalledTimes(3);
      if (redirect) {
        const deliveredFolder = path.dirname(editedPath);
        const redirectedFolder = path.join(workspace, 'redirect-target');
        fs.mkdirSync(redirectedFolder);
        fs.writeFileSync(path.join(redirectedFolder, path.basename(editedPath)), 'A regular file within the read ceiling.');
        fs.rmdirSync(deliveredFolder);
        try {
          fs.symlinkSync(redirectedFolder, deliveredFolder, process.platform === 'win32' ? 'junction' : 'dir');
        } catch (error) {
          if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
            return context.skip();
          }
          throw error;
        }
        expect(fs.realpathSync.native(editedPath)).toBe(path.join(redirectedFolder, path.basename(editedPath)));
        const redirectWarnings = host.warnings.length;
        screen.page().dispatchElementEvent(buttons[0], 'click');
        await pumpWhile(() => show.mock.calls.length === 3 && host.warnings.length === redirectWarnings,
          screen.pump, { deadlineMs: 4_000 });
        expect(host.warnings.slice(redirectWarnings)).toContain('File is no longer available.');
        expect(open).toHaveBeenCalledTimes(3);
      }
    } finally {
      gap.mockRestore();
      settles.mockRestore();
      host.overrides['vscode.workspace.openTextDocument'] = oldOpen;
      host.overrides['vscode.window.showTextDocument'] = oldShow;
    }
  });

  it.each(['running', 'ended'] as const)('offers Read first for a refused read with the request %s', async (state) => {
    const folder = fs.mkdtempSync(path.join(elsewhere, 'skill-'));
    const target = path.join(folder, 'SKILL.md');
    const contents = `Synthetic skill for the ${state} request.`;
    fs.writeFileSync(target, contents);
    const running = state === 'running';
    const reply = `Finished the ${state} skill request.`;
    const calls = [{ name: 'read_file', args: { path: target } }];
    let refused: string | undefined;
    let retried: string | undefined;
    let release!: () => void;
    const retry = new Promise<void>((resolve) => { release = resolve; });
    scripts.set('dev-model', async (request) => {
      const result = lastToolResult(request);
      if (!result) return { calls };
      if (refused === undefined) {
        refused = result;
        if (running) { await retry; return { calls }; }
      } else {
        retried = result;
      }
      return { text: reply };
    });

    const pickKey = 'vscode.window.showQuickPick';
    const previousPick = host.overrides[pickKey];
    const picker = vi.fn(async (items: Array<{ label: string }>) => running ? items[0] : items.find(item => item.label === 'Read + Write — For this session'));
    host.overrides[pickKey] = picker;
    const warningStart = host.warnings.length;
    try {
      await screen.select('dev');
      await screen.send(`Read the synthetic skill for the ${state} request.`);
      await pumpWhile(() => running ? refused === undefined : !replies('dev').includes(reply), screen.pump);
      expect(refused).not.toContain(contents);
      expect.soft(host.warnings.slice(warningStart), 'notice identifies the refused read').toEqual([expect.stringContaining(`couldn’t read it. Work continues without it.\nChoose Grant access. A grant won’t restart the request. ${target}`)]);
      const descendants = (node: WebviewElement): WebviewElement[] => {
        const children = Array.isArray(node.children) ? node.children as WebviewElement[] : [];
        return children.flatMap(child => [child, ...descendants(child)]);
      };
      const card = descendants(screen.page().elements.get('transcript')!).reverse().find(node =>
        String(node.className).includes('outcome-repair') && descendants(node).some(child => String(child.textContent).includes(target)));
      expect(card).toBeDefined();
      const items = descendants(card!);
      expect.soft(items.some(node => String(node.textContent).includes('Read access is needed')), 'read operation on the card').toBe(true);
      const button = items.find(node => node.textContent === 'Grant access');
      expect(button).toBeDefined();
      screen.page().dispatchElementEvent(button!, 'click');
      await screen.pump();
      expect(picker).toHaveBeenCalledTimes(1);
      expect(picker.mock.calls[0][0].map(item => item.label), 'Read options precede Read + Write options').toEqual(running
        ? ['Read — For this request', 'Read — For this session', 'Read + Write — For this request', 'Read + Write — For this session']
        : ['Read — For this session', 'Read + Write — For this session']);
      const receipt = running ? 'File SKILL.md — Read access granted' : 'File SKILL.md — Read + Write access granted';
      await pumpWhile(() => !screen.transcript().includes(receipt), screen.pump);
      release();
      if (running) {
        await pumpWhile(() => !replies('dev').includes(reply), screen.pump);
        expect(retried).toContain(contents);
      }
    } finally {
      release();
      host.overrides[pickKey] = previousPick;
    }
  });
});
