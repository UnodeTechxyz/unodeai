# UnodeAi Privacy Policy

**Last updated:** 2026-12-24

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
| The provider you choose for reply suggestions | A limited amount of recent chat text, with secrets UnodeAi recognizes removed, plus a short instruction to suggest a reply. The text can include code or quoted passages. An API connection also receives the model name and its API key. **Claude CLI** and **Codex CLI** use their own sign-ins and plan quotas. UnodeAi supplies no API key to either CLI. Codex CLI also includes Codex’s own instructions and your personal Codex instructions when present. | Off by default. If you choose a suggestion model or CLI, UnodeAi can request one suggestion after the final answer while the message box is empty, provided the destination is allowed and the request has enough of its limit left. The suggestion provider can differ from your chat provider. |
| The automatic command reviewer (Claude CLI or Codex CLI) | UnodeAi sends the command, its working folder, the agent’s reason for the request, the sandbox setting, the folders the command may write to, paths UnodeAi recognizes or has verified in the command, for an eligible Codex script the workspace and session temporary folders its writes must stay in, and a short instruction for the review. Claude CLI uses your Claude plan and Codex CLI uses your ChatGPT plan through the CLI’s existing sign-in. UnodeAi supplies no API key. Codex CLI can also include Codex’s own instructions and your personal Codex instructions. | On by default under **Approve for me**, which is the default in Act mode, for eligible commands from Codex, Claude and OpenAI-compatible agents. UnodeAi checks permissions and existing approvals first. A command that UnodeAi recognizes as touching credentials or a personal CLI settings folder is not sent and goes to the approval card. The default uses Codex CLI if it already has permission to send data. A failed or timed-out review can retry once. A request that still needs your decision goes to the approval card. The first review notice names the reviewer. In **Security**, use **Choose reviewer** to pick Claude CLI or Codex CLI, or use **Turn off automatic review** for this project. |
| Claude Code or Codex | Your task, included files or context, and what the program gathers while it works. The program uses its own account and settings to connect to Anthropic, OpenAI or the provider set in the program. | When you use a Claude Code or Codex agent. Codex can also connect when you ask to load models from your account. |
| Codex's own image tool | Codex decides what its image requests send. | When you choose **Codex native** for an agent and turn on **Native image generation** (off by default). The agent needs permission to write in a trusted project and must be outside Plan mode. |
| Online actions in Claude Code | What the action needs, such as the text of a message or notification. | After you approve that action in UnodeAi. |
| Unode gateway, for live dictation | Up to 60 seconds of microphone audio, plus the API key and model name. | Only after you choose Unode dictation and press **Start**, with permission to send audio. **Stop** starts releasing the microphone before UnodeAi waits for the text. The text goes into your draft; you decide whether to send it. |
| Websites and search services | The page request or search words, which can include text the agent has read. Unode web search sends the query and your Unode API key to the Unode gateway. | When an agent with read access uses a web tool and your web settings allow it. Agent web access is on by default. |
| A website you let Codex read | UnodeAi sends an HTTPS page request to the site without sign-in information. The page address and any text UnodeAi returns from the page can go to Codex’s provider as part of the conversation. | **Allow reading from this site for this conversation** declines the command and lets that Codex agent ask UnodeAi to read public pages from the approved site during that conversation. Page addresses must have no query or fragment. Web access settings, Workspace Trust and the agent’s read permission still apply. |
| A web page you add with `@` in chat | A request for the page. If UnodeAi loads the page, its text can go to your AI provider with your message. | When you send a message with `@` right before a web address, even if web access for agents is off. |
| Websites a spreadsheet uses | Requests made by Excel or LibreOffice. The spreadsheet app decides what it sends. | When an agent recalculates a spreadsheet that fetches data from the web and your web settings allow it. |
| Services for prices, model lists and account balance | A request for the list or balance, with an API key where the service needs one. No chat messages or project files. Public reference prices are requested without a key. | Only to hosts you’ve approved. Requests can follow model selection, a connection test or a price or balance check. Settings can also request balances when it displays or refreshes eligible provider cards. Daily live price refresh is on by default. You can turn it off. Updating Unode or Roam reference prices is a separate action. |
| External tools you connect (MCP servers) | Basic connection details, and the information passed to a tool when it is used. | When UnodeAi connects to a server you allowed, when you test a connection, or when an agent you gave access uses a tool. |
| Sites that publish Claude Code and Codex | Requests to check versions, verify downloads or download software. No API keys, chat messages or project files. | UnodeAi can look up versions when you choose or check either program. On Windows x64, UnodeAi can also check for and download updates if you let it manage Codex. It can do that in the background if you turn on automatic updates. These requests go only to sites you allowed. |

After a reload, an eligible built-in workflow can resume at your first interaction. It can send its saved step to the assigned agent. That agent can start its CLI or request its selected provider under the usual permissions.

Pasting a built-in key on the Workbench’s **Connect** step saves it locally without testing it. In first-task setup, confirming **Create gateway** opens the model picker. With permission, the picker can send the key to the gateway to load the model list before you pick a model or start a task. Pasting or replacing a key on a card in **Settings > Providers** can test the model list and refresh prices for approved hosts.

Commands and other programs you allow can make their own network requests. When you open a link from UnodeAi, such as an account or **Add funds** page, your browser connects to that site. In first-task setup, **Unode** and **Roam** under **New here? Sign up** open their sign-up pages on `www.unodetech.xyz` and `ai.weroam.xyz`, and the install link for Claude Code or Codex opens the help page on `code.claude.com` or `learn.chatgpt.com`. UnodeAi adds no key, task or project content to these links.

When you select **Stop now**, or UnodeAi replaces an agent backend at turn start to apply narrower team-file permissions, local stop helpers can inspect process IDs, parent process IDs and, on Windows, process creation times to identify and check the processes being stopped.

## Where UnodeAi saves data

- **First-task setup** is saved in your editor's storage for that workspace: your task, the text you typed before picking a suggestion, the step you were on, the connection and model for each role, and models you picked recently. Keys are not part of it.
- Your editor profile stores two local yes/no flags for whether the sidebar was offered for a folder and whether you dismissed the ready message.
- **API keys** entered during setup or in provider settings are saved in your editor's secure storage. Values you type directly into an agent's environment settings can be saved in team files, so use setup or provider settings for keys.
- **Chats, task history and copies used to restore files** are saved in your editor's storage. Team settings and saved teams can also be kept in the project folder. With a remote project, some data may be saved on the remote computer.
- **Word text for a review.** To prepare the views you select under **Attach full Word text**, UnodeAi writes a temporary copy of the `.docx` file and its text indexes to your system’s temporary folder. It tries to delete them when extraction ends. The files can remain if cleanup fails or the editor stops unexpectedly.
- **Codex command approval rules** you save with **Always allow commands like this** are kept in your editor’s storage for that workspace until you remove them in **Security**. Rules for one conversation stay in memory.
- **Codex session temporary folder.** A Codex session with write access can get its own folder in your system’s temporary folder for scratch files. UnodeAi tries to remove it after it confirms the session has stopped. The folder can remain if that stop can’t be confirmed, removal fails, or the editor stops unexpectedly.
- **The UnodeAi output log** is kept by your editor on the computer where UnodeAi runs, which is the remote host for a remote project. UnodeAi writes diagnostic messages to it, which can include project paths and error text. Each time an approval is settled, with or without a card, it also adds counts: approval cards shown, how long the team worked and waited for decisions, and how many automatic reviews ran and how long they took. These counts contain no command text. UnodeAi does not send the log anywhere.
- **Claude Code tool-check timing** is saved with the assigned task’s record in your editor’s storage.
- **Managed Codex** keeps downloaded programs and update records in a separate store under `%LOCALAPPDATA%\UnodeAi\cli-store` on Windows x64. Normal agent runs use your configured Codex home. An idle update check uses its own empty Codex home.
- **Claude Code launch files** include private hook wrappers in a temporary folder and hook settings and MCP configuration under the agent's launch folder. UnodeAi tries to remove these files when it cleans up the session.

**UnodeAi: Reset Workspace State** clears the editor's records for the current project, including chats, task history, workflows, connected tool approvals and your first-task setup. It also removes the active team file and reloads the window. If UnodeAi can't confirm that the file was removed, it tells you and leaves the window open. Named saved teams, saved task batches, copies used to restore files, and files created or exported in the project can remain. Provider approvals stay in place. **Reset + clear built-in API keys** also removes saved keys for built-in providers, including keys used by other projects. To remove a custom provider's key, use **Settings > Providers**.

## Problem reports

**Report a problem** prepares a draft you can read and edit. UnodeAi sends no report automatically. **Open email draft** can put the report in your email app for you to send. **Open public issue form** opens GitHub, where you can paste and submit the report yourself. GitHub issues are public.

## Children

UnodeAi is a tool for professional use. It is not directed at children.

## Changes

If we change this policy, we update the date at the top.

## Contact

Unode Technologies Inc., Canada
support@unodetech.xyz
