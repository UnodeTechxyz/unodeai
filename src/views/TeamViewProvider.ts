/*---------------------------------------------------------------------------------------------
 *  UnodeAi - TeamViewProvider
 *  Sidebar webview showing the agent team with status, controls, and actions
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { SessionManager } from '../session/SessionManager';
import { describeNativeSubagent } from '../session/TurnTiming';
import { MessageBus } from '../bus/MessageBus';
import { SessionInfo } from '../types';
import { csp, esc, escAttr, nonce } from './webviewSecurity';
import { toConsoleRows } from './parallelConsoleModel';
import { coordinatorDispositionLabel, DELEGATION_STALLED_AFTER_MS, DelegationAgentState } from './orchestrationProgress';
import type { EvidenceLine } from '../observability/DelegationEvidencePresentation';

function teamEvidenceLine(line: EvidenceLine): string {
  return `<span class="team-evidence evidence-${line.tone}" title="${escAttr(line.hover)}">${esc(line.text)}</span>`;
}

/** A settled delegate's result label (Done, Coordinator accepted, …) shows this long, then the row returns to its session state. */
export const RECENT_DELEGATION_STATUS_MS = 120_000;
import { renderAgentIcon } from './agentIcon';
import { importedPermissionsNeedingReview } from '../state/TeamRosterRestore';
import { Checkpoint } from '../backend/Checkpoints';
import { ChangedFileSummary, groupChangedFilesByAgent } from './checkpointSummary';
import { promptTemplateStatus } from '../roles/PromptTemplateState';
import { ApprovalAttention } from './approvals';
import type { ReasoningEffortBaseline } from '../params/ModelParamResolver';
import { TeamRosterOrder, TEAM_ROSTER_ORDER_KEY } from './TeamRosterOrder';
import { TEAM_ROSTER_REORDER_SCRIPT } from './TeamRosterReorderScript';
import { showResultNotice } from '../resultNotice';
import { isCodexNativeImageBinding, TRANSCRIPTION_METHOD_LABELS, type MediaModel, type MediaSelection } from '../models/MediaModelSelection';
import { ensureAdminPolicyRead } from '../settings/AuthoritySettings';
import { observeSurfaceInteraction } from './surfaceInteraction';

/** v0.9.89: host-computed spend state for the roster. The view renders it and never calculates anything. */
export interface TeamSpendSummary {
  /** Some counter is at or over 100% of its target in its current epoch and period. */
  overTarget: boolean;
  badgeText?: string;
  /** Compact per-agent label, e.g. "42% of share" or "1.2M tok today". */
  perAgent: Record<string, { label: string; over: boolean; title?: string }>;
}

export class TeamViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'unode.teamPanel';

  private _view?: vscode.WebviewView;
  /** The spend summary of the render in progress (read once per render). */
  private spend: TeamSpendSummary | undefined;
  /** Compact mode: each agent collapses to a small icon chip to free vertical space for New Task. */
  private _compact = false;
  private readonly rosterOrder: TeamRosterOrder;
  private delegationStates = new Map<string, DelegationAgentState>();
  /** v0.9.97: the few words about a running task's saved batches; the host supplies them, the row only shows them. */
  private workProductStatus: (agentId: string) => string | undefined = () => undefined;
  /** Repaint shortly after a transient delegation verdict ages out, even if no new session event arrives. */
  private statusDecayTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private sessionManager: SessionManager,
    private messageBus: MessageBus,
    /** Extension version, shown in the view title bar so you always know what build you're running. */
    private readonly version = '',
    /** When Smart Mode is on, returns the tier + the model the agent will actually run on (its provider's
     *  tier model, or undefined when the agent keeps its configured model). Undefined = Smart Mode off. */
    private readonly smartModePreview?: (config: { role: string; tier?: string; provider: { providerId: string } }) => { tier: string; model?: string } | undefined,
    /** Recorded file checkpoints — used to show each agent's recently changed files on its card. */
    private getCheckpoints: () => Checkpoint[] = () => [],
    /** Registry-owned presentation label; the provider id remains opaque for actions and support. */
    private readonly displayNameForProviderId: (providerId: string) => string = (providerId) => providerId,
    /** Approval state is owned by the conversation queue; the Team roster is only a subscriber. */
    private readonly approvalAttentionForAgent: (agentId: string) => ApprovalAttention | undefined = () => undefined,
    /** Optional compact description of a stored per-agent command ceiling. */
    private readonly commandNarrowingSummary: (config: SessionInfo['config']) => string | undefined = () => undefined,
    /** Unused since v0.9.100: Autonomy, including native Codex Full access, is shown only in the chat input menu. */
    private readonly codexPermissionSummary: (config: SessionInfo['config']) => string | undefined = () => undefined,
    /** v0.9.89 spend visibility: the over-target badge and each agent's compact label. */
    private readonly spendSummary: () => TeamSpendSummary | undefined = () => undefined,
    /**
     * v0.9.93: the configured baseline of an agent's reasoning effort, resolved by the host with the same
     * default-label and route-capability authorities Agent Builder uses. The view renders it and decides nothing;
     * without it the row shows no reasoning effort rather than a guess.
     */
    private readonly reasoningEffort: (config: SessionInfo['config']) => ReasoningEffortBaseline | undefined = () => undefined,
    orderStorage?: vscode.Memento,
    private readonly defaultTranscriptionModel: () => MediaModel | undefined = () => undefined,
    private readonly defaultImageModel: () => MediaModel | undefined = () => undefined,
    private readonly onSurfaceInteraction: () => Promise<void> = ensureAdminPolicyRead,
    private readonly onVisibility?: (visible: boolean, disposed?: boolean) => void,
  ) {
    this.rosterOrder = new TeamRosterOrder(orderStorage?.get(TEAM_ROSTER_ORDER_KEY),
      ids => Promise.resolve(orderStorage?.update(TEAM_ROSTER_ORDER_KEY, ids)),
      () => this.sessionManager.getAll().map(session => session.config.id), () => this.refresh(),
      () => { void showResultNotice('warning', 'The Team panel order could not be saved. The previous order is shown. In Team, drag the member again to retry, or focus its name and press Alt+Up or Alt+Down.'); });
    if (!orderStorage) this.rosterOrder.rosterSettled();
  }

  rosterSettled(): void { this.rosterOrder.rosterSettled(); this.refresh(); }

  isVisible(): boolean { return this._view?.visible === true; }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this._view = webviewView;
    // The title stays one short word and the version goes in the `description` slot beside it, rather
    // than inside the title itself: VS Code drops the description first when the row runs out of room,
    // so the version yields to the action icons instead of competing with them for the same characters.
    webviewView.title = 'Team';
    webviewView.description = this.version ? `v${this.version}` : undefined;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this._extensionUri],
    };

    webviewView.webview.html = this._getHtml(webviewView.webview);
    if (this.onVisibility) {
      const changed = () => {
        if (this._view === webviewView) this.onVisibility?.(webviewView.visible);
      };
      const visibility = webviewView.onDidChangeVisibility(changed);
      webviewView.onDidDispose(() => {
        visibility.dispose();
        if (this._view === webviewView) this.onVisibility?.(false, true);
      });
      changed();
    }

    // Handle messages from the webview
    webviewView.webview.onDidReceiveMessage((msg) => {
      if (msg?.command === 'surfaceInteraction' && Object.keys(msg).length === 1) {
        void this.onSurfaceInteraction().catch(() => undefined);
        return;
      }
      if (msg && typeof msg === 'object' && msg.command === 'reorderAgents') {
        if (Object.keys(msg).some(key => !['command', 'agentIds', 'revision'].includes(key))) { this.refresh(); return; }
        void this.rosterOrder.reorder(msg.agentIds, msg.revision); return;
      }
      if (msg?.command === 'reviewImportedPermissions') {
        const id = typeof msg.agentId === 'string' ? msg.agentId : undefined;
        const binding = id ? this.sessionManager.getAll().find(session => session.config.id === id)?.config.importedTeamMember : undefined;
        if (!binding || msg.reviewToken !== binding.generation + ':' + binding.source) {
          void showResultNotice('warning', 'This agent or its permissions changed. Open the current review from Team.');
          return;
        }
        void vscode.commands.executeCommand('unode.openAgentBuilder', { agentId: id, focus: 'tools', reviewToken: msg.reviewToken });
        return;
      }
      if (!isTeamMessage(msg, this.sessionManager.getAll().map((s) => s.config.id))) {
        return;
      }
      const agentId = msg.agentId ?? '';
      switch (msg.command) {
        case 'startAgent':
          this.sessionManager.start(agentId, { pin: 'take' });
          break;
        case 'stopAgent':
          // v0.9.99: the row's Stop is the agent's Stop command, which also ends a message of it still being prepared.
          vscode.commands.executeCommand('unode.agentStop', agentId);
          break;
        case 'restartAgent':
          this.sessionManager.restart(agentId);
          break;
        case 'removeAgent':
          vscode.commands.executeCommand('unode.agentRemove', agentId);
          break;
        case 'sendMessage':
          vscode.commands.executeCommand('unode.sendMessage');
          break;
        case 'showOutput':
          vscode.commands.executeCommand('unode.showAgentOutput', agentId);
          break;
        case 'showTerminal':
          vscode.commands.executeCommand('unode.showAgentTerminal', agentId);
          break;
        case 'chatAgent':
          vscode.commands.executeCommand('unode.chatWithAgent', agentId);
          break;
        case 'openAgentWorkbench':
          vscode.commands.executeCommand('unode.openAgentWorkbench', agentId);
          break;
        case 'focusApproval':
          vscode.commands.executeCommand('unode.focusPendingApproval', agentId);
          break;
        case 'newTask':
        case 'openWorkbench':
          vscode.commands.executeCommand('unode.openWorkbench');
          break;
        case 'showCheckpointDiff':
          vscode.commands.executeCommand('unode.showCheckpointDiff', msg.checkpointId);
          break;
        case 'editAgent':
          vscode.commands.executeCommand('unode.openAgentBuilder', agentId);
          break;
        case 'editSmartCompaction':
          // Agent Builder remains the one editor; this opens it with the agent's Smart compaction group in view.
          vscode.commands.executeCommand('unode.openAgentBuilder', { agentId, focus: 'smart-compaction' });
          break;
        case 'openAgentBuilder':
          vscode.commands.executeCommand('unode.openAgentBuilder');
          break;
        case 'addAgent':
          vscode.commands.executeCommand('unode.addAgent');
          break;
        case 'openMarketplace':
          vscode.commands.executeCommand('unode.openMarketplace');
          break;
        case 'openSettings':
          vscode.commands.executeCommand('unode.openSettings');
          break;
        case 'openSpend':
          vscode.commands.executeCommand('unode.openSpend');
          break;
        case 'showSecurity':
          vscode.commands.executeCommand('unode.showSecurity');
          break;
        case 'createTeamPreset':
          vscode.commands.executeCommand('unode.createTeamPreset');
          break;
        case 'editTeamRules':
          vscode.commands.executeCommand('unode.editTeamRules');
          break;
        case 'restoreCheckpoint':
          vscode.commands.executeCommand('unode.restoreCheckpoint');
          break;
        case 'startAllAgents':
          vscode.commands.executeCommand('unode.startAllAgents');
          break;
        case 'stopAllAgents':
          vscode.commands.executeCommand('unode.stopAllAgents');
          break;
        case 'startSolo':
          vscode.commands.executeCommand('unode.startSolo');
          break;
        case 'startSoloActive':
          vscode.commands.executeCommand('unode.startSoloActive');
          break;
        case 'runDemoTask':
          vscode.commands.executeCommand('unode.runDemoTask');
          break;
        case 'getStarted':
          // v0.9.106 (the Owner, 2026-11-18): first use opens in the Workbench, as Get Started does.
          vscode.commands.executeCommand('unode.onboarding');
          break;
        case 'openDocumentation':
          void this.openDocumentation();
          break;
      }
    });
  }

  refresh(): void {
    this.rosterOrder.observe();
    if (this._view) {
      this._view.webview.html = this._getHtml(this._view.webview);
    }
  }

  /** Toggle compact mode (icon-only agent chips) and re-render. */
  setCompact(compact: boolean): void {
    this._compact = compact;
    this.refresh();
  }

  setWorkProductStatus(status: (agentId: string) => string | undefined): void {
    this.workProductStatus = status;
  }

  setDelegationProgress(states: DelegationAgentState[]): void {
    this.delegationStates = new Map(states.map((state) => [state.agentId, state]));
    this.refresh();
    this.scheduleStatusDecay();
  }

  private scheduleStatusDecay(): void {
    if (this.statusDecayTimer) {
      clearTimeout(this.statusDecayTimer);
      this.statusDecayTimer = undefined;
    }
    // A working row turns stalled, and a settled row's result label ends, at a known time. Re-render then, so the
    // row never keeps showing a label that has already expired until something else happens to redraw it.
    const expiryTimes = [...this.delegationStates.values()]
      .map((state) => Date.parse(state.updatedAt)
        + (state.status === 'working' ? DELEGATION_STALLED_AFTER_MS : RECENT_DELEGATION_STATUS_MS))
      .filter(Number.isFinite)
      .filter((expiresAt) => expiresAt > Date.now());
    if (expiryTimes.length === 0) {
      return;
    }
    const nextExpiry = Math.min(...expiryTimes);
    this.statusDecayTimer = setTimeout(() => {
      this.statusDecayTimer = undefined;
      this.refresh();
      this.scheduleStatusDecay();
    }, Math.max(0, nextExpiry - Date.now()) + 1);
  }

  isCompact(): boolean {
    return this._compact;
  }

  // There is deliberately no per-agent status patch message. A status change alters the row's label,
  // its available controls, and its metrics together, so the host re-renders the roster (refresh) rather
  // than reaching into the DOM. The patch path that used to live here targeted element ids the row
  // stopped rendering, and had no callers left to notice.

  /** Activity-bar container badge: a subscriber to the host approval signal, never its source. */
  setApprovalBadge(count: number): void {
    if (!this._view) {
      return;
    }
    const view = this._view as vscode.WebviewView & { badge?: { value: number; tooltip: string } };
    view.badge = count > 0
      ? { value: count, tooltip: `${count} approval${count === 1 ? '' : 's'} waiting` }
      : undefined;
  }

  private _getHtml(webview: vscode.Webview): string {
    const scriptNonce = nonce();
    this.rosterOrder.observe();
    const live = this.sessionManager.getAll(); const byId = new Map(live.map(session => [session.config.id, session]));
    const sessions = this.rosterOrder.project(live.map(session => session.config.id)).map(id => byId.get(id)!);

    const changedFilesByAgent = groupChangedFilesByAgent(this.getCheckpoints());
    const compact = this._compact && sessions.length > 0;
    let spend: TeamSpendSummary | undefined;
    try { spend = this.spendSummary(); } catch { spend = undefined; }
    this.spend = spend;
    const spendBadge = spend?.overTarget
      ? `<button class="spend-badge" data-command="openSpend" title="${escAttr('Spend target exceeded. Reminders don’t stop work. Click to open Spend.')}">`
        + `⚠ ${esc(spend.badgeText ?? 'Over spend target')}</button>`
      : '';
    const managers = sessions.filter(session => session.config.role === 'pm');
    const mainContactId = managers.length === 1 ? managers[0].config.id : undefined;
    const coordinatorId = this.sessionManager.coordinatorId?.() ?? mainContactId;
    const reviewLabels = { execute: 'Run commands', write: 'Write files', delegate: 'Delegate tasks' };
    const permissionReviews = sessions.map(({ config }) => {
      const rights = importedPermissionsNeedingReview(config, config.id === coordinatorId).map(tool => reviewLabels[tool]);
      if (!rights.length) return '';
      const summary = rights.length === 1 ? rights[0] + ' is' : rights.join(', ') + ' are';
      const binding = config.importedTeamMember!;
      return `<div class="imported-permissions"><p>${esc(config.name)}: ${esc(summary)} off on this computer.</p>
        <button type="button" data-command="reviewImportedPermissions" data-agent-id="${escAttr(config.id)}" data-review-token="${escAttr(binding.generation + ':' + binding.source)}">Review permissions</button></div>`;
    }).join('');
    const agentCards = sessions.length === 0
      ? this._renderEmptyState()
      : sessions.map((s) => compact
        ? this._renderCompactCard(s, s.config.id === mainContactId)
        : this._renderSidebarRow(s, changedFilesByAgent.get(s.config.id) ?? [], s.config.id === mainContactId)
      ).join('');

    // v0.9.106 quiet first screen: the Status key explains the members' statuses, so it appears with the first member.
    const showStatusKey = sessions.length > 0;

    return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp(webview, scriptNonce)}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>UnodeAi Team</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    .file-activity { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--vscode-panel-border); }
    .file-activity-title { font-size: 11px; font-weight: 600; color: var(--vscode-descriptionForeground); margin-bottom: 4px; }
    .file-activity-list { display: flex; flex-direction: column; gap: 2px; }
    .file-activity-item { width: 100%; padding: 2px 0; border: none; background: transparent;
      color: var(--vscode-textLink-foreground); cursor: pointer; font: inherit; font-size: 11px; text-align: left;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .file-activity-item:hover { text-decoration: underline; }
    body {
      font-family: var(--vscode-font-family, -apple-system, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-foreground);
      padding: 8px;
    }
    .empty-state {
      text-align: center;
      padding: 32px 16px;
      color: var(--vscode-descriptionForeground);
    }
    .hint { font-size: 11px; opacity: 0.7; margin-top: 8px; }
    .cta {
      display: inline-block;
      margin-top: 12px;
      padding: 8px 16px;
      border-radius: 6px;
      border: none;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .cta:hover { background: var(--vscode-button-hoverBackground); }
    .cta:focus-visible, .empty-link:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
    .empty-custom { margin: 12px 0 0; }
    .empty-link {
      font: inherit; padding: 0; border: 0; background: none; cursor: pointer; text-decoration: underline;
      color: var(--vscode-textLink-foreground);
    }
    .agent-card {
      background: var(--vscode-editor-background);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      padding: 10px;
      margin-bottom: 8px;
      transition: border-color 0.2s;
    }
    .agent-card:hover { border-color: var(--vscode-focusBorder); }
    .imported-permissions { padding: 8px 10px; margin: 6px 0; border-left: 2px solid var(--vscode-editorWarning-foreground); }
    .imported-permissions p { margin: 0 0 6px; }
    .team-file-limits { padding: 4px 8px; color: var(--vscode-descriptionForeground); }
    .roster-moving { outline: 2px solid var(--vscode-focusBorder); opacity: .8; }
    .roster-dragging { user-select: none; cursor: grabbing; }
    .roster-drop-before { border-top: 2px solid var(--vscode-focusBorder); }
    .roster-drop-after { border-bottom: 2px solid var(--vscode-focusBorder); }
    .roster-order-status { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    /* UX3: the sidebar is navigation/status, not a second full Workbench. */
    .sidebar-primary { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-bottom: 10px; }
    .sidebar-primary button { min-height: 30px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 5px;
      background: var(--vscode-button-background); color: var(--vscode-button-foreground); font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
    .sidebar-primary button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    .sidebar-section-title { margin: 8px 0 5px; color: var(--vscode-descriptionForeground); font-size: 10px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; }
    /* One column exactly as wide as the view. A grid column sized by its content grew to the widest row's
       unbreakable text (one long changed-file path in any member's details), every row grew with it, and
       the row controls left the sidebar while the names still fitted. Long text is clipped in its own row. */
    #team-container:not(.compact-grid) { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
    .session-item { border: 1px solid var(--vscode-panel-border); border-radius: 5px; background: var(--vscode-editor-background); }
    .session-item:hover { border-color: var(--vscode-focusBorder); background: var(--vscode-list-hoverBackground); }
    .session-item.waiting { border-color: var(--vscode-charts-yellow, #d29922); background: color-mix(in srgb, var(--vscode-charts-yellow, #d29922) 12%, var(--vscode-editor-background)); }
    .session-item.timed-out .session-name { color: var(--vscode-descriptionForeground); }
    /* The controls follow the member's own name, and the expand toggle keeps the far edge (the Owner's
       choice, 2026-10-19). Columns: avatar, name, controls, free space, expand. The open button spans the
       whole row and puts its avatar, name and task line on the row's own columns (subgrid), so only the
       name sizes the name column: a long task cannot move the controls, and it runs under them instead. */
    .session-row { display: grid; grid-template-columns: auto minmax(0, max-content) auto minmax(0, 1fr) auto;
      grid-template-rows: auto auto; column-gap: 4px; row-gap: 2px; align-items: center; padding: 7px 4px 7px 7px; }
    .session-open { grid-column: 1 / -1; grid-row: 1 / -1; display: grid; grid-template-columns: subgrid;
      grid-template-rows: subgrid; align-items: center; min-width: 0; padding: 0;
      border: none; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
    .session-avatar { grid-column: 1; grid-row: 1 / -1; margin-right: 3px; position: relative; display: inline-flex; }
    .session-avatar .approval-lock { position: absolute; right: -4px; bottom: -4px; font-size: 10px; line-height: 1; }
    .session-item .agent-icon-img { width: 18px; height: 18px; }
    .session-main { display: contents; }
    .session-name { grid-column: 2; grid-row: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 600; }
    .session-task { grid-column: 2 / -1; grid-row: 2; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--vscode-descriptionForeground); font-size: 10px; }
    /* Drawn over the open button, which spans these cells too. */
    .session-trail { grid-column: 3; grid-row: 1; position: relative; z-index: 1; display: inline-flex; align-items: center; gap: 3px; }
    /* A dot remains a quick scan aid, never the only status channel. The 18px text/glyph marker is
       visible in the collapsed 250px roster and differentiates states which intentionally share colour. */
    .status-marker { display: inline-flex; width: 18px; height: 18px; align-items: center; justify-content: center;
      border: 1px solid currentColor; border-radius: 50%; color: var(--vscode-descriptionForeground); font-size: 10px; font-weight: 700; line-height: 1; }
    .status-marker.status-verified { border-radius: 3px; color: var(--vscode-charts-green, #28a745); }
    .status-marker.status-no-applicable-sensor { color: var(--vscode-descriptionForeground); }
    .status-marker.status-verification-failed { color: var(--vscode-errorForeground, #dc3545); }
    .status-marker.status-tool-activity-recorded { border-style: dashed; color: var(--vscode-editorWarning-foreground, #b58100); }
    .status-marker.status-coordinator-accepted { border-radius: 3px; color: var(--vscode-charts-green, #28a745); }
    .status-marker.status-coordinator-rejected, .status-marker.status-human-intervention-required, .status-marker.status-interrupted { color: var(--vscode-errorForeground, #dc3545); }
    .status-marker.status-done { color: var(--vscode-charts-green, #28a745); }
    .status-marker.status-replied-not-verified { border-style: dashed; color: var(--vscode-editorWarning-foreground, #b58100); }
    .status-marker.status-consent-required { border-radius: 3px; color: var(--vscode-editorWarning-foreground, #b58100); }
    .session-status { white-space: nowrap; color: var(--vscode-descriptionForeground); font-size: 10px; }
    .session-status.waiting { color: var(--vscode-charts-yellow, #d29922); font-weight: 600; }
    /* The controls are ALWAYS on. Revealing them on hover meant they blinked out whenever the pointer
       left the row, and a control you have to go looking for is one you stop trusting. Their glyphs also
       carry the state the row used to spell out — a stopped agent offers Start, a running one offers
       Stop — so the status word is redundant text in a 250px column. What a glyph cannot say (error vs
       stopped, working vs idle) is said by the dot on the avatar. */
    .session-actions { display: inline-flex; gap: 1px; }
    .session-avatar .status-dot {
      position: absolute; right: -2px; bottom: -2px; width: 7px; height: 7px; border-radius: 50%;
      border: 1px solid var(--vscode-editor-background); background: var(--vscode-descriptionForeground);
    }
    .session-actions .icon-btn { width: 20px; height: 20px; font-size: 11px; }
    .session-expand { grid-column: 5; grid-row: 1; position: relative; z-index: 1; width: 18px; height: 20px; padding: 0; border: none; border-radius: 4px; background: transparent;
      color: var(--vscode-descriptionForeground); font: inherit; font-size: 10px; cursor: pointer; }
    .session-expand:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.15)); color: var(--vscode-foreground); }
    .session-detail { display: none; padding: 0 8px 8px 8px; }
    .session-item.expanded .session-detail { display: block; max-height: min(50vh, 360px); overflow-y: auto; }
    /* No Configure button here: the row's ⚙️ icon is the one way in, and an expanded row shows its
       controls unconditionally, so the icon is reachable without hovering. */
    .session-detail .agent-details { display: grid; gap: 3px; margin-bottom: 6px; container-type: inline-size; }
    /* Provider, Role, Status and Reasoning effort. In an ordinary sidebar: two rows of two. When the member's
       card is wide enough: one row. Never one fact per row. */
    .member-meta { display: grid; grid-template-columns: repeat(2, minmax(0, auto)); justify-content: start;
      column-gap: 14px; row-gap: 3px; min-width: 0; }
    .meta-cell { min-width: 0; }
    .meta-clip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    @container (min-width: 520px) {
      .member-meta { grid-template-columns: repeat(4, minmax(0, auto)); }
    }
    .agent-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
      margin-bottom: 6px;
    }
    .agent-title { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
    .agent-header-right { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
    .agent-name {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-weight: 600;
      font-size: 13px;
      min-width: 0;
    }
    .agent-name > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    /* Action icons on the card's first row: emoji glyph + hover tooltip (the label). */
    .icon-btn {
      width: 24px; height: 24px; padding: 0; font-size: 13px; line-height: 1;
      display: inline-flex; align-items: center; justify-content: center;
      border-radius: 4px; border: 1px solid transparent; background: transparent;
      color: var(--vscode-foreground); cursor: pointer;
    }
    .icon-btn:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.15)); border-color: var(--vscode-panel-border); }
    .icon-btn.danger:hover { background: #dc354522; border-color: #dc3545; }
    .icon-btn:disabled { opacity: 0.5; cursor: default; }
    .agent-icon-img {
      width: 18px;
      height: 18px;
      border-radius: 4px;
      object-fit: cover;
      flex: 0 0 auto;
    }
    .agent-role {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 10px;
      padding: 2px 8px;
      border-radius: 10px;
      font-weight: 600;
      text-transform: uppercase;
    }
    .status-emoji { font-size: 12px; line-height: 1; }
    .status-working { background: #28a74522; color: #28a745; }
    .status-delegating { background: #17a2b822; color: #17a2b8; }
    .status-done { background: #28a74522; color: #28a745; }
    .status-verified { background: #28a74522; color: #28a745; }
    .status-no-applicable-sensor { background: #6c757d22; color: #6c757d; }
    .status-verification-failed { background: #dc354522; color: #dc3545; }
    .status-tool-activity-recorded { background: #ffc10722; color: #b58100; }
    .status-replied-not-verified { background: #ffc10722; color: #b58100; }
    .status-no-evidence { background: #dc354522; color: #dc3545; }
    .status-delegation-timed-out, .status-consent-timed-out { background: #dc354522; color: #dc3545; }
    .team-evidence { display: block; white-space: normal; }
    .team-evidence.evidence-neutral, .status-evidence-neutral { color: var(--vscode-descriptionForeground); }
    .team-evidence.evidence-caution, .status-evidence-caution { color: var(--vscode-charts-yellow, #d29922); }
    .team-evidence.evidence-negative { color: var(--vscode-errorForeground, #f85149); }
    .team-evidence.evidence-positive { color: var(--vscode-charts-green, #3fb950); }
    .status-coordinator-accepted { background: #28a74522; color: #28a745; }
    .status-coordinator-rejected, .status-human-intervention-required { background: #dc354522; color: #dc3545; }
    .status-blocked, .status-interrupted, .status-stop-unconfirmed { background: #dc354522; color: #dc3545; }
    .status-running { background: #28a74522; color: #28a745; }
    .status-idle { background: #ffc10722; color: #ffc107; }
    .status-stopped { background: #6c757d22; color: #6c757d; }
    .status-error { background: #dc354522; color: #dc3545; }
    .status-starting { background: #17a2b822; color: #17a2b8; }
    .status-consent-required, .status-consent_required { background: #ffc10722; color: #b58100; }
    .status-stopping { background: #fd7e1422; color: #fd7e14; }
    .status-dot {
      width: 6px; height: 6px; border-radius: 50%;
      display: inline-block;
    }
    .status-working .status-dot { background: #28a745; animation: pulse 1.5s infinite; }
    .status-delegating .status-dot { background: #17a2b8; }
    .status-done .status-dot { background: #28a745; }
    .status-verified .status-dot { background: #28a745; }
    .status-no-applicable-sensor .status-dot { background: #6c757d; }
    .status-verification-failed .status-dot { background: #dc3545; }
    .status-tool-activity-recorded .status-dot { background: #ffc107; }
    .status-replied-not-verified .status-dot { background: #ffc107; }
    .status-no-evidence .status-dot { background: #dc3545; }
    .status-delegation-timed-out .status-dot, .status-consent-timed-out .status-dot { background: #dc3545; }
    .status-evidence-neutral .status-dot { background: var(--vscode-descriptionForeground); }
    .status-evidence-caution .status-dot { background: var(--vscode-charts-yellow, #d29922); }
    .compact-card.inputs-caution .status-dot { box-shadow: 0 0 0 2px var(--vscode-charts-yellow, #d29922); }
    .status-coordinator-accepted .status-dot { background: #28a745; }
    .status-coordinator-rejected .status-dot, .status-human-intervention-required .status-dot { background: #dc3545; }
    .status-blocked .status-dot, .status-interrupted .status-dot, .status-stop-unconfirmed .status-dot { background: #dc3545; }
    .status-stopped .status-dot { background: #6c757d; }
    .status-starting .status-dot,
    .status-stopping .status-dot { background: #17a2b8; }
    .status-consent-required .status-dot, .status-consent_required .status-dot { background: #ffc107; }
    .running .status-dot { background: #28a745; animation: pulse 1.5s infinite; }
    .idle .status-dot { background: #ffc107; }
    .error .status-dot { background: #dc3545; }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
    @media (prefers-reduced-motion: reduce) {
      .status-working .status-dot, .running .status-dot,
      .compact-card.status-working .status-dot, .compact-card.status-running .status-dot { animation: none; }
    }
    .agent-details {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 8px;
    }
    .model-line { display: inline-flex; flex-wrap: wrap; gap: 4px; align-items: center; min-width: 0; }
    .smart-badge { font-size: 10px; padding: 1px 6px; border-radius: 8px; background: #8957e522; color: #a371f7; font-weight: 600; white-space: nowrap; }
    .smart-badge.warn { background: var(--vscode-inputValidation-warningBackground, #6b5300); color: var(--vscode-editorWarning-foreground, #cca700); }
    .inline-metrics { display: inline-flex; flex-wrap: wrap; gap: 4px; }
    .agent-actions {
      display: flex;
      gap: 4px;
    }
    .btn {
      font-size: 11px;
      padding: 3px 10px;
      border-radius: 4px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      cursor: pointer;
    }
    .btn:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    .btn-start { background: #28a74533; color: #28a745; border-color: #28a74555; }
    .btn-stop { background: #dc354533; color: #dc3545; border-color: #dc354555; }
    .skills-list {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 4px;
    }
    .skill-tag {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 8px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .agent-task {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      margin: 4px 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .agent-task.err { color: #dc3545; }
    .agent-task.done { color: var(--vscode-charts-green, #28a745); }
    .template-update { margin: 6px 0 0; width: 100%; text-align: left; padding: 5px 7px; border-radius: 4px; border: 1px solid var(--vscode-inputValidation-warningBorder, #b58100); background: var(--vscode-inputValidation-warningBackground, transparent); color: var(--vscode-editorWarning-foreground, var(--vscode-foreground)); font: inherit; font-size: 11px; cursor: pointer; }
    .template-update:hover { filter: brightness(1.08); }
    /* Live per-agent metrics (folded in from the old Parallel Console): context %, cost, turns. */
    .agent-metrics { display: flex; flex-wrap: wrap; gap: 4px; margin: 4px 0; }
    /* inline-metrics: the same chips rendered on the model row (v0.8.10 card layout). */
    .inline-metrics { display: inline-flex; flex-wrap: wrap; gap: 4px; margin-left: 6px; vertical-align: middle; }
    .spend-badge { display: block; width: 100%; margin: 0 0 6px; padding: 5px 8px; text-align: left; cursor: pointer;
      font: inherit; font-size: 12px; font-weight: 700; border-radius: 6px;
      color: var(--vscode-inputValidation-warningForeground, var(--vscode-foreground));
      background: var(--vscode-inputValidation-warningBackground, transparent);
      border: 1px solid var(--vscode-inputValidation-warningBorder, var(--vscode-panel-border)); }
    .inline-metrics .metric.spend-over { border-color: var(--vscode-inputValidation-warningBorder, var(--vscode-panel-border)); color: var(--vscode-foreground); font-weight: 700; }
    .agent-metrics .metric,
    .inline-metrics .metric {
      font-size: 10px;
      line-height: 1.3;
      padding: 1px 6px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 10px;
      color: var(--vscode-descriptionForeground);
      white-space: nowrap;
    }
    /* Compact mode: agents collapse to small icon chips (status shown by the corner dot). */
    /* Compact mode: icon chips stay on a SINGLE row and scroll horizontally when they overflow —
       so the roster is always exactly one row tall no matter how many agents there are, freeing
       vertical space for Chat/Messages. (VS Code still enforces a floor on how short a sidebar
       webview view can be dragged, so a little empty space may remain below the row.) */
    body.compact { padding: 6px 8px; }
    .compact-grid { display: flex; flex-wrap: nowrap; align-items: center; gap: 6px; overflow-x: auto; overflow-y: hidden; }
    .compact-grid::-webkit-scrollbar { height: 6px; }
    .compact-grid > * { flex: 0 0 auto; }
    .compact-card {
      position: relative; width: 40px; height: 40px;
      display: flex; align-items: center; justify-content: center;
      font-size: 20px; line-height: 1;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px; cursor: pointer;
      background: var(--vscode-editor-background);
    }
    .compact-card:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.15)); }
    .compact-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      max-width: 28px;
      max-height: 28px;
      overflow: hidden;
    }
    .compact-card .agent-icon-img {
      width: 28px;
      height: 28px;
    }
    .compact-card .status-dot {
      position: absolute; top: 3px; right: 3px;
      width: 8px; height: 8px; border-radius: 50%;
      border: 1px solid var(--vscode-editor-background);
      background: var(--vscode-descriptionForeground);
    }
    .compact-card .approval-lock { position: absolute; right: -3px; bottom: -4px; font-size: 12px; line-height: 1; }
    .compact-card .status-marker { position: absolute; left: 2px; bottom: 2px; width: 14px; height: 14px; font-size: 8px;
      background: var(--vscode-editor-background); }
    .compact-card.status-running .status-dot { background: #28a745; animation: pulse 1.5s infinite; }
    .compact-card.status-working .status-dot { background: #28a745; animation: pulse 1.5s infinite; }
    .compact-card.status-stalled .status-dot { background: var(--vscode-editorWarning-foreground, #ffc107); }
    .compact-card.status-delegating .status-dot { background: #17a2b8; }
    .compact-card.status-done .status-dot { background: #28a745; }
    .compact-card.status-verified .status-dot { background: #28a745; }
    .compact-card.status-no-applicable-sensor .status-dot { background: #6c757d; }
    .compact-card.status-verification-failed .status-dot { background: #dc3545; }
    .compact-card.status-tool-activity-recorded .status-dot { background: #ffc107; }
    .compact-card.status-replied-not-verified .status-dot { background: #ffc107; }
    .compact-card.status-no-evidence .status-dot { background: #dc3545; }
    .compact-card.status-delegation-timed-out .status-dot,
    .compact-card.status-consent-timed-out .status-dot { background: #dc3545; }
    .compact-card.status-coordinator-accepted .status-dot { background: #28a745; }
    .compact-card.status-coordinator-rejected .status-dot, .compact-card.status-human-intervention-required .status-dot { background: #dc3545; }
    .compact-card.status-blocked .status-dot, .compact-card.status-interrupted .status-dot, .compact-card.status-stop-unconfirmed .status-dot { background: #dc3545; }
    .compact-card.status-idle .status-dot { background: #ffc107; }
    .compact-card.status-stopped .status-dot { background: #6c757d; }
    .compact-card.status-error .status-dot { background: #dc3545; }
    .compact-card.status-starting .status-dot,
    .compact-card.status-stopping .status-dot { background: #17a2b8; }
    .compact-card.status-consent-required .status-dot,
    .compact-card.status-consent_required .status-dot { background: #ffc107; }
    /* Narrowing the sidebar must not make anything unreachable. Below these widths the collapsed chip
       strip wraps instead of scrolling its later agents out of sight, the two primary buttons stack,
       and the roster row hands its width back to the agent name. (The title-bar icons are VS Code's own
       row: it moves whatever no longer fits into the "..." overflow, which is why the view title is one
       short word and the version lives in the body.) */
    @media (max-width: 340px) {
      .compact-grid { flex-wrap: wrap; overflow-x: hidden; }
    }
    @media (max-width: 250px) {
      .sidebar-primary { grid-template-columns: 1fr; }
      .session-row { padding-left: 5px; column-gap: 2px; }
      .session-actions .icon-btn { width: 18px; height: 18px; font-size: 10px; }
    }
  </style>
</head>
<body class="${compact ? 'compact' : ''}">
  ${sessions.length > 0 ? '<div class="sidebar-section-title">Sessions</div>' : ''}
  <div id="team-container" class="${compact ? 'compact-grid' : ''}">
    ${spendBadge}
    ${permissionReviews}
    ${agentCards}
  </div>
  ${showStatusKey ? `<details class="status-legend">
    <summary>Status key</summary>
    <ul><li>Working (…)</li><li>Delegating (↗)</li><li>Done (✓)</li><li>Task checks passed (V)</li><li>No automatic check applies (—)</li><li>Check failed (!)</li><li>Review (•)</li><li>Coordinator accepted (✓)</li><li>Coordinator changed the result to Rejected (!)</li><li>Your decision needed (!)</li><li>Replied, not verified (↩)</li><li>No evidence (!)</li><li>Delivery hasn’t been checked (•)</li><li>Cancelled (■)</li><li>Blocked (×)</li><li>Idle (○)</li><li>Stopped (■)</li><li>Starting / stopping (…)</li><li>Network approval needed (🔒)</li><li>Denied — timed out (⌛)</li></ul>
  </details>` : ''}
  <div id="roster-order-status" class="roster-order-status" role="status" aria-live="polite" aria-atomic="true"></div>
  <script nonce="${scriptNonce}">
    const vscode = acquireVsCodeApi();
    (${observeSurfaceInteraction.toString()})(() => vscode.postMessage({ command: 'surfaceInteraction' }));
    // v0.9.106 (first use, design §3.6): an empty team offers one button and one link, both in the rendered markup.

    // Which rows are expanded survives a re-render (the host replaces this document on every
    // roster refresh), so a member's details don't snap shut whenever an agent changes state.
    const savedState = vscode.getState() || {};
    const liveAgentIds = new Set(${JSON.stringify(sessions.map((session) => session.config.id))});
    const expandedIds = new Set((Array.isArray(savedState.expanded) ? savedState.expanded : []).filter((id) => liveAgentIds.has(id)));
    if (Array.isArray(savedState.expanded) && expandedIds.size !== savedState.expanded.length) {
      vscode.setState(Object.assign({}, savedState, { expanded: Array.from(expandedIds) }));
    }

    function setExpanded(item, expanded) {
      item.classList.toggle('expanded', expanded);
      const toggle = item.querySelector('.session-expand');
      if (toggle) {
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.textContent = expanded ? '▴' : '▾';
      }
    }

    document.querySelectorAll('.session-item').forEach((item) => {
      if (expandedIds.has(item.dataset.agentId)) setExpanded(item, true);
    });

    document.addEventListener('click', (event) => {
      const toggle = event.target.closest('button[data-expand]');
      if (!toggle) return;
      const item = toggle.closest('.session-item');
      if (!item) return;
      const expanded = !item.classList.contains('expanded');
      setExpanded(item, expanded);
      if (expanded) { expandedIds.add(item.dataset.agentId); } else { expandedIds.delete(item.dataset.agentId); }
      vscode.setState(Object.assign({}, vscode.getState(), { expanded: Array.from(expandedIds) }));
    });

    document.addEventListener('click', (event) => {
      const button = event.target.closest('[data-command]');
      if (!button) return;
      const checkpointId = button.dataset.checkpointId ? Number(button.dataset.checkpointId) : undefined;
      vscode.postMessage({ command: button.dataset.command, agentId: button.dataset.agentId, checkpointId,
        ...(button.dataset.reviewToken ? { reviewToken: button.dataset.reviewToken } : {}) });
    });

    // A double-click is an explicit request to work with this member, so it opens the Workbench even
    // when the single-click preference keeps navigation in the sidebar. Pending consent is different:
    // resolving the approval is the only actionable destination, and therefore wins over navigation.
    document.addEventListener('dblclick', (event) => {
      const item = event.target.closest('.session-item');
      if (!item) return;
      event.preventDefault();
      vscode.postMessage({
        command: item.classList.contains('status-consent-required') ? 'focusApproval' : 'openAgentWorkbench',
        agentId: item.dataset.agentId,
      });
    });

    document.addEventListener('keydown', event => {
      const body = event.target.closest('.session-open[role="button"]');
      if (body && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); body.click(); }
    });
    ${TEAM_ROSTER_REORDER_SCRIPT}
    wireTeamReorder(${this.rosterOrder.revision});

  </script>
</body>
</html>`;
  }

  /** A little person whose pose mirrors the agent's state: running=working, standing=idle, asleep=stopped. */
  private _stateEmoji(status: string): string {
    switch (status) {
      case 'working': return '🏃';
      case 'stalled': return '…';
      case 'delegating': return '↗';
      case 'done': return '✓';
      case 'partial': return '◐';
      case 'verified': return 'V';
      case 'evidence-neutral':
      case 'evidence-caution': return '•';
      case 'no-applicable-sensor': return '—';
      case 'verification-failed': return '!';
      case 'tool-activity-recorded': return '•';
      case 'replied-not-verified': return '!';
      case 'no-evidence': return '!';
      case 'delegation-timed-out': return '!';
      case 'consent-timed-out': return '⌛';
      case 'coordinator-accepted': return '✓';
      case 'coordinator-rejected': return '!';
      case 'human-intervention-required': return '!';
      case 'interrupted': return '!';
      case 'blocked': return '!';
      case 'stop-unconfirmed': return '!';
      case 'running': return '🏃';
      case 'idle': return '🧍';
      case 'queued': return '…';
      case 'stopped': return '😴';
      case 'error': return '🤕';
      case 'starting': return '🚶';
      case 'stopping': return '🚶';
      default: return '🧍';
    }
  }

  private _statusView(session: SessionInfo) {
    const status = this._baseStatusView(session);
    const delegated = this.delegationStates.get(session.config.id);
    if (!delegated || !isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)
      || ['consent-required', 'stop-unconfirmed', 'starting', 'stopping', 'queued', 'delegating'].includes(status.key)
      || (status.key === 'working' && delegated.status !== 'working')) return status;
    const evidence = delegated.evidenceHeadline;
    const inputs = delegated.inputHeadline;
    if (!evidence) return { ...status, inputs };
    const key = evidence.text === 'No automatic check applies' ? 'no-applicable-sensor' : evidence.tone === 'negative' ? 'verification-failed'
      : evidence.tone === 'positive' ? 'verified' : `evidence-${evidence.tone}`;
    return { ...status, key, label: evidence.text, evidence, inputs };
  }

  private _baseStatusView(session: SessionInfo): { key: string; label: string; detail?: string; decision?: true; evidence?: EvidenceLine; inputs?: EvidenceLine } {
    if (session.pendingStart) return { key: 'queued', label: 'Queued' };
    const attention = this.approvalAttentionForAgent(session.config.id);
    if (attention?.state === 'waiting') {
      // A reached request limit asks for a decision about the request, not for a permission.
      if (attention.kind === 'request-limit') {
        return {
          key: 'consent-required',
          label: '🔐 Decision needed',
          detail: attention.actionSummary || 'Waiting for your decision',
          decision: true,
        };
      }
      return {
        key: 'consent-required',
        label: '🔐 Approval needed',
        detail: attention.actionSummary || 'Waiting for your approval',
      };
    }
    if (attention?.state === 'timed_out') {
      return { key: 'consent-timed-out', label: 'Denied — timed out', detail: 'The approval window closed without a decision.' };
    }
    // v0.9.97: a stopped turn is not a stopped process. Until the stop is seen to end the process tree the row says
    // so, and an unconfirmed stop stays visible until the person starts the agent again.
    if (session.stopEvidence?.state === 'unconfirmed') {
      return {
        key: 'stop-unconfirmed',
        label: 'Stop unconfirmed',
        detail: session.stopEvidence.processExited
          ? 'The agent process ended. UnodeAi could not confirm that the processes it started stopped.'
          : `its process may still be running${session.stopEvidence.detail ? ` (${session.stopEvidence.detail})` : ''}; `
            + 'UnodeAi will not start it again by itself',
      };
    }
    if (session.stopEvidence?.state === 'stopping' && (session.status === 'stopped' || session.status === 'starting')) {
      return { key: 'stopping', label: 'Stopping', detail: 'waiting to see its process end' };
    }
    const delegated = this.delegationStates.get(session.config.id);
    if (delegated?.stopped && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'stopped',
        label: 'Stopped',
        detail: delegated.stopReason
          ? `${delegated.task || 'delegated task'} stopped at ${delegated.stopReason}`
          : `${delegated.task || 'delegated task'} stopped at a host safety boundary`,
      };
    }
    // This is the member's current turn, not the agent-wide delegation summary (which may describe another task).
    if (session.status === 'running' && !session.stopEvidence && !delegated?.waitingOn) {
      const phase = this.sessionManager.getTurnPhase?.(session.config.id);
      if (phase?.approvalPending) return { key: 'consent-required', label: 'Waiting for your approval' };
      if (phase?.accessPending) return { key: 'working', label: 'Waiting for your access' };
      const handle = this.sessionManager.currentTurnCorrelationId?.(session.config.id);
      const activity = handle && this.sessionManager.liveAttemptActivity?.(handle, session.config.id);
      if (activity && activity.nativeSubagent?.handle === handle && activity.nativeSubagent.agentId === session.config.id) {
        return { key: 'working', label: describeNativeSubagent(activity.nativeSubagent.snapshot, Date.now()) };
      }
    }
    if (delegated?.status === 'working') {
      const quietMs = Math.max(0, Date.now() - Date.parse(delegated.updatedAt));
      const elapsedMs = Math.max(0, Date.now() - Date.parse(delegated.startedAt));
      // v0.9.97: a task that delivers in batches says what it has saved; the person may wait, or press Stop.
      const workProduct = this.workProductStatus(session.config.id);
      const product = workProduct ? ` · ${workProduct}` : '';
      if (delegated.waitingOn) {
        return {
          key: 'working',
          label: `Waiting on ${delegated.waitingOn} · step ${delegated.stepCount} · ${durationMinutes(elapsedMs)}`,
          detail: `on ${delegated.task || 'delegated task'} for ${delegated.coordinatorName}${product}`,
        };
      }
      if (quietMs >= DELEGATION_STALLED_AFTER_MS) {
        return {
          key: 'stalled',
          label: `Stalled · no activity for ${durationMinutes(quietMs)}`,
          detail: `${delegated.task || 'delegated task'} for ${delegated.coordinatorName}; no cancellation or retry was triggered${product}`,
        };
      }
      return {
        key: 'working',
        label: delegated.busyCount && delegated.busyCount > 1
          ? `Working · ${delegated.busyCount} tasks`
          : delegated.liveState === 'assigned'
            ? `Assigned · ${durationMinutes(elapsedMs)}`
            : `Working · step ${delegated.stepCount} · ${durationMinutes(elapsedMs)}`,
        detail: `on ${delegated.task || 'delegated task'} for ${delegated.coordinatorName}${product}`,
      };
    }
    if (delegated?.status === 'delegating') {
      return {
        key: 'delegating',
        label: `Delegating · ${delegated.busyCount ?? 1} out`,
        detail: 'accepting new instructions while teammates work',
      };
    }
    if ((delegated?.status === 'needs-rework' || delegated?.status === 'deferred')
      && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS) && session.status !== 'running') {
      return {
        key: 'coordinator-neutral',
        label: coordinatorDispositionLabel(delegated.status),
        detail: delegated.task,
      };
    }
    if (delegated?.completionState === 'partial' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'partial',
        label: 'Partial',
        detail: `unfinished ${delegated.task || 'delegated task'} for ${delegated.coordinatorName}`,
      };
    }
    if (delegated?.status === 'blocked') {
      return {
        key: 'blocked',
        label: 'Blocked',
        detail: `blocked on ${delegated.task || 'delegated task'} for ${delegated.coordinatorName}`,
      };
    }
    if (delegated?.status === 'interrupted') {
      return {
        key: 'interrupted',
        label: 'Interrupted',
        detail: delegated.task || `no active worker remains for ${delegated.coordinatorName}`,
      };
    }
    if (delegated?.status === 'cancelled' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'cancelled',
        label: 'Cancelled',
        detail: `cancelled ${delegated.task || 'delegated task'} for ${delegated.coordinatorName}`,
      };
    }
    if (delegated?.status === 'done' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'done',
        label: 'Done',
        detail: `finished ${delegated.task || 'delegated task'} for ${delegated.coordinatorName}`,
      };
    }
    if (delegated?.status === 'verified' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'verified',
        label: 'Task checks passed',
        detail: delegated.task ? `Checks passed for “${delegated.task}”.` : `Task checks passed.`,
      };
    }
    if (delegated?.status === 'no-applicable-sensor' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'no-applicable-sensor',
        label: 'No automatic check applies',
        detail: delegated.task ? `No automatic check applied on “${delegated.task}” for ${delegated.coordinatorName}.` : `No automatic check applied for ${delegated.coordinatorName}.`,
      };
    }
    if (delegated?.status === 'verification-failed' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'verification-failed',
        label: 'Verification failed',
        detail: `declared verification failed for ${delegated.task || 'delegated task'} for ${delegated.coordinatorName}`,
      };
    }
    if (delegated?.status === 'coordinator-accepted' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'coordinator-accepted',
        label: 'Coordinator accepted',
        detail: 'Coordinator accepted. Your final decision is separate.',
      };
    }
    if (delegated?.status === 'coordinator-rejected' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'coordinator-rejected',
        label: 'Coordinator changed the result to Rejected',
        detail: delegated.task || `a prior verdict for ${delegated.coordinatorName} was amended after rejection`,
      };
    }
    if (delegated?.status === 'human-intervention-required' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'human-intervention-required',
        label: 'Your decision needed',
        detail: delegated.task || `a human decision is required for ${delegated.coordinatorName}`,
      };
    }
    if (delegated?.status === 'tool-activity-recorded' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'tool-activity-recorded',
        label: 'Delivery hasn’t been checked',
      };
    }
    if (delegated?.status === 'replied-not-verified' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'replied-not-verified',
        label: 'Replied, not verified',
        detail: `needs verification: ${delegated.task || 'delegated task'} for ${delegated.coordinatorName}`,
      };
    }
    if (delegated?.status === 'no-evidence' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'no-evidence',
        label: 'No evidence',
        detail: 'No evidence of work was recorded.',
      };
    }
    if (delegated?.status === 'required-input-read-not-observed' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'required-input-read-not-observed',
        label: 'Required read not confirmed',
        detail: delegated.task ? `Required read not confirmed on “${delegated.task}” for ${delegated.coordinatorName}.` : `Required read not confirmed for ${delegated.coordinatorName}.`,
      };
    }
    if (delegated?.status === 'timed-out' && isRecent(delegated.updatedAt, RECENT_DELEGATION_STATUS_MS)) {
      return {
        key: 'delegation-timed-out',
        label: 'Timed out',
        detail: 'Waiting for this task timed out.',
      };
    }
    if (session.status === 'error') {
      return { key: 'blocked', label: 'Blocked', detail: session.errorMessage };
    }
    if (session.status === 'running') {
      return {
        key: 'working',
        label: 'Working',
        detail: session.currentTask ? `on ${session.currentTask}` : undefined,
      };
    }
    if (session.status === 'idle') {
      return { key: 'idle', label: 'Idle' };
    }
    if (session.status === 'stopped') {
      return { key: 'stopped', label: 'Stopped' };
    }
    if (session.status === 'starting') {
      return { key: 'starting', label: 'Starting', ...(session.startWaitMessage ? { detail: session.startWaitMessage } : {}) };
    }
    if (session.status === 'consent_required') {
      return {
        key: 'consent-required',
        label: '🔐 Network approval needed',
        detail: session.consentMessage ?? 'Answer the open network approval dialog to continue.',
      };
    }
    if (session.status === 'stopping') {
      return { key: 'stopping', label: 'Stopping' };
    }
    return { key: session.status, label: titleCase(session.status) };
  }

  /** Only choices that differ from the configured default deserve space on the roster. */
  private mediaOverrideLabel(label: string, selection: MediaSelection | undefined, defaultModel: MediaModel | undefined): string | undefined {
    if (selection === undefined || selection === 'inherit') return undefined;
    if (selection === 'off') return defaultModel ? `${label}: Off` : undefined;
    const method = selection.method ?? 'transcription-endpoint';
    if (selection.modelId === defaultModel?.modelId) {
      if (selection.connectionId !== defaultModel.connectionId) return `${label}: ${selection.modelId} · ${selection.connectionId}`;
      if (method === (defaultModel.method ?? 'transcription-endpoint')) return undefined;
      // Same model and connection, different method: the short model name alone cannot explain the override.
      return `${label}: ${selection.modelId} · ${TRANSCRIPTION_METHOD_LABELS[method]}`;
    }
    return `${label}: ${isCodexNativeImageBinding(selection) ? 'Codex native' : selection.modelId}`;
  }

  private mediaOverrideLabels(config: SessionInfo['config']): string[] {
    return [
      this.mediaOverrideLabel('Transcription', config.mediaModels?.transcription, this.defaultTranscriptionModel()),
      this.mediaOverrideLabel('Image', config.mediaModels?.imageGeneration, this.defaultImageModel()),
    ].filter((label): label is string => label !== undefined);
  }

  private _renderTeamFileLimits(session: SessionInfo): string {
    if (session.status !== 'running' || !session.teamFileLimitsPending) return '';
    return `<div class="team-file-limits">New team-file limits apply from this agent's next turn.
      <button type="button" data-command="stopAgent" data-agent-id="${escAttr(session.config.id)}"
        title="Ends the current turn now. The next turn uses the new limits.">Stop now</button></div>`;
  }

  /** Compact chip: just the agent's icon + a status-colored dot; click starts work with that agent.
   *  Name/role/status live in the tooltip. Frees vertical space for New Task. */
  private _renderCompactCard(session: SessionInfo, mainContact = false): string {
    const config = session.config;
    const status = this._statusView(session);
    const id = escAttr(config.id);
    const row = toConsoleRows([session])[0];
    const meta = [row?.contextLabel, row?.costLabel, row?.turnsLabel].filter(Boolean).join(' · ');
    const media = this.mediaOverrideLabels(config);
    const inputText = status.inputs ? `, ${status.inputs.text}` : '';
    const tip = [config.name, config.role, mainContact ? 'Your main contact' : undefined, status.label, status.evidence?.hover,
      status.inputs?.text, status.inputs?.hover, status.detail, meta, ...media].filter(Boolean).join(' - ');
    const limits = this._renderTeamFileLimits(session);
    const card = /* html */`
      <button class="compact-card status-${status.key}${status.inputs?.tone === 'caution' ? ' inputs-caution' : ''}" data-command="${status.key === 'consent-required' ? 'focusApproval' : 'chatAgent'}" data-agent-id="${id}"
              aria-label="${escAttr(`${config.name}, ${config.role}, ${status.label}${inputText}${status.detail ? `, ${status.detail}` : ''}${mainContact ? ', Your main contact' : ''}`)}"
              title="${escAttr(tip)}">
        ${renderAgentIcon(config.icon, 'compact-icon', 'RC')}
        <span class="status-dot"></span>
        <span class="status-marker status-${status.key}" aria-hidden="true">${this._statusMarker(status.key)}</span>
        ${status.key === 'consent-required' ? `<span class="approval-lock" aria-label="${status.decision ? 'Decision needed' : 'Network approval needed'}">🔐</span>` : ''}
      </button>`;
    return limits ? `<div>${card}${limits}</div>` : card;
  }

  /** UX3 roster row: one line of navigation + status. The member's full detail (model, provider,
   *  live cost/turns/context, skills) and its controls expand in place, so the sidebar stays a roster
   *  while nothing about a team member is more than one click away. */
  private _renderSidebarRow(session: SessionInfo, changedFiles: ChangedFileSummary[] = [], mainContact = false): string {
    const config = session.config;
    const status = this._statusView(session);
    const isWaiting = status.key === 'consent-required';
    const command = isWaiting ? 'focusApproval' : 'chatAgent';
    const activity = status.detail || (session.currentTask ? `on ${session.currentTask}` : undefined);
    const responsibility = activity ?? config.role;
    const statusClass = isWaiting ? 'waiting' : status.key === 'consent-timed-out' ? 'timed-out' : '';
    const providerName = this.displayNameForProviderId(config.provider.providerId);
    const id = escAttr(config.id);

    const iconBtn = (cmd: string, glyph: string, label: string, danger = false): string =>
      `<button class="icon-btn${danger ? ' danger' : ''}" data-command="${cmd}" data-agent-id="${id}" title="${escAttr(label)}" aria-label="${escAttr(label)}">${glyph}</button>`;
    const actions = session.status === 'running' || session.status === 'idle'
      ? iconBtn('stopAgent', '⏹️', 'Stop') + iconBtn('restartAgent', '🔄', 'Restart') + iconBtn('editAgent', '⚙️', 'Configure') + iconBtn('editSmartCompaction', '🗜️', 'Smart compaction') + iconBtn('showTerminal', '🖥️', 'Terminal')
      : session.status === 'stopped' || session.status === 'error'
        ? iconBtn('startAgent', '▶️', 'Start') + iconBtn('editAgent', '⚙️', 'Configure') + iconBtn('editSmartCompaction', '🗜️', 'Smart compaction') + iconBtn('showTerminal', '🖥️', 'Terminal') + iconBtn('removeAgent', '🗑️', 'Remove', true)
        : `<button class="icon-btn" disabled title="Changing state…">…</button>`;

    // Live metrics carried over from the agent card: context %, cost, turns.
    const row = toConsoleRows([session])[0];
    const spendLabel = this.spend?.perAgent[config.id];
    const metrics = [
      row?.contextLabel ? { label: row.contextLabel, title: undefined } : undefined,
      row?.costLabel ? { label: row.costLabel, title: row.costTitle } : undefined,
      row?.turnsLabel ? { label: row.turnsLabel, title: undefined } : undefined,
      spendLabel ? { label: spendLabel.label, title: spendLabel.title ?? 'Spend reminder progress (Dashboard → Spend)', spend: spendLabel.over ? 'over' : 'normal' } : undefined,
    ].filter(Boolean) as Array<{ label: string; title?: string; spend?: 'over' | 'normal' }>;
    const metricsHtml = metrics.length
      ? `<span class="inline-metrics">${metrics.map((m) => `<span class="metric${m.spend === 'over' ? ' spend-over' : ''}"${m.title ? ` title="${escAttr(m.title)}"` : ''}>${esc(m.label)}</span>`).join('')}</span>`
      : '';
    const skillsHtml = (config.skills ?? [])
      .slice(0, 6)
      .map((s) => `<span class="skill-tag">${esc(s.name)}</span>`)
      .join('');
    const media = this.mediaOverrideLabels(config);
    const commandNarrowing = this.commandNarrowingSummary(config);
    const effort = this.reasoningEffort(config);
    // The registry's name is what a person reads; the opaque provider id stays in the title, for support.
    const providerTitle = providerName === config.provider.providerId
      ? `Provider: ${providerName}`
      : `Provider: ${providerName} · ${config.provider.providerId}`;
    // Four facts in one strip. A long provider or role name may be clipped, so its title carries the whole
    // labelled value; status and reasoning effort are never clipped. The visible label is the short
    // "Reasoning"; the title and the accessible name keep the full "Reasoning effort".
    const metaStrip = `<span class="member-meta" role="group" aria-label="${effort ? 'Provider, role, status and reasoning effort' : 'Provider, role and status'}">`
      + `<span class="meta-cell meta-clip" title="${escAttr(providerTitle)}">Provider: ${esc(providerName)}</span>`
      + `<span class="meta-cell meta-clip" title="${escAttr(`Role: ${config.role}`)}">Role: ${esc(config.role)}</span>`
      + `<span class="meta-cell"${status.evidence ? ` title="${escAttr(status.evidence.hover)}"` : ''}>Status: ${this._stateEmoji(status.key)} ${esc(status.label)}</span>`
      + (effort
        ? `<span class="meta-cell" title="${escAttr(`Reasoning effort: ${effort.label}. ${effort.basis}`)}" aria-label="${escAttr(`Reasoning effort: ${effort.label}`)}">Reasoning: ${esc(effort.label)}</span>`
        : '')
      + `</span>`;

    return /* html */`
      <div class="session-item status-${status.key} ${statusClass}" data-agent-id="${id}" data-agent-name="${escAttr(config.name)}">
        <div class="session-row">
          <div class="session-open" role="button" tabindex="0" data-command="${command}" data-agent-id="${id}"
                  aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" aria-description="Drag to reorder, or press Alt+Up or Alt+Down."
                  aria-label="${escAttr(`${config.name}, ${status.label}${status.inputs ? `, ${status.inputs.text}` : ''}, ${responsibility}${mainContact ? ', Your main contact' : ''}`)}"
                  title="${escAttr(`${config.name} — ${status.label}${status.detail ? ` — ${status.detail}` : ''} — ${isWaiting ? (status.decision ? 'open the decision in Chat' : 'open the inline approval') : `open in the Workbench (${providerName})`}`)}">
            <span class="session-avatar">
              ${renderAgentIcon(config.icon, 'agent-icon', 'RC')}
              <span class="status-dot" aria-hidden="true"></span>
              ${isWaiting ? `<span class="approval-lock" aria-label="${status.decision ? 'Decision needed' : 'Approval needed'}">🔐</span>` : ''}
            </span>
            <span class="session-main">
              <span class="session-name">${esc(config.name)}</span>
              <span class="session-task">${esc(status.key === 'coordinator-neutral' ? status.label
                : mainContact && !activity ? 'Your main contact' : responsibility)}</span>
              ${status.evidence ? teamEvidenceLine(status.evidence) : ''}
              ${status.inputs ? teamEvidenceLine(status.inputs) : ''}
            </span>
          </div>
          <span class="session-trail">
            <span class="status-marker status-${status.key}" aria-hidden="true" title="${escAttr(status.label)}">${this._statusMarker(status.key)}</span>
            <span class="session-actions">${actions}</span>
          </span>
          <button class="session-expand" type="button" data-expand aria-expanded="false"
                  title="Details — model, provider, cost, turns, skills" aria-label="Details for ${escAttr(config.name)}">▾</button>
        </div>
        ${this._renderTeamFileLimits(session)}
        <div class="session-detail">
          <div class="agent-details">
            <span class="model-line">Model: ${esc(config.model)}${this._smartBadge(config)} ${metricsHtml}</span>
            ${media.map(label => `<span>${esc(label)}</span>`).join('')}
            ${metaStrip}
            ${status.inputs ? teamEvidenceLine(status.inputs) : ''}
            ${status.detail ? `<span class="status-detail">${esc(status.detail)}</span>` : ''}
            ${commandNarrowing ? `<span>${esc(commandNarrowing)}</span>` : ''}
          </div>
          ${skillsHtml ? `<div class="skills-list">${skillsHtml}</div>` : ''}
          ${this._templateUpdateNotice(config, id)}
          ${this._renderFileActivity(changedFiles)}
        </div>
      </div>`;
  }

  /** Badge shown next to the model when Smart Mode is on: the TRUE model the agent will run (its provider's
   *  tier model), or a warning that it falls back to the configured model when no tier model is set. */
  private _smartBadge(config: { role: string; model: string; tier?: string; provider: { providerId: string } }): string {
    const sm = this.smartModePreview?.(config);
    const providerName = this.displayNameForProviderId(config.provider.providerId);
    if (!sm) {
      return ''; // Smart Mode off → just the configured model
    }
    if (sm.model && sm.model !== config.model) {
      return ` <span class="smart-badge" title="Smart Mode on — runs the ${esc(sm.tier)} tier model on ${esc(providerName)}">⚡ Smart → ${esc(sm.model)}</span>`;
    }
    if (sm.model) {
      return ` <span class="smart-badge" title="Smart Mode on — ${esc(sm.tier)} tier resolves to the configured model">⚡ Smart</span>`;
    }
    return ` <span class="smart-badge warn" title="Smart Mode on, but no ${esc(sm.tier)} model is set for ${esc(providerName)} — runs the configured model">⚡ Smart (configured)</span>`;
  }

  /** A compact non-colour state marker for the roster row and 18px compact chip. */
  private _statusMarker(status: string): string {
    switch (status) {
      case 'working': return '…';
      case 'delegating': return '↗';
      case 'done': return '✓';
      case 'partial': return '◐';
      case 'verified': return 'V';
      case 'evidence-neutral':
      case 'evidence-caution': return '•';
      case 'no-applicable-sensor': return '—';
      case 'verification-failed': return '!';
      case 'tool-activity-recorded': return '•';
      case 'replied-not-verified': return '↩';
      case 'no-evidence': return '!';
      case 'delegation-timed-out': return '!';
      case 'coordinator-accepted': return '✓';
      case 'coordinator-rejected': return '!';
      case 'human-intervention-required': return '!';
      case 'interrupted': return '!';
      case 'blocked': return '×';
      case 'stop-unconfirmed': return '!';
      case 'idle': return '○';
      case 'queued': return '…';
      case 'stopped': return '■';
      case 'starting':
      case 'stopping': return '…';
      case 'consent-required': return '🔒';
      case 'consent-timed-out': return '⌛';
      default: return '•';
    }
  }

  /** One quiet per-agent cue; Agent Builder holds the template-only diff and explicit choices. */
  private _templateUpdateNotice(config: SessionInfo['config'], id: string): string {
    const prompt = promptTemplateStatus(config);
    if ((prompt.state !== 'custom-outdated' && prompt.state !== 'custom-origin-unknown') || !prompt.showUpdateNotice) {
      return '';
    }
    const label = prompt.state === 'custom-origin-unknown'
      ? 'Default guidance may have changed — review options'
      : 'Default guidance updated — review changes';
    return `<button class="template-update" data-command="editAgent" data-agent-id="${id}">${label}</button>`;
  }

  /** Per-agent "recently changed files" (from checkpoints), each click-through to a read-only diff. */
  private _renderFileActivity(changedFiles: ChangedFileSummary[]): string {
    if (changedFiles.length === 0) {
      return '';
    }
    return /* html */`
      <div class="file-activity">
        <div class="file-activity-title">📝 Changed files</div>
        <div class="file-activity-list">
          ${changedFiles.map((file) => `
            <button class="file-activity-item" data-command="showCheckpointDiff"
                    data-checkpoint-id="${escAttr(String(file.checkpointId))}"
                    title="${escAttr(file.path)}">📝 ${esc(file.path)}</button>
          `).join('')}
        </div>
      </div>`;
  }

  /**
   * v0.9.106 (first use, design §3.6): one button and one link. The button runs Get Started, which opens the Workbench
   * (the Owner, 2026-11-18); with no agent it is the first-task screen where the goal is written first. "Custom team…"
   * is the full Create/Save/Load picker. Build an Agent, Add a single agent, Run Demo Task and the documentation stay
   * reachable from the Command Palette.
   */
  private _renderEmptyState(): string {
    return /* html */`
      <div class="empty-state">
        <p>No agents in your team yet.</p>
        <button class="cta" data-command="getStarted">Start your first task</button>
        <p class="empty-custom"><button class="empty-link" data-command="createTeamPreset">Custom team…</button></p>
      </div>`;
  }

  private async openDocumentation(): Promise<void> {
    const uri = vscode.Uri.joinPath(this._extensionUri, 'USAGE.md');
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), {
      preview: false,
      viewColumn: vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One,
    });
  }
}

function isTeamMessage(msg: unknown, agentIds: string[]): msg is { command: string; agentId?: string; checkpointId?: number } {
  if (!msg || typeof msg !== 'object') {
    return false;
  }
  const command = (msg as { command?: unknown }).command;
  const agentId = (msg as { agentId?: unknown }).agentId;
  const checkpointId = (msg as { checkpointId?: unknown }).checkpointId;
  const globalCommands = new Set([
    'sendMessage',
    'addAgent',
    'openAgentBuilder',
    'openMarketplace',
    'openSettings',
    'showSecurity',
    'newTask',
    'openWorkbench',
    'createTeamPreset',
    'editTeamRules',
    'restoreCheckpoint',
    'startAllAgents',
    'stopAllAgents',
    'startSolo',
    'startSoloActive',
    'runDemoTask',
    'openDocumentation',
    'getStarted',
  ]);
  const agentCommands = new Set(['startAgent', 'stopAgent', 'restartAgent', 'removeAgent', 'showOutput', 'showTerminal', 'editAgent', 'editSmartCompaction', 'chatAgent', 'openAgentWorkbench', 'focusApproval']);
  if (typeof command !== 'string') {
    return false;
  }
  if (globalCommands.has(command)) {
    return true;
  }
  if (command === 'showCheckpointDiff') {
    return typeof checkpointId === 'number' && Number.isFinite(checkpointId);
  }
  return agentCommands.has(command) && typeof agentId === 'string' && agentIds.includes(agentId);
}

function isRecent(timestamp: string, maxAgeMs: number): boolean {
  const time = Date.parse(timestamp);
  return Number.isFinite(time) && Date.now() - time <= maxAgeMs;
}

function durationMinutes(ms: number): string {
  return ms < 60_000 ? '<1 min' : `${Math.floor(ms / 60_000)} min`;
}

function titleCase(value: string): string {
  if (!value) {
    return 'Unknown';
  }
  return value.slice(0, 1).toUpperCase() + value.slice(1);
}
