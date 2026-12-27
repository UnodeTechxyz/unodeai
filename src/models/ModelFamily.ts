interface ModelVersion {
  family: string;
  parts: number[];
}

/** Compare only documented, stable text families. Unknown or qualified names stay pinned. */
function modelVersion(id: string): ModelVersion | undefined {
  const claude = /^(?:anthropic\/)?claude-(opus|sonnet|haiku|fable)-(\d{1,3}(?:[.-]\d{1,3})*)$/.exec(id);
  if (claude) return { family: `claude-${claude[1]}`, parts: claude[2].split(/[.-]/).map(Number) };
  const versioned = /^(?:(openai|google|deepseek|deepseek-ai)\/)?(gpt|gemini|deepseek)-v?(\d{1,3}(?:\.\d{1,3})*)(?:-([a-z]+))?$/.exec(id);
  if (!versioned) return undefined;
  const [, vendor, product, version, tier = ''] = versioned;
  if (product === 'gpt' && ((!vendor || vendor === 'openai') && ['', 'sol', 'terra', 'luna', 'astra', 'mini', 'nano', 'codex'].includes(tier))
    || product === 'gemini' && ((!vendor || vendor === 'google') && ['flash', 'pro', 'argon', 'carbon', 'hydrogen', 'neon'].includes(tier))
    || product === 'deepseek' && ((!vendor || vendor === 'deepseek' || vendor === 'deepseek-ai') && ['flash', 'pro'].includes(tier))) {
    const parts = version.split('.').map(Number);
    if (parts.every(Number.isSafeInteger)) return { family: `${product}-${tier}`, parts };
  }
  return undefined;
}

function newer(a: ModelVersion, b: ModelVersion): boolean {
  for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i += 1) {
    const difference = (a.parts[i] ?? 0) - (b.parts[i] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}

export interface FamilyModel {
  readonly id: string;
  readonly writesText?: boolean;
}

/** Return the exact advertised row. This never replaces a model by a peer at the same version. */
export function newerFamilyModel<T extends FamilyModel>(current: string, offered: readonly T[]): T | undefined {
  let version = modelVersion(current);
  if (!version) return undefined;
  let latest: T | undefined;
  for (const model of offered) {
    if (model.writesText === false) continue;
    const candidate = modelVersion(model.id);
    if (!candidate || candidate.family !== version.family || !newer(candidate, version)) continue;
    latest = model;
    version = candidate;
  }
  return latest;
}

/** Find a family in an inventory, including versions older than the supplied family example. */
export function latestFamilyModel<T extends FamilyModel>(example: string, offered: readonly T[]): T | undefined {
  const family = modelVersion(example)?.family;
  if (!family) return undefined;
  const first = offered.find(model => model.writesText !== false && modelVersion(model.id)?.family === family);
  return first && (newerFamilyModel(first.id, offered) ?? first);
}
