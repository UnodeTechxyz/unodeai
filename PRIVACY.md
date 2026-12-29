# UnodeAi Privacy Policy

**Last updated:** 2026-12-29

## Who we are

UnodeAi is a Visual Studio Code extension made by **Unode Technologies Inc.**, a company in Canada. It also runs in compatible editors such as Cursor and Devin Desktop.

Questions about this policy or your privacy: **support@unodetech.xyz**

## What this policy covers

This policy covers the UnodeAi extension. For how an AI provider handles your data, see its privacy policy. See the [Unode gateway privacy policy](https://www.unodetech.xyz/privacy?lang=en) for requests sent to that service.

## The short version

- UnodeAi has no ads and sends no usage statistics or automatic crash reports.
- Your AI provider can receive your messages and files included in a request. Web searches and connected tools can also share information from your work.
- Some features can contact the Unode gateway even when you use another chat provider. Examples include Unode web search, live dictation and approved price checks.
- UnodeAi saves the API keys you enter during setup or in provider settings in your editor's secure storage.
- After you choose to see the project overview, UnodeAi reads a few top-level files of a folder on this computer.
  It sends nothing and keeps the overview only in memory.

## What can leave your computer, and when

The table shows what UnodeAi and the programs it starts may send, and when. Some requests run in the background after you turn on a feature or allow a service.

| Where | What is sent | When |
|---|---|---|
| Your chosen AI provider | Your messages, the model name, the API key for the connection, and any files or tool results included in the request. Images can include attachments and previews of document pages. | When an agent makes a request on a connection you set up and chose, or when UnodeAi uses it to summarize the chat. Images an agent opens or views through this connection are subject to a separate upload permission. |
| The AI provider of a reviewer assigned by your Project Manager | Text from the views you select under **Attach full Word text** for a `.docx` attachment. **Accepted** shows text with tracked changes applied. **Original** shows text before those changes. **Markup with authors** can include tracked changes and their authors’ names. | When the Project Manager assigns a review using those views and the reviewer reads the text. By default, the selected views can go to a different provider without a separate prompt. If your settings require approval for that dispatch, choose **Send Word text** or **Do not send**. |
| The provider you choose for image generation | The image prompt, size, model name and API key. | When an agent with write access in a trusted project asks to make an image and that provider is allowed. |
| The provider you choose to transcribe recordings | The recording, model name and API key. | When an agent with read access asks for a transcript, outside Plan mode, with permission to send audio to that provider. **Send sample** sends one recording you pick to check its format. |
| The provider you choose for reply suggestions | A limited amount of recent chat text, with secrets UnodeAi recognizes removed, plus a short instruction to suggest a reply. The text can include code or quoted passages. An API connection also receives the model name and its API key. **Claude CLI** and **Codex CLI** use their own sign-ins and plan quotas. UnodeAi supplies no API key to either CLI. Codex CLI also includes Codex’s own instructions and your personal Codex instructions when present. | Off by default. If you choose a suggestion model or CLI, UnodeAi can request one suggestion after a final answer while the message box is empty, including while teammates still work or after a background result, provided the destination is allowed and the request has enough of its limit left. The suggestion provider can differ from your chat provider. |
| The provider of the AI that checks commands | The proposed action, available facts, the agent’s stated reason when available, and your task messages. See [What the checking AI receives](#what-the-checking-ai-receives). | In **Approve for me** when an eligible action still needs a decision. The reviewer can use a different provider from the agent. The first check on a connection in each project identifies the model and its payment route. Claude Code and Codex use the existing CLI sign-in. An API check sends your key to your chosen connection only after you allow checks with that model and connection. |
| Claude Code or Codex | Your task, included files or context, and what the program gathers while it works. The program uses its own account and settings to connect to Anthropic, OpenAI or the provider set in the program. | When you use a Claude Code or Codex agent. Codex can also connect to load the models your account can see when a Codex member starts, when you request a refresh, or after an authorized version check or managed activation changes the version. |
| Codex's own image tool | Codex decides what its image requests send. | When you choose **Codex native** for an agent and turn on **Native image generation** (off by default). The agent needs permission to write in a trusted project and must be outside Plan mode. |
| Online actions in Claude Code | What the action needs, such as the text of a message or notification. | After you approve that action in UnodeAi. |
| Unode gateway, for live dictation | Up to 60 seconds of microphone audio, plus the API key and model name. | Only after you choose Unode dictation and press **Start**, with permission to send audio. **Stop** starts releasing the microphone before UnodeAi waits for the text. The text goes into your draft; you decide whether to send it. |
| Websites and search services | The page request or search words, which can include text the agent has read. Unode web search sends the query and your Unode API key to the Unode gateway. | When an agent with read access uses a web tool and your web settings allow it. Agent web access is on by default. |
| A website you let Codex read | UnodeAi sends an HTTPS page request to the site without sign-in information. The page address and any text UnodeAi returns from the page can go to Codex’s provider as part of the conversation. | **Allow reading from this site for this conversation** declines the command and lets that Codex agent ask UnodeAi to read public pages from the approved site during that conversation. Page addresses must have no query or fragment. Web access settings, Workspace Trust and the agent’s read permission still apply. |
| A web page you add with `@` in chat | A request for the page. If UnodeAi loads the page, its text can go to your AI provider with your message. | When you send a message with `@` right before a web address, even if web access for agents is off. |
| Websites a spreadsheet uses | Requests made by Excel or LibreOffice. The spreadsheet app decides what it sends. | When an agent recalculates a spreadsheet that fetches data from the web and your web settings allow it. |
| Services for prices, model lists and account balance | A request for the list or balance, with an API key where the service needs one. No action details, chat messages or project files. Public reference prices are requested without a key. | Only to hosts you’ve approved. Requests can follow model selection, a connection test or a price or balance check. An API-only automatic check can also need a model list before it can choose a reviewer. Settings can also request balances when it displays or refreshes eligible provider cards. Daily live price refresh is on by default. You can turn it off. Updating Unode or Roam reference prices is a separate action. |
| External tools you connect (MCP servers) | Basic connection details, and the information passed to a tool when it is used. | When UnodeAi connects to a server you allowed, when you test a connection, or when an agent you gave access uses a tool. |
| npm, for Claude Code and Codex update notices | A request to `https://registry.npmjs.org/@openai/codex/latest` or `https://registry.npmjs.org/@anthropic-ai/claude-code/latest`. No API key, chat text, installed version or project data. | When an agent starts in a trusted project, up to once per program every 24 hours across windows. UnodeAi needs permission first. Clear **Tell me about updates** in **Settings > Providers** to stop these lookups and notices. |
| Sites that publish Claude Code and Codex | Requests to check versions, verify downloads or download software. No API keys, chat messages or project files. | You can look up versions when you choose or check either program. For an existing managed Codex installation on Windows x64, choose **Update now** or **Update** to download and check a new version. **Try again** can download the selected build again if you choose to repair it. These requests go only to sites you allowed. |

If the npm host is already allowed for your own CLI, the update lookup runs without asking again. Otherwise, when a lookup is possible, VS Code asks **Check once a day for new Claude Code and Codex versions?** Choose **Check for updates** to allow just the version lookups or **No thanks** to turn them off. A dismissed question can return after seven days. Update notices are limited to one per program every seven days. Managed Codex uses its existing permissions. A denied or revoked host or a policy that blocks access prevents the lookup.

To refresh the Claude model list, UnodeAi asks your own Claude Code program for the models it knows about. This can happen when a Claude member starts, when an automatic check needs the list, or when you refresh it. This sends no chat message to a model. UnodeAi saves model IDs, names and returned model details such as descriptions and supported reasoning levels locally with the CLI program and version. Account details returned alongside the list are discarded.

### What the checking AI receives

UnodeAi sends the reviewer instructions and these details for the action being checked:

- The proposed command and its working folder, when known. For an eligible file read outside the project, the proposal includes the read tool and the requested path.
- The agent’s stated reason, when available, and the applicable facts UnodeAi has. For a command these can include the agent’s route, whether the command would run outside the sandbox and could write beyond the project, whether the same command already failed in the sandbox, the network hostname, writable folders, verified delete targets, the Git state of files a delete would affect, named paths, a suggested folder grant, an outside path, a recognized outside-project install, an assigned work branch, whether UnodeAi could understand the command, and any prepared outward effects or uncertainty about them. For a file read, the facts include the route, project root, resolved path, whether it is inside the project and whether the file exists.
- Earlier successful outward actions known to UnodeAi, when available. The details can include the earlier request ID, action type, program, position in the command, destination, what the action would send or change, and the branch for an ordinary push.
- The current request ID and your retained task messages from the conversation, in time order. Each message includes its request ID, time and text. The request identifies messages marked as corrections and says when older messages were omitted to fit. The current request’s messages and marked corrections are kept or the check goes to the approval card.

UnodeAi leaves a proposal with a detected secret for you to decide locally. It redacts recognized secrets in the accompanying details and messages. The request does not attach project files or send their contents or tool output as separate input. Your message text can include anything you pasted into it. On supported Codex versions, UnodeAi disables Codex’s skill, permission, environment and app instructions for the check. Older or unverified Codex versions can add their standard instructions.

To find a model for an automatic check, UnodeAi can read the saved keys of your API connections on this computer before you allow checks. It sends a key to its own connection only to load a model list on a host you approved or to run a check you allowed. A model-list request carries no information about the action or your task. For an API-only setup, UnodeAi can load the list when a check needs it and reuse a successful list until the window reloads or the connection, endpoint or key changes. Automatic use of a previously allowed DeepSeek Flash model can use that permission without a new list request.

When the Claude Code Project Manager can continue after an unconfirmed command, UnodeAi resumes its existing Claude conversation under the same request and permissions. It asks the Project Manager to check the command’s effect before continuing.

Your team can continue a request by itself in three cases. A Claude Code background command finishes. A result, or a message you already sent, is waiting after the agent's process ended. A result can start the Project Manager even if UnodeAi could not confirm that the old commands stopped. It does so once, until a turn succeeds or you start the Project Manager, and your waiting message goes first. Or a Claude Code Project Manager's connection fails or times out: it can resume the same request once, after its old process and commands were confirmed stopped. These turns use the agent's current connection and permissions, and can send task text, your waiting messages and results to that provider. **Stop** ends automatic continuation.

After a reload, an eligible built-in workflow can resume at your first interaction. It can send its saved step to the assigned agent. That agent can start its CLI or request its selected provider under the usual permissions.

Pasting a built-in key on the Workbench’s **Connect** step saves it locally without testing it. In first-task setup, confirming **Create gateway** opens the model picker. With permission, the picker can send the key to the gateway to load the model list before you pick a model or start a task. Pasting or replacing a key on a card in **Settings > Providers** can test the model list and refresh prices for approved hosts.

Commands and other programs you allow can make their own network requests. When you open a link from UnodeAi, such as an account or **Add funds** page, your browser connects to that site. In first-task setup, **Unode** and **Roam** under **New here? Sign up** open their sign-up pages on `www.unodetech.xyz` and `ai.weroam.xyz`, and the install link for Claude Code or Codex opens the help page on `code.claude.com` or `learn.chatgpt.com`. UnodeAi adds no key, task or project content to these links.

When you select **Stop now**, or UnodeAi replaces an agent backend at turn start to apply narrower team-file permissions, local stop helpers can inspect process IDs, parent process IDs and, on Windows, process creation times to identify and check the processes being stopped.

## Where UnodeAi saves data

- **First-task setup** is saved in your editor's storage for that workspace: your task, the text you typed before picking a suggestion, the step you were on, the connection and model for each role, and models you picked recently. Keys are not part of it.
- Your editor profile stores two local yes/no flags for whether the sidebar was offered for a folder and whether you dismissed the ready message. The workspace also stores whether the sidebar was open; **Reset Workspace State** leaves that flag in place.
- **API keys** entered during setup or in provider settings are saved in your editor's secure storage. Values you type directly into an agent's environment settings can be saved in team files, so use setup or provider settings for keys.
- Your answer to **Allow AI checks** is saved for the project with the model name and a one-way fingerprint of the connection and its key.
- **Chats, task history and copies used to restore files** are saved in your editor's storage. Team settings and saved teams can also be kept in the project folder. With a remote project, some data may be saved on the remote computer.
- **While you were away** summaries and the records behind them are kept in your editor's storage for the project: when you left and came back to the Project Manager's Chat, what finished, what is unfinished or waiting for your decision, task titles, review status, reasons for a stop, times and spend. You can reopen summaries from **Activity**. An expired approval is saved with the member's name, its kind, its time and internal IDs, without the command text.
- **Results waiting for the Project Manager** are kept with the task history: the result text or a reference to it, a checksum, how it was sent, and whether delivery was confirmed or is uncertain. Result text can be saved as separate files in the editor's workspace storage.
- **Word text for a review.** To prepare the views you select under **Attach full Word text**, UnodeAi writes a temporary copy of the `.docx` file and its text indexes to your system’s temporary folder. It tries to delete them when extraction ends. The files can remain if cleanup fails or the editor stops unexpectedly.
- **Codex command approval rules** you save with **Always allow commands like this** are kept in your editor’s storage for that workspace until you remove them in **Security**. Rules for one conversation stay in memory.
- **Codex session temporary folder.** A Codex session with write access can get its own folder in your system’s temporary folder for scratch files. UnodeAi tries to remove it after it confirms the session has stopped. The folder can remain if that stop can’t be confirmed, removal fails, or the editor stops unexpectedly.
- **The UnodeAi output log** is kept by your editor on the computer where UnodeAi runs, which is the remote host for a remote project. UnodeAi writes diagnostic messages to it, which can include project paths and error text, and how long startup and longer pauses took. For each settled approval, the log counts cards shown, time spent working or waiting, and the number and duration of automatic reviews. These counts contain no command text. For each automatic review it also records the route, model, reasoning effort, result and time taken. It can include an exit code for a failure or record whether Codex reported a rate limit. UnodeAi does not send the log anywhere.
- **Claude Code tool-check timing** is saved with the assigned task’s record in your editor’s storage.
- **Managed Codex** keeps downloaded programs and update records in a separate store under `%LOCALAPPDATA%\UnodeAi\cli-store` on Windows x64. Normal agent runs use your configured Codex home. A local check of a downloaded version uses its own empty Codex home.
- **CLI update notices** save your update choice, lookup and notice times, and skipped versions in local extension storage shared across windows.
- **Claude Code launch files** include private hook wrappers in a temporary folder and hook settings and MCP configuration under the agent's launch folder. UnodeAi tries to remove these files when it cleans up the session.

**UnodeAi: Reset Workspace State** clears the editor's records for the current project, including chats, task history, workflows, connected tool approvals and your first-task setup. It also removes the active team file and reloads the window. If UnodeAi can't confirm that the file was removed, it tells you and leaves the window open. Named saved teams, saved task batches, saved result files, copies used to restore files, and files created or exported in the project can remain. Provider approvals stay in place. **Reset + clear built-in API keys** also removes saved keys for built-in providers, including keys used by other projects. To remove a custom provider's key, use **Settings > Providers**.

## Problem reports

**Report a problem** prepares a draft you can read and edit. UnodeAi sends no report automatically. **Open email draft** can put the report in your email app for you to send. **Open public issue form** opens GitHub, where you can paste and submit the report yourself. GitHub issues are public.

## Children

UnodeAi is a tool for professional use. It is not directed at children.

## Changes

If we change this policy, we update the date at the top.

## Contact

Unode Technologies Inc., Canada
support@unodetech.xyz
