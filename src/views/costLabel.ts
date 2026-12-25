/*---------------------------------------------------------------------------------------------
 *  UnodeAi - one wording for a session's spend (v0.9.108 S2)
 *
 *  A stopped turn says it was partial, a subscription says it is one, and usage that was never observed is
 *  named as unknown: no surface shows $0 or leaves the cost blank for it.
 *--------------------------------------------------------------------------------------------*/

import { SUBSCRIPTION_REFERENCE_COST_LABEL } from '../models/spend/CostLabels';

export interface SessionCostFacts {
  costUsd: number;
  turns: number;
  costBasis?: 'billed' | 'api-equivalent' | 'estimated' | 'mixed';
  /** A stopped turn contributed only the usage seen before it stopped. */
  partial?: boolean;
  /** Turns that made a provider request but whose usage was never reported. */
  unknownTurns?: number;
  /** The agent runs on a subscription CLI (Codex), which reports no per-turn amount of its own. */
  subscription?: boolean;
}

export const API_EQUIVALENT_COST_TITLE =
  'What subscription usage would cost at API rates.';
export const SUBSCRIPTION_NO_AMOUNT_TITLE =
  'Subscription usage. Price per turn unknown.';
export const UNKNOWN_COST_TITLE =
  'The cost is unknown.';
export const ESTIMATED_COST_TITLE =
  'Estimated cost. See Dashboard > Spend for the price used.';
export const MIXED_COST_TITLE =
  'Approximate total from different prices or missing prices. See Dashboard > Spend.';
export const PARTIAL_COST_TITLE =
  'Estimated cost for the usage reported before Stop.';
export const PARTIAL_UNKNOWN_COST_TITLE =
  'Usage before Stop was reported. Its cost is unknown.';
export const UNREPORTED_USAGE_TITLE =
  'At least one turn reported no usage. Its cost is unknown.';

/**
 * The label and tooltip for a session's cost. `digits` is the number of decimals of an amount; `plainSuffix` follows
 * a plain billed or estimated amount only.
 */
export function sessionCostLabel(facts: SessionCostFacts, digits = 4, plainSuffix = ''): { label: string; title?: string } {
  const amount = (prefix: string) => `${prefix}$${facts.costUsd.toFixed(digits)}`;
  const unknown = facts.unknownTurns ?? 0;
  const known = facts.turns > 0;
  const withUnknown = (result: { label: string; title?: string }) => !unknown ? result
    : { label: `${result.label}. ${unknown} ${unknown === 1 ? 'turn' : 'turns'} unreported`, title: [result.title, UNREPORTED_USAGE_TITLE].filter(Boolean).join(' ') };
  if (!known) return unknown ? { label: 'Usage and cost unknown', title: UNREPORTED_USAGE_TITLE } : { label: 'cost unknown', title: UNKNOWN_COST_TITLE };
  if (facts.costBasis === 'api-equivalent' || (facts.subscription && !facts.costBasis)) {
    // A stopped subscription turn says both: it was partial, and it is a subscription.
    const priced = facts.costBasis === 'api-equivalent';
    const subscription = priced ? `${SUBSCRIPTION_REFERENCE_COST_LABEL} ${amount('~')}` : 'Subscription (price per turn unknown)';
    const title = priced ? API_EQUIVALENT_COST_TITLE : SUBSCRIPTION_NO_AMOUNT_TITLE;
    if (facts.partial) return withUnknown({
      label: priced ? `Partial usage · ${subscription}` : 'Partial subscription (price per turn unknown)',
      title: priced ? 'Estimated API cost for subscription usage before Stop.' : 'Subscription usage before Stop. Price per turn unknown.',
    });
    return withUnknown({ label: subscription, title });
  }
  if (facts.partial) return withUnknown(facts.costBasis
    ? { label: `Partial usage ${amount('~')}`, title: PARTIAL_COST_TITLE }
    : { label: 'Usage recorded, cost unknown', title: PARTIAL_UNKNOWN_COST_TITLE });
  if (!facts.costBasis) return withUnknown({ label: 'cost unknown', title: UNKNOWN_COST_TITLE });
  if (facts.costBasis === 'billed') return withUnknown({ label: amount('') + plainSuffix });
  return withUnknown({ label: amount('~') + plainSuffix, title: facts.costBasis === 'mixed' ? MIXED_COST_TITLE : ESTIMATED_COST_TITLE });
}
