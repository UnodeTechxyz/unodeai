# Build and test from source

Use Node.js **22.23.4** with npm **10.9.9** for this check. Install Git and put
it on PATH. Run the commands in PowerShell on Windows from an uppercase drive
path, or in a terminal on macOS or Linux. In PowerShell, use `npm.cmd` if
script execution policy blocks `npm`.

```sh
git clone https://github.com/UnodeTechxyz/unodeai.git
cd unodeai
git rev-parse HEAD
git --version
node --version
npm --version
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm run lint
npm run check:docs
npm run check:internal-doc-refs
npm run check:public-drop-scripts
npm test -- --maxWorkers=2
git status --short
```

Stop at the first failing command. Record the commit, tool versions, and test
totals.
Installation needs access to the npm registry. The checks require no provider
account or running VS Code. Some tests use local child processes or loopback
sockets. For a manual extension launch, use VS Code 1.93 or newer.

## Test skips

The default test runner reports the skip count and fails if it sees a skip
outside its baseline. Print the exact approved names for your platform from
[the test baseline](scripts/release-test-baseline.json).

```sh
node -e "const b = require('./scripts/release-test-baseline.json'); for (const group of ['allowedSkippedTests', 'environmentDependentSkips']) { console.log(group); for (const name of b[group][process.platform] || []) console.log('  ' + name); }"
```

- `allowedSkippedTests` lists tests for another OS. Windows skips four
  POSIX-only permission and link cases. macOS and Linux skip Windows-native
  fixtures such as drive and path aliases, batch launchers, Office adapters
  and Windows activation flows.
- `environmentDependentSkips` lists tests that run when their prerequisites
  are available. These cover Chromium, filesystem links, and on Windows,
  short names, process identity, a qualified remote filesystem and Office
  installations. A fresh clone can report fewer skips on an equipped host.
