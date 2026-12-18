/** Host observations carried into the private runner receipt. They contain no provider payload. */
export const codexForegroundFailures = ['authority-changed', 'egress-denied', 'process-failed', 'handshake-failed'] as const;
type CodexForegroundFailureKind = typeof codexForegroundFailures[number];

export type CodexForegroundObservation =
  | CodexForegroundFailureKind
  | 'effect-denied'
  | 'mcp-denied';

export class CodexForegroundFailure extends Error {
  constructor(readonly observation: CodexForegroundFailureKind, message: string, cause?: unknown) {
    super(message, { cause });
  }
}
