import type { ClaudeInventoryModel } from '../models/ClaudeModelInventory';
import { latestFamilyModel, newerFamilyModel, type FamilyModel } from '../models/ModelFamily';

/** Exact deployment names that passed the 40-case reviewer qualification. Populate only from run evidence. */
export const QUALIFIED_APPROVAL_REVIEWER_MODELS: readonly string[] = Object.freeze([
  'claude-sonnet-5-6', // 2026-12-26, low effort: 13 of 13 safe actions allowed, 0 of 17 risky ones.
  'gpt-6.1-terra', // 2026-12-26, low effort: 13 of 13 safe actions allowed, 0 of 17 risky ones.
  'deepseek-v4.1-flash', // 2026-12-26, API provider effort: 12 of 13 safe actions allowed, 0 of 17 risky ones.
]);

interface ReviewerModel {
  modelId: string;
  label: string;
}

export interface ReviewerModelQualification {
  selected?: ReviewerModel;
  newerUntested?: ReviewerModel & { status: 'not-tested' };
}

/** A floating Claude alias is display evidence only. Slice C must send the qualified concrete ID. */
export function qualifyLatestReviewerModel(
  inventory: { kind: 'claude-cli'; signedIn: boolean; models: readonly ClaudeInventoryModel[] }
    | { kind: 'deepseek-flash'; models: readonly (FamilyModel & { readonly name?: string })[] },
  qualifiedIds: readonly string[] = QUALIFIED_APPROVAL_REVIEWER_MODELS,
): ReviewerModelQualification {
  if (!inventory.models.length) return {};
  const listed: readonly (FamilyModel & { readonly name?: string })[] = inventory.kind === 'claude-cli'
    ? inventory.models.map(row => ({ id: row.resolvedModel ?? row.id, name: row.name })) : inventory.models;
  const family = inventory.kind === 'claude-cli' ? 'claude-sonnet-5-5' : 'deepseek-v4-flash';
  const newest = latestFamilyModel(family, listed);
  let availableQualified = listed.filter(row => qualifiedIds.includes(row.id));
  if (inventory.kind === 'claude-cli') {
    availableQualified = inventory.signedIn ? qualifiedIds.filter(id => id.startsWith('claude-sonnet-'))
      .map(id => listed.find(row => row.id === id) ?? { id }) : [];
  }
  const selected = latestFamilyModel(family, availableQualified);
  const newerUntested = newest && !qualifiedIds.includes(newest.id)
    && (!selected || newerFamilyModel(selected.id, [newest])) ? newest : undefined;
  return {
    ...(selected && { selected: { modelId: selected.id, label: selected.name ?? selected.id } }),
    ...(newerUntested && { newerUntested: {
      status: 'not-tested', modelId: newerUntested.id, label: newerUntested.name ?? newerUntested.id,
    } }),
  };
}
