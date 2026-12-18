/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the person's on/off switch for Codex native image generation (v0.9.111, the Owner's decision of
 *  2026-11-28: "just build a toggle button: native image on/off")
 *
 *  UnodeAi ships no verified Codex version for native image generation. With this switch On, a Codex member that
 *  chose native image generation may use it on the Codex version it runs, verified or not. Off (the default) keeps the
 *  shipped record's answer. The switch is kept in this machine's extension storage, never in a workspace or user
 *  setting, so a repository cannot turn it on. Everything else is unchanged: the member must choose native image
 *  generation, may generate only with write access in a trusted workspace and outside Plan, and every attempt counts.
 *
 *  VS Code-free: the store arrives as a port.
 *--------------------------------------------------------------------------------------------*/

import { nativeImageAvailability, type NativeImageAvailability, type NativeImageRuntime } from './NativeImageQualification';

export interface NativeImageSwitchStore {
  read(): unknown;
  write(on: boolean): Promise<void> | void;
}

/** The exposures a switched-on runtime may use: whichever the runtime offers. */
const SWITCHED_ON_EXPOSURES = ['direct', 'code-mode'] as const;

export class NativeImageSwitch {
  constructor(private readonly store: NativeImageSwitchStore) {}

  /** Only an explicit `true` is On; anything else in storage is Off. */
  on(): boolean {
    return this.store.read() === true;
  }

  async set(on: boolean): Promise<void> {
    await this.store.write(on === true);
  }

  /**
   * The availability a Codex member's backend reads at every presence decision: the shipped record's answer, or, with
   * the switch On, available for the runtime the member runs. Turning it Off also stops a running turn that holds the
   * tool: the backend reads this again while the turn runs (CodexBackend.nativeNarrowedSinceHeld).
   */
  availability(runtime: NativeImageRuntime): NativeImageAvailability {
    const shipped = nativeImageAvailability(runtime);
    if (shipped.available || !this.on()) return shipped;
    return { available: true, exposures: [...SWITCHED_ON_EXPOSURES] };
  }
}
