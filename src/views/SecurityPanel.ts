/*---------------------------------------------------------------------------------------------
 *  UnodeAi - SecurityPanel
 *  A one-screen, read-only summary of the extension's current security posture: Workspace Trust,
 *  network egress (which gateway hosts you've approved + catalog opt-in), shell-command and file-write
 *  approval modes, mounted MCP servers, and which providers have a key stored (never the value).
 *  Makes the safe-by-default behavior visible and auditable — and lets you revoke an approved egress host.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { effectivePolicyLines, type EffectivePolicyView } from '../settings/EffectivePolicyView';
import { AgentBackendKind, FolderGrant } from '../types';
import type { LocalReadScopeConsentDecision } from '../backend/localReadScope';
import { ConsentGrant, ConsentGrantKind, MediaConsentKind } from '../security/ConsentGrants';
import type { RepositoryCliKind, RepositoryCliTrustRecord } from '../security/RepositoryCliConfig';
import { nonce, csp, esc } from './webviewSecurity';

import { managedPolicyLines, type ManagedPolicyPresentation } from '../settings/ManagedPolicyPresentation';

export interface SecuritySnapshot {
  managedPolicy?: ManagedPolicyPresentation;
  workspaceTrusted: boolean;
  virtualWorkspace: boolean;
  /** unode.commandApproval: none | ask | allowlist | all */
  commandApproval: string;
  /** unode.writeApproval: none | ask */
  writeApproval: string;
  /** unode.concurrencyStrategy: optimistic | worktree */
  concurrencyStrategy: string;
  /** unode.marketplace.fetchCatalog — hosted-catalog network fetch opt-in */
  fetchCatalog: boolean;
  /**
   * The EFFECTIVE hosted-catalog state, from `describeHostedCatalogStatus` — the setting AND the bundled
   * signing key AND what the last attempt actually did.
   *
   * The panel used to render `fetchCatalog: true` as "Catalog fetch: ON". In the state this build ships in
   * (no signing key) the code refuses to make the request at all, so the panel told the user the opposite of
   * what the extension does. This screen is the one a user checks precisely because they do not want to read
   * the code; it must report behaviour, never intent. (Codex, v0.9.29 review.)
   */
  catalogStatus?: { text: string; ok: boolean };
  /** MODEL-egress grants — prompts + workspace files may go here, with provenance. */
  egressGrants: ConsentGrant[];
  /** Separate consent to launch the independently-networked OpenAI Codex CLI. */
  codexGrants?: ConsentGrant[];
  /**
   * Hosts approved for METADATA ONLY — price list, discount tier, balance. No prompt, no code, ever.
   * Listed separately because showing them in the same list would tell the user their code may be sent to
   * a host they never approved for that. A weaker grant must never be displayed as a stronger one.
   */
  metadataGrants?: ConsentGrant[];
  /** Class-specific remote-media grants. A normal model or web grant never appears here. */
  mediaGrants?: ConsentGrant[];
  /** Session-only local project-discovery decisions. Absolute paths never leave this local webview. */
  localReadScopes?: LocalReadScopeConsentDecision[];
  /** Local UI only: live deliberate file/folder grants, never a portable grant or model-provided authority. */
  pathAccessGrants?: Array<{ id: string; path: string; kind: 'file' | 'directory'; permission: 'read' | 'readwrite'; lifetime: 'request' | 'session' }>;
  /** v0.9.102 (R2): Codex agents the person allowed network for, from a card, for this session. */
  codexSessionNetwork?: Array<{ agentId: string; agentName: string }>;
  codexCommandApprovals?: Array<{
    id: string; agentName: string; lifetime: 'conversation' | 'project'; effect: 'Read' | 'Write' | 'Delete';
    directory?: string; root?: string; match: string; help: string;
  }>;
  codexReview?: { enabled: boolean; label: string; help: string };
  repositoryCliGrants?: RepositoryCliTrustRecord[];
  mcpServers: Array<{ id: string; name: string; ready: boolean; toolCount: number }>;
  agents?: Array<{
    id: string;
    name: string;
    backend?: AgentBackendKind;
    folderAccess?: FolderGrant[];
    mcpServers?: string[];
    /** v0.9.99: tools this Claude agent may use without asking, from its "Always allow this tool" answers. */
    alwaysAllowedTools?: string[];
    effectivePolicy?: EffectivePolicyView;
    pythonCache?: string;
  }>;
  providers: Array<{ providerId: string; hasApiKey: boolean }>;
}

export interface SecurityPanelDeps {
  getState: () => Promise<SecuritySnapshot>;
  /** Registry-owned presentation label; raw ids remain available as titles for repair and support. */
  displayNameForProviderId?: (providerId: string) => string;
  /**
   * Forget ONE grant for a host (it will be re-prompted before the next request of that kind).
   *
   * `kind` is required because the two grants are genuinely different: a host may hold model-egress
   * (prompts + code) AND metadata (prices/balance), and revoking one must not silently revoke the other.
   * The first version took only a host and deleted both, which over-revoked and contradicted the promise
   * that they are separately revocable. (Codex, v0.9.29 review.)
   */
  revokeEgressHost: (
    host: string,
    kind: ConsentGrantKind,
    mediaKind?: MediaConsentKind,
    modelScope?: { profileId: string; destination: string; profileRevision: number },
  ) => void;
  /** Host revalidates that the root is already a known declined decision before opening confirmation. */
  grantLocalReadScope: (absoluteRoot: string) => Promise<void>;
  /** Host revalidates that the root is already granted before revoking it. */
  revokeLocalReadScope: (absoluteRoot: string) => void;
  revokePathAccess?: (id: string) => void;
  removeCodexSessionNetwork?: (agentId: string) => void;
  removeCodexCommandApproval?: (id: string) => Promise<void>;
  setCodexReviewEnabled?: (enabled: boolean) => Promise<void>;
  pickCodexReviewer?: () => Promise<void>;
  revokeRepositoryCliGrant: (kind: RepositoryCliKind, cwd: string, digest: string) => void;
  /** v0.9.99: forget one kept "Always allow this tool" answer; the agent's next use of that tool asks again. */
  revokeAlwaysAllowedTool?: (agentId: string, toolName: string) => unknown;
  openSettings: () => void;
}

export class SecurityPanel {
  private static current: SecurityPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  static createOrShow(deps: SecurityPanelDeps): void {
    if (SecurityPanel.current) {
      SecurityPanel.current.panel.reveal();
      SecurityPanel.current.render();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'unode.security',
      'UnodeAi Security',
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    SecurityPanel.current = new SecurityPanel(panel, deps);
  }

  /**
   * v0.9.102 (the Owner, field 2026-11-12): an open page shows what holds now. A grant made from chat or a card, or
   * Codex network allowed or removed, redraws it; changes in one turn of the event loop redraw it once.
   */
  static refreshIfOpen(): void {
    const open = SecurityPanel.current;
    if (!open || open.refreshQueued) return;
    open.refreshQueued = true;
    queueMicrotask(() => {
      open.refreshQueued = false;
      if (SecurityPanel.current === open) void open.render();
    });
  }

  private refreshQueued = false;
  private renderGeneration = 0;
  private disposed = false;

  private constructor(private readonly panel: vscode.WebviewPanel, private readonly deps: SecurityPanelDeps) {
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg), null, this.disposables);
    // Re-render when the user grants/revokes Workspace Trust while the panel is open.
    this.disposables.push(vscode.workspace.onDidGrantWorkspaceTrust(() => void this.render()));
    // A state without a change event (an egress host, a read scope) is current again whenever the page comes back.
    panel.onDidChangeViewState(() => { if (panel.visible) SecurityPanel.refreshIfOpen(); }, null, this.disposables);
    void this.render();
  }

  private onMessage(msg: {
    command?: string; host?: unknown; kind?: unknown; mediaKind?: unknown; root?: unknown;
    cwd?: unknown; digest?: unknown; profileId?: unknown; destination?: unknown; profileRevision?: unknown;
    agentId?: unknown; toolName?: unknown; id?: unknown; enabled?: unknown;
  }): void {
    if (msg?.command === 'revokeEgress' && typeof msg.host === 'string') {
      // Default to 'model' — the stronger grant — if the webview somehow omits the kind. Over-revoking the
      // strong grant is the safe direction; silently keeping it would not be.
      const kind: ConsentGrantKind = msg.kind === 'metadata'
        ? 'metadata'
        : msg.kind === 'media'
          ? 'media'
          : msg.kind === 'codex'
            ? 'codex'
            : 'model';
      const mediaKind: MediaConsentKind | undefined = msg.mediaKind === 'vision' || msg.mediaKind === 'transcription'
        ? msg.mediaKind
        : undefined;
      const modelScope = kind === 'model'
        && typeof msg.profileId === 'string'
        && typeof msg.destination === 'string'
        && typeof msg.profileRevision === 'number'
        ? { profileId: msg.profileId, destination: msg.destination, profileRevision: msg.profileRevision }
        : undefined;
      // A malformed media revoke must not broaden into a host-wide revocation.
      if (kind !== 'media' || mediaKind) {
        this.deps.revokeEgressHost(msg.host, kind, mediaKind, modelScope);
      }
      void this.render();
    } else if (msg?.command === 'grantLocalReadScope' && typeof msg.root === 'string') {
      void this.deps.grantLocalReadScope(msg.root).then(
        () => this.render(),
        () => this.render(),
      );
    } else if (msg?.command === 'revokeLocalReadScope' && typeof msg.root === 'string') {
      this.deps.revokeLocalReadScope(msg.root);
      void this.render();
    } else if (msg?.command === 'revokePathAccess' && typeof msg.id === 'string') {
      this.deps.revokePathAccess?.(msg.id);
      void this.render();
    } else if (msg?.command === 'removeCodexCommandApproval' && typeof msg.id === 'string') {
      void Promise.resolve(this.deps.removeCodexCommandApproval?.(msg.id)).then(() => this.render(), () => this.render());
    } else if (msg?.command === 'setCodexReviewEnabled' && typeof msg.enabled === 'boolean') {
      void this.deps.setCodexReviewEnabled?.(msg.enabled).then(() => this.render(), () => this.render());
    } else if (msg?.command === 'pickCodexReviewer') {
      void this.deps.pickCodexReviewer?.().then(() => this.render(), () => this.render());
    } else if (msg?.command === 'removeCodexSessionNetwork' && typeof msg.agentId === 'string') {
      this.deps.removeCodexSessionNetwork?.(msg.agentId);
      void this.render();
    } else if (msg?.command === 'revokeRepositoryCliGrant'
      && (msg.kind === 'claude' || msg.kind === 'codex')
      && typeof msg.cwd === 'string' && typeof msg.digest === 'string') {
      this.deps.revokeRepositoryCliGrant(msg.kind, msg.cwd, msg.digest);
      void this.render();
    } else if (msg?.command === 'revokeAlwaysAllowedTool' && typeof msg.agentId === 'string' && typeof msg.toolName === 'string') {
      void Promise.resolve(this.deps.revokeAlwaysAllowedTool?.(msg.agentId, msg.toolName)).then(() => this.render(), () => this.render());
    } else if (msg?.command === 'openSettings') {
      this.deps.openSettings();
    } else if (msg?.command === 'refresh') {
      void this.render();
    }
  }

  private async render(): Promise<void> {
    // Redraws can overlap (getState awaits provider statuses). Only the newest one writes the page, and none writes a
    // closed page: an older snapshot finishing last would bring back a grant or network that was just removed.
    const generation = ++this.renderGeneration;
    const scriptNonce = nonce();
    const state = await this.deps.getState();
    if (this.disposed || generation !== this.renderGeneration) return;
    this.panel.webview.html = renderSecurityHtml(
      state,
      csp(this.panel.webview, scriptNonce),
      scriptNonce,
      this.deps.displayNameForProviderId,
    );
  }

  private dispose(): void {
    this.disposed = true;
    SecurityPanel.current = undefined;
    while (this.disposables.length) { this.disposables.pop()?.dispose(); }
  }

}

/** Pure renderer for the Security panel — no vscode dependency beyond the CSP string, so it's unit-testable. */
export function renderSecurityHtml(
  s: SecuritySnapshot,
  cspContent: string,
  scriptNonce: string,
  displayNameForProviderId: (providerId: string) => string = (providerId) => providerId,
): string {
    const warn = (t: string) => `<span class="badge warn">${esc(t)}</span>`;
    const good = (t: string) => `<span class="badge ok">${esc(t)}</span>`;

    const trustRow = s.workspaceTrusted
      ? good('Trusted')
      : warn('Untrusted — read-only');
    const trustDetail = s.workspaceTrusted
      ? 'Agents may run commands, write files, and use MCP servers (still subject to the approvals below).'
      : 'Read-only mode: shell commands, file writes/edits/deletes, MCP servers, and the verify command are ALL disabled until you trust this workspace.';

    const cmd = s.commandApproval;
    const cmdBadge = cmd === 'ask' ? good('Ask each (default)')
      : cmd === 'none' ? good('Disabled')
      : cmd === 'allowlist' ? good('Allowlist only')
      : warn('All allowed (dangerous)');
    const writeBadge = s.writeApproval === 'ask' ? good('Diff approval') : good('Checkpointed');
    // Report what the code DOES, not what the setting says. With no signing key bundled — the state this
    // build ships in — `fetchCatalog: true` still fetches nothing, so "Catalog fetch: ON" was a false badge.
    const catalog = s.catalogStatus ?? {
      text: s.fetchCatalog ? 'Hosted catalog enabled.' : 'Hosted catalog off — bundled catalog only.',
      ok: true,
    };
    const netBadge = catalog.ok ? good('No unapproved network') : warn('Catalog unverified');

    const localReadList = s.localReadScopes?.length
      ? s.localReadScopes.map(({ absoluteRoot, status }) => {
        const action = status === 'granted' ? 'revokeLocalReadScope' : 'grantLocalReadScope';
        const label = status === 'granted' ? 'revoke' : 'grant';
        return `<li><code>${esc(absoluteRoot)}</code> ${status === 'granted' ? good('granted this session') : warn('declined')}`
          + ` <button class="link" data-local-root="${esc(absoluteRoot)}" data-local-action="${action}">${label}</button></li>`;
      }).join('')
      : '<li class="muted">No local project-discovery decision yet. The parent folder is granted at its first read with a notice; a whole volume asks you first.</li>';

    const pathAccessList = s.pathAccessGrants?.length
      ? s.pathAccessGrants.map((grant) => `<li><code>${esc(grant.path)}</code> `
        + `${esc(grant.kind === 'file' ? 'Exact file' : 'Folder and contents')} · ${esc(grant.permission === 'readwrite' ? 'Read + Write' : 'Read')} · For this ${esc(grant.lifetime)}`
        + ` <button class="link" data-path-grant="${esc(grant.id)}">revoke</button></li>`).join('')
      : '<li class="muted">No deliberate file access grants. A grant becomes available on a running agent\'s next matching file call.</li>';

    const codexCommandList = s.codexCommandApprovals?.length
      ? s.codexCommandApprovals.map((entry) => `<li title="${esc(entry.help)}">${esc(entry.agentName)} &middot; ${esc(entry.effect)} &middot; ${entry.lifetime === 'project' ? 'This project' : 'This conversation'}`
        + `<div><code>${esc(entry.match)}</code></div>`
        + (entry.directory && entry.root ? `<div class="muted">From ${esc(entry.directory)} &middot; In ${esc(entry.root)}</div>` : '')
        + ` <button class="link" data-codex-command-rule="${esc(entry.id)}">Remove</button></li>`).join('')
      : '<li class="muted">No remembered Codex command or site approvals.</li>';

    const codexNetworkList = s.codexSessionNetwork?.length
      ? s.codexSessionNetwork.map((entry) => `<li>${esc(entry.agentName)} · Network · For this session`
        + ` <button class="link" data-codex-network="${esc(entry.agentId)}">remove</button></li>`).join('')
      : '<li class="muted">No Codex agent has network. A Codex command card can allow it for one agent for this session.</li>';

    const repositoryCliList = s.repositoryCliGrants?.length
      ? s.repositoryCliGrants.map((grant) => {
        const mode = grant.mode === 'native' ? good('Trust and load') : good('Project automation off');
        return `<li><code>${esc(grant.kind)}</code> ${mode}`
          + `<div class="provenance muted">${esc(grant.cwd)} · Digest ${esc(grant.digest.slice(0, 12))}… · Granted ${esc(grant.grantedAt)}</div>`
          + `<button class="link" data-cli-kind="${grant.kind}" data-cli-cwd="${esc(grant.cwd)}" data-cli-digest="${esc(grant.digest)}">revoke</button></li>`;
      }).join('')
      : '<li class="muted">No repository CLI configuration decision stored.</li>';

    // Model egress (prompts + code) and metadata (prices/balance/models) are DIFFERENT grants, so they get
    // one row EACH — including when the same host holds both. Collapsing a dual-granted host into a single
    // row hid the metadata grant and made the one visible "revoke" delete both, which over-revoked and broke
    // the promise that the two are separately revocable. Every row states what it actually permits, so this
    // list can never be read as "my code goes to all of these".
    const grants: Array<ConsentGrant & { kind: ConsentGrantKind; what: string }> = [
      ...s.egressGrants.map((grant) => ({ ...grant, kind: 'model' as const, what: 'prompts + workspace files' })),
      ...(s.codexGrants ?? []).map((grant) => ({
        ...grant,
        kind: 'codex' as const,
        what: 'Codex CLI process → configured provider (OpenAI by default); does not grant ordinary OpenAI API access',
      })),
      ...(s.metadataGrants ?? []).map((grant) => ({
        ...grant, kind: 'metadata' as const, what: 'prices, balance &amp; model list only — no code is sent',
      })),
      ...(s.mediaGrants ?? []).map((grant) => ({
        ...grant,
        kind: 'media' as const,
        what: `${grant.mediaKind ?? 'media'} upload only — separate from prompts, code &amp; public downloads`,
      })),
    ];
    const egressList = grants.length
      ? grants.map(({ host, kind, what, grantedAt, requester, mediaKind, profileId, destination, profileRevision, executablePath }) => {
        const displayedDestination = kind === 'codex' ? 'Codex CLI (configured provider)' : destination ?? host;
        return `<li><code>${esc(displayedDestination)}</code> <span class="muted">${what}</span> `
          + `<div class="provenance muted">${grantProvenance(grantedAt, requester)}`
          + `${kind === 'codex' ? ` · ${executablePath ? `Executable: ${esc(executablePath)}` : 'Legacy grant: no executable bound; the next start records the program'}` : ''}</div>`
          + `<button class="link" data-revoke="${esc(host)}" data-kind="${kind}"`
          + `${mediaKind ? ` data-media-kind="${mediaKind}"` : ''}`
          + `${profileId ? ` data-profile-id="${esc(profileId)}"` : ''}`
          + `${destination ? ` data-destination="${esc(destination)}"` : ''}`
          + `${profileRevision !== undefined ? ` data-profile-revision="${profileRevision}"` : ''}>revoke</button></li>`;
      }).join('')
      : '<li class="muted">No destination approved yet. The first request on a connection you set up approves it and shows a notice.</li>';

    const mcpList = s.mcpServers.length
      ? s.mcpServers.map((m) => `<li><code>${esc(m.name)}</code> — ${m.ready ? good('mounted') : warn('not ready')} <span class="muted">${m.toolCount} tool(s)</span></li>`).join('')
      : '<li class="muted">No MCP servers mounted (default-deny: a server you add yourself is approved by adding it; any other server asks before it mounts).</li>';

    const agentAccessList = s.agents?.length
      ? s.agents.map((agent) => {
        const folders = agent.backend === 'codex'
          ? '<span class="muted">Codex permissions are per agent: Ask for approval (every command outside the sandbox is your card), Approve for me (default; Codex is first asked to try inside its sandbox, then it is your card), or Full access (unsafe). The Codex reviewer decides nothing. Full access removes the sandbox, enables network, shows no approval prompts, and records no checkpoints. Plan and host ceilings use read-only. Codex reads are not confined: it can read any file this Windows account can read, including credential files. Network is off unless you allow it for an agent for this session.</span>'
          : agent.folderAccess?.length
          ? agent.folderAccess.map((grant) => `<span class="grant ${grant.permission === 'readwrite' ? 'write' : ''}">${esc(grant.permission === 'readwrite' ? 'Read+Write' : 'Read')}: <code>${esc(grant.path)}</code></span>`).join('')
          : '<span class="muted">Workspace default</span>';
        const mcps = agent.mcpServers?.length
          ? agent.mcpServers.map((id) => `<code>${esc(id)}</code>`).join(' ')
          : '<span class="muted">No agent MCP grants</span>';
        const alwaysAllowed = agent.alwaysAllowedTools?.length
          ? `<div class="muted">Always allowed (you chose "Always allow this tool")</div><div>${agent.alwaysAllowedTools.map((tool) => `<code>${esc(tool)}</code>`
            + ` <button class="link" data-tool-agent="${esc(agent.id)}" data-tool-name="${esc(tool)}">revoke</button>`).join(' ')}</div>`
          : '';
        const policy = agent.effectivePolicy ? effectivePolicyLines(agent.effectivePolicy, true) : [];
        if (agent.pythonCache) policy.push(`Codex Python cache: ${agent.pythonCache}. This cache grants no document write access.`);
        return `<li class="agent-access">
          <div class="row"><strong>${esc(agent.name)}</strong> <span class="muted">${esc(agent.backend ?? 'default')}</span></div>
          <div class="grant-grid"><div><span class="muted">Folders</span><div>${folders}</div></div><div><span class="muted">MCP</span><div>${mcps}</div></div></div>${alwaysAllowed}
          ${policy.length ? `<details><summary>Current policy and availability</summary><ul>${policy.map(line => `<li>${esc(line)}</li>`).join('')}</ul></details>` : ''}
        </li>`;
      }).join('')
      : '<li class="muted">No agents configured.</li>';

    const provList = s.providers.length
      ? s.providers.map((p) => `<li><code title="${esc(p.providerId)}">${esc(displayNameForProviderId(p.providerId))}</code> — ${p.hasApiKey ? good('key set') : '<span class="muted">no stored key</span>'}</li>`).join('')
      : '<li class="muted">No providers configured.</li>';

    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${cspContent}">
<style>
  body { font: var(--vscode-font-size)/1.5 var(--vscode-font-family); color: var(--vscode-foreground); padding: 16px 20px; }
  h1 { font-size: 1.25rem; margin: 0 0 2px; }
  .sub { color: var(--vscode-descriptionForeground); margin: 0 0 18px; font-size: 12px; }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 8px; padding: 12px 14px; margin: 0 0 12px; }
  .card h2 { font-size: .95rem; margin: 0 0 6px; display: flex; align-items: center; gap: 8px; }
  .card p { margin: 4px 0; color: var(--vscode-descriptionForeground); font-size: 12px; }
  ul { margin: 6px 0 0; padding-left: 18px; }
  li { margin: 3px 0; }
  code { background: var(--vscode-textCodeBlock-background); padding: 1px 5px; border-radius: 4px; }
  .badge { font-size: 11px; font-weight: 600; padding: 1px 8px; border-radius: 10px; }
  .badge.ok { background: color-mix(in srgb, var(--vscode-testing-iconPassed, #3fb950) 22%, transparent); color: var(--vscode-testing-iconPassed, #3fb950); }
  .badge.warn { background: color-mix(in srgb, var(--vscode-editorWarning-foreground, #d29922) 22%, transparent); color: var(--vscode-editorWarning-foreground, #d29922); }
  .muted { color: var(--vscode-descriptionForeground); }
  .provenance { font-size: 11px; margin: 1px 0 2px; }
  .agent-access { list-style: none; margin: 8px 0; padding: 8px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  .grant-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 10px; margin-top: 6px; }
  .grant { display: inline-block; margin: 3px 5px 3px 0; font-size: 12px; }
  .grant.write { font-weight: 600; }
  button.link { background: none; border: none; color: var(--vscode-textLink-foreground); cursor: pointer; font: inherit; padding: 0 0 0 6px; text-decoration: underline; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
  .actions { margin-top: 14px; }
  button.btn { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; border-radius: 6px; padding: 6px 12px; cursor: pointer; font-weight: 600; }
  button.btn:hover { background: var(--vscode-button-secondaryHoverBackground); }
</style></head>
<body>
  <h1>🛡️ UnodeAi Security</h1>
  <p class="sub">See what’s allowed and where data can go.</p>

  <div class="card">
    <h2>Workspace Trust ${trustRow}</h2>
    <p>${esc(trustDetail)}</p>
    ${s.virtualWorkspace ? '<p>⚠️ Virtual workspace — UnodeAi needs a real filesystem + git and is unsupported here.</p>' : ''}
  </div>

  <div class="card">
    <h2>Local folder discovery <span class="badge ok">session only</span></h2>
    <p>Reading the parent folder is allowed from the first read, with a notice. Whole drives and folders you revoked ask first.<br>This allows reading only.</p>
    <ul id="localReadScopes">${localReadList}</ul>
  </div>

  <div class="card">
    <h2>File access grants</h2>
    <p>File grants end with this request or when this window closes or reloads.<br>Revoking a grant also affects pending writes.</p>
    <ul id="pathAccessGrants">${pathAccessList}</ul>
  </div>

  <div class="card">
    <h2>Codex network for this session</h2>
    <p>Sandboxed Codex commands need permission to use the network. The grant starts next turn and ends when you revoke it or this window closes or reloads.<br>Full access always allows network. Commands with network can send readable files, including credentials.</p>
    <ul id="codexSessionNetwork">${codexNetworkList}</ul>
    <h3>Codex command approvals</h3>
    ${s.codexReview ? `<p title="${esc(s.codexReview.help)}">Automatic review ${s.codexReview.enabled ? 'is on' : 'is off'} for this project.
      <button class="link" data-codex-review="${s.codexReview.enabled ? 'off' : 'on'}">${s.codexReview.enabled ? 'Turn off automatic review' : 'Turn on automatic review'}</button>
      <button class="link" id="pickCodexReviewer">Choose reviewer</button> ${esc(s.codexReview.label)}</p>
      <p>${esc(s.codexReview.help)}</p>` : ''}
    <ul id="codexCommandApprovals">${codexCommandList}</ul>
  </div>

  <div class="card">
    <h2>Repository CLI configuration <span class="badge ok">content-bound</span></h2>
    <p>Claude and Codex load approved project hooks, MCP servers, plugins and helpers only in that workspace and folder while unchanged.</p>
    <ul id="repositoryCliGrants">${repositoryCliList}</ul>
  </div>

  <div class="card">
    <h2>Network egress ${netBadge}</h2>
    <p>A connection you set up and choose is approved at its first request, with a notice. Revoke one here and UnodeAi asks before anything more is sent there. Approved destinations:</p>
    <ul id="egress">${egressList}</ul>
    <p>${esc(catalog.text)}</p>
  </div>

  <div class="card">
    <h2>Execution &amp; writes</h2>
    ${managedPolicyLines(s.managedPolicy).map(line => line === s.managedPolicy?.commands && s.managedPolicy?.commandDetails ? line + ' ' + s.managedPolicy.commandDetails : line).map(line => `<p role="status">${esc(line)}</p>`).join('')}
    ${s.managedPolicy?.commands ? '' : `<p class="row"><span>UnodeAi / Claude shell commands (<code>unode.commandApproval</code>)</span> ${cmdBadge}</p>`}
    ${s.managedPolicy?.writes ? '' : `<p class="row"><span>UnodeAi / Claude file writes (<code>unode.writeApproval</code>)</span> ${writeBadge}</p>`}
    <p class="muted">Codex CLI uses the native permission profile shown for that agent, not these two settings.</p>
    <p class="row"><span>Concurrency</span> ${good(esc(s.concurrencyStrategy))}</p>
    <p>In Plan mode, agents can read and plan. File changes, commands, delegation and MCP tools are off.</p>
  </div>

  <div class="card">
    <h2>MCP servers <span class="badge ok">default-deny</span></h2>
    <ul>${mcpList}</ul>
  </div>

  <div class="card">
    <h2>Agent grants <span class="badge ok">explicit</span></h2>
    <p>Folder scopes and MCP grants are reviewed per agent. MCP tools may access their own external systems outside the folder sandbox.</p>
    <ul class="agent-list">${agentAccessList}</ul>
  </div>

  <div class="card">
    <h2>Provider keys <span class="badge ok">SecretStorage</span></h2>
    <p>VS Code stores API keys encrypted. UnodeAi never shows a full key.</p>
    <ul>${provList}</ul>
  </div>

  <div class="actions">
    <button class="btn" id="openSettings">Open Settings</button>
    <button class="btn" id="refresh">Refresh</button>
  </div>

  <script nonce="${scriptNonce}">
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('button[data-revoke]').forEach((b) =>
      b.addEventListener('click', () => vscode.postMessage({
        command: 'revokeEgress',
        host: b.getAttribute('data-revoke'),
        kind: b.getAttribute('data-kind'),
        mediaKind: b.getAttribute('data-media-kind'),
        profileId: b.getAttribute('data-profile-id'),
        destination: b.getAttribute('data-destination'),
        profileRevision: b.hasAttribute('data-profile-revision') ? Number(b.getAttribute('data-profile-revision')) : undefined,
      })));
    document.querySelectorAll('button[data-local-action]').forEach((b) =>
      b.addEventListener('click', () => vscode.postMessage({
        command: b.getAttribute('data-local-action'),
        root: b.getAttribute('data-local-root'),
      })));
    document.querySelectorAll('button[data-tool-agent]').forEach((b) =>
      b.addEventListener('click', () => vscode.postMessage({
        command: 'revokeAlwaysAllowedTool',
        agentId: b.getAttribute('data-tool-agent'),
        toolName: b.getAttribute('data-tool-name'),
      })));
    document.querySelectorAll('button[data-path-grant]').forEach((b) =>
      b.addEventListener('click', () => vscode.postMessage({ command: 'revokePathAccess', id: b.getAttribute('data-path-grant') })));
    document.querySelectorAll('button[data-codex-command-rule]').forEach((b) =>
      b.addEventListener('click', () => vscode.postMessage({ command: 'removeCodexCommandApproval', id: b.getAttribute('data-codex-command-rule') })));
    const codexReview = document.querySelector('button[data-codex-review]');
    codexReview?.addEventListener('click', () => vscode.postMessage({ command: 'setCodexReviewEnabled', enabled: codexReview.dataset.codexReview === 'on' }));
    document.getElementById('pickCodexReviewer')?.addEventListener('click', () => vscode.postMessage({ command: 'pickCodexReviewer' }));
    document.querySelectorAll('button[data-codex-network]').forEach((b) =>
      b.addEventListener('click', () => vscode.postMessage({ command: 'removeCodexSessionNetwork', agentId: b.getAttribute('data-codex-network') })));
    document.querySelectorAll('button[data-cli-kind]').forEach((b) =>
      b.addEventListener('click', () => vscode.postMessage({
        command: 'revokeRepositoryCliGrant',
        kind: b.getAttribute('data-cli-kind'),
        cwd: b.getAttribute('data-cli-cwd'),
        digest: b.getAttribute('data-cli-digest'),
      })));
    document.getElementById('openSettings').addEventListener('click', () => vscode.postMessage({ command: 'openSettings' }));
    document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ command: 'refresh' }));
  </script>
</body></html>`;
}

function grantProvenance(grantedAt: string | undefined, requester: string | undefined): string {
  const when = grantedAt
    ? `Granted ${esc(grantedAt.replace('T', ' ').replace(/Z$/, ' UTC'))}`
    : 'Granted before 0.9.35 — date unknown';
  const why = requester ? `Requested by ${esc(requester)}` : 'Requester unknown (legacy grant)';
  return `${when} · ${why}`;
}
