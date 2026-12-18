import { UNODE_BUILD_ORIGIN } from '../routes/BuiltinUnodeEndpoint';
/*
 * v0.9.115 (A1a): "Get a Unode key". A guided list of the four steps a new
 * Unode user takes: create an account (or sign in), create a key, top up the account, paste the key. The browser owns
 * every account, password, code and payment field; a browser step opens only on the person's own choice, at a fixed
 * address owned here, never one supplied by a webview. The key is pasted into the existing UNODE_API_KEY SecretStorage
 * path through the existing masked prompt; the clipboard is never read. Cancelling keeps any existing key.
 *
 * VS Code is reached only through the injected dependencies, so the flow runs in unit tests as in the host.
 */

/** Fixed pages on the selected build origin. */
export const UNODE_ONBOARDING_URLS = Object.freeze({
  register: UNODE_BUILD_ORIGIN + "/register",
  login: UNODE_BUILD_ORIGIN + "/login",
  createKey: UNODE_BUILD_ORIGIN + "/console/token",
  topUp: UNODE_BUILD_ORIGIN + "/console/topup",
});

export type UnodeOnboardingStep = 'register' | 'login' | 'createKey' | 'topUp' | 'paste';

export interface UnodeOnboardingItem {
  step: UnodeOnboardingStep;
  label: string;
  detail: string;
}

export const UNODE_ONBOARDING_ITEMS: readonly UnodeOnboardingItem[] = Object.freeze([
  {
    step: 'register',
    label: '1. Create a Unode account',
    detail: 'Opens the sign-up page in your browser. Enter your email and password, request the verification code, and enter it there.',
  },
  {
    step: 'login',
    label: '   Already have an account? Sign in',
    detail: 'Opens the sign-in page in your browser.',
  },
  {
    step: 'createKey',
    label: '2. Create a key',
    detail: 'Opens key management. Signing up creates no key.\nCreate a key there or use one you already have.',
  },
  {
    step: 'topUp',
    label: '3. Top up your account',
    detail: 'Opens the top-up page. API use needs account funds.\nSkip if you already have funds. Trial credits work only in the web Playground.',
  },
  {
    step: 'paste',
    label: '4. Paste your key',
    detail: 'Saves the key in VS Code secure storage. UnodeAi does not read your clipboard.',
  },
]);

export interface UnodeOnboardingDeps {
  /** Show the steps; the chosen step, or undefined when the person closes the list. */
  pick: (items: readonly UnodeOnboardingItem[]) => Promise<UnodeOnboardingStep | undefined>;
  /** Open one fixed page in the system browser. */
  openExternal: (url: string) => Promise<unknown>;
  /** The existing masked key prompt and storage boundary for this secret. True when a key was stored. */
  storeKey: (secretName: string) => Promise<boolean>;
  stopOnCancelledPaste?: boolean;
}

/**
 * Show the steps until the person pastes a key or closes the list. A browser step or a cancelled paste re-shows the
 * list, so the person can continue with the next step. 'stored' only when a key was actually stored.
 */
export async function runUnodeOnboarding(deps: UnodeOnboardingDeps, secretName: string): Promise<'stored' | 'cancelled'> {
  for (;;) {
    const step = await deps.pick(UNODE_ONBOARDING_ITEMS);
    if (!step) return 'cancelled';
    if (step === 'paste') {
      if (await deps.storeKey(secretName)) return 'stored';
      if (deps.stopOnCancelledPaste) return 'cancelled';
      continue; // a cancelled paste keeps the existing key and returns to the steps
    }
    await deps.openExternal(UNODE_ONBOARDING_URLS[step]);
  }
}

/** The honest result of the connection check after a key was stored. */
export const UNODE_KEY_STORED_NOTE =
  'Unode responded with a model catalog, so the key was accepted. API use also needs account funds; this check does not verify them.';
