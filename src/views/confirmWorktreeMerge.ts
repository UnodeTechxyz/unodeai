import * as vscode from 'vscode';
import type { ManualLaneMergeReview } from '../backend/WorktreeCoordinator';

/** A user-opened decision, never an approval for commands or a passing verification result. */
export async function confirmWorktreeMerge(review: ManualLaneMergeReview): Promise<boolean> {
  const merge = 'Merge without verification';
  const choice = await vscode.window.showWarningMessage(
    'Merge this worktree without verification?',
    { modal: true, detail: `${review.agentName} · ${review.branch} · ${review.head}\n${review.reason} This adds this version to integration as unverified. A later verified merge can bring it into your branch when automatic merging is on.` },
    'Not now',
    merge,
  );
  if (choice !== merge) return false;
  return true;
}
