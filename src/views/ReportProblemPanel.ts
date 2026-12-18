import { release } from 'node:os';
import * as vscode from 'vscode';
import { executionHostLocation } from '../host/ExecutionHostFacts';
import { isFileBackedStorageScheme } from '../security/SecurityControlLocations';
import { emailDraft, formatReport, newReport, PUBLIC_ISSUE_URL, reportFields, reportValues, SECURITY_REPORTING_URL, SUPPORT_EMAIL } from './reportProblemDraft';
import type { ReportProblemFields } from './reportProblemDraft';
import { esc, escAttr, nonce } from './webviewSecurity';

// The desktop opener preserves the original string. Passing a URI object here makes VS Code re-encode its query.
const openEncodedEmail = (url: string) =>
  (vscode.env.openExternal as typeof vscode.env.openExternal & ((target: string) => Thenable<boolean>))(url);

export class ReportProblemPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private lastFailure?: ReportProblemFields;
  private offerFailure?: (failure: ReportProblemFields) => void;
  private disposed = false;

  constructor(private readonly context: vscode.ExtensionContext) {}

  dispose(): void {
    this.disposed = true;
    this.lastFailure = undefined;
    this.panel?.dispose();
  }

  bindFailure(failure: ReportProblemFields): () => void {
    if (!this.disposed) this.lastFailure = failure;
    return () => this.show(failure);
  }

  showLastFailure(): void {
    this.show(this.lastFailure);
  }

  show(failure?: ReportProblemFields): void {
    if (this.disposed) return;
    if (this.panel) {
      if (failure) this.offerFailure?.(failure);
      this.panel.reveal();
      return;
    }
    const { extension, globalStorageUri } = this.context;
    const remoteName = vscode.env.remoteName;
    let draft = newReport({
      extensionVersion: extension.packageJSON.version,
      editorVersion: vscode.version,
      platform: process.platform,
      release: release(),
      location: executionHostLocation(isFileBackedStorageScheme(globalStorageUri.scheme), remoteName,
        extension.extensionKind === vscode.ExtensionKind.Workspace),
      remoteName,
    });
    if (failure) Object.assign(draft, failure);
    let applied = failure;
    let pending: { id: number; fields: ReportProblemFields } | undefined;
    let offerId = 0;
    const panel = this.panel = vscode.window.createWebviewPanel('unodeReportProblem', 'Report a problem', vscode.ViewColumn.One, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [],
    });
    const active = () => this.panel === panel;
    const post = (message: object) => {
      if (active()) void panel.webview.postMessage(message);
    };
    const status = (text: string, manual?: string) => post({ type: 'status', text, manual });
    const postOffer = () => post({ type: 'errorOffer', id: pending?.id });
    this.offerFailure = fields => {
      pending = fields === applied ? undefined : { id: ++offerId, fields };
      postOffer();
    };

    const incoming = panel.webview.onDidReceiveMessage(async (message: unknown) => {
      if (!active() || typeof message !== 'object' || message === null) return;
      const { type, values } = message as { type?: unknown; values?: unknown };
      if (type === 'ready') {
        post({ type: 'draft', values: draft });
        if (pending) postOffer();
        return;
      }
      if (type === 'useError') {
        const id = (message as { offerId?: unknown }).offerId;
        const visible = reportValues(values);
        if (!pending || id !== pending.id || !visible) return;
        applied = pending.fields;
        draft = { ...visible, ...applied };
        pending = undefined;
        post({ type: 'errorApplied', values: applied });
        postOffer();
        return;
      }
      if (type !== 'edit' && type !== 'copy' && type !== 'email' && type !== 'github' && type !== 'security') return;
      const next = reportValues(values);
      if (!next) return;
      draft = next;
      if (type === 'edit') return;

      if (type === 'github' || type === 'security') {
        const url = type === 'github' ? PUBLIC_ISSUE_URL : SECURITY_REPORTING_URL;
        const opened = await tryOpen(() => vscode.env.openExternal(vscode.Uri.parse(url)));
        status(opened ? '' : type === 'github' ? `Could not open GitHub. Use Copy report and visit ${url}`
          : `Could not open the security instructions. Email ${SUPPORT_EMAIL} for private reporting.`);
        return;
      }

      const report = formatReport(draft);
      const mail = type === 'email' ? emailDraft(draft.subject, report) : undefined;
      if (!mail || mail.paste) {
        try {
          await vscode.env.clipboard.writeText(report);
        } catch {
          status('Could not copy the report. You can select and copy the full text below.', report);
          return;
        }
        status(mail ? 'Report copied. Paste it into your email draft.' : 'Report copied.');
      }
      if (mail && active()) {
        const opened = await tryOpen(() => openEncodedEmail(mail.url));
        if (!opened) status(mail.paste ? `Report copied. Open your email app and paste it into a message to ${SUPPORT_EMAIL}.`
          : `Could not open email. Use Copy report and paste it into a message to ${SUPPORT_EMAIL}.`);
        else if (!mail.paste) status('Email draft requested.');
      }
    });
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.offerFailure = undefined;
      draft = {};
      pending = applied = undefined;
      incoming.dispose();
    });
    panel.webview.html = reportPage();
  }
}

async function tryOpen(open: () => Thenable<boolean>): Promise<boolean> {
  try { return await open(); } catch { return false; }
}

function reportPage(): string {
  const key = nonce();
  const fields = reportFields.map(({ id, type, label }) => `<p><label for="${escAttr(id)}">${esc(label)}</label>
    ${type === 'textarea' ? `<textarea id="${escAttr(id)}" rows="3"></textarea>` : `<input id="${escAttr(id)}" type="text">`}</p>`).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${key}'; style-src 'nonce-${key}'; form-action 'none';">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Report a problem</title><style nonce="${key}">
    body { max-width: 44rem; margin: 1.5rem auto; padding: 0 1rem; overflow-wrap: anywhere;
      color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); }
    fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
    label { display: block; margin-bottom: 0.3rem; }
    input, textarea { display: block; width: 100%; box-sizing: border-box; padding: 0.4rem; font: inherit;
      color: var(--vscode-input-foreground); background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--vscode-contrastBorder, transparent)); }
    textarea { resize: vertical; }
    button { font: inherit; padding: 0.35rem 0.6rem; cursor: pointer;
      color: var(--vscode-button-foreground); background: var(--vscode-button-background);
      border: 1px solid var(--vscode-button-border, var(--vscode-contrastBorder, transparent)); }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.text-link, button.text-link:hover { padding: 0; border: 0; background: transparent;
      color: var(--vscode-textLink-foreground); text-decoration: underline; }
    :focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
  </style></head><body><main>
    <h1>Report a problem</h1>
    <fieldset id="report-controls" disabled aria-label="Problem report">
    <p>Your draft stays here until you share it. Remove private details before sharing.
      <button class="text-link" id="security" type="button">Private security reporting</button></p>
    <div id="error-offer" hidden><span role="status">A different error is available.</span>
      <button id="useError" type="button" hidden>Use this error</button></div>
    ${fields}
    <button id="copy" type="button">Copy report</button>
    <p><button id="email" type="button" aria-describedby="email-info">Open email draft</button>
      <span id="email-info">${SUPPORT_EMAIL}</span></p>
    <p><button id="github" type="button" aria-describedby="github-info">Open public issue form</button>
      <span id="github-info">GitHub issues are public.</span></p>
    </fieldset>
    <p id="status" role="status" aria-live="polite"></p>
    <div id="manual-report" hidden><label for="manual-text">Full report</label><textarea id="manual-text" rows="8" readonly></textarea></div>
  </main><script nonce="${key}">
    const vscode = acquireVsCodeApi();
    const byId = id => document.getElementById(id);
    const ids = ${JSON.stringify(reportFields.map(({ id }) => id)).replace(/</g, '\\u003c')};
    const send = (type, extra) => vscode.postMessage({ type, ...extra, values: Object.fromEntries(ids.map(id => [id, byId(id).value])) });
    let offerId;
    for (const id of ids) byId(id).addEventListener('input', () => send('edit'));
    for (const id of ['copy', 'email', 'github', 'security']) byId(id).addEventListener('click', () => send(id));
    byId('useError').addEventListener('click', () => send('useError', { offerId }));
    window.addEventListener('message', ({ data }) => {
      if (data.type === 'draft') {
        for (const id of ids) byId(id).value = data.values[id];
        byId('report-controls').disabled = false;
        byId('subject').focus();
      } else if (data.type === 'errorOffer') {
        offerId = data.id;
        byId('error-offer').hidden = byId('useError').hidden = offerId === undefined;
      } else if (data.type === 'errorApplied') {
        for (const id of Object.keys(data.values)) byId(id).value = data.values[id];
        byId('last_error').focus();
      } else if (data.type === 'status') {
        byId('status').textContent = data.text;
        byId('manual-report').hidden = data.manual === undefined;
        byId('manual-text').value = data.manual ?? '';
      }
    });
    vscode.postMessage({ type: 'ready' });
  </script></body></html>`;
}
