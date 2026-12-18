/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the person's managed Codex actions on the Codex CLI card (v0.9.97)
 *  The card shows the state read from the shared store, with the actions that state offers. An action reaches the
 *  store only when it is one this window rendered, for the version it rendered it for, and only after the person
 *  confirmed it in a modal that names its effects. Every dialog line comes from the records and the policy.
 *--------------------------------------------------------------------------------------------*/

import { missingCandidateHosts, candidateUrls } from './managedCli/updater/currentCandidate';
import type { ManagedCodexHost } from './cliRuntimeHost';
import type { ControlSnapshot, InstanceRef } from './managedCli/contracts';
import { managedCodexCard, type CardTask } from './managedCli/qualify/cardState';
import { checkAgain, checkAgainWarning } from './managedCli/qualify/checkAgain';
import { instanceContent, keyVersion, type ManagedHost } from './managedCli/qualify/keyFacts';
import { launchableKey } from './managedCli/qualify/policyReconcile';
import { type QualificationOutcome } from './managedCli/qualify/qualification';
import { tryAgain } from './managedCli/qualify/tryAgain';
import type { CurrentTaskEvent, CurrentUpdateOutcome, MetadataConsentOutcome } from './managedCli/updater/updater';
import { CANCELLED_PROVIDER_ACTION, STALE_PROVIDER_ACTION, type ProviderActionOutcome } from '../settings/SettingsBridge';
import type { ManagedCodexAction, ManagedCodexCardView } from '../views/SettingsPanel';

const ok = (text: string): ProviderActionOutcome => ({ kind: 'ok', text });
const denied = (text: string): ProviderActionOutcome => ({ kind: 'denied', text });
const failed = (text: string): ProviderActionOutcome => ({ kind: 'error', text });
const unavailable = denied('The managed Codex store cannot be used.');

export interface ManagedCodexActionsPort {
  /** A modal question; resolves the chosen button, or undefined when dismissed. */
  ask(title: string, lines: readonly string[], buttons: readonly string[]): Promise<string | undefined>;
  /** Re-renders every view that shows the card. */
  refresh(): void;
  formatTime(iso: string): string;
  windowAllowed?(): boolean;
  logRefusal?(detail: string): void;
}

/** The host a download starts from, as the card names it. */

/**
 * What the card shows for a step of a download task: the local steps before the download as looking for a version,
 * the download with its percentage, the hash, layout and signature steps as checking. A task that ended shows its
 * outcome when the records do not: a manual task's failure, a cancelled task, another window's download. An
 * automatic task's failure is in the records, with its next try.
 */
export function cardTaskFor(event: CurrentTaskEvent, now: string): CardTask | undefined {
  const version = event.candidate.version;
  switch (event.type) {
    case 'phase':
      if (event.phase === 'V1') return { phase: 'downloading', version, host: new URL(candidateUrls(event.candidate.version)[0]).host, percent: 0 };
      if (event.phase === 'V2' || event.phase === 'V3' || event.phase === 'V4' || event.phase === 'promote') return { phase: 'verifying', version };
      return { phase: 'checking' };
    case 'progress': {
      const percent = event.size > 0 ? Math.floor((event.receivedBytes * 100) / event.size) : 0;
      return { phase: 'downloading', version, host: new URL(candidateUrls(event.candidate.version)[0]).host, percent: Math.max(0, Math.min(100, percent)) };
    }
    case 'ended': {
      const result = event.result;
      if (result.outcome === 'skipped') return { phase: 'elsewhere', since: now };
      if (result.outcome === 'aborted') return { phase: 'cancelled', version };
      if (result.outcome === 'failed' && event.kind === 'manual') return { phase: 'failed', version, failureClass: result.failure, detail: result.detail };
      return undefined;
    }
  }
}


const STATE_TITLE: Readonly<Record<string, string>> = Object.freeze({
  unsupported: 'Not available on this computer',
  suspended: 'Paused in every window',
  'control-unusable': 'Paused: its record cannot be used',
  'behind-floor': 'Paused until you confirm your settings',
  'store-unavailable': 'Paused: its store cannot be read',
  'external-selected': 'Set up, not used for new sessions',
});

export class ManagedCodexActions {
  /** `action|key` of each action the last card offered. */
  private rendered = new Set<string>();
  private task: CardTask | undefined;
  private currentVersion: string | undefined;
  private host: ManagedHost | undefined;
  /** Try again runs its check right after its download: the download's end shows the check. */
  private checkAfterDownload: string | undefined;
  private readonly abort = new AbortController();
  private askingHosts = false;

  constructor(private readonly managed: ManagedCodexHost, private readonly port: ManagedCodexActionsPort) {}

  /** What a running task of this window shows on the card. Nothing changes once the window is closing. */
  setTask(task: CardTask | undefined): void {
    if (this.abort.signal.aborted) return;
    this.task = task;
    this.port.refresh();
  }

  /**
   * A step of this window's download task, from the updater or from Try again. The card is drawn again only when
   * what it shows changes, so the bytes of a download redraw it once per percent.
   */
  taskEvent(event: CurrentTaskEvent): void {
    if (this.abort.signal.aborted) return;
    const next = event.type === 'ended' && event.result.outcome === 'verified' && this.checkAfterDownload === event.candidate.version
      ? { phase: 'qualifying' as const, version: event.candidate.version }
      : cardTaskFor(event, new Date().toISOString());
    if (JSON.stringify(next) === JSON.stringify(this.task)) return;
    this.setTask(next);
  }

  currentCandidate(version: string): void {
    this.currentVersion = version;
    if (this.task?.phase === 'discovery-failed') this.setTask(undefined);
    else this.port.refresh();
  }

  async allowMetadataHosts(): Promise<void> {
    const view = this.managed.control.read();
    if (view.kind !== 'readable' || view.authority !== 'ok' || !view.snapshot.record.enrollment) return;
    const hosts = missingCandidateHosts(view.snapshot.record.enrollment.consentedHosts);
    if (hosts.length && 'snapshot' in await this.askForMetadataHosts(view.snapshot, hosts)) this.managed.updater.refresh();
  }

  private async askForMetadataHosts(snapshot: ControlSnapshot, hosts: string[], current?: () => boolean): Promise<MetadataConsentOutcome> {
    if (this.askingHosts) return { reason: 'busy' };
    const allowed = () => !this.abort.signal.aborted && this.port.windowAllowed?.() !== false &&
      !this.managed.control.readSuspension().present && (!current || current());
    if (!allowed()) return { reason: 'stale' };
    if (!hosts.length || hosts.some(host => host !== 'registry.npmjs.org' && host !== 'api.github.com'))
      return { reason: 'consent-not-saved' };
    const ref = this.enrolledRef();
    if (!ref || ref.storeId !== snapshot.record.enrolledStoreId) return { reason: 'stale' };
    this.askingHosts = true;
    try {
      if (!current) {
        const marked = await this.managed.instances.publish(ref, { label: 'metadata host question', apply: record =>
          record.metadataPrompted ? { moot: true } : { ...instanceContent(record), metadataPrompted: true } });
        if (marked.outcome !== 'published') return { reason: 'consent-not-saved' };
      }
      const live = this.managed.control.read();
      if (!allowed() || live.kind !== 'readable' || live.authority !== 'ok' || live.snapshot.digest !== snapshot.digest ||
          live.snapshot.generation !== snapshot.generation) return { reason: 'stale' };
      const answer = await this.port.ask('Allow managed Codex release metadata?', [
        'UnodeAi checks the current stable release using ' + hosts.join(', ') + '. No project data or credentials are sent.',
        'Your existing managed enrollment covers verification and activation. This question is only for the new metadata hosts.',
      ], ['Allow metadata hosts']);
      if (this.managed.control.readSuspension().present) return { reason: 'suspended' };
      if (!allowed()) return { reason: 'stale' };
      if (answer !== 'Allow metadata hosts') return { reason: 'consent-declined' };
      const result = await this.managed.control.publish({ label: 'allow release metadata', kind: 'increase',
        expected: { generation: snapshot.generation, digest: snapshot.digest }, apply: record => {
          if (!record.enrollment || !allowed()) return { refused: 'managed enrollment changed' };
          const { enrolledStoreId, selection, enrollment, scheduler, activationConsents, active, lastKnownGood, disabled, retiredInstances, decidedAt } = record;
          return { enrolledStoreId, selection, enrollment: { ...enrollment, consentedHosts: [...new Set([...enrollment.consentedHosts, ...hosts])].sort() }, scheduler, activationConsents, active, lastKnownGood, disabled, retiredInstances, decidedAt };
        } });
      if (result.outcome === 'published') return { snapshot: result.snapshot };
      return { reason: result.outcome === 'stale' ? 'stale' : 'consent-not-saved' };
    } catch {
      return { reason: 'consent-not-saved' };
    } finally {
      this.askingHosts = false;
      this.port.refresh();
    }
  }

  dispose(): void {
    this.abort.abort();
  }

  card(host: ManagedHost, status = this.managed.store.status()): ManagedCodexCardView | undefined {
    this.host = host;
    const view = this.project(host, status);
    this.rendered = new Set(view?.actions.map(item => this.actionId(item.action, item.key)));
    return view;
  }

  private project(host: ManagedHost, status = this.managed.store.status()): ManagedCodexCardView | undefined {
    const { control, suspension, instance } = status;
    const card = managedCodexCard({
      host, suspension, control, instance: instance?.view,
      instanceProblem: instance && !instance.open.ok ? instance.open.detail : undefined,
      policy: this.managed.policy, task: this.task, formatTime: iso => this.port.formatTime(iso),
    });
    if (card.state === 'not-enrolled') return;
    const refusal = this.managed.storeRefusal();
    const actions: ManagedCodexCardView['actions'] = card.actions.flatMap(item => item.id === 'details' || item.id === 'reset'
      ? [] : [{ action: item.id, label: item.label, ...(item.key ? { key: item.key } : {}) }]);
    const lines = [...card.lines];
    const record = control.kind === 'readable' ? control.snapshot.record : undefined;
    const healthy = control.kind === 'readable' && control.authority === 'ok' && !!record?.enrollment && !!record.enrolledStoreId &&
      !suspension.present && card.state !== 'unsupported';
    const selectable = healthy && instance?.view?.kind === 'readable' && instance.admission === 'open' && !refusal;
    if (!selectable) {
      const recoveries = new Set(['use-managed-again', 'use-external-suspend', 'use-external', 'review-settings', 'repair-store']);
      for (let index = actions.length - 1; index >= 0; index--) {
        if (!recoveries.has(actions[index].action)) actions.splice(index, 1);
      }
    }
    if (selectable) {
      if (!actions.some(item => item.action === 'update-now')) actions.push({ action: 'update-now', label: 'Update now' });
      actions.push({ action: record.scheduler.autoMode ? 'auto-off' : 'auto-on', label: 'Update automatically' });
      const earlier = record.lastKnownGood;
      if (record.selection === 'managed' && earlier && record.active && record.active.key !== earlier.key) {
        actions.push({ action: 'roll-back', key: earlier.key, label: `Go back to ${keyVersion(earlier.key) ?? 'the earlier version'}…` });
      }
    }
    if (healthy && instance?.open.ok && (instance.admission === 'open' || instance.admission === 'closed')) {
      actions.push({ action: 'reset', label: 'Reset managed copy…' });
    }
    if (refusal && card.state !== 'unsupported') lines.unshift(refusal);
    if (this.currentVersion && healthy) lines.push('Current release: Codex ' + this.currentVersion + '.');
    if (healthy) {
      const missing = missingCandidateHosts(record.enrollment!.consentedHosts);
      if (missing.length) lines.push('Updates need consent for ' + missing.join(', ') + '.');
      if (instance?.admission && instance.admission !== 'open') lines.unshift('The managed Codex store is closed to new work.');
    }
    return { state: card.state, title: STATE_TITLE[card.state] ?? 'Managed copy', lines, actions,
      selection: selectable ? record.selection : undefined };
  }

  private actionId(action: ManagedCodexAction, key: string | undefined): string {
    return `${action}|${key ?? ''}`;
  }

  /** Accept only the exact action and version that was offered, and recheck after any question. */
  async act(action: ManagedCodexAction, key: string | undefined, current: () => boolean = () => true,
    progress: (text: string) => void = () => undefined): Promise<ProviderActionOutcome> {
    const id = this.actionId(action, key);
    if (!this.rendered.has(id)) return STALE_PROVIDER_ACTION;
    const stillOffered = () => !!this.host && current() && this.project(this.host)?.actions.some(item => this.actionId(item.action, item.key) === id) === true;
    try {
      await this.managed.ready;
      if (!stillOffered()) return STALE_PROVIDER_ACTION;
      return await this.run(action, key, stillOffered, progress);
    } finally {
      this.port.refresh();
    }
  }

  private async run(action: ManagedCodexAction, key: string | undefined, current: () => boolean, progress: (text: string) => void): Promise<ProviderActionOutcome> {
    const store = this.managed.store;
    switch (action) {
      case 'use-external': {
        const answer = await this.port.ask('Use your installed Codex for new sessions?', [
          'New sessions use the Codex program you chose in Providers.',
          'The managed copy keeps its downloaded versions. You can switch back without setting it up again.',
          'Running agents keep their version until restarted.',
        ], ['Use external CLI']);
        if (!current()) return STALE_PROVIDER_ACTION;
        if (answer !== 'Use external CLI') return CANCELLED_PROVIDER_ACTION;
        return this.report(await store.useExternal(), 'New sessions use your installed Codex.', "Couldn't switch to your installed Codex.");
      }
      case 'use-external-suspend': {
        const answer = await this.port.ask('Pause managed Codex in every window?', [
          'UnodeAi cannot read your managed Codex settings and records this pause separately.',
          'New sessions use your installed Codex. Managed starts and updates stay paused in every window.',
        ], ['Use external CLI']);
        if (!current()) return STALE_PROVIDER_ACTION;
        if (answer !== 'Use external CLI') return CANCELLED_PROVIDER_ACTION;
        return this.report(await store.suspend('the person chose the external CLI while managed Codex control could not be used'), 'Paused in every window.', "Couldn't pause managed Codex.");
      }
      case 'use-managed': {
        const result = await store.useManaged();
        if (result.ok) this.managed.updater.refresh();
        return this.report(result, 'Managed copy selected for new sessions.', "Couldn't switch to the managed copy.");
      }
      case 'use-managed-again': {
        const result = await store.clearSuspension();
        if (result.ok) this.managed.updater.refresh();
        return this.report(result, 'Managed Codex resumed.', "Couldn't resume managed Codex.");
      }
      case 'reset': {
        const answer = await this.port.ask('Reset managed copy?', [
          'UnodeAi retires the downloaded versions and managed settings on this computer.',
          'Running agents keep their version until they stop. Start them yourself to use Codex again.',
          'New agents use your installed Codex. Downloaded files are removed later.',
        ], ['Reset managed Codex']);
        if (!current()) return STALE_PROVIDER_ACTION;
        if (answer !== 'Reset managed Codex') return CANCELLED_PROVIDER_ACTION;
        return this.report(await store.reset(), 'Managed copy reset. New sessions use your installed Codex.', "Couldn't reset the managed copy now.");
      }
      case 'update-now': {
        const outcome = await this.managed.updater.updateNow(async (snapshot, hosts) => {
          const consent = await this.askForMetadataHosts(snapshot, hosts, current);
          if ('snapshot' in consent) progress('Allowed. Updating…');
          return consent;
        });
        return this.updateResult(outcome);
      }
      case 'auto-on':
      case 'auto-off': {
        const result = await store.setAutoMode(action === 'auto-on');
        if (result.ok) { this.managed.updater.start(); this.managed.updater.refresh(); }
        return this.report(result, action === 'auto-on' ? 'Automatic updates on.' : 'Automatic updates off.', "Couldn't save automatic updates.");
      }
      case 'roll-back': return this.rollBack(key, current);
      case 'check-again': return this.checkAgain(key, current);
      case 'try-again': return this.tryAgain(key, current);
      case 'review-settings': return this.reviewSettings(current);
      case 'repair-store': {
        const ref = this.enrolledRef();
        if (!ref) return unavailable;
        const repaired = this.managed.instances.repairManifest(ref);
        return repaired.ok ? ok('Managed Codex store repaired.') : failed("Couldn't repair the managed Codex store.");
      }
    }
  }

  private updateResult(outcome: CurrentUpdateOutcome): ProviderActionOutcome {
    if (outcome.ran) {
      const { result, version, activation } = outcome;
      switch (result.outcome) {
        case 'verified': return this.verifiedResult(version, activation, result.alreadyPromoted, result.key);
        case 'skipped': return denied('Another window is updating Codex.');
        case 'aborted': return { kind: 'cancelled', text: 'The update was cancelled.' };
        case 'failed': return failed(result.failure === 'store-full' ? 'The managed Codex store is full.' : `Couldn't download and verify Codex ${version}.`);
        case 'refused': return this.managed.control.readSuspension().present ? denied('Paused in every window.') : denied('The managed Codex store refused the update.');
      }
    }
    switch (outcome.reason) {
      case 'already-promoted': return this.verifiedResult(outcome.version, outcome.activation, true, outcome.key);
      case 'nothing-newer': return { kind: 'no-change', text: 'No newer Codex release was found.' };
      case 'busy': return denied('Another update is running in this window.');
      case 'suspended': return denied('Paused in every window.');
      case 'consent-declined': return { kind: 'cancelled', text: 'Release server access declined.' };
      case 'consent-not-saved': return failed("Couldn't save release server access.");
      case 'needs-host-consent': return denied('The release server needs your permission.');
      case 'not-enrolled': return denied('Managed Codex is no longer set up.');
      case 'untrusted': return denied('Trust this workspace to update managed Codex.');
      case 'shutting-down': return denied('The window is shutting down.');
      case 'disposed': return denied('The managed Codex updater has stopped.');
      case 'unsupported': return denied('Managed Codex is unavailable on this computer.');
      case 'behind-floor': return denied('Review your managed Codex settings to resume updates.');
      case 'control-unusable': return unavailable;
      case 'instance-unusable': return unavailable;
      case 'metadata-unavailable': return failed("Couldn't reach the release server.");
      case 'no-current-candidate': return denied('No current Codex release is available to download.');
      case 'collision': return denied('The current release conflicts with a copy in the store.');
      case 'disabled': return denied('The current Codex release is blocked.');
      case 'stale': return STALE_PROVIDER_ACTION;
      case 'auto-off': case 'later': case 'not-retried': return denied('No update is scheduled.');
    }
  }

  private verifiedResult(version: string, activation: 'activated' | 'ready' | 'check-failed' | undefined, already: boolean, key: string): ProviderActionOutcome {
    if (activation === 'activated') return ok(`Codex ${version} verified and ready for new sessions.`);
    if (activation === 'ready') return ok(`Codex ${version} verified and checked. Activation is pending.`);
    if (activation === 'check-failed') return failed(`Codex ${version} verified, but its start check did not pass.`);
    if (already && this.host) {
      const { suspension, control, instance } = this.managed.store.status();
      const launch = instance?.view && launchableKey({ suspension, control, instance: instance.view, policy: this.managed.policy, host: this.host });
      if (launch?.launchable && launch.version.key === key && instance?.admission === 'open' && !this.managed.storeRefusal()) {
        return { kind: 'no-change', text: `Already up to date (${version}).` };
      }
    }
    return already ? { kind: 'no-change', text: `Codex ${version} is already downloaded and verified.` }
      : ok(`Codex ${version} downloaded and verified.`);
  }

  private async checkAgain(key: string | undefined, current: () => boolean): Promise<ProviderActionOutcome> {
    const ref = this.enrolledRef();
    if (!ref || !key) return STALE_PROVIDER_ACTION;
    const view = this.managed.control.read();
    const entry = view.kind === 'readable' ? view.snapshot.record.disabled.find((item) => item.storeId === ref.storeId && item.key === key && item.reason === 'probe-stop-unconfirmed') : undefined;
    const answer = await this.port.ask('Check this Codex version again?', [checkAgainWarning(keyVersion(key) ?? 'this version', entry?.detail)], ['Check again']);
    if (!current()) return STALE_PROVIDER_ACTION;
    if (answer !== 'Check again') return CANCELLED_PROVIDER_ACTION;
    return this.reportOutcome(await this.whileChecking(keyVersion(key) ?? 'this version', true, () => checkAgain(this.managed.qualification, { ref, key, warningShown: true })));
  }

  private async tryAgain(key: string | undefined, current: () => boolean): Promise<ProviderActionOutcome> {
    const ref = this.enrolledRef();
    if (!ref || !key) return STALE_PROVIDER_ACTION;
    const answer = await this.port.ask(`Try Codex ${keyVersion(key) ?? 'this version'} again?`, [
      'UnodeAi marked this version bad on this computer. Trying again removes its local copy, downloads it again, checks every file and its publisher signatures, and starts it once in UnodeAi\'s folder to check it, with no model request.',
      'It is used again only if all of that passes. A different eligible release can still be checked automatically.',
    ], ['Try again']);
    if (!current()) return STALE_PROVIDER_ACTION;
    if (answer !== 'Try again') return CANCELLED_PROVIDER_ACTION;
    const version = keyVersion(key) ?? 'this version';
    this.checkAfterDownload = version;
    let outcome: Awaited<ReturnType<typeof tryAgain>>;
    try {
      outcome = await tryAgain(this.managed.qualification, {
        ref, key, userChoice: 'try-again', signal: this.abort.signal,
      });
    } finally {
      this.checkAfterDownload = undefined;
      if (this.task?.phase === 'qualifying' && this.task.version === version) this.setTask(undefined);
    }
    if (outcome.outcome === 'in-use' || outcome.outcome === 'retire-failed' || outcome.outcome === 'download-failed') {
      this.port.logRefusal?.(`Retry: ${outcome.outcome}. ${outcome.detail}`);
      return failed('The retry did not finish. See the UnodeAi output.');
    }
    return this.reportOutcome(outcome);
  }

  private async rollBack(key: string | undefined, current: () => boolean): Promise<ProviderActionOutcome> {
    const view = this.managed.control.read();
    if (view.kind !== 'readable' || !view.snapshot.record.active || !key || view.snapshot.record.lastKnownGood?.key !== key) return STALE_PROVIDER_ACTION;
    const from = keyVersion(view.snapshot.record.active.key) ?? 'the current version';
    const to = keyVersion(view.snapshot.record.lastKnownGood.key) ?? 'the earlier version';
    const answer = await this.port.ask(`Go back from Codex ${from} to ${to}?`, [
      `New sessions use Codex ${to}. Running agents keep their version; restart an agent to move it.`,
    ], ['Go back']);
    if (!current()) return STALE_PROVIDER_ACTION;
    if (answer !== 'Go back') return CANCELLED_PROVIDER_ACTION;
    return this.report(await this.managed.store.rollBack(), 'Earlier Codex version selected for new sessions.', "Couldn't switch to the earlier Codex version.");
  }

  private async reviewSettings(current: () => boolean): Promise<ProviderActionOutcome> {
    const view = this.managed.control.read();
    if (view.kind !== 'readable' || view.authority !== 'behind-floor') return STALE_PROVIDER_ACTION;
    const record = view.snapshot.record;
    const hosts = record.enrollment?.consentedHosts ?? [];
    const answer = await this.port.ask('Confirm your managed Codex settings', [
      'UnodeAi could not confirm your last change to managed Codex after an unexpected shutdown. These are the settings it could read; a change you made just before the shutdown may be missing.',
      `Set up: ${record.enrolledStoreId ? 'yes' : 'no'}. New sessions use: ${record.selection === 'managed' ? 'managed Codex' : 'the external CLI'}. Automatic updates: ${record.scheduler.autoMode ? 'on' : 'off'}. Download hosts: ${hosts.join(', ') || 'none'}.`,
    ], ['Confirm these settings', 'Use external CLI']);
    if (!current()) return STALE_PROVIDER_ACTION;
    if (answer === 'Confirm these settings') {
      return this.report(await this.managed.store.confirmAfterUncertainShutdown(
        { generation: view.snapshot.generation, digest: view.snapshot.digest },
        { selection: record.selection, autoMode: record.scheduler.autoMode, consentedHosts: hosts },
      ), 'Managed Codex settings confirmed.', "Couldn't confirm your managed Codex settings.");
    }
    if (answer === 'Use external CLI') return this.report(await this.managed.store.useExternal(), 'New sessions use your installed Codex.', "Couldn't switch to your installed Codex.");
    return CANCELLED_PROVIDER_ACTION;
  }


  /** The card says the version is being checked while `run` runs, when it runs a check at all. */
  private async whileChecking<T>(version: string, checks: boolean, run: () => Promise<T>): Promise<T> {
    if (!checks) return run();
    this.setTask({ phase: 'qualifying', version });
    try {
      return await run();
    } finally {
      if (this.task?.phase === 'qualifying' && this.task.version === version) this.setTask(undefined);
    }
  }

  private enrolledRef(): InstanceRef | undefined {
    const view = this.managed.control.read();
    const storeId = view.kind === 'readable' ? view.snapshot.record.enrolledStoreId : null;
    if (!storeId) return undefined;
    const open = this.managed.instances.open(storeId);
    return open.ok ? open.ref : undefined;
  }

  private report(result: { ok: boolean; reason?: string; detail?: string }, success: string, refusal: string): ProviderActionOutcome {
    if (result.ok) return ok(success);
    if (result.reason) this.port.logRefusal?.([refusal, result.reason, result.detail].filter(Boolean).join(" "));
    return denied(refusal);
  }

  private reportOutcome(outcome: QualificationOutcome): ProviderActionOutcome {
    switch (outcome.outcome) {
      case 'ready': return ok(outcome.activation.activated ? 'Codex checked and ready for new sessions.' : 'Codex checked. Activation is pending.');
      case 'stop-unconfirmed': return failed("Couldn't confirm the Codex check stopped.");
      case 'refused': return denied('The managed Codex store refused the check.');
      case 'failed': return failed('Codex did not pass its start check.');
      case 'not-recorded': return failed("Couldn't save the Codex check result.");
    }
  }

}
