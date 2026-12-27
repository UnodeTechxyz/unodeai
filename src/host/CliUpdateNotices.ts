import { readFileSync } from 'node:fs';
import path from 'node:path';
import { compareCliVersions } from '../backend/cliRuntime';
import { CustomGatewayProfileLock, writeFileAtomically } from '../connections/CustomGatewayProfileStore';

const LOOKUP_INTERVAL = 24 * 60 * 60 * 1000;
const NOTICE_INTERVAL = 7 * LOOKUP_INTERVAL;

export const CLI_UPDATE_PERMISSION_QUESTION = 'Check once a day for new Claude Code and Codex versions?';
export const CHECK_FOR_CLI_UPDATES = 'Check for updates';
export const DECLINE_CLI_UPDATES = 'No thanks';
export const UPDATE_CLI = 'Update';
export const SKIP_CLI_VERSION = 'Skip this version';

interface ProgramNotice {
  checkedAt?: number;
  noticedAt?: number;
  skippedVersion?: string;
}

interface NoticeState {
  enabled?: boolean;
  choice?: 'yes' | 'no';
  hostBlocked?: boolean;
  askedAt?: number;
  programs: Record<string, ProgramNotice>;
}

/** What the Settings checkbox shows. "No thanks" and turning the checkbox off mean the same to the person. */
export function cliUpdateNoticesOn(state: NoticeState): boolean {
  return state.enabled !== false && state.choice !== 'no';
}

/** Turning the checkbox on is the person's yes to the daily check. It lifts no declined or revoked registry access. */
export function setCliUpdateNotices(state: NoticeState, enabled: boolean): void {
  state.enabled = enabled;
  if (enabled) state.choice = 'yes';
}

/** The disk record is shared by local windows. Reserve each lookup or notice before its external effect. */
export class CliUpdateNoticeStore {
  private readonly file: string;
  private readonly lock: CustomGatewayProfileLock;

  constructor(root: string) {
    this.file = path.join(root, 'cli-update-notices.json');
    this.lock = new CustomGatewayProfileLock(this.file + '.lock');
  }

  read(): NoticeState {
    try {
      const state: NoticeState = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!state?.programs || typeof state.programs !== 'object' || Array.isArray(state.programs)) {
        throw new Error('Invalid CLI update notice state.');
      }
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { programs: {} };
      throw error;
    }
  }

  async change(edit: (state: NoticeState) => boolean): Promise<boolean> {
    return this.lock.runExclusive(async lease => {
      const state = this.read();
      if (!edit(state)) return false;
      await lease.assertOwnership();
      await writeFileAtomically(this.file, JSON.stringify(state) + '\n');
      return true;
    });
  }
}

interface NoticeRequest {
  program: string;
  label: string;
  version: string;
  managed: boolean;
  current(): boolean;
  permission(): 'allowed' | 'ask' | 'blocked';
  ask(): Promise<string | undefined>;
  latest(allowed: () => boolean): Promise<string | undefined>;
  announce(message: string): Promise<string | undefined>;
  changed(): void;
  update(): Promise<void>;
}

const INSTALLED_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]+)?(?![\s\S])/;

/** The first source that names a real version. A start can report a placeholder such as "not-yet-checked". */
export function knownCliVersion(...sources: readonly (string | undefined)[]): string | undefined {
  return sources.find(version => version !== undefined && INSTALLED_VERSION.test(version));
}

export async function checkCliUpdateNotice(store: CliUpdateNoticeStore, request: NoticeRequest, now = Date.now): Promise<void> {
  // Unknown or incomparable installed versions never cause a question or a fetch.
  if (!INSTALLED_VERSION.test(request.version)) return;
  const choice = (state: NoticeState) => {
    if (!cliUpdateNoticesOn(state) || state.hostBlocked || !request.current()) return 'blocked';
    const permission = request.permission();
    if (permission !== 'ask') return permission;
    if (request.managed) return 'blocked';
    return state.choice === 'yes' ? 'allowed' : 'ask';
  };
  if (choice(store.read()) === 'ask') {
    if (!await store.change(state => {
      if (choice(state) !== 'ask' || (state.askedAt !== undefined && now() - state.askedAt < NOTICE_INTERVAL)) return false;
      state.askedAt = now();
      return true;
    })) return;
    if (choice(store.read()) !== 'ask') return;
    const picked = await request.ask();
    if (picked === CHECK_FOR_CLI_UPDATES || picked === DECLINE_CLI_UPDATES) {
      await store.change(state => {
        if (state.choice || state.hostBlocked) return false;
        state.choice = picked === CHECK_FOR_CLI_UPDATES ? 'yes' : 'no';
        return true;
      });
    }
  }
  if (choice(store.read()) !== 'allowed' || !await store.change(state => {
    if (choice(state) !== 'allowed') return false;
    const entry = state.programs[request.program] ??= {};
    if (entry.checkedAt !== undefined && now() - entry.checkedAt < LOOKUP_INTERVAL) return false;
    entry.checkedAt = now();
    return true;
  })) return;
  const allowed = () => choice(store.read()) === 'allowed';
  if (!allowed()) return;
  const latest = await request.latest(allowed);
  if (!latest || compareCliVersions(request.version, latest) !== -1 || !allowed()) return;
  if (!await store.change(state => {
    if (choice(state) !== 'allowed') return false;
    const entry = state.programs[request.program];
    if (entry.skippedVersion === latest || (entry.noticedAt !== undefined && now() - entry.noticedAt < NOTICE_INTERVAL)) return false;
    entry.noticedAt = now();
    return true;
  }) || !allowed()) return;
  const picked = await request.announce(`${request.label} ${latest} is available. You have ${request.version}.`);
  if (picked === SKIP_CLI_VERSION) {
    await store.change(state => {
      state.programs[request.program].skippedVersion = latest;
      return true;
    });
  } else if (picked === UPDATE_CLI) {
    if (!request.current()) request.changed();
    else if (cliUpdateNoticesOn(store.read())) await request.update();
  }
}
