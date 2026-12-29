import type { AwayDecision, AwayWorkRow } from '../observability/AwaySummary';
import type { DisplayClass } from '../models/spend/SpendAggregate';
import { formatUsd } from '../models/spend/Money';
import { SUBSCRIPTION_REFERENCE_COST_LABEL } from '../models/spend/CostLabels';
import type { AwayReceipt } from './AwaySummaryHost';

export type AwayCardAction = 'pm-message' | 'repeat' | 'approval' | 'allow' | 'deny' | 'waiting-detail' | 'finished' | 'unfinished' | 'answered' | 'continue' | 'dismiss';
export interface AwayCardButton { action: AwayCardAction; index: number; label: string }
interface CardLine { text: string; detail?: string; buttons?: AwayCardButton[]; approval?: { id: string; index: number } }
export interface AwayCardView {
  id: string;
  from: string;
  to: string;
  stop?: AwayReceipt['stop'];
  waiting: CardLine[];
  nothingNeedsYou: boolean;
  finished: CardLine[];
  unfinished: CardLine[];
  answered: CardLine[];
  time: string;
  waitDetails: { from: string; to: string; reason: string }[];
  cost: string[];
}

const COST_LABELS: Record<DisplayClass, string> = {
  billed: 'Billed', 'exact-route': 'Estimate (account or your price)', 'selected-reference': 'Estimate (reference you chose)',
  reference: 'Estimate (reference, for comparison)', published: 'Estimate (gateway’s published price, for comparison)',
  'api-equivalent': SUBSCRIPTION_REFERENCE_COST_LABEL, 'subscription-unpriced': 'Subscription',
  'reported-partial': 'Partial usage (stopped early)', reconstructed: 'Estimated usage (not reported)', unavailable: 'Price source unknown',
};

const REASONS: Partial<Record<NonNullable<AwayWorkRow['reason']>, string>> = {
  'still-active': 'Still open', interrupted: 'Interrupted', stopped: 'Stopped', abandoned: 'Closed unfinished', 'timed-out': 'Timed out',
  'partial-result': 'Partial result', 'changes-refused': 'A requested change was refused', 'result-not-observed': 'Result not recorded',
  'needs-rework': 'Needs more work', rejected: 'Result rejected', 'needs-human': 'Waiting for your decision', deferred: 'Deferred',
  'required-work-not-confirmed': 'Required work not confirmed', 'required-check-not-passed': 'A required check did not pass',
  'review-unresolved': 'Review findings are still open', 'not-started': 'Did not start', 'policy-refused': 'Refused by team policy',
  'partial-job': 'Team work closed unfinished', failed: 'Failed', 'in-progress': 'Still open',
  'needs-you': 'Needs your attention', blocked: 'Blocked', 'no-conclusion': 'No conclusion recorded',
};

const WAIT_LABELS = { answer: 'Waited for your answer', access: 'Waited for access', reconnecting: 'Connection lost', dependency: 'Waited for dependent work' };

function duration(ms: number): string {
  if (ms > 0 && ms < 60_000) return 'less than 1 min';
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function awayCardView(receipt: AwayReceipt, options: {
  name: (id: string) => string;
  live: (decision: AwayDecision) => boolean;
  repeatable: (decision: AwayDecision) => boolean;
  activeDetail: (decision: AwayDecision) => boolean;
  workDetail: (row: AwayWorkRow) => boolean;
  canContinue: (row: AwayWorkRow) => boolean;
}): AwayCardView {
  const { summary } = receipt;
  const waiting: CardLine[] = summary.waiting.map((decision, index) => {
    const expired = decision.state === 'expired';
    const live = options.live(decision);
    const buttons: AwayCardButton[] = [];
    if (expired && options.repeatable(decision)) buttons.push({ action: 'repeat', index, label: 'Ask the PM to ask again' });
    else if (live) buttons.push({ action: 'approval', index, label: 'Open approval' });
    else if (options.activeDetail(decision)) buttons.push({ action: 'waiting-detail', index, label: 'Details' });
    return { text: decision.title, detail: expired ? 'Not answered in time' : live || options.activeDetail(decision)
      ? undefined : 'This decision is no longer available here', buttons, ...(live ? { approval: { id: decision.sourceId, index } } : {}) };
  });
  if (summary.pmMessage.state !== 'clear') {
    waiting.push({ text: summary.pmMessage.state === 'unseen' ? 'A message from the Project Manager' : 'Message status not recorded',
      buttons: [{ action: 'pm-message', index: 0, label: summary.pmMessage.state === 'unseen' ? 'Open PM message' : 'Open PM Chat' }] });
  }
  const work = (section: 'finished' | 'unfinished' | 'answered') => (summary[section] ?? []).map((row, index): CardLine => {
    const review = row.reviews.map(item => item.state === 'checked' ? `Checked by ${options.name(item.reviewerId)}`
      : `Reviewed by ${options.name(item.reviewerId)}, result not recorded`);
    const check = row.check === 'passed' ? 'Checks passed' : row.check === 'failed' ? 'Checks failed' : 'Not checked';
    const showCheck = section !== 'answered' && (row.check !== 'not-checked' || !row.reviews.some(item => item.state === 'checked'));
    const detail = [row.reason && REASONS[row.reason], ...review, ...(showCheck ? [check] : [])].filter(Boolean).join(' · ');
    const buttons: AwayCardButton[] = [];
    if (options.workDetail(row)) buttons.push({ action: section, index, label: section === 'unfinished' ? 'Details' : 'Open' });
    if (section === 'unfinished' && options.canContinue(row)) buttons.push({ action: 'continue', index, label: 'Continue' });
    return { text: row.title, detail, buttons };
  });
  const cost = summary.spend.byClass.map(item => `${COST_LABELS[item.displayClass]} ${item.nanoUsd === undefined
    ? 'not reported' : (item.displayClass === 'billed' ? '' : '~') + formatUsd(BigInt(item.nanoUsd))}`);
  if (summary.spend.partial && !cost.some(line => line.endsWith('not reported'))) cost.push('Some cost was not reported');
  if (!summary.spend.byClass.length) cost.splice(0, cost.length, 'Cost not reported');
  return { id: receipt.id, from: summary.period.from, to: summary.period.to, stop: receipt.stop,
    waiting, nothingNeedsYou: summary.nothingNeedsYou, finished: work('finished'), unfinished: work('unfinished'), answered: work('answered'),
    time: summary.time.unknownMs && !summary.time.workedMs && !summary.time.stoodStillMs
      ? 'Time not recorded' : `Worked ${duration(summary.time.workedMs)} · Stood still ${duration(summary.time.stoodStillMs)}`
        + (summary.time.unknownMs ? ` · ${duration(summary.time.unknownMs)} not known` : ''),
    waitDetails: summary.time.waits.map(wait => ({ from: wait.from, to: wait.to, reason: WAIT_LABELS[wait.reason] })), cost };
}

interface CardElement {
  hidden: boolean;
  textContent: string | null;
  replaceChildren(): void;
  appendChild(node: CardElement): unknown;
  setAttribute(name: string, value: string): void;
  addEventListener(event: string, handler: () => void): void;
}

/** Runs in the Chat document. Every record-derived label is inserted as text. */
export function renderAwayCard(target: CardElement, view: AwayCardView | undefined, send: (button: AwayCardButton) => void,
  instant: (at: string) => string, dom: { createElement(tag: string): CardElement },
  approval: (id: string, index: number) => CardElement | undefined): void {
  target.replaceChildren();
  target.hidden = !view;
  if (!view) return;
  const element = (tag: string, text: string) => {
    const node = dom.createElement(tag);
    node.textContent = text;
    return node;
  };
  const line = (parent: CardElement, data: CardLine) => {
    const row = element('li', data.text);
    if (data.detail) row.appendChild(element('span', ` · ${data.detail}`));
    for (const action of data.buttons ?? []) {
      const button = element('button', action.label);
      button.setAttribute('type', 'button');
      button.addEventListener('click', () => send(action));
      row.appendChild(button);
    }
    if (data.approval) {
      const original = approval(data.approval.id, data.approval.index);
      if (original) {
        const details = element('details', '');
        details.appendChild(element('summary', 'Review approval'));
        details.appendChild(original);
        row.appendChild(details);
      }
    }
    parent.appendChild(row);
  };
  const section = (heading: string, lines: CardLine[]) => {
    if (!lines.length) return;
    target.appendChild(element('h3', `${heading} (${lines.length})`));
    const list = element('ul', '');
    for (const row of lines.slice(0, 5)) line(list, row);
    target.appendChild(list);
    if (lines.length > 5) {
      const more = element('details', '');
      more.appendChild(element('summary', 'Show all'));
      const tail = element('ul', '');
      for (const row of lines.slice(5)) line(tail, row);
      more.appendChild(tail);
      target.appendChild(more);
    }
  };
  target.appendChild(element('h2', 'While you were away'));
  const close = element('button', 'Close summary');
  close.setAttribute('type', 'button');
  close.addEventListener('click', () => send({ action: 'dismiss', index: 0, label: 'Close summary' }));
  target.appendChild(close);
  if (view.stop) target.appendChild(element('p', `The Project Manager stopped at ${instant(view.stop.at)}. ${view.stop.reason}`));
  target.appendChild(element('p', `${instant(view.from)} to ${instant(view.to)}`));
  if (view.nothingNeedsYou) target.appendChild(element('p', 'Nothing needs you.'));
  section('Waiting for you', view.waiting);
  section('Finished', view.finished);
  section('Not finished', view.unfinished);
  section('Replies delivered', view.answered);
  target.appendChild(element('p', view.time));
  if (view.waitDetails.length) {
    const details = element('details', '');
    details.appendChild(element('summary', 'Details'));
    for (const wait of view.waitDetails) details.appendChild(element('p', `${instant(wait.from)} to ${instant(wait.to)} · ${wait.reason}`));
    target.appendChild(details);
  }
  target.appendChild(element('p', `${view.cost.join(' · ')} · Recorded in this time`));
}
