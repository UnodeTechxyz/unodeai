export const WORKSPACE_TRUST_MESSAGE = 'Trust this folder so UnodeAi can run programs.';
export const MANAGE_WORKSPACE_TRUST_LABEL = 'Manage Workspace Trust';
export const MANAGE_WORKSPACE_TRUST_COMMAND = 'workbench.trust.manage';

interface WorkspaceTrustActions {
  showWarning(summary: string, detail: string | undefined, action: string): PromiseLike<string | undefined>;
  executeCommand(command: string): PromiseLike<unknown>;
}

export async function offerWorkspaceTrust(actions: WorkspaceTrustActions, detail?: string): Promise<void> {
  try {
    const choice = await actions.showWarning(WORKSPACE_TRUST_MESSAGE, detail, MANAGE_WORKSPACE_TRUST_LABEL);
    if (choice === MANAGE_WORKSPACE_TRUST_LABEL) await actions.executeCommand(MANAGE_WORKSPACE_TRUST_COMMAND);
  } catch {
    // The notice is advisory. The existing trust checks still apply.
  }
}

export interface ActivationWorkspaceTrustNoticeDeps extends WorkspaceTrustActions {
  isTrusted(): boolean;
  workspaceFolderCount(): number;
  untrustedWorkspaceDescription(): unknown;
}

/** One activation-scoped notice; granting trust permanently suppresses it for this activation. */
export class ActivationWorkspaceTrustNotice {
  private settled = false;

  constructor(private readonly deps: ActivationWorkspaceTrustNoticeDeps) {}

  showIfNeeded(): boolean {
    if (this.settled || this.deps.isTrusted() || this.deps.workspaceFolderCount() === 0) {
      return false;
    }
    const description = this.deps.untrustedWorkspaceDescription();
    if (typeof description !== 'string' || description.trim() === '') {
      return false;
    }
    this.settled = true;
    void offerWorkspaceTrust(this.deps, description.trim());
    return true;
  }

  onDidGrantWorkspaceTrust(): void {
    this.settled = true;
  }
}
