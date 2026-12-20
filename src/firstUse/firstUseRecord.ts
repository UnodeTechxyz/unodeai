/*
 * v0.9.106 (first use, Owner 2026-11-17): the one workspace-scoped record of a person's first goal, written before any
 * agent exists. It is kept apart from the per-agent drafts, so restoring or pruning the roster never drops it. It holds
 * the goal's text and revision, the connection chosen for it, and the identity of the one start that turns it into a
 * task. Pure: no VS Code API; the host reads and writes it through a Memento.
 */

import { TEAM_PRESETS } from '../roles/RoleConfig';
import { parseTeamRoleConnections, type TeamConnectionPlan, type TeamRoleConnectionChoice } from '../roles/TeamConnectionPlan';

/** The workspace state key of the record. */
export const FIRST_USE_RECORD_KEY = 'unode.firstUse.v1';

/** The longest goal kept. A longer text is cut here rather than refused, so typing never loses what came before. */
export const FIRST_USE_TEXT_LIMIT = 20_000;

export type FirstUseStartKind = 'team' | 'solo';
export type FirstUseStartPhase = 'creating' | 'sending' | 'accepted';
export type FirstUseStep = 'task' | 'connect' | 'start';
export type FirstUseTaskKind = 'project' | 'bug' | 'spreadsheet' | 'own';
export const FIRST_USE_ROLES = [...TEAM_PRESETS.starter.roles, 'solo'] as const;
export type FirstUseConnectReturn = { kind: 'task'; resume?: true } | { kind: 'default' }
  | { kind: 'role'; roleIndex: number; roleKey: string; choice?: Pick<TeamConnectionPlan, 'connectionId' | 'model'> };

type FirstUseModelPreference = TeamRoleConnectionChoice & { wasCatalogModel?: true };

/** The one start of the goal: created before the roster is, carried through the send, and kept once accepted. */
export interface FirstUseStart {
  startId: string;
  kind: FirstUseStartKind;
  phase: FirstUseStartPhase;
  /** The connection the start created its agents on, fixed at the click. */
  connectionId: string;
  /** The model for this start's connection, when specified. */
  model?: string;
  plan?: TeamConnectionPlan;
  /** The revision of the goal text this start sends. Only this revision is retired when the task is accepted. */
  textRevision: number;
  /** When the start began (ISO). */
  startedAt: string;
  receiverAgentId?: string;
  /** Derived from the start id; the one request this start admits. */
  requestId?: string;
  /** This start reached admission with the ready strip available. */
  readyStripEligible?: true;
}

/** An unsent goal handed to an agent's message box once a roster exists, until a chat page reports the outcome. */
export interface FirstUseHandover {
  agentId: string;
  /** The goal revision handed over. */
  revision: number;
  /** True once a page found a newer draft for that agent and kept it: the goal then stays here as an unsent goal. */
  kept?: boolean;
}

export interface FirstUseRecord {
  text: string;
  /** The person's typed task while a suggestion is selected. */
  ownTask?: string;
  revision: number;
  /** The last connection that completed Connect. */
  connectionId?: string;
  /** The model chosen for a custom gateway connection. */
  model?: string;
  step?: FirstUseStep;
  taskKind?: FirstUseTaskKind;
  plan?: TeamConnectionPlan;
  connectReturn?: FirstUseConnectReturn;
  modelPreferences?: FirstUseModelPreference[];
  start?: FirstUseStart;
  handover?: FirstUseHandover;
}

export function emptyFirstUseRecord(): FirstUseRecord {
  return { text: '', revision: 0 };
}

const isString = (value: unknown): value is string => typeof value === 'string';
const count = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0);
const shortString = (value: unknown, max = 400): string | undefined => (isString(value) && value.length > 0 && value.length <= max ? value : undefined);

function choiceText(value: unknown): string | undefined {
  const text = shortString(value, 512);
  return text && !/[\r\n]/.test(text) ? text.trim() || undefined : undefined;
}

function parsePlan(raw: unknown): TeamConnectionPlan | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Partial<TeamConnectionPlan>;
  const connectionId = choiceText(value.connectionId);
  if (!connectionId) return undefined;
  const model = choiceText(value.model);
  const roleConnections = new Map<number, TeamRoleConnectionChoice>();
  if (Array.isArray(value.roleConnections)) {
    for (const row of value.roleConnections.slice(0, FIRST_USE_ROLES.length)) {
      const choice = parseFirstUseRole(row);
      if (choice && !roleConnections.has(choice.roleIndex)) roleConnections.set(choice.roleIndex, choice);
    }
  }
  return { connectionId, ...(model ? { model } : {}), roleConnections: [...roleConnections.values()].sort((a, b) => a.roleIndex - b.roleIndex) };
}

export function parseFirstUseRole(raw: unknown): TeamRoleConnectionChoice | undefined {
  try {
    return parseTeamRoleConnections([raw], FIRST_USE_ROLES).values().next().value;
  } catch {
    return undefined;
  }
}

function parseConnectReturn(raw: unknown): FirstUseConnectReturn | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if (value.kind === 'task') return { kind: 'task', ...(value.resume === true ? { resume: true } : {}) };
  if (value.kind === 'default') return { kind: 'default' };
  if (value.kind !== 'role' || typeof value.roleIndex !== 'number' || !Number.isInteger(value.roleIndex)) return undefined;
  const roleKey = FIRST_USE_ROLES[value.roleIndex];
  if (!roleKey || value.roleKey !== roleKey) return undefined;
  const choice = parsePlan(value.choice);
  return { kind: 'role', roleIndex: value.roleIndex, roleKey,
    ...(choice ? { choice: { connectionId: choice.connectionId, ...(choice.model ? { model: choice.model } : {}) } } : {}) };
}

export const FIRST_USE_MODEL_PREFERENCES_LIMIT = 24;

/** Read a stored record. Anything malformed becomes the empty record or loses only the malformed part. */
export function parseFirstUseRecord(raw: unknown): FirstUseRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyFirstUseRecord();
  const value = raw as Record<string, unknown>;
  const record: FirstUseRecord = {
    text: isString(value.text) ? value.text.slice(0, FIRST_USE_TEXT_LIMIT) : '',
    revision: count(value.revision),
  };
  if (isString(value.ownTask) && value.ownTask.trim()) record.ownTask = value.ownTask.slice(0, FIRST_USE_TEXT_LIMIT);
  const connectionId = choiceText(value.connectionId);
  if (connectionId) record.connectionId = connectionId;
  const model = choiceText(value.model);
  if (model) record.model = model;
  if (value.step === 'task' || value.step === 'connect' || value.step === 'start') record.step = value.step;
  if (value.taskKind === 'project' || value.taskKind === 'bug' || value.taskKind === 'spreadsheet' || value.taskKind === 'own') {
    record.taskKind = value.taskKind;
  } else if (record.text.trim()) {
    record.taskKind = 'own';
  }
  const plan = parsePlan(value.plan);
  if (plan) record.plan = plan;
  const connectReturn = parseConnectReturn(value.connectReturn);
  if (connectReturn) record.connectReturn = connectReturn;
  if (Array.isArray(value.modelPreferences)) {
    const preferences = value.modelPreferences.slice(-FIRST_USE_MODEL_PREFERENCES_LIMIT).flatMap((item: unknown): FirstUseModelPreference[] => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const { wasCatalogModel, ...choice } = item as Record<string, unknown>;
      const row = parseFirstUseRole(choice);
      return row?.model ? [{ ...row, ...(wasCatalogModel === true ? { wasCatalogModel } : {}) }] : [];
    });
    if (preferences.length) record.modelPreferences = preferences;
  }
  const start = parseStart(value.start);
  if (start) record.start = start;
  const handover = parseHandover(value.handover);
  if (handover) record.handover = handover;
  return record;
}

function parseStart(raw: unknown): FirstUseStart | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const startId = shortString(value.startId, 120);
  const connectionId = choiceText(value.connectionId);
  const startedAt = shortString(value.startedAt, 64);
  const kind = value.kind === 'team' || value.kind === 'solo' ? value.kind : undefined;
  const phase = value.phase === 'creating' || value.phase === 'sending' || value.phase === 'accepted' ? value.phase : undefined;
  if (!startId || !connectionId || !startedAt || !kind || !phase) return undefined;
  const start: FirstUseStart = { startId, kind, phase, connectionId, textRevision: count(value.textRevision), startedAt };
  const model = choiceText(value.model);
  if (model) start.model = model;
  const plan = parsePlan(value.plan);
  if (plan) start.plan = plan;
  const receiverAgentId = shortString(value.receiverAgentId, 200);
  if (receiverAgentId) start.receiverAgentId = receiverAgentId;
  const requestId = shortString(value.requestId, 200);
  if (requestId) start.requestId = requestId;
  if (value.readyStripEligible === true) start.readyStripEligible = true;
  return start;
}

function parseHandover(raw: unknown): FirstUseHandover | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const agentId = shortString(value.agentId, 200);
  if (!agentId) return undefined;
  return { agentId, revision: count(value.revision), ...(value.kept === true ? { kept: true } : {}) };
}

/** The request id of a start: derived from the start id, so a retry of the same start names the same request. */
export function firstUseRequestId(startId: string): string {
  return `first-use:${startId}`;
}

/** True while a start is between its first click and its acceptance. */
export function startInProgress(record: FirstUseRecord): boolean {
  return !!record.start && record.start.phase !== 'accepted';
}

/** The text after its accepted revision is retired: only that revision goes, so text typed later is kept. */
export function retireAcceptedText(record: FirstUseRecord, acceptedRevision: number): FirstUseRecord {
  if (record.revision !== acceptedRevision) return record;
  return { ...record, text: '', revision: record.revision + 1, step: undefined, taskKind: undefined, connectReturn: undefined, handover: undefined };
}

/** Who receives an unsent goal when a roster appears without a start: the PM, otherwise the first agent. */
export function handoverReceiver(agents: ReadonlyArray<{ id: string; role: string }>): string | undefined {
  return (agents.find((agent) => agent.role === 'pm') ?? agents[0])?.id;
}

/**
 * What a reload makes of a start that had not been accepted (§3.4). Nothing here sends: an unaccepted start with its
 * receiver becomes an unsent goal handed to that receiver's message box, where only the person's Send starts it.
 *
 * - accepted, or no start: unchanged.
 * - the receiver exists and the request was admitted: accepted, and its revision retired.
 * - the receiver exists and the request was not admitted: the start ends, and the goal is handed to the receiver.
 * - no receiver: the start ends; the goal stays a draft.
 */
export function recoverFirstUseStart(
  record: FirstUseRecord,
  facts: { agentExists: (agentId: string) => boolean; admitted: (start: FirstUseStart) => boolean },
): FirstUseRecord {
  const start = record.start;
  if (!start) return record;
  if (start.phase === 'accepted') return retireAcceptedText(record, start.textRevision);
  const receiver = start.receiverAgentId;
  if (receiver && facts.agentExists(receiver)) {
    if (facts.admitted(start)) {
      return { ...retireAcceptedText(record, start.textRevision), start: { ...start, phase: 'accepted' } };
    }
    const { start: _ended, ...rest } = record;
    if (rest.handover?.revision === record.revision) return rest;
    return record.text.trim() ? { ...rest, handover: { agentId: receiver, revision: record.revision } } : rest;
  }
  const { start: _ended, ...rest } = record;
  return rest;
}
