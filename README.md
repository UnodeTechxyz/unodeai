<p align="center">
  <img src="https://raw.githubusercontent.com/UnodeTechxyz/unodeai/main/images/unode.png" alt="UnodeAi" width="128" height="128">
</p>

# UnodeAi — Accountable AI Teams for Office Work and Coding

**Vibe coding gets you a prototype. UnodeAi builds in the software engineering to ship a product.**

**Any AI can draft a document in seconds. UnodeAi checks the work so you can put it in front of a client.**

Fewer approval pop-ups: a second AI checks actions first and can approve them for you. The Workbench opens after install and when you click the UnodeAi icon. When background work finishes, your team can continue the same request by itself. [How it works and how to turn it off](https://github.com/UnodeTechxyz/unodeai/blob/main/README.md#safe-and-smooth-without-stopping-you-every-minute)

[![Install for VS Code](https://img.shields.io/badge/Install_for_VS_Code-007ACC?style=for-the-badge)](https://marketplace.visualstudio.com/items?itemName=unode.unodeai)

Using Cursor or Devin Desktop? Install from [Open VSX](https://open-vsx.org/extension/unode/unodeai).

## From prototype to product

Vibe coding is fast, but a demo isn't a product. UnodeAi gives your AI agents the habits of a real engineering team.

- **One agent writes, another reviews.** Codex fixes the bug and reruns the tests. Claude Code reviews the diff.
- **Tests are run and recorded.** Set your test command once, and every test run is recorded as passed or failed.
- **Findings don't get lost.** Every review finding is numbered and tracked until an independent recheck closes it.
- **Your team, your rules.** Write your own Team Rules, or start from a ready-made rule pack: **Vibe Coding Engineering**, **Software crew**, **Careful delivery** or **Lean & fast**.

[Use Claude Code and Codex together](https://github.com/UnodeTechxyz/unodeai/blob/main/docs/wiki/README.md#use-claude-code-and-codex-together-in-vs-code)

![Illustration of Codex fixing a bug, Claude reviewing the diff, and the user inspecting the recorded results.](https://raw.githubusercontent.com/UnodeTechxyz/unodeai/main/images/code-fix-review.png)

## Documents ready for your clients

- **Excel analysis you can trust.** UnodeAi does the arithmetic itself, so totals in your tables come from your data, not from numbers the model typed.
- **PowerPoint slides with real charts.** Editable bar charts and tables built from your workbook.
- **Word and PDF reports.** Tables from your data, and edits to an existing contract as tracked changes.
- **Checked before you share.** A reviewer agent checks the work. On Windows with Office or LibreOffice, it can also look at the rendered pages.

No Microsoft Office needed to create the files. [Turn Excel data into slides](https://github.com/UnodeTechxyz/unodeai/blob/main/docs/wiki/README.md#turn-excel-data-into-a-powerpoint-chart)

![Illustration of a regional sales table in Excel and the same totals in a PowerPoint bar chart.](https://raw.githubusercontent.com/UnodeTechxyz/unodeai/main/images/excel-to-powerpoint.png)

## The best model for every job

- **Mix providers and models.** Claude, Codex, OpenRouter models and any OpenAI-compatible endpoint can work in the same team. Give each role the model that does it best, at the price that fits.
- **The Unode gateway.** One key for many models, with prices shown up front. [Models and pricing](https://www.unodetech.xyz/pricing?lang=en)
- **Bring what you have.** Use your Claude Code or Codex login, or your own API keys.

## Long tasks that finish, on budget

- **Coordinated across providers.** A project manager splits the job, hands each piece to the right agent, collects the results and keeps going until the work is done.
- **Spend targets.** Set a target per request, per project or per agent. UnodeAi warns you at 80% and lets you stop the request.
- **Smart compaction.** Each agent compacts its own history before it runs out of room, so long sessions keep working without wasting tokens.

## Safe and smooth, without stopping you every minute

Most AI agents make you choose: approve every command, or give full access and hope. UnodeAi uses AI to find the balance.

- **Routine work keeps going.** Everyday commands and network access can run without asking, so long tasks keep moving while you do something else.
- **Fewer interruptions.** When an agent would stop to ask for approval, a second AI looks at the action and your task messages first, and can approve it for you. If it sees a risk, it sends the action back or asks you, with its reason in front of you. It uses your Claude Code or Codex login, or an API key you allow.
- **You stay in control.** The second AI is on by default. Turn it off any time in **Security**, or choose to approve everything yourself.
- **Work goes on while you are away.** When a background command finishes, your team can continue the same request, with the same permissions and limits. **Stop** ends it. Keep the editor open and the computer awake.

After a fresh install, the Workbench and sidebar will open. The Workbench also opens when you click the UnodeAi icon. Set `unode.workbench.autoOpen` to `false` to turn this off.

Your API keys stay in VS Code's secure storage. UnodeAi sends no telemetry. [Security model](https://github.com/UnodeTechxyz/unodeai/blob/main/SECURITY.md) · [Privacy policy](https://github.com/UnodeTechxyz/unodeai/blob/main/PRIVACY.md)

## Quick start

1. Install UnodeAi, open a project folder, and run **UnodeAi: Get Started** from the Command Palette.
2. Pick a task, or type your own.
3. Connect your AI: your Claude Code or Codex login, or an API key.
4. Choose **Start with one agent** or **Start with a team**.

When you want more, pick from 27 team presets, including the **Starter Team** and teams for finance, marketing, sales, contracts, procurement and operations.

![The three first-task pages: choose a task, connect an AI, then review the team before it starts.](https://raw.githubusercontent.com/UnodeTechxyz/unodeai/main/images/demo.gif)

Works in VS Code, Cursor and Devin Desktop. Previous releases were tested on Windows, macOS and WSL2 Ubuntu.

[User guide](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md) · [Wiki](https://github.com/UnodeTechxyz/unodeai/blob/main/docs/wiki/README.md) · [Provider settings](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#provider-settings) · [Office formats and requirements](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#office-documents-spreadsheets-and-presentations)

## FAQ

### How is UnodeAi different from vibe coding?

Vibe coding gets you a working prototype. UnodeAi adds review, recorded tests and tracked findings, so the result can become a product. [From prototype to product](https://github.com/UnodeTechxyz/unodeai/blob/main/README.md#from-prototype-to-product)

### Can UnodeAi work with Excel, Word, and PowerPoint files?

Yes. Analyze Excel and CSV data, draft or edit Word documents with tracked changes, and create PowerPoint slides with editable tables and charts. [Office formats and requirements](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#office-documents-spreadsheets-and-presentations)

### How do I use Claude Code and Codex together in VS Code?

In a **Starter Team**, assign **Codex CLI** to the Generalist and **Claude CLI** to the Reviewer, then ask the Project Manager for a fix and a separate review. [Full walkthrough](https://github.com/UnodeTechxyz/unodeai/blob/main/docs/wiki/README.md#use-claude-code-and-codex-together-in-vs-code)

### Can I use different AI providers in one team?

Yes. Each agent has its own connection and model, so Claude, Codex and OpenAI-compatible models can work side by side. [Provider settings](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#provider-settings)

### How do I keep token costs under control?

Set spend targets per request, project or agent, and let smart compaction keep each agent's history lean. [Spend targets](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#spend-what-a-request-cost-and-reminders)

### Is it safe to let AI agents run commands?

Routine work runs on its own. A second AI checks commands that would otherwise wait for you, and asks you when it sees a serious risk. You can turn it off, or approve everything yourself. [Safe and smooth, without stopping you every minute](https://github.com/UnodeTechxyz/unodeai/blob/main/README.md#safe-and-smooth-without-stopping-you-every-minute)

### Does UnodeAi collect telemetry?

No. What an agent reads can be sent to the model provider you chose. [Privacy policy](https://github.com/UnodeTechxyz/unodeai/blob/main/PRIVACY.md)

### Do I need a subscription?

No. Use your existing Claude Code or Codex login, or your own API key. Charges depend on the provider or plan you choose. [Models and pricing](https://www.unodetech.xyz/pricing?lang=en)

## Support

Email [support@unodetech.xyz](mailto:support@unodetech.xyz), or report bugs in [GitHub Issues](https://github.com/UnodeTechxyz/unodeai/issues). Issues are public, so keep keys and private files out of them. Send security reports by email only. In the editor, run **UnodeAi: Report a Problem**.

[Changelog](CHANGELOG.md) · [License](https://github.com/UnodeTechxyz/unodeai/blob/main/LICENSE)
