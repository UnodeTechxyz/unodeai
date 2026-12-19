<p align="center">
  <img src="images/unode.png" alt="UnodeAi" width="128" height="128">
</p>

# UnodeAi

## Accountable AI Teams

**See what changed, what passed, and what still needs your call.**

UnodeAi brings a team of AI agents to VS Code, Cursor, Devin Desktop, and other compatible IDEs.

- **Give the work a second set of eyes.** Put Codex on the fix and Claude on the review.
- **See what actually ran.** Find recorded file changes, checks UnodeAi ran, and any open review findings.
- **Start with the login you already have.** Use Claude Code, Codex, or your own API key. UnodeAi sends no telemetry.

You can approve or refuse what an agent asks to do, and stop it at any time.

[Install for VS Code](https://marketplace.visualstudio.com/items?itemName=unode.unodeai) · [Quick start](#quick-start) · [User guide](USAGE.md) · [Security model](SECURITY.md) · [Privacy policy](PRIVACY.md) ·
[Support](#contact-and-support) · [Changelog](CHANGELOG.md) · [Models and pricing](https://www.unodetech.xyz/pricing?lang=en)

## Fix a failing test

Ask Codex to fix the bug and rerun the test. Have Claude review the diff. Open **Job outcome** to see recorded files under **Changes** and declared task checks under **Checks**. Look under **Review** for the status of any findings when that section appears.

To have UnodeAi run your test command itself and record the result, set it under **Team** → **Completion checks**.

![Illustration of Codex fixing a bug and running a test, Claude reviewing the diff, and you reading the test output and checking open findings.](images/code-fix-review.png)

## Turn Excel data into slides

Ask for a PowerPoint slide that compares regional sales from an Excel workbook. Open the deck and edit the chart in PowerPoint.

![Illustration of a regional sales table in Excel and the same totals in a PowerPoint bar chart.](images/excel-to-powerpoint.png)

## Quick start

1. **Install UnodeAi** from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=unode.unodeai) for VS Code, or from [Open VSX](https://open-vsx.org/extension/unode/unodeai) for editors that use it. Then open a project folder.
   Open the UnodeAi tab in the editor if it appears, or run **UnodeAi: Get Started** from the Command Palette.
2. **Pick a small task.** Under **What do you want to get done?**, type “Fix the failing test in this repo and run it again.” Press **Send** to check the connection.
3. **Choose how to connect.** If the displayed connection is ready and you want to use it, continue to step 4.
   Otherwise, choose **Use a different connection**.
   - **Existing login.** Pick **Claude CLI** or **Codex CLI**. If asked, select the installed program. If you need to sign in, choose **Open a terminal**, run the command shown there, then choose **Check again**.
   - **Unode key.** Pick **Unode**. If you need to add a key, choose **Get a Unode key**. Sign in or create an account, create a key if needed, and add funds if your balance is empty. Use **4. Paste your key** to save it in UnodeAi.
4. **Start the task.** Choose **Start this task with Solo** for one agent or **Start this task with the three-person team** for a project manager, a worker, and a reviewer on that connection. The team also adds a Solo agent for small tasks. A team can make several model calls. To pick a different connection or model for each role, use **Custom team…**.
5. **Check the result.** For a completed team run, open **Job outcome** and look under **Changes**, **Checks**, and **Review** when available. Choose **Review changes** when it’s offered to inspect the diff. For Solo, read **Request summary** for recorded changes and checks. It counts the agent’s own commands separately.

You can also run **UnodeAi: Setup Guide** to review connections and permissions before sending a task. See the [first-time setup guide](USAGE.md#2-first-time-setup).

### Compatibility and limits

Tested on Windows, on a real Mac and on Linux under WSL2 Ubuntu. Editor testing covered VS Code, Cursor, and Devin Desktop. Native Linux desktop and Dev Containers are unverified.
Office page previews need Windows with Word, PowerPoint or LibreOffice installed. See [Office documents, spreadsheets and presentations](USAGE.md#office-documents-spreadsheets-and-presentations).
[Live dictation](USAGE.md#dictate-a-message) was tested on Windows x64 and macOS 26.

## Office work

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

Advanced Office generation can run model-written code with ordinary command authority. See the [payload inventory](SECURITY.md#payload-inventory).

More on formats, requirements and limits: [Office documents, spreadsheets and presentations](USAGE.md#office-documents-spreadsheets-and-presentations).

## Coding

- Agents read and edit your code and run your project's own commands, such as tests and builds, under the command
  setting you choose. File changes made through UnodeAi get restore points when it can keep a copy. If it can't,
  the change still goes ahead and UnodeAi tells you what it can restore, if anything.
- A **Request summary** can show recorded file changes, the project checks UnodeAi ran, and the cost when the
  provider reports usage. A turn that closes a team run shows **Job outcome**.
- In the optional worktree mode each agent gets its own git worktree. If you set up and approve a verify command,
  its result can decide whether work is merged into the integration branch. Automatic finalization is off by default.
  When enabled, it waits for pending work to pass its checks or be accepted in **Crew Worktrees**.
- Solo takes small, focused tasks itself. For bigger ones, a project manager splits the work among specialists.

![The UnodeAi Workbench in VS Code. Under the Project Manager's reply, a Request summary card reads: Verified, 1 file changed, more possible, 1 check run passed, $0.18, 17s, coverage limited.](images/request-summary.png)

## Working as a team

- You start with a three-person team: a project manager, a Generalist who does the work and an independent
  Reviewer, plus Solo for small tasks. There are 54 role templates and 27 team presets for software, marketing,
  sales, contracts and compliance, purchasing and more ([teams](USAGE.md#3-create-save-or-open-team)).
- The project manager plans, hands out the work and collects the results. Teammates can message it while they work.
- The reviewer's findings are numbered and kept. The project manager decides what to do about each one, and a
  finding is only closed after an independent reviewer has checked the fixed version of the same file. If nobody
  reviewed a piece of work, the record says so.
- The **Job outcome** card lists what changed, each review finding and where it stands, and what is left to do.
- You can export a run as a Markdown evidence pack, or as portable JSON that leaves out the text and file contents
  ([run evidence packs](USAGE.md#run-evidence-packs)).

## How you know what happened

- **What an agent says and what UnodeAi saw are kept apart.** A teammate's task card starts with a verdict based on
  what was recorded, such as **Task checks passed**, **Replied, not verified** or **No evidence**, not the agent's
  own "done". If the project manager decides otherwise later, the change shows on the card; the original isn't
  rewritten.
- **A passed check only means that check ran and passed.** It doesn't mean the content is right. Someone still has
  to read a document even after it was saved and rendered. Structure, data, rendered pages and visual review are
  reported as separate checks.
- **Reviews are independent.** Whoever made a fix can't close the finding about it.
- **You set the permissions.** The **Autonomy** menu in the chat box sets each agent to **Approve for me** (the
  default), **Ask for approval** or **Full access**. Hover or focus an option for its description. The selected option
  shows a **Limited by:** line when limits apply. Hover over its info icon or focus the selected option for details.
  Open **Security** for the full policy. Commands, file writes, folder access, MCP access and Workspace Trust have
  their own controls. Codex agents
  run under their own Codex profile (below). Commands you allow run with your user account's permissions and are
  not limited to the project folder. Whatever an agent reads is sent to its model provider, and UnodeAi does
  not strip credentials out of it. See [Autonomy](USAGE.md#autonomy) and
  [File access grants](USAGE.md#file-access-grants).
- **Security.** There is no telemetry, analytics or remote control. On startup UnodeAi contacts no host you
  haven't approved; that is based on a review of the source code, and we have no network capture to show it. Keys
  are stored in VS Code SecretStorage. Agents that can read are allowed to fetch public web pages at known
  addresses; each fetch shows up as a card, and setting `unode.webAccess` to `ask` or `off` makes it ask first or
  turns it off. In a workspace you haven't trusted, nothing gets executed. [SECURITY.md](SECURITY.md) is re-checked
  for every release. CI builds the release package and records its SHA-256, and those exact bytes are published
  without being rebuilt.

### Claude, Codex and compatible models

Claude CLI and Codex CLI run through your own logins. The Unode gateway, OpenRouter and other OpenAI-compatible
endpoints, your own local gateways included, use your own API keys. Claude and Codex agents can both lead a
team. Each connection keeps its own permission model; details are in [Provider settings](USAGE.md#provider-settings).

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

## Choose image and transcription models

Choose a configured OpenAI-compatible connection and model in **Agent Builder > Media models**.
Set inherited choices under **Settings > Providers > Defaults > Image generation** or
**Settings > Providers > Defaults > Transcription**. To enter custom request details or verify a recording
format, choose **Edit…** on the custom gateway card and continue to the media capabilities picker.

### Dictate a message

Use the composer microphone, then choose **Unode realtime** in **Settings > Providers > Defaults > Voice input** on a local
Windows x64 desktop or supported Mac. Mac testing covered macOS 26 only. The microphone shows the price
estimate or **Price estimate unavailable** before Start. See [Dictate a message](USAGE.md#dictate-a-message).

## New in v1.0.0

- **Providers settings.** Manage API keys under **Model services (API key)**, check installed programs under **Command-line tools**, and choose the connection and models to use under **Defaults**.
- **A simpler Autonomy menu.** Focus or hover over a choice for its explanation. Open **Security** for the full policy.
- **Review earlier chat before switching connections.** **Show conversation** opens the exact text that would go with your next message.
- **Report a problem.** Review an editable draft before you copy it, open an email draft or open the public issue form.

## Previously in v0.9.116

- **Chat stays in place.** File-writing progress no longer jumps to the top. If you scroll up, you can keep reading while the member works.
- **Live dictation handles slow checks.** On a busy computer, a slow credential check no longer ends dictation on its own. Stop releases the microphone before the remaining checks and final text.
- **The connection chooses the key.** Start or restart a member to use the current key for its selected connection. If a named gateway has no key, the member stays stopped and tells you where to add one.

## Previously in v0.9.115

- **Live dictation.** Speak into your Sidebar or Workbench draft, see grey preview words as you speak, and
  review the final text before sending. Available on supported local Windows x64 and macOS computers, with Mac
  testing on macOS 26 only.
- **Copy and export.** Copy chat report cards as Markdown or export retained workspace audit records as JSON
  or CSV for a date range you choose.
- **See which CLI runs.** External Claude and Codex follow your selected program. Managed Codex on Windows x64
  checks stable releases and uses verified, checked versions for new sessions under your enrollment.
- **Clearer balances and errors.** See gateway balance and key quota separately where reported. A recognized
  content-filter refusal shows guidance and a request ID when available.
- **More readable reports.** Wide numbers and their units fit on one line when table width allows. Generated
  chart labels follow the document language.

## Contact and support

For questions or private help, email [support@unodetech.xyz](mailto:support@unodetech.xyz). Report bugs and suggest ideas in [GitHub Issues](https://github.com/UnodeTechxyz/unodeai/issues). Issues are public, so keep API keys, private files and account data out of them. Send security reports by email only.

Open **UnodeAi: Report a Problem** from the Command Palette or choose **Report a problem** in **Settings > More**. **Copy report** copies the subject and visible report fields, including the versions and system details shown in the draft and anything you enter. For a failed test in **Settings > Providers**, choose **Report a problem** under the card. Some live provider errors in Chat can also offer a draft with details about the failure. Review the draft before sharing. Nothing is sent automatically.

## License

See [LICENSE](LICENSE).
