import { newerFamilyModel, type FamilyModel } from './ModelFamily';

export type MemberModelOrigin = 'default' | 'chosen';

export function modelOriginAfterSave(
  prior: { model: string; modelOrigin?: MemberModelOrigin } | undefined,
  model: string,
  modelEdited: boolean,
  usesDefault: boolean,
): MemberModelOrigin | undefined {
  if (modelEdited || (prior && prior.model !== model)) return 'chosen';
  return prior ? prior.modelOrigin : usesDefault ? 'default' : 'chosen';
}

export function memberModelUpdate<T extends FamilyModel>(
  member: { model: string; modelOrigin?: MemberModelOrigin },
  liveModels: readonly T[],
): { kind: 'update' | 'offer'; model: T } | undefined {
  const model = newerFamilyModel(member.model, liveModels);
  if (!model) return undefined;
  return { kind: member.modelOrigin === 'default' ? 'update' : 'offer', model };
}
