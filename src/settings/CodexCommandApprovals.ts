import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { bindWorkspaceRootIdentity, workspaceRootIdentity, type WorkspaceRootBinding } from '../state/WorkspaceRootIdentity';
import { matchesCodexCommand, type CodexCommandProof, type CodexCommandRule } from '../backend/codexCommandRules';
import type { WorkspaceMemento } from './ProjectCommandApprovals';

const KEY = 'unode.codexCommandApprovals.v1';
export type CodexCommandLifetime = 'conversation' | 'project';

export interface CodexCommandApproval {
  id: string;
  agent: string;
  lifetime: CodexCommandLifetime;
  rule: CodexCommandRule;
}

interface SiteApproval {
  id: string;
  agent: string;
  origin: string;
  conversation: object;
  workspace: string;
}

interface ConversationApproval extends CodexCommandApproval {
  conversation: object;
  workspace: string;
}

function storedApproval(value: unknown): value is CodexCommandApproval {
  if (!value || typeof value !== 'object') return false;
  const { id, agent, lifetime, rule } = value as CodexCommandApproval;
  return typeof id === 'string' && typeof agent === 'string' && lifetime === 'project' && !!rule
    && (rule.effect === 'Read' || rule.effect === 'Write' || rule.effect === 'Delete')
    && typeof rule.cwd === 'string' && path.isAbsolute(rule.cwd)
    && typeof rule.root === 'string' && path.isAbsolute(rule.root)
    && typeof rule.invocation === 'string' && Array.isArray(rule.tokens)
    && rule.tokens.length >= 2 && rule.tokens.every((token) => typeof token === 'string' && token.length > 0);
}

export class CodexCommandApprovals {
  private conversation: ConversationApproval[] = [];
  private sites: SiteApproval[] = [];
  private revisionValue = 0;
  private queue = Promise.resolve<unknown>(undefined);
  private removed = new Set<string>();
  private denied = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(
    private readonly state: WorkspaceMemento,
    private readonly root: () => string | undefined,
    private binding?: WorkspaceRootBinding,
  ) {}

  get revision(): number { return this.revisionValue; }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(): readonly CodexCommandApproval[] {
    const workspace = this.workspace();
    if (!workspace) return [];
    return [...this.project(workspace), ...this.conversation.filter((entry) => entry.workspace === workspace)];
  }

  match(agent: string, conversation: object, proof: CodexCommandProof): CodexCommandApproval | undefined {
    return this.list().find((entry) => entry.agent === agent
      && (entry.lifetime === 'project' || (entry as ConversationApproval).conversation === conversation)
      && matchesCodexCommand(entry.rule, proof, entry.lifetime === 'project'));
  }

  isDenied(agent: string, key: string): boolean {
    return this.denied.has(JSON.stringify([this.workspace(), agent, key]));
  }

  deny(agent: string, key: string): void {
    const identity = JSON.stringify([this.workspace(), agent, key]);
    if (this.denied.has(identity)) return;
    this.denied.add(identity);
    this.changed();
  }

  clearDeny(agent: string, key: string): void {
    if (this.denied.delete(JSON.stringify([this.workspace(), agent, key]))) this.changed();
  }

  async remember(agent: string, conversation: object, lifetime: CodexCommandLifetime, rule: CodexCommandRule,
    revision: number, current: () => boolean): Promise<boolean> {
    const workspace = this.workspace();
    if (!workspace || this.revision !== revision || !current()) return false;
    const entry: CodexCommandApproval = { id: randomUUID(), agent, lifetime, rule };
    if (lifetime === 'conversation') {
      this.conversation.push({ ...entry, conversation, workspace });
      this.changed();
      return true;
    }
    return this.serialize(async () => {
      if (this.workspace() !== workspace || this.revision !== revision || !current()) return false;
      // While storage is pending, the new entry is invisible to all matches.
      this.removed.add(entry.id);
      const approvals = [...this.project(workspace), entry];
      try {
        await this.state.update(KEY, { version: 1, workspace, approvals });
        if (this.workspace() !== workspace || this.revision !== revision || !current()) {
          await this.state.update(KEY, { version: 1, workspace, approvals: this.project(workspace) });
          return false;
        }
        this.removed.delete(entry.id);
        this.changed();
        return true;
      } catch { return false; }
    });
  }

  listSites(): readonly SiteApproval[] {
    const workspace = this.workspace();
    return this.sites.filter((site) => site.workspace === workspace);
  }

  grantSite(agent: string, conversation: object, origin: string, revision: number): boolean {
    const workspace = this.workspace();
    if (!workspace || this.revision !== revision) return false;
    if (!this.site(agent, conversation, origin)) {
      this.sites.push({ id: randomUUID(), agent, origin, conversation, workspace });
      this.changed();
    }
    return true;
  }

  site(agent: string, conversation: object, origin: string): SiteApproval | undefined {
    return this.listSites().find((site) => site.agent === agent && site.conversation === conversation && site.origin === origin);
  }

  async remove(id: string): Promise<boolean> {
    if (this.listSites().some((site) => site.id === id)) {
      this.sites = this.sites.filter((site) => site.id !== id);
      this.changed();
      return true;
    }
    const workspace = this.workspace();
    const entry = this.list().find((candidate) => candidate.id === id);
    if (!workspace || !entry) return false;
    this.conversation = this.conversation.filter((candidate) => candidate.id !== id);
    this.removed.add(id);
    this.changed();
    if (entry.lifetime === 'conversation') return true;
    try {
      await this.serialize(async () => {
        if (this.workspace() !== workspace) throw new Error('Workspace changed');
        await this.state.update(KEY, { version: 1, workspace, approvals: this.project(workspace) });
        this.removed.delete(id);
      });
      return true;
    } catch { return false; }
  }

  clearConversation(conversation: object): void {
    const remaining = this.conversation.filter((entry) => entry.conversation !== conversation);
    const sites = this.sites.filter((entry) => entry.conversation !== conversation);
    if (remaining.length === this.conversation.length && sites.length === this.sites.length) return;
    this.conversation = remaining;
    this.sites = sites;
    this.changed();
  }

  private changed(): void {
    this.revisionValue++;
    for (const listener of this.listeners) listener();
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private workspace(): string | undefined {
    const root = this.root();
    if (!root) return undefined;
    if (this.binding?.root !== root) this.binding = bindWorkspaceRootIdentity(root);
    return workspaceRootIdentity(root, this.binding);
  }

  private project(workspace: string): CodexCommandApproval[] {
    const data = this.state.get<{ version?: unknown; workspace?: unknown; approvals?: unknown }>(KEY);
    return data?.version === 1 && data.workspace === workspace && Array.isArray(data.approvals)
      && data.approvals.every(storedApproval) ? data.approvals.filter((entry) => !this.removed.has(entry.id)) : [];
  }
}
