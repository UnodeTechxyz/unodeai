import { describe, expect, it, vi } from 'vitest';
import manifest from '../package.json';
import {
  ActivationWorkspaceTrustNotice,
  WORKSPACE_TRUST_MESSAGE,
} from './workspaceTrustNotice';

function fixture(options: { trusted?: boolean; folders?: number } = {}) {
  let trusted = options.trusted ?? false;
  const showWarning = vi.fn<() => Promise<string | undefined>>().mockResolvedValue(undefined);
  const executeCommand = vi.fn().mockResolvedValue(undefined);
  const notice = new ActivationWorkspaceTrustNotice({
    isTrusted: () => trusted,
    workspaceFolderCount: () => options.folders ?? 1,
    untrustedWorkspaceDescription: () => manifest.capabilities.untrustedWorkspaces.description,
    showWarning,
    executeCommand,
  });
  return { notice, showWarning, executeCommand, grantTrust: () => { trusted = true; notice.onDidGrantWorkspaceTrust(); } };
}

describe('untrusted workspace activation notice', () => {
  it('shows exactly once in an untrusted window with a folder', () => {
    const { notice, showWarning } = fixture();

    expect(notice.showIfNeeded()).toBe(true);
    expect(notice.showIfNeeded()).toBe(false);
    expect(showWarning).toHaveBeenCalledTimes(1);
    expect(showWarning).toHaveBeenCalledWith(
      WORKSPACE_TRUST_MESSAGE,
      manifest.capabilities.untrustedWorkspaces.description,
      'Manage Workspace Trust',
    );
  });

  it('opens VS Code trust controls only if the action is selected', async () => {
    const { notice, showWarning, executeCommand } = fixture();
    showWarning.mockResolvedValue('Manage Workspace Trust');
    expect(notice.showIfNeeded()).toBe(true);
    await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledExactlyOnceWith('workbench.trust.manage'));

    const dismissed = fixture();
    expect(dismissed.notice.showIfNeeded()).toBe(true);
    await Promise.resolve();
    expect(dismissed.executeCommand).not.toHaveBeenCalled();
  });

  it('never shows in a trusted window', () => {
    const { notice, showWarning } = fixture({ trusted: true });

    expect(notice.showIfNeeded()).toBe(false);
    expect(showWarning).not.toHaveBeenCalled();
  });

  it('never shows in a folderless window', () => {
    const { notice, showWarning } = fixture({ folders: 0 });

    expect(notice.showIfNeeded()).toBe(false);
    expect(showWarning).not.toHaveBeenCalled();
  });

  it('never shows after workspace trust is granted', () => {
    const { notice, showWarning, grantTrust } = fixture({ folders: 1 });

    grantTrust();
    expect(notice.showIfNeeded()).toBe(false);
    expect(showWarning).not.toHaveBeenCalled();
  });
});
