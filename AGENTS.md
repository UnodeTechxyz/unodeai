# Working on UnodeAi

Keep changes focused. Write user-facing text in plain English. Explain why
each new dependency is needed and list its license in the pull request.
Use synthetic test data. Find unit tests in `__tests__` folders under `src/`.
Run the tests that cover your change and record the results. See the
[contribution guide](CONTRIBUTING.md) for how to submit a change.

Common code for documents, permissions, teams and routing must work across
platforms. Put OS-specific behavior in a named adapter for each capability.
Select adapters with `process.platform`. Keep COM, PowerShell,
Windows.Data.Pdf, the registry and Explorer inside Windows adapters.
If a capability is unavailable, explain it and keep unrelated operations usable.

Build paths with `node:path`. Use the shared path comparison helper.
Linux comparisons are case-sensitive. Spawn processes without a shell.
Keep Windows executable names and shims in Windows adapters. Use the shared
platform helper to stop a process tree.

Use VS Code storage, `os.homedir()`, `os.tmpdir()` and `path.delimiter`.
Use the platform's usual locations for executables, fonts and apps. Explain
what is missing and give the available alternative. Accept LF and CRLF.

Use platform-native fixture paths. Mark a Windows-only test with `runIf(win32)`
and record the exact test in the Linux and macOS release test baseline. Report
macOS support after a real macOS run.

Read permission settings through `src/settings/AuthoritySettings.ts`.
Add any new permission setting to `AUTHORITY_SETTING_KEYS`.
