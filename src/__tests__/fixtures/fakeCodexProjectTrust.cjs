'use strict';

/** Read the inline TOML map the host sends for projects, using its quoted keys and trust values. */
function fakeCodexProjectTrust(args) {
  const override = args.find((arg, index) => args[index - 1] === '-c' && arg.startsWith('projects={'));
  const entries = override?.matchAll(/("(?:[^"\\]|\\.)*") = \{ trust_level = "(trusted|untrusted)" \}/g) ?? [];
  return Object.fromEntries(Array.from(entries, ([, key, trust_level]) => [JSON.parse(key), { trust_level }]));
}

module.exports = { fakeCodexProjectTrust };
