<p align="center">
  <img src="https://raw.githubusercontent.com/UnodeTechxyz/unodeai/main/images/unode.png" alt="UnodeAi" width="128" height="128">
</p>

# UnodeAi

**Accountable AI Teams**

- **Office work.** Analyze Excel and CSV data. Draft Word and PDF reports, build PowerPoint slides with editable charts, and suggest tracked changes in Word contracts.
- **Coding.** Use Codex to fix code and run tests. Have Claude Code review the diff.

## How review works

In Act mode, agents default to **Approve for me**, with automatic review on for eligible commands from Codex, Claude and OpenAI-compatible agents and an off switch in **Security**. Before such a command runs, UnodeAi can send the command, its working folder, the agent’s reason and the folders it may write to a reviewer: your installed Codex CLI or Claude CLI, using that CLI’s sign-in and plan quota. A failed review can retry once. If the reviewer allows it and UnodeAi’s checks of current permissions and the reviewer’s listed writes still pass, the command can run without a card. A Codex command can run outside its sandbox, including a script whose listed writes are all in the workspace or the session’s temporary folder. A delete that UnodeAi verifies is inside the agent’s authorized workspace or session temporary folder follows your ordinary command setting, so it can run without a separate delete confirmation. A Codex session that can write can also get its own scratch folder in your system’s temporary folder, which UnodeAi tries to remove after the session stops. Each time an approval is settled, with or without a card, UnodeAi adds approval counts and wait and review times to its local **UnodeAi** output log, without command text. By default, Word text you select under **Attach full Word text** can go to a reviewer on another provider without a separate prompt, and UnodeAi asks first if your settings require approval.

If an optional project file, such as a Codex helper, can’t be read, UnodeAi can start the agent with project automation off, without asking, and names the file in Chat.

After a new installation, UnodeAi opens the Workbench once. The sidebar opens once per folder in your editor profile, including in saved workspaces, or once per window with no folder open. Set `unode.workbench.autoOpen` to `false` to turn both off.

[Privacy policy](https://github.com/UnodeTechxyz/unodeai/blob/main/PRIVACY.md) · [Security model](https://github.com/UnodeTechxyz/unodeai/blob/main/SECURITY.md)

UnodeAi sends no telemetry.

[![Install for VS Code](https://img.shields.io/badge/Install_for_VS_Code-007ACC?style=for-the-badge)](https://marketplace.visualstudio.com/items?itemName=unode.unodeai)

For Cursor or Devin Desktop, install from [Open VSX](https://open-vsx.org/extension/unode/unodeai) or use a VSIX from [our GitHub releases](https://github.com/UnodeTechxyz/unodeai/releases). The VS Code Marketplace copy is for VS Code.

[Open VSX](https://open-vsx.org/extension/unode/unodeai) · [Quick start](https://github.com/UnodeTechxyz/unodeai/blob/main/README.md#quick-start) · [Wiki](https://github.com/UnodeTechxyz/unodeai/blob/main/docs/wiki/README.md) · [User guide](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md)

## Turn Excel data into slides

Put an Excel workbook in your project folder and ask Solo to total sales by region and create a PowerPoint slide with an editable bar chart. Compare the chart values with the workbook before sharing. For a written brief, ask for a Word report with a table of the totals. Follow the [Excel-to-PowerPoint walkthrough](https://github.com/UnodeTechxyz/unodeai/blob/main/docs/wiki/README.md#turn-excel-data-into-a-powerpoint-chart).

![Illustration of a regional sales table in Excel and the same totals in a PowerPoint bar chart.](https://raw.githubusercontent.com/UnodeTechxyz/unodeai/main/images/excel-to-powerpoint.png)

## Fix a failing test

Run **UnodeAi: Create, Save or Open Team…** from the Command Palette and choose **Starter Team**. In **Team connections & models**, assign **Codex CLI** to the Generalist and **Claude CLI** to the Reviewer. Ask the Project Manager to reproduce a failing test, fix it, rerun the test, and have the reviewer check the diff. Open **Job outcome** to see recorded changes, check results, and review findings when available.

To have UnodeAi run your test command itself and record the result, set it under **UnodeAi Settings** → **Team** → **Completion checks**. Follow the [Claude Code and Codex walkthrough](https://github.com/UnodeTechxyz/unodeai/blob/main/docs/wiki/README.md#use-claude-code-and-codex-together-in-vs-code).

![Illustration of Codex fixing a bug, Claude reviewing the diff, and the user inspecting the recorded results.](https://raw.githubusercontent.com/UnodeTechxyz/unodeai/main/images/code-fix-review.png)

## Quick start

1. **Choose a task.** Install UnodeAi from **Extensions** in VS Code. Look for publisher `unode` and extension ID `unode.unodeai`. Open a project folder and run **UnodeAi: Get Started** from the Command Palette. Pick a suggestion or enter **Your own task**, then choose **Continue**.
2. **Connect your AI.** Use an existing connection, choose **Claude Code** or **Codex** under **Use a coding tool**, or choose a provider such as **OpenRouter** under **I have a key**.
3. **Start.** Review the task and the connection for each role. Choose **Start with one agent** or **Start with a team**.

![The three first-task pages: choose a task, connect an AI, then review the team before it starts.](https://raw.githubusercontent.com/UnodeTechxyz/unodeai/main/images/demo.gif)

Read **Request summary** for Solo or **Job outcome** for a completed team task.

### First-run details

For Open VSX or a VSIX file, see the [installation guide](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#1-install-unodeai).

On a fresh installation with no team, the Workbench opens once without taking focus. First-task setup saves your task
and connection choices locally for that workspace.

1. **Task.** Pick a suggestion or enter **Your own task** and choose **Continue**. You can also use **Continue** to keep a selected suggestion. If you pick a suggestion after typing, **Restore my task** on the Task page brings your text back. Choose **Connect your AI first** to set up a connection before selecting a task.
2. **Connect.** If setup is needed, **Choose your AI** offers existing connections first. Choose **Claude Code** or **Codex** under **Use a coding tool**, or choose **Unode**, **Roam** or **OpenRouter** under **I have a key**. To sign up, choose **Unode** or **Roam** under **New here? Sign up**, then choose **Paste Unode key** or **Paste Roam key** when you return. **Add my own provider** under **I have a key** lists OpenAI and saved OpenAI-compatible gateways, with **Add custom gateway…** at the end. **More setup options** opens the Setup Guide.
3. **Start.** Review the task, default connection and each role’s connection and model. Choose **Start with a team** to work through the Project Manager, or **Start with one agent** to work with Solo. You can use **Edit** to change any role, including Solo, and **Apply** to keep the choice. **Change task** returns to your request.

Choose **Explain this project** to see a local overview of a folder on this computer without connecting to AI, including in
Restricted Mode. Folders opened from a remote host or a network address have no overview. With a ready connection the overview appears on **Start**. After a reload, choose **Show project overview** to read it again.

When you start a task from first-task setup, you can see **Your team is ready.** or **Solo is ready.**, with **Show sidebar**, **Open Settings**, and **Got it**. **Got it** dismisses the message for this editor profile.

You can also run **UnodeAi: Setup Guide** to review connections and permissions before sending a task. See the [first-time setup guide](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#2-first-time-setup).

## Office work

Choose a team preset for finance, marketing, sales, contracts and compliance, procurement, or business operations.

- **Excel and CSV.** It reads XLSX and CSV files, including formulas and their saved results. It does not calculate
  formulas itself; on request, installed Excel (Windows) or LibreOffice recalculates a copy. When you ask it to
  filter, group or total data, UnodeAi does the arithmetic itself, and tables built that way show the computed
  numbers rather than numbers the model typed in. Anything the model writes in its own words is still the model's
  text.
- **Word and PDF.** It writes DOCX and PDF documents, including tables built from your workbook data. PDFs use the
  eligible installed system fonts on Windows, macOS and Linux. Its edits to an existing Word file are tracked
  changes by default, and it can work on the pages and forms of existing PDFs.
- **PowerPoint.** It builds decks with editable text, tables and native charts from workbook data, and it can make
  supported edits to existing Word and PowerPoint files. If a file has something it can't handle, it tells you
  instead of quietly changing it.
- You don't need Office installed to create documents, and it works even with commands turned off.
- **Seeing the pages.** On Windows with Word, PowerPoint or LibreOffice installed, it can render a copy of the file
  to page images. A model can only look at those pages if its connection accepts images.
- **Pictures.** If you pick an OpenAI API-key connection for image generation (it's off by default), agents can
  generate images, preview and save them, and put them in a presentation.
- It writes values, number formats and formulas into Excel workbooks, and saves formulas without calculating them.
  Some optional helpers in the bundled Word and PowerPoint skills need Python 3.10 or newer; the built-in Office tools
  don't.

Advanced Office generation can run model-written code with ordinary command authority. See the [payload inventory](https://github.com/UnodeTechxyz/unodeai/blob/main/SECURITY.md#payload-inventory).

More on formats, requirements and limits: [Office documents, spreadsheets and presentations](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#office-documents-spreadsheets-and-presentations).

## Coding

- Agents read and edit your code and run your project's own commands, such as tests and builds, under the command
  setting you choose. File changes made through UnodeAi get restore points when it can keep a copy. If it can't,
  the change still goes ahead and UnodeAi tells you what it can restore, if anything.

For vibe coding projects, add the optional **Vibe Coding Engineering** pack in **Team Rules** to give your team a process where one agent writes and another reviews. Set up **Completion checks** to record test results. In the Workbench, open **Job outcome** to see recorded changes, check results and review findings when available.

- A **Request summary** can show recorded file changes, the project checks UnodeAi ran, and the cost when the
  provider reports usage. A turn that closes a team run shows **Job outcome**.
- In the optional worktree mode each agent gets its own git worktree. If you set up and approve a verify command,
  its result can decide whether work is merged into the integration branch. Automatic finalization is off by default.
  When enabled, it waits for pending work to pass its checks or be accepted in **Crew Worktrees**.
- Solo takes small, focused tasks itself. For bigger ones, a project manager splits the work among specialists.

## Working as a team

Start with one agent or have a project manager hand work to specialists. The Workbench shows recorded changes, checks, and open findings.

- The Starter Team has a project manager, a Generalist and an independent Reviewer, plus Solo for small tasks.
  Choose from 54 role templates and 27 team presets, including 15 under **Knowledge Work**. Use **Financial Analysis** for budget scenarios,
  **Marketing** for a campaign brief, **Sales** for account research, **Contract & Compliance** for a draft redline,
  or **Hardware Procurement** to compare supplier quotes. See [how to choose a team](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#3-create-save-or-open-team).
- For independent review, use **Starter Team** or run **UnodeAi: Add Agent** and choose **Reviewer** for your team.
- The project manager plans, hands out the work and collects the results. Teammates can message it while they work.
- The reviewer's findings are numbered and kept. The project manager decides what to do about each one, and a
  finding closes only when an independent recheck reports it resolved on a changed version of the same file.
  The card also records when a reviewer reports it resolved and the file is unchanged. If nobody reviewed a piece
  of work, the record says so.
- The **Job outcome** card lists what changed, each review finding and where it stands, and what is left to do.
- You can export a run as a Markdown evidence pack, or as portable JSON that leaves out the text and file contents
  ([run evidence packs](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#run-evidence-packs)).

## How you know what happened

- **See what was checked.** A teammate's task card shows the recorded result, such as **Task checks passed**, **Replied, not verified** or **No evidence**. The card keeps that result when the Project Manager adds a decision.
- **A passed check means that check ran and passed, not that the content is right.** Review the finished document before sharing. The record lists structure, data, page rendering and visual review separately.
- **Reviews are independent.** Whoever made a fix can't close the finding about it.

## Security, permissions and compatibility

You can connect before opening a project folder. To start a task, open a folder. Use **Copy task** before **Open Folder** because the window reloads. In an untrusted folder, **Manage Workspace Trust** opens VS Code’s trust controls. Chat can run in Restricted Mode with limited tools.

- **You set the permissions.** The **Autonomy** menu in the chat box sets each agent to **Approve for me** (the
  default), **Ask for approval** or **Full access**. Hover or focus an option for its description. The selected option
  shows a **Limited by:** line when limits apply. Hover over its info icon or focus the selected option for details.
  Open **Security** for the full policy. Commands, file writes, folder access, MCP access and Workspace Trust have
  their own controls. Codex agents
  run under their own Codex profile (below). Commands you allow run with your user account's permissions and are
  not limited to the project folder. File content an agent sends to its model can contain credentials, and
  UnodeAi does not remove them. See [Autonomy](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#autonomy) and [File access grants](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#file-access-grants).
- **Security.** UnodeAi stores pasted API keys in the editor’s secure storage and sends no telemetry. Agents with read access can fetch public pages by default. Set `unode.webAccess` to `ask` to approve fetches or `off` to disable them. Restricted Mode limits tools such as file writes and shell commands. You can still run connection checks. See the [security model](https://github.com/UnodeTechxyz/unodeai/blob/main/SECURITY.md) for the network policy.

### Claude, Codex and compatible models

Claude CLI and Codex CLI run through your own logins. The Unode gateway, OpenRouter and other OpenAI-compatible
endpoints, your own local gateways included, use your own API keys. Claude and Codex agents can both lead a
team. Each connection keeps its own permission model; details are in [Provider settings](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#provider-settings).

Choosing a Codex agent and its program is your consent for the Codex App Server to start. Each Codex agent runs
under a Codex permission profile that you choose:

- **Ask for approval**: Codex's `workspace-write` sandbox with `on-request` approvals.
- **Approve for me** (the default): `workspace-write`. Codex's first request in a turn to run a command outside the
  sandbox is usually sent back to try inside its sandbox; when Codex asks again, a command already failed there, or
  the command is destructive, outward or needs network, it is your card.
- **Full access**: no sandbox, network on, no approval prompts. The **Security** panel calls this profile
  **Full access (unsafe)**. You confirm it with **Enable full access**. It carries a persistent warning and
  bypasses UnodeAi's host command, delete, outward-action and checkpoint checks.

Under Ask for approval, routine commands and edits inside the workspace sandbox run without a card. Routine Codex
edits do not create UnodeAi checkpoints. Plan mode, an untrusted workspace, no writable folder grant or a tool limit
without write access puts Codex in **Read only**. Writable folder and task limits instead keep Codex's workspace-write
sandbox to those folders. MCP tool calls that Codex routes for approval get a UnodeAi card.

Codex connects to OpenAI and to the model provider configured in your Codex. UnodeAi does not control those
network destinations. It also does not claim that Codex reads are confined to the workspace.

### Compatibility and limits

Previous releases were tested on Windows, macOS and WSL2 Ubuntu. Editor testing covered VS Code, Cursor, and Devin Desktop. Native Linux desktop and Dev Containers are unverified.
Office page previews need Windows with Word, PowerPoint or LibreOffice installed. See [Office documents, spreadsheets and presentations](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#office-documents-spreadsheets-and-presentations).
[Live dictation](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#dictate-a-message) was tested on Windows x64 and macOS 26.

## Choose image and transcription models

Choose a configured OpenAI-compatible connection and model in **Agent Builder > Media models**, then use **Save** in the Agent Builder's top bar.
Set inherited choices under **Settings > Providers > Defaults > Image generation** or
**Settings > Providers > Defaults > Transcription**. To enter custom request details or verify a recording
format, choose **Edit…** on the custom gateway card and continue to the media capabilities picker.

### Dictate a message

Use the composer microphone, then choose **Unode realtime** in **Settings > Providers > Defaults > Voice input** on a local
Windows x64 or supported macOS desktop. Previous testing covered macOS 26 only. The microphone shows the price
estimate or **Price estimate unavailable** before Start. See [Dictate a message](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#dictate-a-message).

See the [changelog](CHANGELOG.md) for release notes.

## FAQ

### Can UnodeAi work with Excel, Word, and PowerPoint files?

Yes. Analyze Excel and CSV data, draft or edit Word documents with tracked changes, and create PowerPoint slides with editable tables and charts. Formula recalculation uses Excel or LibreOffice, and Office page previews require Windows with Word, PowerPoint, or LibreOffice installed. [Office formats and requirements](https://github.com/UnodeTechxyz/unodeai/blob/main/USAGE.md#office-documents-spreadsheets-and-presentations)

### Can one AI model review another model's work?

Assign the work and review to different agents, each with its own model. The Project Manager can decide a review is unnecessary, and you can ask for a separate review when you want one. [Team review and results](https://github.com/UnodeTechxyz/unodeai/blob/main/README.md#working-as-a-team)

### How do I use Claude Code and Codex together in VS Code?

Set up the two CLIs under **UnodeAi Settings → Providers → Command-line tools**. In a **Starter Team**, assign **Codex CLI** to the Generalist and **Claude CLI** to the Reviewer, then ask the Project Manager for a fix and a separate review. [Full walkthrough](https://github.com/UnodeTechxyz/unodeai/blob/main/README.md#fix-a-failing-test)

### Does UnodeAi collect telemetry?

UnodeAi sends no telemetry. The content an agent reads can be included in requests to the model provider you chose. [Privacy policy](https://github.com/UnodeTechxyz/unodeai/blob/main/PRIVACY.md)

### Do I need a subscription to use UnodeAi?

You can connect with your API key or use your existing Claude Code or Codex CLI login. Usage charges and subscription requirements depend on the provider or plan you choose. [Models and pricing](https://www.unodetech.xyz/pricing?lang=en)

## Contact and support

[Security model](https://github.com/UnodeTechxyz/unodeai/blob/main/SECURITY.md) · [Privacy policy](https://github.com/UnodeTechxyz/unodeai/blob/main/PRIVACY.md) · [Models and pricing](https://www.unodetech.xyz/pricing?lang=en)

For questions or private help, email [support@unodetech.xyz](mailto:support@unodetech.xyz). Report bugs and suggest ideas in [GitHub Issues](https://github.com/UnodeTechxyz/unodeai/issues). Issues are public, so keep API keys, private files and account data out of them. Send security reports by email only.

Open **UnodeAi: Report a Problem** from the Command Palette or choose **Report a problem** in **Settings > More**. **Copy report** copies the subject and visible report fields, including the versions and system details shown in the draft and anything you enter. For a failed test in **Settings > Providers**, choose **Report a problem** under the card. Some live provider errors in Chat can also offer a draft with details about the failure. Review the draft before sharing. Nothing is sent automatically.

## License

See [LICENSE](https://github.com/UnodeTechxyz/unodeai/blob/main/LICENSE).
