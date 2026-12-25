/** Display terminology for a subscription price estimated at API rates. */
export const SUBSCRIPTION_REFERENCE_COST_LABEL = 'Subscription (at API rates)';

export function isSubscriptionDisplayClass(basis: string | undefined): boolean {
  return basis === 'api-equivalent' || basis === 'subscription-unpriced';
}
