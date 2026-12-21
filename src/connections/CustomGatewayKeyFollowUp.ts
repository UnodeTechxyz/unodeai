/*---------------------------------------------------------------------------------------------
 *  UnodeAi - Follow-up after a custom gateway key is committed (v0.9.114)
 *
 *  Two windows can replace the same gateway's key at nearly the same time. Each then asks for that
 *  connection's price coefficient, and before this release the last answer written won, even when it
 *  was typed for the key that is no longer current. The answer is now written only while its own key
 *  is still the connection's current key, under the registry lease every key commit takes.
 *--------------------------------------------------------------------------------------------*/

import type { CommittedCustomGatewayKey, CustomGatewayProfileStore } from './CustomGatewayProfileStore';
import type { UserInitiatedProviderKeyCompletionInput } from '../secrets/UserInitiatedProviderKeyStore';

export const SUPERSEDED_COEFFICIENT_NOTICE = 'This gateway key was replaced or removed in another window. '
  + 'Your price coefficient answer was not applied to the current key.';

export interface CustomGatewayKeyFollowUpDeps {
  store: Pick<CustomGatewayProfileStore, 'withCurrentKeyGeneration'>;
  /** The coefficient question. Asked outside any lease: a person may take as long as they like. */
  ask(connectionId: string): Promise<{ ownerId: string; multiplier: number } | undefined>;
  /** The settings write runs under the lease and reports whether the coefficient returned to list price. */
  write(ownerId: string, multiplier: number): Promise<boolean>;
  /** Report an applied reset after the lease is released. */
  onPriceReset(): void;
  onCredentialChanged(secretName: string, connectionId: string): Promise<void>;
  /** Shown after the lease is released, never inside it. */
  notice(message: string): void;
  reportFailure(step: 'price coefficient' | 'credential refresh'): void;
}

/**
 * The input for the shared provider-key completion boundary (completeUserInitiatedProviderKey), which the host
 * calls with it directly. One input serves one committed key: it remembers whether that key's answer was superseded.
 */
export function customGatewayKeyFollowUpInput(
  identity: CommittedCustomGatewayKey,
  deps: CustomGatewayKeyFollowUpDeps,
): UserInitiatedProviderKeyCompletionInput {
  let superseded = false;
  return {
    ...identity,
    promptForPriceMultiplier: async (connectionId) => {
      try {
        const answer = await deps.ask(connectionId);
        if (!answer) return;
        let reset = false;
        const outcome = await deps.store.withCurrentKeyGeneration(identity, async () => {
          reset = await deps.write(answer.ownerId, answer.multiplier);
        });
        if (outcome === 'superseded') {
          superseded = true;
          deps.notice(SUPERSEDED_COEFFICIENT_NOTICE);
        } else if (reset) {
          deps.onPriceReset();
        }
      } catch {
        // A lock timeout or lost ownership: the key is saved, the coefficient may not be.
        deps.reportFailure('price coefficient');
      }
    },
    onCredentialChanged: async (secretName, connectionId) => {
      // The window that committed the newer key refreshes for it; this window's key is no longer current.
      if (superseded || !connectionId) return;
      try {
        await deps.onCredentialChanged(secretName, connectionId);
      } catch {
        deps.reportFailure('credential refresh');
      }
    },
  };
}
