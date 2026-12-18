/** Merge only the supplied environment layers; never inherit or mutate implicitly.
 * Windows aliases retain the first name and take the last value. POSIX names are exact.
 * An explicit undefined remains an absent-value tombstone (Node omits it at spawn).
 * A terminal null remains a removal instruction for VS Code; empty strings are values.
 * Missing entries do not override anything.
 */
export function mergeEnvironment<T extends string | null | undefined>(
  platform: NodeJS.Platform,
  ...sources: readonly (Readonly<Record<string, T>> | undefined)[]
): Record<string, T> {
  const entries = new Map<string, [string, T]>();
  for (const source of sources) {
    for (const [key, value] of Object.entries(source ?? {})) {
      const name = platform === 'win32' ? key.toUpperCase() : key;
      entries.set(name, [entries.get(name)?.[0] ?? key, value]);
    }
  }
  return Object.fromEntries(entries.values());
}

/** Plain merged objects retain spelling, unlike the Windows process.env lookup. */
export function environmentValue(environment: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  const name = platform === 'win32' ? Object.keys(environment).find(candidate => candidate.toUpperCase() === key.toUpperCase()) : key;
  return name === undefined ? undefined : environment[name];
}
