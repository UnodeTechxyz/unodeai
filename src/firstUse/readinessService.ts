import { firstUseReadiness, uncheckedFirstUseCli, type FirstUseCli, type FirstUseReadiness, type FirstUseReadinessInput,
  type FirstUseReadinessProbes, type FirstUseRepairAction } from './firstUseReadiness';

/** What a CLI program choice did: a program was chosen and confirmed, or nothing changed (cancelled or kept). */
export type CliChoiceOutcome = 'changed' | 'unchanged';

export interface ReadinessServiceHost {
  /** The probes as they are now; called once per check, never kept. */
  probes: () => FirstUseReadinessProbes;
  /** The native key prompt and the one user-initiated storage boundary. True when a key was stored. */
  storeKey: (secretName: string) => Promise<boolean>;
  storeFirstUseKey: (secretName: string) => Promise<boolean>;
  /**
   * v0.9.115 (A1a): the guided "Get a Unode key" steps, ending in the same storage boundary as storeKey. 'stored' only
   * when a key was stored.
   */
  unodeOnboarding: (secretName: string) => Promise<'stored' | 'cancelled'>;
  /** Check / choose CLI, with its own confirmations. */
  chooseCli: (cli: FirstUseCli) => Promise<CliChoiceOutcome>;
  /** A terminal of its own with the login command typed in and not run. */
  openLoginTerminal: (cli: FirstUseCli, command: string) => void;
  /** Settings → Providers. */
  openProviders: (connectionId?: string) => Promise<void>;
}

export interface ReadinessService {
  check: (input: FirstUseReadinessInput) => Promise<FirstUseReadiness>;
  setApiKey: (secretName: string) => Promise<'stored' | 'cancelled'>;
  getUnodeKey: (secretName: string) => Promise<'stored' | 'cancelled'>;
  chooseCli: (cli: FirstUseCli) => Promise<CliChoiceOutcome>;
  openLogin: (cli: FirstUseCli, command: string) => void;
  openProviders: () => Promise<void>;
  runFirstUseRepair: (action: FirstUseRepairAction) => Promise<'done' | 'outside' | 'cancelled'>;
}

export function createReadinessService(host: ReadinessServiceHost): ReadinessService {
  const checked = new Map<FirstUseCli, { identity: string | undefined; result?: FirstUseReadiness }>();
  const service: ReadinessService = {
    check: async (input) => {
      const probes = host.probes();
      const cli = probes.profile(input.connectionId)?.authKind;
      if (!input.cliCheck || (cli !== 'claude-cli' && cli !== 'codex-cli')) return firstUseReadiness(input, probes);
      const identity = probes.cliIdentity?.(cli);
      const previous = checked.get(cli);
      if (input.localOnly && identity && identity === previous?.identity && previous.result) return previous.result;
      if (input.localOnly && input.cliCheck !== 'start') return uncheckedFirstUseCli(cli);
      const attempt: { identity: string | undefined; result?: FirstUseReadiness } = { identity };
      checked.set(cli, attempt);
      const result = await firstUseReadiness({ ...input, localOnly: false }, probes);
      const current = host.probes().cliIdentity?.(cli);
      if (identity !== current && result.ready) return uncheckedFirstUseCli(cli);
      if (result.ready && identity) attempt.result = result;
      return result;
    },
    setApiKey: async (secretName) => (await host.storeKey(secretName) ? 'stored' : 'cancelled'),
    getUnodeKey: (secretName) => host.unodeOnboarding(secretName),
    chooseCli: (cli) => host.chooseCli(cli),
    openLogin: (cli, command) => { host.openLoginTerminal(cli, command); },
    openProviders: () => host.openProviders(),
    runFirstUseRepair: async (action) => {
      switch (action.kind) {
        case 'set-api-key':
        case 'unode-onboarding':
          return await host.storeFirstUseKey(action.secretName) ? 'done' : 'cancelled';
        case 'choose-cli':
          return await service.chooseCli(action.cli) === 'changed' ? 'done' : 'cancelled';
        case 'cli-login':
          service.openLogin(action.cli, action.command);
          return 'outside';
        default:
          await host.openProviders(action.kind === 'open-providers' ? action.connectionId : undefined);
          return 'outside';
      }
    },
  };
  return service;
}
