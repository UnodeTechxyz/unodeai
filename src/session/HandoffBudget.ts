import type { AgentBackend, TurnAttachments } from '../backend/AgentBackend';
import type { AgentConfig } from '../types';
import { resolveContextWindow } from '../contextWindowDefaults';

/** The real request projection when available, with the exact historical bytes as part of the pending human input.
 * Native first turns cannot report provider context yet; apply the host-visible text bound without claiming a tokenizer
 * or a native runtime window measurement. No compaction or provider request is performed here.
 */
export function handoffFits(backend: AgentBackend, config: AgentConfig, instruction: string,
  attachments: TurnAttachments, preview: string): boolean {
  const combined = `${preview}\n\n${instruction}`;
  const projection = backend.contextControl?.projectNextTurn(combined, attachments);
  const window = projection?.window ?? resolveContextWindow(config).tokens;
  if (projection && projection.basis !== 'unavailable') {
    return projection.tokens <= (projection.admissibleTokens ?? window);
  }
  const hostText = [combined, config.systemPrompt, attachments.projectContext, attachments.workspaceContext,
    attachments.context, attachments.expectedOutput, attachments.recoveryNotice?.text].filter(Boolean).join('\n\n');
  return Math.ceil(Buffer.byteLength(hostText, 'utf8') / 4) <= window;
}
