import type { WorkspaceMemento } from '../settings/ProjectCommandApprovals';
import { bindWorkspaceRootIdentity, workspaceRootIdentity, type WorkspaceRootBinding } from './WorkspaceRootIdentity';

export const ROOT_STATE_PREFIX = 'unode.workspaceRoot.v1.';
export const WORKBENCH_SIDEBAR_VISIBILITY_KEY = 'unode.workbench.sidebarWasVisible';
export const GLOBAL_WORKSPACE_STATE_KEYS = new Set(['unode.workbenchInspectorOpen', WORKBENCH_SIDEBAR_VISIBILITY_KEY]);

export interface KeyedWorkspaceMemento extends WorkspaceMemento {
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  keys(): readonly string[];
}

export type LegacyWorkspaceStateHost = 'vscode' | 'cursor' | 'other';

/**
 * VS Code and Cursor already give each opened workspace its own extension-state bucket, so their
 * v0.9.81 unscoped values can be attributed to the currently open root. Devin may reuse one bucket
 * across roots; its old values are deliberately not imported.
 */
export function classifyLegacyWorkspaceStateHost(appName: string): LegacyWorkspaceStateHost {
  const normalized = appName.trim().toLowerCase();
  if (normalized === 'visual studio code' || normalized === 'visual studio code - insiders') return 'vscode';
  if (normalized === 'cursor') return 'cursor';
  return 'other';
}

/**
 * A physical namespace over VS Code's workspaceState. All project state is scoped by the same root
 * digest, including dynamic key families and keys introduced later. The small global-key allowlist
 * is intentionally not exposed through this wrapper.
 */
export class RootScopedWorkspaceState implements KeyedWorkspaceMemento {
  private readonly prefix: string | undefined;
  private readonly legacyPrefix: string | undefined;
  private readonly migrationKey: string | undefined;

  constructor(
    private readonly backing: KeyedWorkspaceMemento,
    root: string | undefined,
    private readonly isAvailable: () => boolean = () => true,
    binding?: WorkspaceRootBinding,
  ) {
    const bound = root ? (binding?.root === root ? binding : bindWorkspaceRootIdentity(root)) : undefined;
    this.prefix = root ? `${ROOT_STATE_PREFIX}${workspaceRootIdentity(root, bound)}.` : undefined;
    if (bound && bound.legacyId !== bound.id) {
      this.migrationKey = `${ROOT_STATE_PREFIX}${bound.id}:c4-imported`;
      if (bound.legacyId) this.legacyPrefix = `${ROOT_STATE_PREFIX}${bound.legacyId}.`;
    }
  }

  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  get<T>(key: string, defaultValue?: T): T | undefined {
    if (!this.prefix || !this.isAvailable()) return defaultValue;
    return defaultValue === undefined
      ? this.backing.get<T>(this.scopedKey(key))
      : this.backing.get<T>(this.scopedKey(key), defaultValue);
  }

  update(key: string, value: unknown): PromiseLike<void> {
    if (!this.prefix || !this.isAvailable()) {
      return Promise.reject(new Error(
        'Open a workspace folder and reload the window before changing project state; no project state was written.',
      ));
    }
    return this.backing.update(this.scopedKey(key), value);
  }

  keys(): readonly string[] {
    if (!this.prefix || !this.isAvailable()) return [];
    return this.backing.keys()
      .filter((key) => key.startsWith(this.prefix!))
      .map((key) => key.slice(this.prefix!.length));
  }

  /**
   * One-time compatibility import for hosts whose old bucket was already workspace-local. Values
   * are moved, not read through: a reused bucket can never fall back to another root's raw state.
   */
  async importLegacyWorkspaceLocalState(host: LegacyWorkspaceStateHost,
    exclude?: (key: string) => boolean): Promise<readonly string[]> {
    if (!this.prefix || !this.isAvailable() || host === 'other') return [];
    const imported: string[] = [];
    for (const key of this.backing.keys()) {
      if (key.startsWith(ROOT_STATE_PREFIX) || GLOBAL_WORKSPACE_STATE_KEYS.has(key) || exclude?.(key)) continue;
      const value = this.backing.get<unknown>(key);
      if (value !== undefined && this.backing.get<unknown>(this.scopedKey(key)) === undefined) {
        await this.backing.update(this.scopedKey(key), value);
        imported.push(key);
      }
      await this.backing.update(key, undefined);
    }
    return imported;
  }

  /** Copy only a proven legacy namespace, once. The original remains immutable, even after Reset. */
  async importProvenRootState(exclude?: (key: string) => boolean): Promise<void> {
    if (!this.prefix || !this.migrationKey || !this.isAvailable()
      || this.backing.get(this.migrationKey) === true) return;
    // Mark before copying: a partially completed import must never resurrect revoked/reset state.
    await this.backing.update(this.migrationKey, true);
    if (!this.legacyPrefix) return;
    for (const key of this.backing.keys()) {
      if (!key.startsWith(this.legacyPrefix)) continue;
      const logicalKey = key.slice(this.legacyPrefix.length);
      if (exclude?.(logicalKey)) continue;
      const target = this.scopedKey(logicalKey);
      const value = this.backing.get<unknown>(key);
      if (value !== undefined && this.backing.get(target) === undefined) await this.backing.update(target, structuredClone(value));
    }
  }

  /** Expose only the requested keys of earlier namespaces whose ownership is proven. */
  provenEarlierState(host: LegacyWorkspaceStateHost, includes: (key: string) => boolean):
    { id: string; state: KeyedWorkspaceMemento }[] {
    if (!this.prefix || !this.isAvailable()) return [];
    const backing = this.backing;
    const view = (prefix: string): KeyedWorkspaceMemento => {
      const permitted = (key: string) => this.isAvailable() && includes(key);
      function get<T>(key: string): T | undefined;
      function get<T>(key: string, fallback: T): T;
      function get<T>(key: string, fallback?: T): T | undefined {
        if (!permitted(key)) return fallback;
        return fallback === undefined ? backing.get<T>(prefix + key) : backing.get<T>(prefix + key, fallback);
      }
      return {
        keys: () => backing.keys().filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)).filter(permitted),
        get,
        update: (key, value) => permitted(key) && (value === undefined || Array.isArray(value))
          ? backing.update(prefix + key, value)
          : Promise.reject(new Error('Earlier workspace state is available only for history migration and Reset')),
      };
    };
    const earlier = [];
    if (this.legacyPrefix) earlier.push({ id: this.legacyPrefix, state: view(this.legacyPrefix) });
    if (host !== 'other') earlier.push({ id: 'unscoped', state: view('') });
    return earlier;
  }

  private scopedKey(key: string): string {
    return `${this.prefix}${key}`;
  }
}
