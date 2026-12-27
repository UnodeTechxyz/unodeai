import type { FamilyModel } from './ModelFamily';

export interface ClaudeInventoryModel extends FamilyModel {
  readonly resolvedModel?: string;
  readonly name: string;
  readonly description?: string;
  readonly supportedEffortLevels?: readonly string[];
}

const aliases: Readonly<Record<string, string>> = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable' };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function modelId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) ? value : undefined;
}

function modelText(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

/** Project only the model fields at both the process and storage boundaries. */
export function projectClaudeModels(value: unknown): ClaudeInventoryModel[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((raw): ClaudeInventoryModel[] => {
    const row = record(raw);
    const id = modelId(row.value ?? row.id);
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const resolvedModel = modelId(row.resolvedModel);
    const description = modelText(row.description);
    const supportedEffortLevels = Array.isArray(row.supportedEffortLevels)
      ? row.supportedEffortLevels.map(level => typeof level === 'string' ? level : record(level).value)
        .filter((level): level is string => typeof level === 'string' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(level))
      : undefined;
    return [{ id, name: modelText(row.displayName ?? row.name) ?? id,
      ...(resolvedModel ? { resolvedModel } : {}), ...(description ? { description } : {}),
      ...(supportedEffortLevels?.length ? { supportedEffortLevels } : {}) }];
  });
}

export function claudeInitializeModels(value: unknown, requestId: string): ClaudeInventoryModel[] | undefined {
  const envelope = record(value);
  const response = record(envelope.response);
  if (envelope.type !== 'control_response' || response.request_id !== requestId) return undefined;
  return response.subtype === 'success' ? projectClaudeModels(record(response.response).models) : [];
}

export function claudePickerModels(models: readonly ClaudeInventoryModel[]): { id: string; name: string }[] {
  return models.map(({ id, name, resolvedModel }) => {
    const alias = Object.hasOwn(aliases, id) ? aliases[id] : undefined;
    if (!alias) return { id, name };
    const version = new RegExp(`^claude-${id}-(\\d+(?:[.-]\\d{1,3})*)$`).exec(resolvedModel ?? '')?.[1];
    return { id, name: `${alias} - always the latest${version ? ` (now ${version.replace(/-/g, '.')})` : ''}` };
  });
}

export interface ClaudeModelInventoryEntry {
  readonly program: string;
  readonly version: string;
  readonly models: readonly ClaudeInventoryModel[];
}

export const CLAUDE_MODEL_INVENTORY_KEY = 'unode.claude.modelInventory.v1';

export function restoreClaudeModelInventory(value: unknown): ClaudeModelInventoryEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw): ClaudeModelInventoryEntry[] => {
    const { program, version, models } = record(raw);
    if (typeof program !== 'string' || !program || typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version)) return [];
    const projected = projectClaudeModels(models);
    return projected.length ? [{ program, version, models: projected }] : [];
  }).slice(0, 8);
}

export function cachedClaudeModels(entries: readonly ClaudeModelInventoryEntry[], program: string, version: string | undefined,
  samePath: (a: string, b: string) => boolean): ClaudeModelInventoryEntry | undefined {
  return entries.find(entry => samePath(entry.program, program) && (!version || entry.version === version));
}

export function rememberClaudeModels(entries: readonly ClaudeModelInventoryEntry[], entry: ClaudeModelInventoryEntry,
  samePath: (a: string, b: string) => boolean): ClaudeModelInventoryEntry[] {
  if (!entry.models.length) return [...entries];
  return restoreClaudeModelInventory([entry, ...entries.filter(old => !samePath(old.program, entry.program) || old.version !== entry.version)]);
}
