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

/** Take the fitting prefix around a message that is already admitted. An oversized head still goes alone. */
export function fitHandoffSections<T>(head: string, heading: string, sections: Iterable<{
  item: T; text: string; before: boolean;
}>, fits: (text: string) => boolean): { text: string; items: T[] } {
  const items: T[] = [];
  let text = head;
  const before: string[] = [];
  const after: string[] = [];
  for (const section of sections) {
    const side = section.before ? before : after;
    side.push(section.text);
    const candidate = [heading, ...before, head, ...after].join('\n\n');
    if (!fits(candidate)) break;
    text = candidate;
    items.push(section.item);
  }
  return { text, items };
}
