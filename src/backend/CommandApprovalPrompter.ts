/*---------------------------------------------------------------------------------------------
 *  UnodeAi - CommandApprovalPrompter (F2)
 *  Guided command-execution enablement. When command policy is 'none' (safe default),
 *  prompts the user once to switch to 'allowlist' with safe prefixes for npm, node, git,
 *  python, etc. Never enables 'all' mode.
 *
 *  Pure helpers (SAFE_COMMAND_PREFIXES, isApprovalNeeded) live in CommandPolicy.ts
 *  so tests can import them without pulling in the vscode module.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { CommandApprovalMode, SAFE_COMMAND_TEMPLATES, isApprovalNeeded } from './CommandPolicy';
import { type CommandApprovalKey, reviewedSafeApprovalKeys } from './CommandShell';
import { blockingPrompt, type PromptWait } from '../views/attentionSignal';
import type { OverwriteDecisionRequest } from './fileWritePolicy';
import { activeAdminPolicy, refreshAdminPolicy } from '../settings/AuthoritySettings';
import { MANAGED_LABEL, SAVED_CHOICE } from '../settings/ManagedPolicyPresentation';

function managedCommandPolicy() {
  return activeAdminPolicy()?.commands;
}

function managedCommandPrompt(): string | undefined {
  const policy = managedCommandPolicy();
  return policy ? MANAGED_LABEL + '. Effective now: Off. Organization command limit: ' + policy.mode
    + (policy.allowedCommands.length ? '; organization templates: ' + policy.allowedCommands.join(', ') : '')
    + '. ' + SAVED_CHOICE : undefined;
}

/** A folder has no restore copy. Its negative default is a real button, never a close affordance. */
export async function confirmFolderDelete(request: OverwriteDecisionRequest, key: string, wait: PromptWait): Promise<boolean> {
  if (request.signal?.aborted || !vscode.window) return false;
  const files = request.foreignFiles ?? [];
  const quote = (value: string) => JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const listing = files.slice(0, 10).map(quote).join(', ') + (files.length > 10 ? ` and ${files.length - 10} more` : '');
  try {
    const choice = await blockingPrompt(key, () => vscode.window.showWarningMessage(
      `Delete ${quote(request.path)}, including files UnodeAi didn’t create?\nUnodeAi saves no file versions for this deletion.${listing ? ' Files include ' + listing + '.' : ''}`,
      { modal: true }, "Don't delete", 'Delete folder',
    ), wait);
    return choice === 'Delete folder' && !request.signal?.aborted;
  } catch { return false; }
}

/** Never a remembered grant. The negative button is first and is NOT a close affordance. */
export async function confirmDangerousCommand(command: string, agentName: string, cwd: string | undefined, key: string | undefined, wait: PromptWait,
  note?: string, signal?: AbortSignal, deleteSummary?: string, onDecided?: () => void, expiry?: AbortSignal): Promise<boolean> {
  if (signal?.aborted || expiry?.aborted) return false;
  const [effect, explanation, ...additionalWarnings] = deleteSummary?.split(/\r?\n/) ?? [];
  const title = effect ?? `${agentName} wants to run a potentially destructive command${cwd ? ' in ' + cwd : ''}.`;
  const reason = 'UnodeAi could not confirm that the command only deletes authorized files.';
  const detail = [effect ? [explanation, `Requested by ${agentName}.`].filter(Boolean).join(' ') : reason, ...additionalWarnings, note]
    .filter(Boolean).join('\n');
  const current = (choice?: string) => {
    // Always a corner notice: the agent has gone on, and a dialog would keep its next question waiting behind OK.
    if (expiry?.aborted && choice) void vscode.window.showInformationMessage('This question expired. The command did not run.');
    return !signal?.aborted && !expiry?.aborted;
  };
  const choice = await blockingPrompt(key, () => vscode.window.showWarningMessage(
    title, { modal: true, detail }, "Don't run", 'Run it', 'Show command',
  ), wait);
  if (choice !== 'Run it' && choice !== 'Show command') {
    if (choice === "Don't run" && current(choice)) onDecided?.();
    return false;
  }
  if (!current(choice)) return false;
  if (choice === 'Run it') {
    onDecided?.();
    return true;
  }

  const revealedChoice = await blockingPrompt(key, () => vscode.window.showWarningMessage(
    title, { modal: true, detail: `${detail}\n\n${command}` }, "Don't run", 'Run it',
  ), wait);
  if (revealedChoice !== 'Run it') {
    if (revealedChoice === "Don't run" && current(revealedChoice)) onDecided?.();
    return false;
  }
  if (!current(revealedChoice)) return false;
  onDecided?.();
  return true;
}

export interface ProjectCommandApprovalWriter {
  enableExecution(keys: readonly CommandApprovalKey[]): Promise<boolean>;
}

/**
 * Show a one-time modal prompt asking the user to enable safe command execution.
 * If accepted, records ask-mode + the reviewed templates in UnodeAi's workspaceState bucket for the
 * current first folder, as one key per shell grammar that can run each template (cmd.exe, PowerShell and
 * POSIX shells), in one write. It never changes user-wide settings or writes repository files.
 */
export async function promptCommandApproval(
  currentMode: CommandApprovalMode,
  projectApprovals: ProjectCommandApprovalWriter,
): Promise<boolean> {
  if (!isApprovalNeeded(currentMode)) return false;
  await refreshAdminPolicy();
  if (managedCommandPolicy()?.mode === 'none') return false;
  const managed = managedCommandPrompt();
  const result = await vscode.window.showInformationMessage(
    managed ? managed + '\n\nEnable commands for this project within the organization limit? Existing approval rules still apply.' : 'Enable commands for this project?\nCommon inspection, build and test commands run automatically. Other commands ask first.',
    { modal: true },
    'Keep Disabled',
    'Enable Command Execution'
  );

  if (result !== 'Enable Command Execution') {
    return false;
  }

  await refreshAdminPolicy();
  if (managedCommandPolicy()?.mode === 'none') return false;
  return projectApprovals.enableExecution(reviewedSafeApprovalKeys(SAFE_COMMAND_TEMPLATES));
}

/** F2.3: Non-modal warning when a command was blocked due to 'none' mode. */
export function showBlockedWarning(): void {
  const managed = managedCommandPrompt();
  if (managedCommandPolicy()?.mode === 'none') {
    void vscode.window.showWarningMessage(managed!, 'Review permissions').then(choice => {
      if (choice === 'Review permissions') void vscode.commands.executeCommand('unode.openSettings', 'team');
    });
    return;
  }
  vscode.window
    .showWarningMessage(
      managed ? managed + ' Enable commands for this project within the organization limit?' : 'Command blocked because commands are off.\nChoose Enable Commands to see the options.',
      'Enable Commands'
    )
    .then((selection) => {
      if (selection === 'Enable Commands') {
        vscode.commands.executeCommand('unode.enableCommands');
      }
    });
}
