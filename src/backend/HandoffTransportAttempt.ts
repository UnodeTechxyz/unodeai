import type { HandoffTransportInput, HandoffTransportReceipt } from './AgentBackend';

/** One local transport attempt. A write invocation is never a positive receipt. */
export class HandoffTransportAttempt {
  private handed = false;
  private accepted = false;
  private settled = false;

  constructor(private readonly input: HandoffTransportInput) {}

  /** At the actual write/fetch seam, after all asynchronous consent and preparation. */
  begin(): void {
    if (this.handed || this.settled) throw new Error('Conversation handoff cannot be replayed.');
    if (!this.input.mayHandOver()) {
      this.finish();
      throw new Error('Conversation handoff changed before transport delivery.');
    }
    this.handed = true;
  }

  get wasAccepted(): boolean { return this.accepted; }

  accept(): void {
    if (!this.handed || this.settled) return;
    this.accepted = true;
    this.report('accepted');
  }

  finish(): void {
    if (!this.settled) this.report(this.handed ? 'uncertain' : 'not-handed');
  }

  private report(disposition: HandoffTransportReceipt['disposition']): void {
    this.settled = true;
    this.input.receive({ ...this.input.claim, disposition });
  }
}
