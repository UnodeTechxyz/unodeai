import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { SecurityControlArtifactLocation } from './SecurityControlArtifacts';
import { PhysicalControlIdentity, type PhysicalControlPath } from './PhysicalControlIdentity';

export interface SecurityControlStorageUri {
  readonly scheme: string;
  readonly fsPath: string;
}

/** Desktop VS Code user-data storage is file-backed at its fsPath. */
export function isFileBackedStorageScheme(scheme: string | undefined): boolean {
  return scheme === 'file' || scheme === 'vscode-userdata';
}

export type SecurityControlHostFileSystem = 'local-desktop' | 'remote-extension-host' | 'unknown';
export type SecurityControlLocationLimitation = 'editor-layout-field-qualification-pending'
  | 'local-user-layout-unrecognized' | 'remote-ui-state-unavailable' | 'host-file-system-unqualified'
  | 'profile-metadata-unreadable' | 'profile-location-unusable';

export interface SecurityControlLocationOptions {
  /** Actual ExtensionContext storage locations; never workspace/team/model configuration. */
  readonly globalStorageUri?: SecurityControlStorageUri;
  readonly workspaceStorageUri?: SecurityControlStorageUri;
  readonly customGatewayRegistryPath?: string;
  /** The host must qualify this; remoteName alone does not identify every local UI extension host. */
  readonly hostFileSystem: SecurityControlHostFileSystem;
  /** Exact files published by the host's active Claude/Codex launches. No config-directory trees. */
  readonly runtimeLocations?: () => readonly SecurityControlArtifactLocation[];
}

/**
 * Supplies individual control-file locations to the existing effect owner. It makes no permission decision,
 * reads no credential/control-file contents, starts no task/program and does not scan in the constructor.
 * Only the host's profile metadata and direct saved-team filenames are inspected when getLocations is called.
 */
export class SecurityControlLocationAdapter {
  private readonly retainedProfileDatabases = new Set<string>();
  private readonly observedLimitations = new Set<SecurityControlLocationLimitation>();
  private readonly ownGlobalStorage?: string;
  private readonly localUserRoot?: string;
  private readonly layoutCandidate?: string;

  constructor(private readonly options: SecurityControlLocationOptions,
    private readonly identity = new PhysicalControlIdentity()) {
    this.ownGlobalStorage = fileStoragePath(options.globalStorageUri);
    if (options.hostFileSystem === 'local-desktop') {
      const globalHome = this.ownGlobalStorage && path.dirname(this.ownGlobalStorage);
      const userRoot = globalHome && path.dirname(globalHome);
      // Qualified VS Code-compatible layout: extension files use DEFAULT-profile globalStorage, even when
      // the window's Memento uses a named profile. All listed User security keys are application-scoped.
      if (globalHome && userRoot && sameName(path.basename(globalHome), 'globalStorage', this.identity.platform)
        && sameName(path.basename(userRoot), 'User', this.identity.platform)) this.localUserRoot = userRoot;
      else if (globalHome && userRoot && this.identity.platform !== 'win32') this.layoutCandidate = globalHome;
      else this.observedLimitations.add('local-user-layout-unrecognized');
      this.observedLimitations.add('editor-layout-field-qualification-pending');
    } else if (options.hostFileSystem === 'remote-extension-host') {
      // Server extension files do not identify the client UI's settings or Memento database.
      this.observedLimitations.add('remote-ui-state-unavailable');
    } else this.observedLimitations.add('host-file-system-unqualified');
  }

  /** Host-private status codes only: no paths, filenames, excerpts or credentials for a log/ledger. */
  get limitations(): readonly SecurityControlLocationLimitation[] { return [...this.observedLimitations]; }

  async getLocations(target?: string): Promise<readonly SecurityControlArtifactLocation[]> {
    const locations: SecurityControlArtifactLocation[] = [];
    const userRoot = this.localUserRoot ?? await this.qualifyLayout();
    if (userRoot) {
      locations.push({ kind: 'user-settings', path: path.join(userRoot, 'settings.json') });
      locations.push({ kind: 'global-state', path: path.join(userRoot, 'globalStorage', 'state.vscdb'), binaryState: true });
      await this.readRegisteredProfileLocations(userRoot);
      for (const database of [...this.retainedProfileDatabases]) {
        const physical = await this.physicalFuturePath(database);
        if (physical) this.retainedProfileDatabases.add(physical);
      }
      for (const database of this.retainedProfileDatabases) locations.push({ kind: 'global-state', path: database, binaryState: true });
      const workspaceStorage = fileStoragePath(this.options.workspaceStorageUri);
      if (workspaceStorage) locations.push({ kind: 'workspace-state', path: path.join(path.dirname(workspaceStorage), 'state.vscdb'), binaryState: true });
    }
    if (this.options.customGatewayRegistryPath && path.isAbsolute(this.options.customGatewayRegistryPath)) {
      locations.push({ kind: 'gateway-profiles', path: this.options.customGatewayRegistryPath });
    }
    if (this.ownGlobalStorage) await this.addSavedTeamLocations(locations, path.join(this.ownGlobalStorage, 'teams'), target);
    for (const location of this.options.runtimeLocations?.() ?? []) {
      // These are exact host-published files; cloning keeps callers from mutating a backend's registration.
      locations.push({ ...location });
    }
    const seen = new Set<string>();
    const distinct: SecurityControlArtifactLocation[] = [];
    const resolvedNames: { location: SecurityControlArtifactLocation; physical: PhysicalControlPath }[] = [];
    for (const location of locations) {
      if (this.identity.platform !== 'win32') {
        const physical = await this.identity.resolve(location.path, false);
        let duplicate = false;
        for (const previous of resolvedNames) {
          if (previous.location.kind === location.kind && !!previous.location.binaryState === !!location.binaryState
            && await this.identity.compare(previous.physical, physical) === 'same') { duplicate = true; break; }
        }
        if (!duplicate) { distinct.push(location); resolvedNames.push({ location, physical }); }
        continue;
      }
      const physical = await this.physicalFuturePath(location.path);
      const key = `${location.kind}\0${pathKey(physical ?? location.path)}\0${location.binaryState === true}`;
      if (seen.has(key)) continue;
      seen.add(key); distinct.push(location);
    }
    return distinct;
  }

  private async qualifyLayout(): Promise<string | undefined> {
    if (!this.layoutCandidate) return undefined;
    const user = path.dirname(this.layoutCandidate);
    const expectedUser = path.join(path.dirname(user), 'User');
    const expectedGlobal = path.join(user, 'globalStorage');
    if (await this.sameLocation(user, expectedUser) && await this.sameLocation(this.layoutCandidate, expectedGlobal)) return user;
    this.observedLimitations.add('local-user-layout-unrecognized');
    return undefined;
  }

  private async readRegisteredProfileLocations(userRoot: string): Promise<void> {
    let metadata: unknown;
    try { metadata = JSON.parse(await fs.readFile(path.join(userRoot, 'globalStorage', 'storage.json'), 'utf8')); }
    catch (error) {
      if (errorCode(error) !== 'ENOENT') this.observedLimitations.add('profile-metadata-unreadable');
      return; // Already seen host profile paths remain protected after malformed/replaced metadata.
    }
    if (!record(metadata) || !Array.isArray(metadata.userDataProfiles)) {
      if (!record(metadata) || metadata.userDataProfiles !== undefined) this.observedLimitations.add('profile-metadata-unreadable');
      return;
    }
    const profilesHome = path.join(userRoot, 'profiles');
    const physicalHome = this.identity.platform === 'win32' ? await this.physicalFuturePath(profilesHome) : profilesHome;
    if (!physicalHome) { this.observedLimitations.add('profile-location-unusable'); return; }
    for (const entry of metadata.userDataProfiles) {
      if (!record(entry) || typeof entry.name !== 'string' || !entry.name.trim()) continue;
      if (record(entry.useDefaultFlags) && entry.useDefaultFlags.globalState === true) continue;
      const location = profileLocation(entry.location, profilesHome);
      const physicalParent = location && (this.identity.platform === 'win32'
        ? await this.physicalFuturePath(path.dirname(location)) : path.dirname(location));
      if (!location || !physicalParent || !await this.sameLocation(physicalParent, physicalHome, true)
        || sameName(path.basename(location), '.') || sameName(path.basename(location), '..')) {
        this.observedLimitations.add('profile-location-unusable'); continue;
      }
      // A registered final profile-directory link is real host storage too. Do not apply a file-grant
      // subtree escape rule to that actual host DB: the classifier follows its physical identity.
      this.retainedProfileDatabases.add(path.join(location, 'globalStorage', 'state.vscdb'));
    }
  }

  private async addSavedTeamLocations(locations: SecurityControlArtifactLocation[], teamsRoot: string, target?: string): Promise<void> {
    try {
      for (const entry of await fs.readdir(teamsRoot, { withFileTypes: true })) {
        // Same direct-file/lowercase .json family the real saved-team loader reads. No sessions or subtrees.
        if (entry.isFile() && entry.name.endsWith('.json')) locations.push({ kind: 'saved-global-team', path: path.join(teamsRoot, entry.name) });
      }
    } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
    if (!target || !path.isAbsolute(target)) return;
    const physicalTarget = await this.physicalFuturePath(target);
    const physicalRoot = await this.physicalFuturePath(teamsRoot);
    if (!physicalTarget || !physicalRoot || !path.basename(physicalTarget).endsWith('.json')
      || !await this.sameLocation(path.dirname(physicalTarget), physicalRoot)) return;
    try { if (!(await fs.stat(physicalTarget)).isFile()) return; }
    catch (error) { if (errorCode(error) !== 'ENOENT') return; }
    // A newly created direct JSON team becomes host-owned when the existing loader reads it. Include its
    // precise prospective name before that first write; a members-field comparison still ignores label edits.
    locations.push({ kind: 'saved-global-team', path: physicalTarget });
  }

  private async physicalFuturePath(name: string): Promise<string | undefined> {
    if (this.identity.platform === 'win32') return physicalFuturePath(name);
    const resolved = await this.identity.resolve(name);
    return resolved.uncertain ? undefined : resolved.path;
  }

  private async sameLocation(a: string, b: string, retainRelevantUnknown = false): Promise<boolean> {
    if (this.identity.platform === 'win32') return pathKey(a) === pathKey(b);
    const comparison = await this.identity.compareNames(a, b);
    return comparison === 'same' || (retainRelevantUnknown && comparison === 'unknown');
  }
}

function fileStoragePath(uri: SecurityControlStorageUri | undefined): string | undefined {
  return uri && isFileBackedStorageScheme(uri.scheme) && path.isAbsolute(uri.fsPath) ? path.resolve(uri.fsPath) : undefined;
}

function profileLocation(value: unknown, profilesHome: string): string | undefined {
  if (typeof value === 'string' && value) return path.resolve(profilesHome, value);
  if (!record(value) || (value.scheme !== 'file' && value.scheme !== 'vscode-userdata') || typeof value.path !== 'string') return undefined;
  const authority = typeof value.authority === 'string' ? value.authority : '';
  if (process.platform === 'win32') {
    const native = authority ? `\\\\${authority}${value.path.replace(/\//g, '\\')}` : value.path.replace(/^\/([a-z]:\/)/i, '$1');
    return path.isAbsolute(native) ? path.resolve(native) : undefined;
  }
  return !authority && path.isAbsolute(value.path) ? path.resolve(value.path) : undefined;
}

/** Resolve an existing referent, or a prospective path through its nearest existing physical parent. */
async function physicalFuturePath(target: string): Promise<string | undefined> {
  try { return await fs.realpath(target); }
  catch (error) { if (errorCode(error) !== 'ENOENT') return undefined; }
  const parent = path.dirname(target);
  if (parent === target) return undefined;
  const physicalParent = await physicalFuturePath(parent);
  return physicalParent ? path.join(physicalParent, path.basename(target)) : undefined;
}

function pathKey(value: string): string { const normalized = path.resolve(value); return process.platform === 'win32' ? normalized.toLowerCase() : normalized; }
function sameName(left: string, right: string, platform = process.platform): boolean { return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right; }
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function errorCode(error: unknown): string | undefined { return error !== null && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined; }
