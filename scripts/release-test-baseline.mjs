import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const RELEASE_TEST_BASELINE_FILE = 'release-test-baseline.json';
export const RELEASE_TEST_SUPPLEMENT_FILE = 'release-test-baseline-supplement.json';
export const RELEASE_TEST_SKIP_LISTS = ['allowedSkippedTests', 'environmentDependentSkips'];

export function loadReleaseTestBaseline(root) {
  const baseline = JSON.parse(readFileSync(join(root, 'scripts', RELEASE_TEST_BASELINE_FILE), 'utf8'));
  let supplement;
  try {
    supplement = JSON.parse(readFileSync(join(root, 'scripts', RELEASE_TEST_SUPPLEMENT_FILE), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return baseline;
    throw error;
  }
  if (!supplement || typeof supplement !== 'object' || Array.isArray(supplement)) {
    throw new Error(`${RELEASE_TEST_SUPPLEMENT_FILE} must be a JSON object.`);
  }
  for (const [list, platforms] of Object.entries(supplement)) {
    if (!RELEASE_TEST_SKIP_LISTS.includes(list) || !platforms || typeof platforms !== 'object' || Array.isArray(platforms)) {
      throw new Error(`${RELEASE_TEST_SUPPLEMENT_FILE} must contain only platform skip lists: ${list}.`);
    }
    for (const [platform, names] of Object.entries(platforms)) {
      const publicNames = baseline[list]?.[platform] ?? [];
      if (!Array.isArray(publicNames) || !Array.isArray(names) || names.some((name) => typeof name !== 'string' || !name)) {
        throw new Error(`${RELEASE_TEST_SUPPLEMENT_FILE} ${list}.${platform} must be an array of test names.`);
      }
      baseline[list] = { ...baseline[list], [platform]: [...publicNames, ...names] };
    }
  }
  return baseline;
}
