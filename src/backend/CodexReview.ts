/** Exact native fields, kept in memory only while the command is awaiting its answer. */
export interface CodexReviewRequest {
  command: string;
  cwd: string;
  reason: string;
  current(): boolean;
  signal: AbortSignal;
  chooseManually(): void;
}

export type CodexReviewReason = 'routine' | 'uncertain' | 'risk';

/** Content-free review evidence. Command and working directory are available in native activity. */
export interface CodexReviewReceipt {
  model: string;
  destination: string;
  cost: string;
  reason: CodexReviewReason;
  usageUnitId?: string;
}

export interface CodexReviewAllowance {
  receipt: CodexReviewReceipt;
  current(): boolean;
}

export interface CodexReviewActivity {
  callId: string;
  exitCode?: number;
}
