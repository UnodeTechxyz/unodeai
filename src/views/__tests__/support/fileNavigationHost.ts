/**
 * The production navigation boundary (`OrchestrationHostAdapter.openFileReference` and
 * `openRecordedWorkspaceFile`) over a fake host: real folders on disk, a recorded editor instead of VS Code, and
 * recorded notices. Only the runtime ports the boundary uses are provided; any other call fails the test.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import {
  OrchestrationHostAdapter,
  type CoordinatorRuntimePort,
  type OrchestrationEvidencePort,
} from '../../../host/orchestration/OrchestrationHostAdapter';
import type { FileNavigationLocation } from '../../../host/ExecutionHostFacts';
import type { FileLinkPosition } from '../../fileLinks';
import { FileNotOpenedAsText } from '../../../host/fileNotOpenedAsText';
import type { AgentConfig, TaskWorkspaceAccess } from '../../../types';

export interface OpenedFile {
  path: string;
  position?: FileLinkPosition;
}

export interface NavigationNotice {
  message: string;
  /** Present when the notice offered to copy this reference. */
  reference?: string;
  /** Present when the notice offered Reveal in File Explorer. */
  reveal?: () => Promise<void>;
}

export interface NavigationHost {
  adapter: OrchestrationHostAdapter;
  /** What the fake editor opened, in order. */
  opened: OpenedFile[];
  /** Every notice shown, in order. */
  notices: NavigationNotice[];
  configs: Map<string, AgentConfig>;
  /** The workspace folders as the host reports them now. */
  folders: string[];
  /** The folder the user chooses when asked; undefined cancels. */
  pick: ReturnType<typeof vi.fn<(folders: readonly string[], reference: string) => Promise<string | undefined>>>;
  /** Live filesystem qualification read by the actual adapter. */
  location: { value: FileNavigationLocation };
  /** True makes the editor fail to open the next file. */
  editorFails: { value: boolean };
  /** True makes the editor refuse the next file as text, as VS Code does for a binary file. */
  notText: { value: boolean };
  /** What the fake file manager revealed, in order. */
  revealed: string[];
  /** v0.9.108 (L1): the person's Export PDF calls that passed the boundary, in order. */
  exported: Array<{ agentId: string; path: string }>;
  /** v0.9.108 (L1): when set, the export answers that it did not start, with this reason. */
  exportRefusal: { value?: string };
}

export function navigationHost(folders: string[], agents: AgentConfig[], options: {
  fullFileAccess?(config: AgentConfig): boolean;
  taskScopeActive?(agentId: string): boolean;
  taskWorkspaceAccess?(agentId: string): TaskWorkspaceAccess | undefined;
  isTrusted?(): boolean;
} = {}): NavigationHost {
  const configs = new Map(agents.map((config) => [config.id, config]));
  const host: NavigationHost = {
    adapter: undefined as unknown as OrchestrationHostAdapter,
    opened: [],
    notices: [],
    configs,
    folders,
    pick: vi.fn<(folders: readonly string[], reference: string) => Promise<string | undefined>>(async () => undefined),
    location: { value: 'local' },
    editorFails: { value: false },
    notText: { value: false },
    revealed: [],
    exported: [],
    exportRefusal: {},
  };
  const runtime: Partial<CoordinatorRuntimePort> = {
    workspace: () => ({
      root: () => {
        if (!host.folders[0]) throw new Error('Open a workspace folder before using this UnodeAi action.');
        return host.folders[0];
      },
      roots: () => [...host.folders],
      isTrusted: () => options.isTrusted?.() ?? true,
      additionalReadRoots: () => [],
      fileNavigationLocation: () => host.location.value,
    }),
    configForAgent: (id) => configs.get(id),
    backendKindFor: (config) => config.backend ?? 'openai-compat',
    fullFileAccess: options.fullFileAccess,
    taskScopeActive: options.taskScopeActive,
    taskWorkspaceAccess: options.taskWorkspaceAccess,
    warnUser: (message) => { host.notices.push({ message }); },
    warnFileNavigation: (message, reference, reveal) => { host.notices.push({ message, reference, ...(reveal ? { reveal } : {}) }); },
    revealRecordedFile: async (filePath) => { host.revealed.push(filePath); },
    exportRecordedFilePdf: async (agentId, filePath) => {
      if (host.exportRefusal.value) return { refused: host.exportRefusal.value };
      host.exported.push({ agentId, path: filePath });
      return undefined;
    },
    pickFileLinkFolder: (choices, reference) => host.pick(choices, reference),
    pathGrantsFor: () => [],
    openRecordedFile: async (filePath, position) => {
      if (host.editorFails.value) throw new Error('the editor could not open it');
      if (host.notText.value) {
        throw new FileNotOpenedAsText(filePath, new Error(`cannot open file:///x%E5%90%88. Detail: File seems to be binary and cannot be opened as text`));
      }
      host.opened.push({ path: filePath, ...(position ? { position } : {}) });
    },
  };
  const unexpected = new Proxy(runtime, {
    get(target, property) {
      if (property in target) return target[property as keyof CoordinatorRuntimePort];
      if (typeof property === 'string' && property !== 'then') {
        return () => { throw new Error(`the navigation boundary called runtime.${property}`); };
      }
      return undefined;
    },
  }) as CoordinatorRuntimePort;
  host.adapter = new OrchestrationHostAdapter(unexpected, {} as OrchestrationEvidencePort);
  return host;
}

export function agentConfig(id: string, extra: Partial<AgentConfig> = {}): AgentConfig {
  return { id, name: id, role: 'developer', provider: { providerId: 'openai' }, model: 'test-model', ...extra } as AgentConfig;
}

/** A fresh folder (its real path) holding `files`, removed by `cleanup`. */
export function tempFolder(files: Record<string, string> = {}, prefix = 'unode-fopen-'): { root: string; cleanup(): void } {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  for (const [relative, text] of Object.entries(files)) {
    const target = path.join(root, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Let the boundary's async steps (a folder choice, the editor open) settle. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}
