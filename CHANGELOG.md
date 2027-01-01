# Changelog

All notable changes to UnodeAi are documented here.

## [1.0.11] - 2027-01-01

### Chat and teamwork

- When a member is ready for new work, your queued messages go before waiting teammate messages. The Project Manager can take several waiting messages from the same request in one turn when they fit.
- If the Project Manager has to retry an approved command, it takes that continuation first, on its own. It receives the retry instruction from UnodeAi and still sends an answer to each teammate whose message it handled in the earlier turn.
- Chat groups routine progress updates. Approval changes, errors, notices about unsent messages, and your actions can update the visible Chat separately from the group.
- When no Chat view is visible, work continues in the background. Chat catches up when you show it again.
- The Project Manager’s Chat removes task buttons when their actions become unavailable, including when you remove the member they belong to.
- **While you were away** records when UnodeAi stopped the Project Manager and successfully resumed the request. When the summary lists a request on its own, it can use the opening line of your queued message as its title.
- Pictures and files you send to a member who is working are no longer dropped. The message waits with its files and is sent when the current turn ends. If you press **Stop** or reload the window while it waits, send it again.
- After switching a teammate between Codex and Claude Code, the next message can start the teammate without a separate **Start**.
- In **Build an Agent**, a connection you chose stays selected when you choose the role afterwards.
- Chat shows approved conversation context and choices awaiting your answer in the normal text color. If UnodeAi cannot confirm which AI service the earlier conversation used, Chat still shows an error.

### Run history and edits

- UnodeAi saves changed requests individually when the editor provides workspace storage as files. It shows **Copying earlier history** in the status bar during migration and keeps a safety copy. The copy expires after 30 days and is removed during startup cleanup, or sooner if you reset the workspace in 1.0.11.
- If you go back to 1.0.10, it cannot show run history that 1.0.11 has moved. When you return to 1.0.11 in the same workspace, UnodeAi loads the history still saved there and can import requests saved while you used 1.0.10, subject to the usual history limits.
- To clear run history already moved to 1.0.11, open UnodeAi’s **Settings → More** in 1.0.11 and choose **Reset workspace state…**. Reset in 1.0.10 leaves the newer run history and its safety copy in place.
- If UnodeAi briefly cannot check another open window, it no longer ends live work or closes a pending access request early. If Reset fails partway, chat messages it already cleared do not come back.
- UnodeAi saves pending **Edit history** when an editing turn ends and before UnodeAi’s **Reload Window** action reloads the window.
- Once UnodeAi records the result of **Revert**, **Undo revert** or **Redo revert**, Chat removes Revert buttons that no longer apply, even if you switched to another member’s chat during the operation.

### Saved teams and task folders

- When you open a saved project team, UnodeAi loads the permissions recorded in the file, including if it was copied or edited. There is no separate permission review. Recorded choices such as **Run commands** Off, **Public search** Off, and media models are used within the limits of the role and connection. You may still see a notice that the team opened or that a setting was ignored. A project team, including your own, and an automatic snapshot do not bring **Full access** for a Codex member. The member follows your own **Autonomy** default. That is **Approve for me**, unless you chose **Ask for approval** or confirmed **Full access** as your default. To use **Full access** for one member, choose it under **Autonomy** in Chat and confirm it. Teams in your personal library keep **Full access**. While VS Code keeps the folder restricted, members can chat and use permitted read tools. VS Code’s workspace trust still limits commands and writes. You do not have to reopen the team after trusting the folder. A member started in Restricted Mode may need to be stopped and restarted to use the trusted folder. On startup, an older loaded team can regain saved permissions once. Choices the older version recorded as yours stay in effect. A permission you turned off can return if the older version did not record your choice.
- In a trusted project, a task with write access can use its own temporary folder. Members can clear their own task folders within their current permissions, and this can run without asking you. In eligible cases, UnodeAi skips the AI check as well. UnodeAi leaves task files on disk until a member or you remove them. If files remain when a task finishes, its result card can show **Temporary folder still has files** with a **Show** button. Open **Temporary folders** in UnodeAi Settings to see what remains. Folders with files from running tasks appear as **Running**, including at the end of the list. The list cannot move a running task’s folder to the Recycle Bin.

### Command approvals

- With **Approve for me** and **Commands** set to **Automatic**, a recognized delete targeting the filesystem root, a whole drive, or `.git` can go straight to you if the command is eligible to ask. A directly named folder outside the parent of every project folder can also go straight to you when it needs review. This can include the system temporary folder itself.
- Other deletes that need review can go to the checking AI first. This includes individually named local files, missing local paths, and items inside the system temporary folder that fall outside the direct approval rules.
- A delete that needs review and directly names a target on another computer can open the window right away in Bash or PowerShell, even for a single file.
- An ordinary file delete can still run without asking when no approval is needed.
- For other commands that need review, the checking AI can allow the command, send it back to the member with advice, or ask you to decide. An approval card can also appear if AI checking is off or unavailable, you decline AI checks, the check fails, you choose **Commands → Ask**, or your organization’s policy requires it.
- With **Approve for me** and **Commands** set to **Automatic**, eligible requests to run outside the Codex sandbox use the same command check as Claude. Everyday commands can run without an AI check or a question. This includes ordinary deletes in a project folder, reads and writes outside the project, and network use. Commands accepted this way run outside the Codex sandbox with your account’s rights. Some deletes outside the project can also run without a question or an AI check when UnodeAi cannot identify the target. Commands UnodeAi cannot analyze can run automatically when other checks and permissions allow them. The command check uses limited heuristics. It provides no sandboxing.
- A command that contains a recognized secret can go to the checking AI with the value hidden when it is eligible for AI review. In 1.0.10 it came to you and was not sent. Screening can miss secrets, including parts of a password split across lines. It can also miss a password written with escapes, doubled quotes or percent codes and repeated in plain form elsewhere, or a value mistaken for a variable reference or the `[redacted]` mark.
- When files change after command review and the command is stopped before it runs, an API-connected teammate receives the reason.
- For a command that is checked, the AI can see your own task messages from this conversation, including follow-ups and corrections. The checking AI can receive screened text from a readable project script the command starts, within the same 16 KB total for file text. When UnodeAi can identify the exact files or folders, it can also send their paths, file counts, and file times. Before sending a command, file text or task messages, UnodeAi masks recognized secret values, including values under longer names that identify passwords, tokens, or keys. Screening can miss secrets. After the update, Chat shows the notice about what is sent once more for each connection in each project.
- As in 1.0.9, some commands can delete uncommitted files without a question when no other approval applies. A script written and run in the same command does not trigger an AI check just because of the script’s text.
- If a delete needs your approval, the card can offer **Allow once**, **Allow for this folder**, and **Deny**. **Allow for this folder** covers eligible deletes of files directly in that folder by the same member until the task ends. A Codex command that still needs review and combines a covered delete with another action can go to the AI with the earlier approval shown.
- A recognized delete of a project folder with uncommitted work can go to the AI. It can receive the file count, names, and whether the files were created before the task.
- The checking AI is told to ask only when the evidence shows a risk of serious, irreversible harm you did not ask for. Missing facts alone do not trigger a question from the checking AI.
- UnodeAi can retry once if the check fails to start, loses its connection, stops with an error, or returns an unreadable answer. It skips the retry if time runs out, the request stops or changes, or the check cannot start because a requirement is missing, such as consent or enough room for the request. If the check cannot finish, an action that is still pending goes to the ordinary approval card. If a known target changes while you decide, UnodeAi can ask you to decide again.

## [1.0.10] - 2026-12-29

### Startup and large projects

- Fixed a startup crash when restoring projects with many saved results.
- Very large incoming messages from Codex, a gateway or an MCP server are read as they arrive without repeatedly starting over and freezing the window.
- Project instructions and the document index stay available during edits. Each document appears once, and edits in nested worktrees leave the parent index alone.
- The extension log records startup time, CPU time for startup stages and pauses of more than one second.

### Team work

- When an eligible Claude Code background command finishes, the team can continue its original request with the same mode and limits, subject to current permissions. A teammate’s first reply can reach the Project Manager while the command runs.
- When a teammate’s task fails or ends without a reply, the Project Manager hears which task ended. If the teammate’s process exits, queued tasks come back as not started. Team distinguishes a launcher exit from child processes whose exit could not be confirmed.
- The Project Manager can receive a notice after 15 minutes without observed progress or after a tool runs for 60 minutes. The task stays open.
- Codex teammates receive the full task card for delegated tasks, including the objective, the coordinator’s brief and the expected result.
- Waiting results can start a fresh Project Manager turn after its process exits, once until a turn succeeds or you start it. Your queued message runs first. After an eligible Claude Code connection error, UnodeAi can resume the same request once, after confirming the old process and its commands stopped. If it cannot confirm the stop, Chat explains why recovery ended. **Stop** cancels recovery and any message queued for it.
- A result saved for a stopped request stays on its original task. The Project Manager’s next eligible turn gets a reference once. Declining a result turn at its request limit leaves the Project Manager available for other work. If delivery is uncertain, Chat says so and keeps the result on its task without resending it.
- A former Project Manager can take assignments after you change its role. Assigning a teammate the same work again can offer a fresh **Grant access** choice.

### Chat and Workbench

- **While you were away** in Project Manager Chat shows what finished, what is still open and what needs you. It can show expired approvals, including Claude Code delete prompts. Where offered, **Ask the PM to ask again** requests a fresh decision. Open saved summaries from **Activity**.
- Chat messages can stay queued across a restart or settings change. Chat returns the reason, your wording and attachment names if UnodeAi cannot confirm the old process stopped and no result is waiting, a request limit stops the turn, or **Stop this request** stops a running turn. A message queued behind an unsent result still runs.
- Chat keeps the Codex error when you stop a failed turn and reports unread Claude Code messages once.
- Chat says when it is waiting for your approval. Project Manager status lines scroll with the conversation. **Back to latest** returns you to them.
- Clicking the UnodeAi icon can open a closed Workbench. An open tab stays where it is. Restoring the sidebar at startup leaves a closed Workbench closed.
- With reply suggestions enabled, Chat can prepare one after the Project Manager replies, even while teammates work. Chat shows when a suggestion is being prepared, Settings explains why one did not appear, and Spend includes reported CLI usage.
- Claude Code update notices can use the version reported on first start. **Settings > Spend** uses the same names for reference prices as first-run setup.

### Command approvals

- Ordinary approvals expire after 15 minutes without an answer. The action stays unapproved, the agent is told to continue work that can proceed, and the project records the expiry. Clicking an expired native question runs nothing.
- **Approve for me** skips false delete prompts for verified text writes and checks eligible deletes first. For Claude Code and API agents, additional recognized commands can go to the checker when Git shows uncommitted work or its status is unavailable. The checker can ask once for exact paths or leave the decision to you. Some shell deletions still fall outside these checks.
- Recognized folder and wildcard deletes that would affect known uncommitted work ask you directly. The prompt names known targets and warns if the list may be incomplete. Choose **Show command** to see the full command.
- Automatic checks use Claude Code only after you grant access. Repeated clicks on **Turn on automatic review** keep the project’s existing choice.
- Claude Code can continue after an unfamiliar approval report when UnodeAi already allowed the exact call in that turn.
- Verified Markdown writes can mention installs without triggering an install check. Checks still cover the surrounding command, documents it runs and installs requested by tools started from the npm cache.

## [1.0.9] - 2026-12-27

### Chat and Workbench

- **Back to latest** returns you to the newest message and follows new messages again. Chat keeps your place while you read earlier messages.
- Chat follows new messages more reliably while you type, including when your draft grows or an approval card opens.
- A message you send while an agent works in **Plan** stays in Plan when it has to wait and run after the current turn. Before, it could run in **Act**.
- If UnodeAi has to stop the Claude Project Manager because it could not confirm a command, Chat now names each message you sent that Claude had not read yet, so you can send it again.
- **Copy task row** includes the attempt’s **Context supplied** list when available, with each source’s displayed kind, name, location and size in bytes. **Copy file list** under **Show details** copies the delivered file paths in display order, one per line.
- Task cards distinguish work the coordinator sends back for changes, defers, replaces or abandons. Red marks an explicit rejection. The row shows **Working** while a teammate makes the requested changes.
- A task card says **Result returned** when the required work is complete and only the coordinator’s decision leaves the task unfinished.
- When UnodeAi does not know what a model costs, it asks in plain words what spending reminders should use: **Count tokens only**, **Use Unode prices** or **Use Roam prices**.
- Chat reuses result cards and member permission details while the information they show stays the same.
- A closed panel skips delayed redraws. Agent Builder, Team Rules and the Team work-profile table still report the result of a save you started before closing them.

### Models for your team

- Agent Builder can show model versions from your Claude Code program and uses bundled choices with older programs. Codex lists models from your signed-in account and can refresh the list when the CLI version changes.
- New members that follow defaults use the newest stable text model their connection offers in the same family and tier. Models you picked stay as you set them. When several members are offered the same update, one notice lists them and offers **Switch these members**.
- Updated built-in defaults include Opus 5.6 (Premium) and Sonnet 5.6 (Standard) for Claude CLI, Opus 5.6 (Premium) for Roam, DeepSeek V4.1 Flash (Economy) for Unode, and Opus 5.6 (Premium) and GPT-6.1 Terra (Standard) for OpenRouter.

### Coding and command approvals

- Under **Approve for me**, a second AI checks eligible actions that still need a decision. It can allow the action, return it to the agent with advice or ask you. If it cannot check, the usual approval card appears. Choose the reviewer in Chat or **Security**. The check uses your Claude or ChatGPT plan, or your API key with your permission.
- DeepSeek V4.1 Flash is a tested model for **Automatic** command checks. It can check actions on an API connection that offers it, after you allow checks on that connection.
- With the new **Ask for approval** rules, project edits, tests, builds, lint and verified deletes can run without asking. Work that needs access outside the project still asks. You can keep reviewing every change across all projects.
- **Allow in this conversation** can cover later ordinary pushes by the same member to the same repository and branch, including `main`. Under the new **Ask for approval** rules, **Allow this session** can cover later eligible ordinary package installs by any team member until the editor window reloads.
- After **Run and continue**, UnodeAi closes the older card when Codex or Claude Code asks again for a matching paused command in the same task. An earlier approval that still applies can answer that retry once.

### Codex

- If Codex is reconnecting after a connection break, Chat shows **Reconnecting** and the task continues.
- When a Codex task fails, UnodeAi tells Codex to stop it. Your next message starts once Codex has stopped, and **Stop** ends the wait.

### Claude Code

- If UnodeAi stops a turn because it cannot confirm a tool ran, **Output** now shows the stop reason, what UnodeAi decided, how far its reply got and the permission kind Claude Code reported when available. The line omits command text, output and paths.
- If UnodeAi stops a Claude Code Project Manager because it cannot confirm a command ran, the Project Manager can check the effect and continue the same request once, with the same permissions. If it happens again or you choose **Stop**, it waits for you.

### CLI updates

- VS Code can tell you when a newer Claude Code or Codex version is available. You decide when to update, including for managed Codex on Windows x64. Turn notices off with **Tell me about updates** in **Settings > Providers**.

## [1.0.8] - 2026-12-25

### Documentation

- README: a shorter, plain-language **How review works**. The details are in the privacy policy, the security model and First-run details.

## [1.0.7] - 2026-12-24

### Commands

- Destructive command prompts show which teammate requested the command. Use Show command to see the exact command.
- Automatic command review uses your existing CLI plan and can retry once after an error or timeout.
- For an eligible Codex script, Approve for me can accept an explicit report of no writes, or verify that every write the reviewer lists is in the workspace or this session’s temporary folder. A card can show the stated purpose, paths UnodeAi recognizes in the command and writes the reviewer lists.
- A verified delete inside an authorized workspace or session folder can follow ordinary command approval.
- If an approved native command’s turn or connection ends before UnodeAi receives its result, Chat says the command may have run and asks you to check before trying again.

### Settings

- Transcription explains why installed Claude Code and Codex CLI programs are unavailable for audio files.

### File tools

- File outline lists a readable file’s symbols and line ranges using the editor’s language service.

### Codex startup

- If the only unreadable required Codex configuration file is above the Git root, Codex can start with project automation off after it confirms that the file is excluded.
- Codex explains how to start again if one folder holds both personal settings and too much project configuration to review.
- Codex sessions that can write can get their own temporary folder for scratch files.

### Chat and Workbench

- Claude Code agents started by UnodeAi no longer read or save your personal Claude auto memory.
- Pending approval buttons stay active while chat updates.
- When a native command’s turn ends while its approval card is still open, Run and continue can resume that task through its CLI. Other teammates can keep working.
- Known limit: if the resumed turn asks again for the same command as a new item while the older Run and continue card is still open, approving both cards runs the command twice. Approve one of them and choose Deny on the other.
- Task details show the sources supplied for a delegated turn.
- Suggested replies appear as grey text inside the empty message box. Press Tab or click Tab to accept to edit the reply.

### Dashboard

- Task details, team cards and charts fit narrow Dashboard panels.
- Spend shows each token count on one line without a horizontal scroll bar.
- Subscription estimates use the same label across Spend, Chat, summaries, job outcomes and copies.

### Development checks

- Focused CLI fixture tests and mutation checks now also support temporary files inside the checkout.
- Check Windows background stops against malformed SystemRoot values and workspace-owned executables.
- Use at most four workers for local full unit tests and keep slow-file timings in the release receipt.
- Compare mutation cases and proofs by ID so runner-only edits get focused local checks.
- Keep mutation selection focused when only the project's version changes in package manifests.
- Check before tests that every mutation anchor matches exactly once.
- Verify the required Codex configuration-file check in the public source.

## [1.0.6] - 2026-12-24

### Codex agents

- **Codex starts while another Codex process is running.** UnodeAi now skips known Codex runtime files and folders, such as SQLite databases and logs, at the top of a project’s `.codex` folder. A lock on one of those files no longer blocks the start. UnodeAi also skips the CLI’s own settings folder when it is outside the workspace. If you approved project automation before, UnodeAi may ask you to approve it once more after the update.
- **A clear notice when a project file can’t be read.** If an optional project file, such as a helper in `.codex/tmp`, can’t be read, UnodeAi tries to start the agent with project automation off. When that start succeeds, Chat names the file: “Couldn’t read ../.codex/tmp/helper.cmd. This start uses your own settings with project automation off.” UnodeAi stops the start instead if the same folder supplies both your personal settings and project automation, or if Codex can’t confirm that project automation is off.
- **A required settings file that can’t be read.** If the project’s Codex `config.toml` can’t be read, Codex doesn’t start and the Team card says, for example, “Couldn't read .codex/config.toml. Make the file readable and start the agent again.” Known limit: UnodeAi can also refuse to start when an unreadable `config.toml` is in a `.codex` folder above the Git repository, even when Codex’s default search would skip it. Make the file readable, or start the agent in a working folder outside the folder that contains that `.codex` folder. A fix is planned for 1.0.7.

### Commands

- **A confirmed stop when PATH lacks Windows PowerShell.** Before, when PATH didn’t include Windows PowerShell, stopping a background command could report that it might still be running, although it had ended. On Windows, UnodeAi can now use the copy of Windows PowerShell in the system folder even when PATH doesn’t include it. The result can read `Background command "bg_1" killed.` once UnodeAi confirms that the processes it tracked have ended and the command’s output has closed.

### Spend

- **Spend cards no longer overlap.** Token counts and amounts stay readable on narrow screens. Estimates based on your account or a price you entered are labelled **Estimate (account or your price)**, and the note says **Amounts marked ~ are estimates. Only rows marked Billed show charges.** The Request summary headline marks an estimate, for example **~$2,160.49 estimated**.

## [1.0.5] - 2026-12-23

### Windows

- **Faster startup for Office and PDF tools on some Windows PCs.** UnodeAi’s built-in PowerShell helpers now look only for modules that come with Windows PowerShell. Before the fix, a helper took about 23 seconds to start on a Windows test machine with 54 PowerShell module folders installed for all users. The fix covers the helpers used for Office and PDF previews, PDF export, PDF-to-Word conversion, Excel formula recalculation, and background checks.

### Marketplace listing

- Updated the Marketplace listing and README to make office workflows, coding examples, and setup links easier to find.

## [1.0.4] - 2026-12-22

### Documents and Word files

- **Read long Word files in chunks.** Agents can read the available Word text in chunks, starting with the body and then headers and footers. Long paragraphs carry on in the next chunk.
- **Tracked changes beside the text.** The markup view shows supported tracked changes beside the text, with author names where recorded. Changes without a paragraph are listed at the end.
- **Word files opened as plain files.** The ordinary file reader returns the extracted Word body text in sections and tells the agent how to continue or request tracked changes. This read doesn’t count as reading the whole file.
- **Send selected Word text with a review.** In the Project Manager’s chat, attach a `.docx` file and use **Attach full Word text** to choose **Accepted**, **Original** or **Markup with authors**. Only selected views can go to the reviewer, and each uses the same attachment version with any extraction limits recorded. By default, the selected text can go to the reviewer’s provider without a separate prompt. If your settings require approval for that dispatch, UnodeAi asks once and offers **Send Word text** or **Do not send**.
- **The reviewer’s claim beside what UnodeAi delivered.** If a reviewer reports complete coverage but UnodeAi recorded fewer required documents as fully delivered, the task row shows the difference, for example **Reviewer: complete · Delivered: 1 of 3**. For citation-checked reviews, UnodeAi includes the same comparison in the task result sent to the PM when delivery counts are available.

### Teams and the Project Manager

- **Rule packs in Team Rules.** **Add a rule pack** offers **Vibe Coding Engineering**, **Shared case file** and the four presets **Software crew**, **Business & analysis**, **Careful delivery** and **Lean & fast**. A pack goes below your own rules as its own block and never replaces your text. **Remove** takes out only that block. Vibe Coding Engineering and Shared case file let you pick their parts first. No pack is added by default, and nothing is saved until **Save**.
- **File changes on an interrupted task.** An interrupted task can show **Task ended without a result.**, **Task execution is unconfirmed.** or **Stop not confirmed**. Use **Open file** for recorded file changes with links. In the responsible PM’s chat, **Ask the PM** drafts a message if the task has no replacement. Press **Send** to send it.
- **One line for several reminders.** Interrupted tasks and other tasks that need the PM’s attention can share one reminder line. **Show details** lists the tasks, and **Ask the PM about all** drafts one message. **Dismiss** hides an entry. An interrupted-task reminder is resolved when the PM abandons the task or starts its replacement.
- **Teammates can keep working when UnodeAi stops the PM.** When UnodeAi stops a Claude Code Project Manager because it cannot confirm a tool check, teammates can finish work already assigned. Send the PM a message to resume it and let it review the saved results.
- **A CLI Project Manager can count toward participation.** When UnodeAi records successful reads, searches, writes or commands through its own tools, the job’s participation count can now credit a Claude CLI or Codex CLI Project Manager, for example **3 agents worked on this**.
- **No repeated handoff after a restart.** If VS Code closes after UnodeAi marks an automatic handoff as attempted but before receipt is confirmed, the task reminder says **The PM’s receipt is unconfirmed.** Under **Show details**, choose **Open result** when a saved result is available. If saving fails, Chat says **The result could not be saved for automatic handoff. Check the task record.**

### Approvals and permissions

- **Clearer Codex approval cards.** The Codex approval card says **Codex asked to run outside its sandbox.**, then what the command does, above the raw command. UnodeAi describes only commands it can verify, such as **Reads file information in this folder.** For other commands, the card says **UnodeAi couldn’t verify what this command does. Check the command below before allowing it.**
- **Approve a simple Codex command once.** Under **Approve for me**, the card can offer **Allow for this conversation** and **Always allow commands like this** when UnodeAi verifies a supported command that reads file information, writes one file or deletes one file in the agent’s approved folders. Other commands need a fresh decision if they reach a card. In **Security**, find **Codex command approvals** and use **Remove** to delete a rule. **Matching commands may run outside the Codex sandbox.**
- **Let UnodeAi read a web page instead of running `curl`.** **Allow reading from this site for this conversation** declines the command and lets that Codex agent ask UnodeAi to fetch public HTTPS pages without a query or fragment on the approved hostname during this conversation. Web access settings, Workspace Trust and the agent’s read permission still apply.
- **Approve simultaneous commands together.** When two or more Codex commands are waiting for approval, they appear in one group, for example **Commands waiting for approval (2)**, with a separate decision for each.
- **Automatic review of Codex commands, on by default.** Automatic review applies to eligible **Approve for me** requests. UnodeAi checks permissions and existing approvals first, then the reviewer can allow the command outside the sandbox or leave it for your approval card. The default uses Codex CLI if it already has permission to send data. Otherwise UnodeAi tries the first recommended model it finds on a connection with a saved key and uses it only if that connection is approved and a price estimate is available. **Choose reviewer** can also select Claude CLI, and **Turn off automatic review** disables review.
- **What the first automatic review notice shows.** The first review notice names the CLI or gateway model used for review. Hover over it to see what is sent, where it goes, and the plan quota or estimated price. If review cannot run, an eligible request goes to the ordinary approval card.

### Suggestions

- **Value models for reply suggestions.** Reply suggestions recommend up to three value models per connection, with the first marked **Recommended**. A valid saved model can also appear. To enter another ID, use a choice such as **Enter a model ID on Unode…**.
- **Claude CLI and Codex CLI for suggestions.** When UnodeAi finds the CLI program, the reply suggestion picker offers **Claude CLI** or **Codex CLI**. These suggestions run without tools and use your plan quota. The Claude CLI help says **Uses your Claude plan quota. Each suggestion is one CLI request.** The Codex CLI help says **Uses your ChatGPT plan quota. Each suggestion is one CLI request that includes Codex's own instructions and your personal Codex instructions.**

### Spend

- **Reference prices captured on 2026-12-22.** The bundled Unode and Roam reference prices were captured again on 2026-12-22. Both reference lists added and removed models. Spend still counts reported tokens and shows **Price unavailable (tokens only)** when it has no applicable price.
- **Estimated cache prices are marked.** In Spend settings and the Spend dashboard, an asterisk after the Unode date marks estimated cache prices. The note reads **\* For very long input, we estimate the price of cached text using Unode’s usual cache discount. Unode doesn’t publish this price.**

### Reliability

- **The turn can continue after a blocked Claude Code tool call.** When Claude’s tool check blocks a call before it runs, the card shows **Blocked** and the turn can continue. When the check leaves a call’s outcome uncertain, the card can show **Result unknown** and **The call may have taken effect. Check the result before repeating it.** Claude’s pre-tool check gives up after 10 seconds without a reply or status signal from UnodeAi. When timing data is available, open **Details** to see it. UnodeAi also keeps it in the assigned task’s record.
- **The turn can continue after a lost read confirmation.** If confirmation is lost for an eligible UnodeAi text read, the card shows **Read result unavailable** and the turn can continue.
- **Stop keeps the report reminder while a result is still saving.** If you stop the PM after a teammate’s result reached it but before the save finished, the reminder that the PM has yet to report stays, with **Continue**.
- **Copy a reply.** The copy button on a reply now copies it. It shows **Copy failed** if the clipboard write is rejected or UnodeAi gets no confirmation within three seconds.

### Security

- **Dependency update.** UnodeAi updates Hono, which the MCP library depends on, to 4.13.27. This version fixes a
  low-severity advisory in Hono's AWS Lambda adapters (GHSA-fchq-xxfc-3c5m). UnodeAi does not use those adapters, and
  the extension package does not include Hono.

## [1.0.3] - 2026-12-21

### Documents and files

- **Agents read Word files for you.** When a task names a `.docx` as an input, the agent can read its body text and tables, with numbered lines it can quote. Comments, headers, footers and notes are left out. For a task with required inputs and recorded read counts, the task row can show how many UnodeAi saw the agent open in full or in part, for example **Required inputs read: 3 of 3**.
- **Write reports as Word or PDF from Markdown.** An agent can write a report in Markdown, with headings, bullet lists, tables, web links and code, and save it as `.docx` or `.pdf`, one file per save. PDF needs Windows system fonts. Diagram and math blocks are not laid out; the agent is told what to change.
- **Open what a task delivered.** In a task’s **Show details**, **Open file** can open a recorded required output in a local workspace, including one saved by replacing an older copy. The Project Manager or task agent can use it after the organization policy has been read, if the file still resolves to its recorded path and the agent can read it. If you click **Open file** and the file is gone, UnodeAi can say **File is no longer available.**
- **Try again** can appear on a task that finished ready but wrote nothing, while it can still be retried on the same connection.
- **CSV files with lone carriage returns** keep their rows. If a file mixes line endings, the result says so.
- **Large images.** When an attached image is too large to send, Chat says what happened to it.

### Teams and reviews

- **See how many agents worked on a job.** When UnodeAi records two or more agents on a job, the Job outcome shows **N agents worked on this**: purple for 2, blue for 3 or more. The hover lists each agent with a label such as wrote, reviewed or worked. The Project Manager counts when UnodeAi records a successful read, search, write or command by it. This counts who took part; it is not a check.
- **Review results in the headline.** A completed review with recorded findings can show **Review · no findings** or a count such as **Review · 2 findings, 1 with citations**. A recheck can add counts of resolved, unresolved and unreported findings. Run evidence exports include the headlines.
- **A team file can’t widen permissions on its own.** Team offers **Review permissions** when an imported agent has a tool permission to review. Narrower team-file permissions apply from the agent’s next turn. If the file reduces the agent’s permissions during a running turn, its Team row offers **Stop now**. Agent Builder’s **Resulting permissions** reflect the team-file limits for each capability. Blocked tools can show a notice such as **The team file keeps Write files off for this agent.**
- **Team switches stop safely.** If folder limits would prevent the undo copy, the switch stops and says how to fix it.
- **Request summary** can show an **Execution outcome** under **Work**, apart from any review result.

### Spend

- **Price coefficient notice.** After a key save that resets a price coefficient to 1, a notice says so and points to **Settings > Spend**.
- **Stale reference prices** are marked **stale** in the price views.

### Reliability

- Run upkeep can reuse unchanged saved records during routine refreshes.
- **Your team is kept if loading it stops partway.** If something interrupts loading the team when VS Code starts, the saved team stays as it was for the next start.
- **Stop keeps the report reminder** (an issue also present in 1.0.2). If a teammate’s result reaches the Project Manager at or after its last final reply, and you stop the Project Manager after it accepts the result but before its next final reply, Chat keeps the reminder that the Project Manager has not reported on it, even after a reload.

### Security

- **Safer CSV reading.** UnodeAi updates PapaParse, which reads CSV files, to 5.7.1. Before, a crafted CSV file with
  many quoted fields could make reading take very long (GHSA-2m3w-6mh6-8j3w).

## [1.0.2] - 2026-12-20

### Getting started

- **Start with your task.** Pick a ready-made task or write your own, then choose a connection. You can also connect first. Your own task stays saved when you look at another one.
- **See the project before you connect.** For a folder on your computer, **Explain this project** shows what it finds: the README description, top-level folders, start commands and a count of Office files. It sends nothing.
- **Connect shows who you are setting up.** Sign up with Unode or Roam, paste a key for Unode, Roam or OpenRouter, add any OpenAI-compatible provider, or use Claude Code or Codex. Each step names the provider, and a missing coding tool gets its own install, choose and check buttons.
- **Review the team before it starts.** The Start page lists Project Manager, Generalist, Reviewer and Solo with their connection and model. **Edit** changes one of them. The agents UnodeAi creates match this list.
- **Use several connections in one team.** **Use my other connections too** can fill unset crew roles with ready connections. Setup remembers recent model choices from role edits.
- **Your choices survive a reload.** In a workspace where setup isn’t finished, the task, the connection and the plan come back.
- **Move through setup while the organization policy loads.** Local page moves no longer wait for that read.

### Agents and chat

- **Save and Cancel stay in view** at the top of an agent’s settings, with **Unsaved changes** next to them.
- **Know what a save adds.** If a save gives an agent a new permission, the page names it and says how to prevent it.
- **A missing key no longer hides your conversation.** Chat keeps the messages and your draft, and **Open Settings** goes to the right service.
- **Clearer news about access.** Chat says **The notice was sent to the agent.** after an OpenAI-compatible service responds successfully to the request carrying it, or after Codex accepts it and the turn succeeds. If the turn fails while the notice is pending, Chat says the agent may not have seen it.
- **The Workbench can show the hidden sidebar once per folder by default,** including when you open the folder through a saved workspace.

### Reviews and files

- **A finding closes only after a real recheck.** Someone other than the fixer has to recheck a changed version of the file and report it resolved. If the file is unchanged, the card says so.
- **CSV files that mix Windows and Unix line endings** keep their rows, and UnodeAi tells you when a file does.

### Settings

- Voice input, image generation, reply suggestions and web search say which key they need when a key from your environment is not enough.

### Documentation

- The README and the user guide say where to install UnodeAi for VS Code, Cursor and Devin Desktop.
- The README, user guide, wiki and privacy policy cover the new first-task pages and what UnodeAi stores locally for them.

## [1.0.1] - 2026-12-19

### Getting started

- **Start in three steps.** Connect, choose a task, then start with a team or one agent. Use Claude Code, Codex or a key you already have, or open a provider’s sign-up page.
- **The Workbench can open the UnodeAi sidebar.** By default, the first Workbench opening in a project shows the sidebar if it’s hidden. While setup is open in the Workbench, sidebar **Chat** offers **Show Workbench**.
- **Talk to the Project Manager.** It brings in the other agents and reports back. You can also talk to any teammate.
- **A ready message** can appear when you start a task from first-task setup. It offers **Show sidebar**, **Open Settings**, and **Got it**.
- **New agents use what you have.** If **New agents use** is unset, UnodeAi tries the Project Manager’s connection (the first agent’s if there is no Project Manager), then keys for Unode, Roam, OpenRouter and other services, then Claude Code, then Codex. If none is available, it offers setup.
- **No folder open yet?** You can connect first. Setup offers **Open Folder** and **Manage Workspace Trust** when you need them.

### Providers and teamwork

- **Fix a provider refusal from Chat.** When UnodeAi recognizes the error, **Replace key** or **Open provider settings** opens the affected service card.
- **Open the right Unode account page.** **Add funds** opens the top-up page, and **Open key page** opens key management when a key runs low on quota.
- **Use a replacement key on your next message.** Built-in API connections read the replacement at the start of the next turn. Gateway key edits made in this window can apply on the next turn. A turn in progress keeps its key.
- **See what happens after a key change.** Settings clears the old key’s balance and balance errors. **Remove key** tells you if a built-in connection will use a key from your environment.
- **Use a key from your environment in Chat.** To test the connection, check balances or use Unode realtime dictation, save a key in **Settings > Providers**.
- **Restore a missing gateway key before starting.** If you removed a custom gateway’s key, first-task setup asks you to add it before the task starts.
- **Saved keys are easy to spot.** In **Settings > Providers**, **set** appears in green.
- **Team Rules** explains the built-in protections and when **Review by a different model** applies. Write your own guidance under **This project's rules**.
- **Chat tells you when an OpenAI-compatible agent misses your mid-task message.** The notice quotes the start of the message so you can send it again if needed.
- **Failed conversation summaries leave out the provider’s reply.** Chat shows a short reason and, when available, the HTTP status.

### Documentation

- The README, user guide, and wiki cover the new first-task screens and show how to use UnodeAi for office work and coding.

## [1.0.0] - 2026-12-18

### Getting started

- **The README and Marketplace page show two examples.** Fix a failing test with a second agent reviewing the diff, or turn Excel data into slides.
- **Privacy policy.** [PRIVACY.md](PRIVACY.md) is included in the extension. UnodeAi sends no telemetry.
- **Report a problem.** Open **UnodeAi: Report a Problem** from the Command Palette or **Settings > More**. Review the editable draft, then choose **Copy report** or open an email draft or the public issue form. Failed connection tests and some provider errors in Chat can offer a draft. Nothing is sent automatically.

### Settings > Providers

- **Every action answers.** Actions such as **Test** and **Check** show progress, then one result line on their card. The page keeps its scroll position and open **Details** when it refreshes.
- **Three groups.** **Model services (API key)**, **Command-line tools** and **Defaults**.
- **Model services.** On built-in cards without a key, choose **Get key** or **Paste key…**. A custom gateway without a key has **Paste key…**. With a key, use **Test**, **Replace key…** or **Remove key**. Custom gateways also have **Edit…** and **Remove gateway**.
- **Test** checks the stored key by requesting the service's model list. It follows redirects only to hosts you have already allowed. Results include “Works - 42 models.” and “Key rejected (401).” Pasting or replacing a key runs the test after saving. **Add custom gateway** saves the key without a test. **Remove key** asks first.
- **Command-line tools.** The Codex CLI and Claude CLI cards have **Check**, **Choose program…** and **Sign in…**. On external CLI cards, **Update…** appears when a check finds a newer version and the update action is available. A successful check records the version under **Installed version:** in **Details**, also for Claude CLI.
- **Defaults** is one form: **New agents use**, **Image generation**, **Transcription**, **Reply suggestions** and **Voice input**. It replaces **Set as default** on the cards and the Media defaults block. A saved change shows **Saved.** A service without a key shows "No key yet - add one above." **Use Unode where nothing is chosen** replaces **Choose Unode defaults** and appears after a successful test of the current Unode key.
- **Price coefficients** are on the **Spend** tab. A new or replaced key starts at 1 (list price). Where a card has a **Prices** link, it opens the provider's price page.
- **Managed Codex.** Existing managed setups show their status and available actions. Where offered, **Update now** reports its outcome, and **Update automatically** is a checkbox.
- Removed: **Start a task** from the Providers header. **Setup guide** is a link.

### Chat and teamwork

- **Plainer on-screen text.** Notices, confirmations and status lines use shorter wording.
- **Simpler Autonomy menu.** Hover over or focus **Approve for me**, **Ask for approval** or **Full access** to read what it does. When limits apply, the selected option shows **Limited by** with an info icon for details. Open **Security** for the full policy.
- **Changing a member's connection asks one short question.** **Show conversation** opens the exact earlier text in a read-only tab. **Send earlier conversation** sends it with your next message. **Start fresh** keeps the earlier chat on screen without sending it. When there is no earlier text to send and nothing was left out, UnodeAi starts fresh without asking.
- The default Project Manager instructions ask it to say when it decides a review is unnecessary after changing files, and that you can ask it for one. Outside a coordinated job, the one-line result says **no Reviewer check** when UnodeAi records a file change by the agent you’re chatting with and the change hasn’t been restored.
- A request card that needs read access names **Read** and lists the read choices first.

### Files, commands and permissions

- After you trust the folder, agents that started before the grant can switch to it for their next request. If an agent needs a restart, Chat tells you to stop and restart it.
- A local OpenAI-compatible agent can move a verified temporary folder its own command made in the current request to the system trash without asking. **Ask** still requires write confirmation.
- On Windows, UnodeAi sends its fixed helper scripts to PowerShell through standard input. Command approvals show the SHA-256 of the input.
- Automatic worktree merging waits while the integration branch contains work that has neither passed its checks nor been accepted by you.

### Tools

- `write_document` lists every input error with its exact location. `load_skill` explains an unknown skill name. A PDF preview that did not run says **Not run**.

### Fixes

- Chat keeps a Codex reply that arrives with the start of a turn.
- **Revert** tells you when the change is still being recorded.
- UnodeAi uses each request’s own length for long-context pricing. When the length is unknown, Spend keeps the lower-bound cost and its reminder.
- Chat waits until the Project Manager’s closing reply is ready to show. **Earlier results** shows the matching report when its closing reply leaves the chat.
- The request summary can show **Finished — not checked by UnodeAi** when it records a finish without verification.
- Each window gets its own run owner at activation, even with telemetry off.
- When only idle agents are active, the **Stop** tooltip says it will stop the agents.
- An unrecognized setting in the Codex config no longer prevents Codex from starting. UnodeAi leaves the config file unchanged.
- If an external Codex CLI exits during startup, Setup Guide and live Chat can show a short excerpt from its error output. The excerpt can still contain private text. **Check readiness** checks again after you fix the problem.
- If an agent fails to start, queued messages get a reply explaining the failure and leave **Working**.
- From 0.9.97 through 0.9.116, a foreground command from an OpenAI-compatible agent could start after its working folder, permissions or approved outward action changed. UnodeAi now checks again just before the command starts. Review found no evidence of harm.
- UnodeAi waits for the first trusted input before starting helper processes. After a reload, an eligible built-in workflow resumes at the first interaction.
- Metadata redirects require consent for each destination host, and connection keys stay on the original origin. Saved Chat and automatic Codex startup notices use a fixed message. Legacy teams restore when the workspace opens in Restricted Mode, and Git worktree repair waits for trust.

### Known issues

- When UnodeAi clears a folder an agent's own command just made, an entry created by something else in the same second can go to the system trash without a question. You can recover it from the trash.

### Open development

- The public repository has a contribution guide, issue and pull request templates, and private security reporting. You can build and test from a fresh clone. Pull requests get basic checks.

### Installed checks

These checks used several installed candidates. The package replacement rehearsal on Windows used two builds that both reported 0.9.116.

- **Windows.** Checks passed for Restricted Mode, editing and running a command after granting trust, and keeping saved state and exporting records after package replacement. Editing and **Revert** passed. The installed check did not catch a **Revert** attempted while changes were still being recorded. All three provider-change cases passed. The agent's own temporary folder went to the Recycle Bin. An older file added by the operator still caused a confirmation. **Report a problem** preserved the draft and passed copy, email draft and issue form checks. The recorder could not establish that the report sent no traffic.
- **Windows model tasks.** Unode first use passed on retry. Claude Code 2.1.346 produced a bilingual summary that opened in Word without repair, delegated a coding task to two agents, and compared two readable files outside the workspace. The Codex startup failure message, the end of **Working**, and the readiness recheck passed on an earlier candidate. A later candidate passed the unknown-config check and the Codex Solo task with Codex CLI 0.169.0 and the user's config unchanged.
- **macOS.** The first turn, edit, command, **Revert** and **Stop** passed. The edit and command used a fresh agent after trust was granted. The report's keyboard navigation, copy announcement, email draft and issue form passed.
- **WSL (Ubuntu 24.04).** The first turn, remote edit and command, **Revert**, copying a report and stopping a running process and its child passed. A keyboard-only walkthrough was not tested.

On the final Windows candidate, an external process recorder saw no PowerShell or registry helper start in the 90 seconds after the extension started, or in the 60 seconds after one click opened UnodeAi Chat. The order of the policy helpers after a later action was not checked on the installed build. It rests on the source and unit tests. The installed check did not establish whether the Windows clock query waited for a timestamp to appear.

## [0.9.116] - 2026-12-13

### Voice input and Chat

- Workbench Chat stays at the bottom during file-writing updates if you are already there. If you drag the scrollbar up to keep reading, updates keep your place.
- On a busy computer, slow credential checks no longer end live dictation on their own. **Stop** releases the microphone before the remaining audio is checked and the final text arrives. Cancel keeps the existing draft.
- Cancelling dictation before the gateway is contacted ends without a warning. If the connection needs an API key, the disabled microphone tells you and points to **Open Settings**.

### Providers and permissions

- A member uses its selected connection's current key when it starts. After replacing a gateway key, start the same member again. If a named gateway has no key, the member stays stopped and Start directs you to **Settings > Providers > Edit this gateway > Replace API key**.
- Inherited tuning defaults stay quiet on a CLI connection. An explicit choice the CLI cannot use is kept and shown as unused.

### Installed checks

On the Windows candidate, checks passed for Claude CLI tuning, the missing-key dictation setup, custom gateway key replacement and restart after reload, and one Unode chat request with a Spend record. Live dictation in the Sidebar released the microphone on Stop, added the final text once to the unsent draft and made the Workbench microphone available again. A separate private-runner check completed one read-only Codex turn and confirmed cleanup.

## [0.9.115] - 2026-12-13

### Voice input and Chat

- **Dictate into your draft.** Choose **Unode realtime** in **Settings > Providers > Defaults > Voice input** on a
  local Windows x64 desktop or a local macOS desktop running the arm64 build of your editor. Testing covered macOS 26
  only. The microphone shows an estimate before Start when a price is available. Grey preview words become draft text
  when dictation finishes.
  Stop or let it finish at 60 seconds, or cancel with Escape. Review the draft before you send it.
- **Copy as Markdown.** Copy request summaries, job outcomes, delegation rows and tool cards from Chat.
- **Send large images.** When an attachment exceeds the inline limit, UnodeAi sends a reduced copy if it can prepare one. It keeps the original.
- **Dismiss a Project Manager status line.** Each line can be hidden until the facts it shows change.
- **See Claude subagent activity.** For allowed members, live status shows the latest observed child tool.
  Run timing reports time inside observed subagent and workflow spans separately.
- **Choose whether Claude can start subagents.** In **Agent Builder**, set **Claude subagents** to **On** or **Off** for each Claude agent.
- **See which Claude tool needs checking.** If UnodeAi stops a turn because it cannot confirm a tool ran, the stop message names the tool when known and asks you to check the result before repeating it.

### Providers and permissions

- **Set up a Unode key.** **Get a Unode key** guides you through creating an account or signing in, creating a key, topping up, and pasting the key.
- **Choose Unode defaults.** On the Unode provider card, review and confirm the defaults you want to use for chat and media.
- **Use the CLI you selected.** External Claude and Codex follow the selected program. Checks run in the
  background and show a notice if they find a problem. Managed Codex on Windows x64 checks the current stable
  release and uses a verified, checked version for new sessions under your existing enrollment.
- **See what your gateway reports.** Account funds, remaining key quota, usable balance and expiry appear
  separately when available. Test connection requires a recognizable model list. A recognized content-filter
  refusal gives guidance and a request ID when available, with no automatic retry.
- **See metadata redirects.** A notice names the configured host and the host that answered when a model list, connection test, balance, or price request is redirected to another host.
- **Use organization policy.** Administrators can set limits for commands, writes, public web access and
  autonomy. UnodeAi shows when native CLI operations cannot enforce a requested limit.
- **Understand file access and task scope.** File-grant notices explain request and session lifetimes. A
  fixed-session CLI member can accept an optional task write scope while using its existing file permissions.
  The task shows whether that scope is enforced. Use a per-turn member to enforce it.
- **Export Audit Records.** Save retained observations for the current workspace and a chosen period as JSON
  or CSV. The export reports coverage gaps and includes available live dictation duration and rate details.

### Word and PDF

- **Make wide numbers easier to read.** Tables can use smaller type down to 8 pt to fit amounts and their
  units. Values that still exceed the available width wrap. Generated reports place currency symbols before
  amounts. Chart labels follow the document language, and large chart values use digit grouping.

### Known limits

- Installed release candidates were checked for live dictation on Windows x64 and macOS 26,
  including final draft insertion and cancellation. The Mac check also covered microphone permission.
  Windows checks covered Workbench report copying, audit export, Word and PDF table layouts, and
  content-filter handling with a simulated response. A separate production gateway run completed the Word and PDF currency exports.
  The Claude subagent status and switch for an eligible member, and reading a single outside file under a
  session grant and reusing that grant in a later message, were covered by automated tests.
- Organization policy had automated coverage for Windows and for the ownership checks shared by macOS and Linux.

## [0.9.114] - 2026-12-07

### Conversations and Chat

- **Keep your Claude CLI conversation.** Stop and restart a member, reopen the window, or change just its
  model on the same connection without starting its conversation over. The selected model applies on
  the next ordinary request after current work finishes. UnodeAi resumes the exact confirmed conversation
  and checks the conversation and model reported by Claude. If it cannot confirm them, it reports the
  failure instead of silently starting another conversation. Earlier messages remain in Chat.
- **Choose what to carry to another connection.** When a member changes conversation destination, review
  the text and receiving connection before choosing **Continue with context** or **Start fresh**.
  Continue sends the approved, limited text once with your next new message; Start fresh keeps the old
  chat visible without sending it. This is a handoff, not a transfer of a CLI's private conversation.
  If the earlier attempt might have been sent, review again rather than assuming it is safe to resend.
- **Know what was checked today.** After reopening, an API member receives earlier observations as
  historical context. Restored file reads and recovered delegated results are not evidence that a file or
  result is still current. A current host receipt takes precedence; nothing is reread automatically.
- **Save progress sooner.** Ordinary chat and progress changes are scheduled for saving after 250 ms or
  32 updates, whichever comes first. Recovery-critical records use the ordered save path without waiting
  for that batch. An abrupt exit can still lose unsaved progress.
- **One transcript in Sidebar and Workbench.** Both views use the same ordered transcript updates.
  A view that misses an update can recover the transcript and its current controls, including the
  selected member and conversation review, without replaying a permission decision.
- **Message drafts wait for the live team list.** After a view is reopened or the window reloads, a
  saved draft returns only once the current team list confirms its member; the message box shows
  "Restoring draft..." briefly and never moves a draft to another member.

### Models, prices and Settings

- **More Claude models in the picker.** Claude CLI lists Opus, Sonnet and Haiku 5.5 and Fable 5.2 after
  the family aliases; earlier pins remain selectable. New-team Claude CLI tiers use Opus, Sonnet
  and Haiku 5.5. Roam, Unode and OpenRouter premium move to Opus 5.5; Roam economy moves
  to Haiku 5.5. Unode economy, OpenAI and Codex defaults are unchanged. Existing saved choices are not
  migrated. Review prices when creating a team; catalog entries do not establish account availability.
- **Fixed: Roam prices.** Estimates and displayed rates use the model's published billing expression
  rather than the misleading flat rates previously shown. If the expression cannot be interpreted,
  the price is unknown unless you provide your own. Unode pricing and previously recorded spend are unchanged.
- **See the CLI program you actually use.** Under **Settings > Providers**, see selected program and installation
  source, checked, installed and running versions with their observation times, and latest official and
  supported versions separately. **Check** checks the selected installation; update instructions match
  its source. Opening Settings starts no CLI and fetches no release information. Running agents keep their
  version until restarted; a failed managed update does not replace the previous usable program.
- **See which credential a member uses.** The Providers tab shows a masked **Active now** and
  **Next start** credential. Keys under 20 characters show none; longer ones show at most four trailing
  and, for keys of 40 or more characters, four leading characters. Within each of these length bands the mask
  has a fixed width, and it has no reveal or copy action. CLI connections show CLI-managed sign-in. Viewing a mask sends no request.
- **Less clutter in Team cards.** Image and transcription lines appear only when a member's effective
  choice differs from the User Settings default; Off is shown when it overrides a default. Builder still
  shows the choices.
- **Fixed: adding or replacing a custom gateway key.** Since 0.9.58, taking too long to answer the
  price coefficient box could lose a newly entered key. The key is now committed before that
  optional question appears; a slow answer or cancellation of the question no longer loses it.
- **Fixed: a price coefficient for a replaced key.** If another window replaces or removes the same
  gateway's key while you answer the price coefficient question, your answer is no longer applied to
  the newer key. UnodeAi tells you it was not applied; the window that saved the newer key asks for its own.
- **Fixed: starting a member after you replace its custom gateway key.** Since 0.9.31, a member that was already
  on a custom gateway showed Blocked at its next start after the gateway's API key was replaced, until you reloaded
  the window. It now starts with the gateway's current key. A member loaded while its gateway had no key starts
  once a key is set, and Edit agent > Change model lists that gateway's models with its current key. A key
  reference that belongs to another connection is still refused before the member starts.

### Documents and integrations

- **Bar and line charts in Word and PDF.** Ask for a report with ordered categories and numeric series.
  Word contains an editable chart with an embedded workbook; PDF uses vector marks. An optional exact-value
  table accompanies the chart. Built-in generation uses the usual Write approval, without Commands.
- **Charts from selected workbook data.** A chart can use an authorized, complete workbook selection.
  Blank, erroneous, partial or non-exact numeric selections are refused rather than filled with zeros.
  **Verified source** identifies the specific resolved selection compared against the chart, not the whole
  document or reader's display. Unbound data and notes remain supplied.
- **Developer guide: a local MCP tool.** Follow the user guide to add a small Node.js server with a
  read-only example tool, Test it, Grant it to a member and request its result. The example uses no
  network itself; the member's normal model request may cost money.

### Voice input

- **Dictate with Windows voice typing.** On Windows, the message box hint now reads "· Win+H to
  dictate". Press Win+H in the message box to use Windows' own voice typing; the text appears in your
  draft as you speak, and you choose Send yourself. UnodeAi does not record or upload audio for this
  and does not open the microphone; Windows voice typing follows your Windows settings. UnodeAi's own
  real-time voice input is planned for a later release.

### Fixes and security

- **Fixed: Windows environment variable spelling.** When a later environment layer sets Path or PATH,
  it replaces the earlier value under the same Windows variable, including when launching CLIs,
  terminals, integrations and helpers. Existing environment filters and credential precedence still apply.
- **Fixed: a file argument spelled file_path.** Single-file tools accept file_path as another name for
  path. Two identical text values work; differing values or non-text values are refused before file
  access. Folder and multi-file arguments are unchanged.
- **Fixed: executable Skills behind a linked extension folder.** The runner uses the physical extension
  folder, so an ordinary linked parent no longer causes an identity mismatch. Links inside the protected
  runner path remain subject to its existing refusal.
- **Fixed: a note typed for Deny.** An approval card no longer clears the note you are typing when the
  chat updates, and **Deny** sends it. Allowing sends no note.
- **Fixed: your key in a transcription.** If a transcription service returns your own selected key in a
  successful transcript, its segments, languages or request ID, UnodeAi removes the key before the result is
  shown or recorded. This now applies to every transcription service, not only Gemini.
- **Fixed: passive wording on remote file links.** A Request summary now explains that opening a remote
  file with a local default app is unavailable, rather than implying an open was attempted.
- **Require a direct API endpoint.** Streaming and buffered Chat Completions now refuse HTTP redirects,
  as Responses already did. Correct the address in Settings > Providers before trying again. Known
  redirect refusals are not automatically retried or sent to a fallback model.

### Known limits

- Claude conversations saved before native resumption was supported start fresh; the earlier visible
  chat remains. History reviewed for a handoff can omit or truncate content, and is not a full transcript.
- Roam estimates use the base price tier, not an inferred higher tier. Cache-write and audio charges
  in expressions are not included; provider-reported cost takes precedence where available.
- UnodeAi does not check a PDF's chart output after writing it, and the write result says so.
- Win+H uses Windows' own speech recognition, which can mishear a word. Read the draft before you send it.
- Windows share custom gateway changes through a lock file that expires after 30 seconds. If a window
  holding it is suspended for longer (for example, the computer sleeps mid-change), or a window takes over an
  expired lock just as another window acquires it, two windows can briefly change the same gateway at once. One
  change can then overwrite the other, and a price coefficient answer can land for a key that was just replaced.
  The check after the write detects a lost lock but cannot undo that write. This is not new in this release.
- On Windows, the installed release candidate was checked for team setup, model prices and media choices,
  masked credentials, the CLI program check, draft restore after a reload, bar and line charts in DOCX
  (Microsoft Word) and PDF (LibreOffice), and adding, testing and granting the local MCP example (its tool
  was not called). The final candidate was checked for replacing a custom gateway key and then starting a
  member on it. Conversation resume, handoff and file reads were checked on an
  earlier candidate. A note typed for Deny was seen kept across a chat update on an earlier candidate; the
  agent's reply after Deny was checked by automated tests, not in an installed window. Live streaming in both views was checked by automated tests; in the installed check
  the reply finished before it could be observed.
- The remote-file wording and executable Skills behind a linked extensions folder were checked by code
  review and automated tests, not in an installed remote (WSL) window or with a linked extensions folder.
- On macOS 26.5.2, focused Skill, registry, environment and fixture checks
  passed on an earlier test tree. Full macOS and Linux runs of this release have not been done. The
  Win+H hint appears on Windows only.

## [0.9.113] - 2026-12-05

### Working on macOS, Linux and remote hosts

- **Know where commands run.** The UnodeAi output log distinguishes the operating system and architecture
  running the extension, the window's remote connection, whether the extension runs on the remote host,
  and the direct and observed terminal shells. In Remote-SSH or Remote-WSL, the extension host's own
  operating system matters, not the desktop's. A Windows terminal profile that launches WSL still uses
  the named direct-shell fallback; a Linux profile named WSL is no longer treated as a Windows WSL launcher.
- **Keep the exact working folder.** On macOS and Linux a terminal must prove the physical working
  folder with its exact name. Distinct names, including ones ending in a backslash, are not treated as
  the same folder. A terminal that already proved its shell keeps using that shell's rules when checked again.
- **Keep separate projects separate.** On macOS and Linux, folders that differ only in case on a
  case-sensitive filesystem now keep separate workspace preferences, approvals and records. Verified
  aliases of the same folder on a case-insensitive filesystem share its identity. Windows records are unchanged.
- **Know why a command failed.** When a macOS or Linux shell reports a missing command or a program
  it cannot execute, the result gives the corresponding guidance, alongside its exit code and output.
  Codex also recognizes an additional form of a denied network connection from npm and Node.
- **Fixed: Python's bytecode cache on the VS Code desktop app.** UnodeAi points Python's bytecode cache for
  commands, terminals and agents to a private folder in its own storage, so `__pycache__` folders stay out of your
  project. On the desktop app that folder was never prepared, so this did not apply. It now does. As on other
  hosts, a Codex agent with workspace write access may write to that one folder; a value you set yourself still wins.

- **Open and export chat files in Remote-SSH and WSL windows.** Until now every file link in a chat reply was
  refused in a remote window. When UnodeAi runs on the remote host, a reply link or a Request summary file now
  opens as text in the editor, and a DOCX or PPTX can use **Export PDF** on that host. The usual read checks and
  export approvals apply. Open with default app and Reveal are not offered there; clicking an Office or PDF link
  says why, and Copy path still copies it. Local windows are unchanged.

### Documents and PDF

- **Make PDFs using installed fonts on macOS and Linux.** PDF generation and editing can find suitable
  installed fonts for English, Simplified Chinese, Traditional Chinese, Japanese, Korean, Spanish and
  French, including regular and bold faces where available. macOS uses eligible system fonts; Linux
  uses fonts such as Noto Sans and Noto Sans CJK. Fonts must still pass the embedding and character checks.
  Without a suitable font, the existing failure or Word-document fallback applies.
- **Export a Word or PowerPoint file to PDF on macOS and Linux.** With LibreOffice installed on the
  execution host, choose **Export PDF** on a DOCX or PPTX link or its Request summary, or have the agent
  export an inspected file. UnodeAi uses a private copy and a separate LibreOffice profile, leaves the
  original unchanged, and saves the PDF next to the file when you use the menu. The usual Read, Write,
  Commands, trust and approval rules apply. The result reports the application, page count and any
  filtering; a failed export is not retried with another application. Stop and the five-minute limit
  end the operation, with cleanup after its processes are confirmed ended.
- **Document helpers know more about the host.** The bundled Word and PowerPoint skills tell the agent
  which Python command to use (Python 3.10 or newer), the resolved LibreOffice executable and, when
  found, the optional PDF-to-image helper. Their scripts take the resolved application path and use
  separate LibreOffice profiles. Built-in Export PDF does not need Python, and no application or
  interpreter is installed automatically.

### CLI connections and stopping work

- **Find your installed Claude and Codex programs.** On macOS and Linux, **Check / choose CLI** looks
  in the host's PATH and conventional install locations, including Homebrew, user npm and common Node
  version managers, rather than running shell profiles. Links to the same executable do not clutter
  the list. The chooser starts no candidate merely to list it.
- **Check the npm Codex installation.** On macOS and Linux, for a recognized Codex 0.174.0 npm layout,
  the approval covers the launcher, the native program and companion files, and the selected Node
  interpreter. UnodeAi starts it with the checked Node, and checks those files again at startup, including when loading account models,
  and changes require a new approval. One complete macOS layout was checked on a Mac;
  other POSIX layouts were tested with fixtures. This is not blanket qualification of npm installations.
- **Stop work more reliably.** Stop reaches a running executable Skill, including its child processes;
  if its approval is still waiting, Stop withdraws it. A Skill timeout also checks whether its processes
  ended. Closing a local stdio integration gives its server a chance to finish, then stops and checks
  the remaining owned processes. Closing the temporary Codex model-list process is checked too.
  Replacing an agent waits for its own stop rather than issuing a second stop against an old process ID.
  When a stop cannot be confirmed, UnodeAi does not claim that the process tree ended.
- **Local Skills and integrations inherit only selected host environment values.** On macOS and Linux,
  local executable Skills and stdio integrations get the host essentials they need, including HOME,
  PATH, temporary-folder, locale and XDG settings when present, rather than the whole environment.
  Configured integration environment values still apply.

### Permissions

- **Recognize host package installations.** The existing one-time dependency-install reminder now
  recognizes common Homebrew, MacPorts and Linux system package installation commands, including
  those started through sudo. It reminds you that dependencies can be installed outside the project,
  without changing the command permission you chose.
- **Protect control files by their actual location.** On macOS and Linux, the existing special approval
  for changes to security settings and controls also checks physical file and folder identity, including
  links and case aliases. If it cannot establish that a location is separate, it applies the control
  approval. Removing a link outside a protected folder is not treated as deleting the folder it points to.
- **Claude CLI checks that the permission gate is present.** Each launch must establish its own gate
  before a turn can proceed. Results that cannot be matched to the launch's permission checks stop that
  launch; certain ordinary CLI rejections before a tool runs can still be reported as errors. Paths containing
  characters the CLI cannot pass literally to the gate are refused at startup, instead of silently
  running without the check. Late output from a stopped or replaced launch is ignored.
- **Fixed: the special approval for security controls on the VS Code desktop app.** Desktop VS Code gives
  extensions their storage under a `vscode-userdata` location, which UnodeAi did not recognise as a file on disk.
  The approval therefore could not locate your user `settings.json`, VS Code's state databases, the workspace
  state or saved teams on the desktop app, so changes to them did not ask for it. They now do. The output log's
  execution-host line now reports `local-desktop` there instead of `unknown`.

### Security

- **Safer start of your MCP servers on Windows.** UnodeAi updates cross-spawn, which starts the stdio MCP
  servers you configure, to 7.1.2. This fixes command and argument injection advisories that affect commands run
  through `cmd.exe`, such as `npx` and other `.cmd` shims. Release 0.9.112 carried the affected version through
  the MCP SDK. On Windows, a command run through `cmd.exe` is now refused at start if it or an argument contains
  a line break.
- **A PATH you set for an MCP server is the one it uses on Windows.** Windows treats `Path` and `PATH` as the same
  variable. When you configure one for a stdio MCP server, it now replaces the inherited one in any spelling.

### Known limits

- On macOS and Linux, saved workspace command approvals and preferences from earlier versions start
  fresh unless UnodeAi can prove ownership of the old records. Carry-over requires a verified
  case-insensitive location and fewer than 32 entries in every parent folder, among other checks.
  In practice this means always on Linux, and on macOS for projects inside a typical home folder.
  Old records are kept, not deleted. Spend history, saved task batches and result bodies may also no
  longer be shown; chat history is unchanged.
- Traditional Chinese text added when editing a PDF is checked with the Simplified Chinese Han
  classifier, and uses that font profile.
- The font scan can stop early in very large font folders; a bold face found late may be missed,
  even for a document without bold text.
- PDF and Office page images (including `view_pdf_pages`) are not available on macOS and Linux.
  Reading PDF text and exporting DOCX/PPTX to PDF are separate features.
- Document scripts need Python 3.10 or newer. The stock macOS Command Line Tools python3 is 3.9;
  use a newer installed interpreter or built-in Export PDF when appropriate.
- In a remote window, Office and PDF files are not opened with a default app and no file is revealed in a file
  manager, because both would act on this computer rather than the remote host. A PDF exported there is saved on
  the remote host, without Open PDF or Reveal shortcuts.
- Stop may report a direct or terminal command as stopped when its original process had already
  exited; that cannot prove that background processes it started have ended.
- macOS was checked with host tests on a Mac and an installed Remote-SSH session from Windows;
  Linux host and font checks used WSL2 Ubuntu.
  Native Linux desktop and Dev Containers have not been verified. Linux LibreOffice export was
  tested with fixtures, not with LibreOffice installed in WSL.

## [0.9.112] - 2026-11-30

### Workflows

- **Run your saved workflows.** Open **Team Actions > Run Workflow** or run **UnodeAi: Run Workflow**. Pick a built-in or
  saved workflow and enter the starting message. This starts one run manually, without using the workflow's triggers.
  If a required teammate is missing, UnodeAi tells you how to add them.
- **See where a run stopped.** **Interrupted and paused runs** keeps records across reloads. Open a record to see
  why it stopped, the next step, the last verified step and the last result if available. The record opens read-only,
  and an interrupted step with an unknown outcome stays available for inspection.
- **Continue at a manual step.** If a verified step led straight to a step with **Auto Transition** off, choose
  **Continue** on the record. UnodeAi runs that step with the workflow as it was when the run started, using the results
  already collected. It checks that the teammate and route are still available before sending anything.
- **Clear old run records.** Use **Remove record** on a paused or interrupted run. In **Run record cleanup**, you can
  choose **Keep the most recent 100 records** for this workspace. Cleanup is off by default and counts only records
  that cannot resume. It keeps running and resumable runs. Removing a record keeps the conversation, Activity results,
  files and saved workflow.
- **A step follows its own result.** A late reply from an earlier assignment can no longer finish a later step or
  choose its branch. A check that could not be verified is marked for the next teammate. Check diagnostics stay out
  of the next model request, and Spend counts any usage the provider reported for an ignored turn.
- **Editing a step keeps your draft.** Changing steps preserves the workflow ID, name and description you typed.
  The step list shows the teammate's name when the step is assigned to someone on the team.

### Working with the team

- **Cancel one PM assignment.** In the PM's sidebar Chat or Workbench, use **Cancel** on the task's own row or
  open **Show all** if the row is grouped. It cancels that assignment, including work still waiting to start.
  An unconfirmed stop says so. A user cancellation stays **Cancelled** in Orchestration and after reload, and
  Activity labels it as a cancellation. A host interruption can still leave work available for the PM to replace.
  When one running task is shown, **Ask the PM** can draft a message about that task for you to send.
- **Close follow-up on an assignment.** Use **Close follow-up** when a result is still waiting for the PM
  to review or report on it, or when a stop could not be verified. Any result stays available. The PM stops
  following up on that assignment, while other assignments carry on.
- **See why an agent is queued.** Team and Workbench show **Queued**. The sidebar Chat and Workbench explain the
  running-agent limit and how many starts are ahead. Use **Stop** next to an idle agent to free a slot, or **Open
  setting** to see the limit. Waiting agents start in order as slots open.
- **Roster changes wait for the PM's next turn.** Adding or removing teammates no longer starts a separate PM
  request. The next PM turn gets one note with the current roster.
- **Find the starter team.** Open **UnodeAi: Setup Guide > Team > Create the starter team** or use **Team Actions >
  Create/Save/Load a Team…**. The preset command is now called **UnodeAi: Pick a Team Preset…**.

### Continue from an imported chat

- **Add an imported chat to your draft.** After **Import Chat**, choose **Add to draft** on the import notice. It
  appends the most recent messages in order to the same agent's draft in the sidebar Chat or Workbench where you
  started the import. The handoff says when older messages were omitted. Edit it as needed and press **Send** when
  ready.

### Model requests and long conversations

- **Unode `gpt-6.1-sol` uses the Responses API.** UnodeAi selects Responses across reasoning efforts, with tool
  calls verified at **Low**, **Medium**, **High**, **X-High** and **Max**. Built-in roles use it too, and the agent
  keeps its tools after the first result comes back, so a task with several tool steps continues. If the provider
  refuses the endpoint or function tools before the turn has produced output or run a tool, UnodeAi can retry through
  Chat Completions and tells you when it does.
- **Keep the settings you chose.** Switching connections preserves your tuning, tool protocol and Smart Mode tier. If the
  provider names settings it refused, UnodeAi can retry without those settings and keeps your saved values.
  It skips unrequested sampling defaults on routes known to omit them. Reply suggestions and conversation summaries
  also follow the selected model's API.
- **A rejected request can try a simpler form.** If the specific repairs do not apply, Chat Completions can omit
  optional settings, then extra reasoning fields, then send earlier tool calls as text without their results. Where
  your tool protocol permits, it can then switch to text-form tool calls. The chat names each change as it tries it.
- **Long tool tasks keep going.** An estimated context limit can prompt UnodeAi to summarize earlier conversation
  between tool steps while keeping the current turn and its results. The turn continues if that summary cannot run.
  If the provider reports that the request is too large before responding, UnodeAi can compact and retry once within
  the request budget if the turn has yet to try compaction. The refusal can help UnodeAi plan earlier compaction
  for that connection and model during the session.

### Images and documents

- **Try the image model and size your connection accepts.** In **Media models** or **Media defaults**, use **Enter
  model ID…** to try an exact ID on a configured connection. The standard image endpoint works without a custom
  declaration. Use **Media capabilities…** for a gateway's custom path or size hints. Sizes within local memory
  limits are tried with the provider. An explicit size refusal is remembered for that model and connection until
  reload.
- **Image capability marks are hints.** UnodeAi can send eligible images to the selected API, Claude CLI or Codex
  model under the usual upload permissions. An explicit refusal is remembered for that route during the session.
  Where a text-only retry is possible, the chat names the images left out. The older image tool now points agents to
  `read_image`.
- **Attach files by their contents.** UnodeAi keeps the original and checks its bytes to decide which reader can
  help. The chat says when the local reader cannot prepare an image. A Codex thread with the content reader can
  use a PDF reference to read text by page. For a visual inspection, an agent can render PDF or Office pages and
  send the page images to the model.

### Transcribing recordings

- **Try a readable recording without verifying a sample first.** Choose **Transcription endpoint** and the
  exact model ID on a configured connection. The standard endpoint can try WAV, MP3, AAC in M4A or MP4, Opus in
  WebM or Ogg, Vorbis in Ogg, and FLAC. **Media capabilities…** still lets you set a custom endpoint or record which
  formats it accepted. An agent can also transcribe the audio from a bounded public recording it fetched, or the
  audio track of a supported video file.
- **Use a chat model for speech to text.** In **Agent Builder > Media models** or **Settings > Providers > Media
  defaults**, choose **As audio input to a chat model** when entering an exact model ID, or pick Unode's
  **gemini-4-neon** under **Chat models that accept audio**. UnodeAi uses the native Gemini request for Gemini
  models and OpenAI-compatible chat audio for others. An explicit refusal of the request form can try the other
  form once. The usual upload permissions, recording limits and Spend reporting apply.
- **Only transcript text is saved as a transcript.** On the OpenAI-compatible chat audio route, UnodeAi reads
  `TRANSCRIPT:` as the start of the transcript and `NO_AUDIO:` as the model saying it received no recording.
  An unlabelled reply on that route is reported as a failure. A reply with no letters or digits in the transcript
  is also a failure, including on the native Gemini route. Those failures leave no transcript file.
- **See the reason an upload failed.** The transcription result shows the provider's reason when available, with
  credentials removed. A format refusal names the file and suggests converting it or choosing another connection.
  A format refusal is remembered for that connection, model, transcription method and format until reload.
  The first audio upload notice appears after a response comes back.
- **Saved teams still open in 0.9.111 if you roll back.** A saved chat-audio selection uses the older version's
  transcription endpoint method after rollback.

### Other fixes

- **Revert appears as soon as the restore information is saved.** The controls refresh in the current chat when
  the record is ready.
- **A new standard-tier OpenRouter role uses `openai/gpt-5.6-terra`.** Existing agents keep their selected model,
  and GPT-4o remains selectable. The custom-model picker now shows GPT-5.6 Terra as an example.
- **Streamed replies handle split line endings.** An API reply can continue when a provider's line ending
  arrives in two pieces.

### Known limits

- **WebM on Unode's transcription endpoint** returned HTTP 500 from the gateway in testing.
- Of the chat models surveyed on Unode, only **gemini-4-neon** transcribed the test recording.
- macOS has not been verified.

## [0.9.111] - 2026-11-29

### Reading images

- **`read_image` lets an agent look at an image file.** It reads a PNG, JPEG, static WebP or GIF in the working folder
  or an allowed read root, under the agent's read access, checks that it is a complete image, and sends it to the
  agent's current model for this request. API, Claude and Codex members all have it.
- **WebP and GIF are now read.** A JPEG, WebP or GIF is sent as a PNG made from it, a GIF as its first frame, and the
  result says so, with the hashes and sizes of the file and of the image sent. An animated PNG or WebP is not analysed.
- **Which models get it.** An API agent sends the image unless the connection marks the model as not taking images,
  or the model has already refused one. Before, an API model with no image mark got nothing, although an attached
  picture reached it. Claude and Codex members send it when their model is listed as taking images.
- **The chat says when the model did not get it.** If an image is held back, refused, or left out after an unexplained
  refusal, a chat line names the model and suggests another one. A refused request is sent again without the image.
  A model that silently ignores images cannot be detected.
- **Nothing is sent** when your media-upload choice for that connection declines it, or when the file changed after it
  was read; the result says which. There is no per-image approval.
- It also takes an `asset_id` for an image the agent was given (fetched, from a tool result, generated or rendered,
  or handed to its task). The older name `send_image_asset_to_model` still works.

### Saving results exactly

- **Results get a reference.** A web page an agent fetched with `fetch_url`, a `web_search` result, a transcript and
  a PDF page range it read each get a result reference such as `result-4`. Each file you attach gets one too.
- **`write_file` with `content_ref` writes it exactly.** The agent saves the exact text the tool returned without
  retyping it, under the usual approval, restore point and receipt, and the receipt names the reference. That is the
  extracted text, not the original page or PDF, and a page without a text layer is marked, not filled in.
- **Attachments by reference.** An attached file can be saved with `write_file` and its reference instead of
  `save_attachment`, with the same rules. A text file also gets a second reference for its text as the agent read it
  (UTF-8, without a byte-order mark).
- **More attachments can be saved.** GIF (`.gif`), WebP (`.webp`), WAV (`.wav`) and MP3 (`.mp3`) attachments now
  save with their exact bytes. An animated GIF or WebP is saved as it is, every frame included.

### Media capabilities for custom gateways

- **Media capabilities…** is new on each custom gateway card in **UnodeAi Settings → Providers**. It declares which
  model on that gateway generates images or transcribes audio. Declaring makes no network request. The declaration is
  yours: UnodeAi does not verify it or estimate its price, and it stops applying when the gateway's endpoint or key
  changes. Choose the model in **Agent Builder > Media models** or as a default in **Media defaults**.
- **Images.** **Declare an image generation model…** takes the model id, the images endpoint relative to the
  gateway's endpoint (for example `/images/generations`) and the sizes it accepts. A model the gateway lists is not
  used for images until it is declared.
- **Transcription.** A declared transcription model takes an endpoint, the largest upload and the longest audio it
  accepts in one request, and a response format (`json`, `verbose_json` or `text`). It transcribes nothing until you
  verify a format: choose its declaration, then **Verify a recording format…**, and pick a short recording of your own
  (at most 120 seconds, within the declared limits). UnodeAi names the file, its format, length, size and receiving
  host, and sends it once only after **Send sample**, through the usual egress decisions. The connection may charge
  for it. If a transcript with text comes back, that format is offered; nothing is retried. Changing the declaration,
  or the gateway's endpoint or key, clears its verified formats.
- A declared transcription model has no whole-recording time limit: a recording up to 25,000,000 bytes is sent in
  parts within the declared limits (at most four minutes each). No cost is estimated for it.

### More recording formats for transcription

- **M4A/MP4, WebM, Ogg and FLAC.** Besides WAV and MP3, a member can transcribe AAC in M4A or MP4, Opus in WebM or
  Ogg, Vorbis in Ogg, and FLAC. From a video file only the audio is sent.
- **Offered once verified.** A custom gateway offers each of the newer formats once you have verified that format for
  it. The Unode connection still takes WAV and MP3 only: the newer formats have not been verified there. For a format
  not offered, the member says so and nothing is uploaded.
- **Split without re-encoding.** A long recording in these formats is split between its encoded packets into parts of
  the same format, each with a fraction of a second of the preceding audio. A damaged or cut-short recording is refused
  rather than transcribed in part.

### Codex native images

- **A Codex agent can generate images with Codex's own image tool.** Choose **Codex native (uses your ChatGPT plan;
  the dollar cost of each image is unknown)** in **Media models**, then turn **Native image generation** on in the same
  place. The switch is Off until you turn it on, and it covers this computer.
- **Unverified Codex versions.** UnodeAi has not verified any Codex version for this, so turning the switch on uses
  unverified ones. Each image uses your ChatGPT plan quota. An image appears in a preview and is saved only through
  `save_generated_asset`, with the usual write approval.
- **Turning it off stops it.** Switching Off, Plan, or losing Write access while a turn holds the tool requests a stop,
  and images from the rest of that turn are not added. Work already started may still use quota. Request limits are
  checked as attempts appear, so attempts already under way can go over them.
- It never falls back to an API model or the inherited default.

### Documents

- **Report-organization guides.** The bundled Word and PowerPoint skills now include two UnodeAi guides, in English
  and Chinese, that the agent reads before drafting: the answer first, evidence and uncertainty, fitting the reader,
  language, document type and template, and a check before delivery.
- **Claude members know their document tools.** A Claude member is told which document tools it has in this session
  and how to load one the Claude CLI lists as deferred, and which route fits a PDF with charts. It is also told that
  working files go inside the working folder: the Claude CLI's own additional working directories are not UnodeAi
  folder access.
- **Mixed Chinese and Latin text wraps properly in PDFs.** A line no longer jumps back to the last space before an
  English word and leaves most of the line empty; it wraps at Chinese boundaries and keeps Chinese punctuation rules.

### Fixes

- **A model with a smaller output limit answers.** UnodeAi asks for up to 32,768 output tokens by default. When a
  model allows fewer and says so, the request is sent again at its limit, which is kept for the session. Before, the
  turn ended with an error.
- **A rewritten file keeps its UTF-8 byte-order mark.** A whole-file `write_file` of a file that starts with the mark
  now keeps it, and its confirmation says so. `apply_edit` keeps it too. A new file is written exactly as given.
- **Short-name folders in code navigation.** `go_to_definition` and `find_references` name a location inside the folder
  relative to it, also when the folder was opened through a Windows 8.3 short name such as `C:\PROGRA~1\…`.
- **Reloading the team from its file keeps this window's media choices.** When the team file and the running team
  disagree and UnodeAi reloads the team from the file, a media model or public search choice made in this window, and
  not named in the file, stays chosen instead of falling back to the profile default. Off stays Off.
- **A failed Claude tool check says why.** When UnodeAi could not check a Claude member's tool call, Claude showed only
  "No stderr output". It now shows one line, for example `UnodeAi could not check this tool call: UnodeAi could not
  be reached (connection-failed, after 2.0 s). The call was not run; it can be tried again.`

### Third-party code

- WebP decoding uses jSquash `@jsquash/webp` (Apache-2.0) with Google's libwebp decoder (BSD-3-Clause), the one
  WebAssembly file the extension ships, checked by its hash and never downloaded. GIF decoding uses gifuct-js (MIT).
- Container recordings are read with Mediabunny (MPL-2.0), bundled unmodified; only its parsing, packet reading and
  same-codec remuxing are used. THIRD_PARTY_NOTICES.md has the notices and where to get Mediabunny's source.

### Known limits

- **`gpt-6.1-sol` on the Unode connection** refuses tool calls there. UnodeAi switches by itself to its text
  tool protocol after the refusal. In testing that worked on one try and gave no reply within three minutes on an
  earlier one; press Stop if a turn stays silent. Responses API support is planned.
- Codex native images, the newer transcription formats on Unode, and macOS are not verified.

## [0.9.110] - 2026-11-26

### Task history

- **Find a past task again.** Open **Task history** from the Workbench, from **Task history**
  in the chat's menu, or with **UnodeAi: Task history**. Search goals and results, and filter by member, state,
  verification, dates and favourites. A completed task is not shown as verified unless a check verified it.
- **A task's details** show its conversation, result and checks, and what of its file changes can be put back:
  **Revertible**, **Partly revertible**, **Not revertible** or **No recorded file changes**. A task found in an older
  chat shows **History not recorded**.
- **Resume…** puts the task's goal into the message box. Nothing is sent until you send it. If the task's member was
  removed, you choose who continues.
- **The ☆ / ★ Favourite toggle** keeps a task and its restore points from being cleared to make room.
- **Deleting, one scope at a time.** **Remove conversation view…** keeps the restore points, **Delete restore
  points…** keeps the conversation, and **Delete both…** removes both. Each one says what it removes and asks first.
- **Manage storage** shows what this workspace keeps. **Delete all history and restore points…** removes every
  task's conversation and every restore point of this workspace, favourites included, after one confirmation. It
  also removes the workspace's **Edit history**, with the text it kept of each changed file, and its archived chats.
  Its report says what was deleted, with how many Edit history records and archived chats, what was kept because
  running work still uses it (deleting again removes it later), and what is not history and so not deleted: your
  workspace files, Spend records, approvals, and the file-effect and outcome records of past requests.
- **How long it is kept.** The history clears the conversations of its oldest ended tasks once it holds more than 30
  days, 1,000 ended tasks or 16 MiB. A record without messages stays: the result, the checks, and the paths and hashes
  of the file changes. Running tasks, favourites and tasks a revert can still undo or redo are kept. If those alone
  fill it, UnodeAi tells you once, with a way to open Task history.

### Revert to before a request

- **Put back everything a request changed.** A revert puts back every file that one member's request, and every later
  request of that member, changed, so the files are as they were before that request began. It runs nothing again
  and does not touch Git.
- **Three ways to start it:** **Revert to here…** under the message that began the request, **Revert to before this
  request…** on its result, or **UnodeAi: Revert to Before a Request…**. The buttons appear only where the file changes
  can still be put back.
- **A preview first.** It lists each file it would restore or remove, and each file it leaves as it is, with the
  reason. **Not reversed** counts what commands or provider tools did, which a revert cannot undo. Choose **Revert** or
  **Keep files as they are**.
- **Newer work is not overwritten.** Each file is checked again just before it is written. A file is left as it is,
  and the rest are still reverted, when another member or request changed it after the preview (even back to the same
  bytes), when it has unsaved changes in an editor, when another UnodeAi window is writing it, or when the request
  that changed it is still running. A file that controls security settings asks once more (**Keep current file** or
  **Allow this change**).
- **After it.** The chat shows what was put back. Earlier results and checks show **Not verified after restore**;
  their original outcome stays as recorded. Each member's next request carries one short note naming the files that
  were put back, only those that member may read now. New requests continue from the reverted files, and the reverted
  requests stay in Task history as an earlier line of work.
- **Undo revert and Redo revert.** **UnodeAi: Undo Revert…** puts back what a revert replaced; **UnodeAi: Redo
  Revert…** applies it again. Both work file by file, list each file as **reverted** or **undone**, and leave a file
  that cannot be changed now where it is, with the reason. Redo is no longer offered once a new request starts while
  any file of the revert stands undone, because that request built on the undone files. A revert whose restore points
  were deleted in Task history can be neither undone nor redone.

### Exact restore points for Claude and Codex edits

- **Claude and Codex edits keep the exact bytes too.** A Claude or Codex member's own file change now keeps the file's
  exact bytes first when the change passes through UnodeAi before it is made: Claude's file edits through UnodeAi's
  hook, and Codex's file changes when Codex asks UnodeAi to approve them. A restore puts those bytes back, so a binary
  file or a file that is not UTF-8 text comes back byte for byte.
- **Honest about what was not kept.** A change that did not pass through UnodeAi first is listed as changed by the
  provider's own file tool, with no exact restore point. The restore confirmation says whether it uses **exact bytes
  kept before the edit** or a **text copy kept by UnodeAi**.
- **Shared by every window.** Restore points are kept in one folder per workspace that every window of the workspace
  shares. A copy still needed is never removed to make room or for its age: the one a change is being made with, the
  first one a request kept of a file until that request ends, a favourite task's, and those that **Undo revert** and
  **Redo revert** still need.
- **One writer per file across windows.** When another UnodeAi window is writing the same file, a write waits at most
  5 seconds, then fails as a **Write blocked** conflict that can be retried, and writes nothing.

### Reply suggestions

- **A suggested reply after an answer, if you turn it on.** **UnodeAi Settings → Providers → UnodeAI Reply Suggestion
  Model** chooses an API connection and an exact model with **Choose model…**, or **Turn off**. It is off by default:
  no suggestion and no request.
- **What it sends and costs.** After an answer, the visible text of the chat, which can include code and file content
  you or a member quoted, is sent to that model to suggest one reply. Each suggestion is one request, with no tools and
  no retry, billed to the chosen connection and shown in Spend as **Reply suggestion**. It uses what is left of the
  request it follows and never asks you to continue; when nothing is left, nothing is sent.
- **Tab fills the box, nothing more.** The suggestion is one line of at most 300 characters, shown in an empty message
  box with an **Accept suggestion (Tab)** control. Tab puts it into the box as an ordinary draft; nothing
  is sent until you press **Send**. Typing, pasting, Escape, attaching a file, switching member, Send, Stop or a
  settings or connection change ends it. A reload brings no suggestion back.
- **When it cannot work,** the Providers row says why, for example **This connection cannot provide reply
  suggestions**, and offers **Set API key…** when a key is missing. It never adds a chat message, and nothing is
  retried.
- The request goes through the connection's usual destination consent. If you declined or revoked that connection,
  a suggestion asks at most once, in a dialog that says it is for a reply suggestion. After **Do not allow** it does
  not ask again in that window until you change the reply suggestion model, and nothing is sent. This is counted in
  each window, so a reload can ask once more. See USAGE.md, "Reply suggestions".

### Code navigation

- **`go_to_definition` and `find_references`** ask this editor's language service where a symbol is declared and
  used. API, Claude and Codex members get them with Read access when a language service is registered, also in Plan
  mode. The agent names the file, the line and the symbol, and gets the locations it may read, in pages of 100.
- **Read access is respected.** Locations outside the member's read access are counted as withheld and never named.
  Nothing else is searched to fill a gap.
- **Honest about gaps.** An empty answer says only that the language service gave no location; it does not prove there
  are none. A result says `complete` only when it holds every location the language service gave. When every location
  is in the queried file and one is that file's import of the symbol, the result says `complete: false`: the import was
  not followed, usually because the language service is still loading the project, and the agent can ask again
  shortly.
- A Codex conversation started before these tools existed is kept; a call there says how to start a new model
  conversation to use them, and reads nothing.
- **Known limit on Windows.** When the folder was opened through a short 8.3 name, such as `C:\PROGRA~1\…`, a location
  can be shown as its full absolute path instead of a path inside the folder. It is still the right file, and read
  access is checked the same way. Opening the folder by its full name avoids it.

### Fixes

- **A binary file can be replaced as a whole.** `read_file` does not show a binary file, and before, `write_file`
  could then never replace it. The refused read now counts as a read, so an agent can replace the file with
  `write_file`, with its exact bytes kept first. The write is refused if the file changed after that read.

### Settings

- New: `unode.replySuggestions.model` (machine scope, User settings only). Null, the default, turns reply
  suggestions off.
- New commands: **UnodeAi: Task history**, **UnodeAi: Revert to Before a Request…**, **UnodeAi: Undo Revert…** and
  **UnodeAi: Redo Revert…**.

### Security

- **What is kept on this computer is now stated plainly.** The wiki no longer says UnodeAi keeps no copy of your code
  or prompts. It has no telemetry and sends your code and prompts only to the model provider you configure, but it
  keeps the chat and task history and restore points locally, in VS Code's extension storage, never in your project
  and never sent anywhere. What a model provider keeps is set by that provider.
- **Restore points are exact copies.** A restore point holds whatever the file held, so it can contain personal data
  or credentials, for example from a `.env` file a member edited. Nothing in it is redacted, and its bytes never go
  into the chat page, a log or an export. Neither store is encrypted. Provider keys stay in VS Code SecretStorage.
- **Deletion.** In the task history, a deletion leaves only what keeps a deleted message from coming back (its id
  and a digest, no text) and the ids, dates and end states of past requests, without content. Records that are not
  history are not deleted: your workspace files, Spend records, approvals, and the file-effect and outcome records of
  past requests, which keep their paths and checks. A revert of a request whose restore points were
  deleted can no longer be undone or redone, and what it kept for Undo is deleted with them.
- A reply suggestion sends the visible chat text to the model you chose, under that connection's existing
  model-egress decision.
- SECURITY.md has a new section, "Task history and restore points", with what each store holds, how long, and what a
  deletion removes and leaves.

### Validation

Validated on Windows 11 with the installed build: Revert to before a request, Undo and Redo revert (including a
binary file, and after a reload), exact restore of a Claude Edit and a Codex file change, Task history search,
favourite, Resume and every deletion, a reply suggestion accepted with Tab, and `go_to_definition` / `find_references`
across two TypeScript files, with Unode `gpt-4.1-mini`, Claude CLI and Codex members. Not verified on macOS.

## [0.9.109] - 2026-11-25

### Public web search with sources

- **Agents can search the public web through Unode.** API members use a `web_search` tool, and Codex members get the
  same host tool when their own search is turned off. Claude CLI members keep Claude's own search. Each result lists
  its sources by title and URL, and the agent cites them. Use `fetch_url` to read a source's page.
- **Searching costs money, so it asks first.** With **Network access: Ask**, a separate paid-search card shows the
  query, the recipient (Unode), the dated list price (USD $0.01 per search) and the call limit. Its buttons are
  **Allow this request**, **Allow paid search this session** and **Deny**. Allowing free URL reads does not allow
  paid search, and the other way round.
- **Limits.** At most 5 searches per call and 10 calls per member turn. Each call has a 120-second deadline. A search
  is never retried automatically when its outcome is uncertain. Searches count toward your request limit and appear
  in Spend. When the gateway does not report how many searches ran, the fee is shown as an upper-bound estimate at
  the list price; the Unode bill is final.
- **Honest when nothing was searched.** If the service answers without searching, the result says there are no
  sources, and the agent is told not to present the answer as sourced.
- **Off per member.** **Agent Builder → Public search → Off** turns search off for one member.

### Integrations you can manage

- In **Marketplace → Integrations → Your integrations**:
  - **Edit** changes an integration's name, command, arguments, endpoint or environment placeholders;
  - **Test** connects briefly and lists its tools without calling one;
  - **Grant to…** chooses which members may use it;
  - **Remove** takes it away from everyone.
- A revoked grant applies to the next tool call. A new grant to an API member starts at its next start.
- An Agent Builder form left open while a grant changes keeps your unsaved text, refreshes the integration list and
  says so.

### Images and recordings from a gateway

- **Media models per member.** **Agent Builder → Media models** sets image generation and audio transcription to
  Inherit, Off or a specific verified model. The defaults are in **UnodeAi Settings → Providers → Media defaults**.
  Only models UnodeAi can use are offered.
- **Gateway images.** Unode `gpt-image-2` generates medium-quality 1024×1024 PNGs, saved through the usual write
  approval, with a receipt naming the connection and model. Earlier official OpenAI image settings keep working.
- **Codex members use UnodeAi's image tool.** Codex's own image generation is turned off, so a member's image **Off**
  is respected and every image has a receipt.
- **Transcription.** Members can transcribe a WAV or MP3 recording they may read, or one attached to the task, with
  Unode `gpt-transcribe`. Each recording can be at most 25,000,000 bytes and 25 minutes. Both limits are checked
  before upload, and the message says how to split a longer recording. The activity shows the file, size, receiver and
  an estimated price (about $0.0045 per minute at list). The upload goes through the existing transcription egress
  decision, with no per-file card. Transcriptions count toward your request limit and appear in Spend.
- **Long recordings are complete.** A single request returns only so much text, so a recording longer than four
  minutes is split locally into parts of at most four minutes and sent in order. The activity says how many parts.
  Each part is accounted for separately, and Spend groups them under the request. If a part fails, transcription
  stops and names the missing time range. A partial transcript is never presented as complete.
- **The exact transcript is saved for you.** The tool itself writes the transcript exactly as the service returned
  it, so the saved copy does not depend on the agent re-typing it. An agent may still write another copy of its own,
  for example to a file name you asked for. That copy is the agent's, and it can differ.
  - It goes next to the recording, as `<name>.transcript.txt`, or to `transcripts/` for an attachment. A default
    name never overwrites an existing file: `-2`, `-3` and so on are used instead.
  - The agent can pass a file name you asked for as `save_path`. That file follows the usual overwrite rules. A
    model may also leave it out and save the default file instead.
  - The save uses the usual write approval, and the result names the file, its size and SHA-256.
  - If the file cannot be written, the full text still comes back, marked not saved, with the reason.
  - Plan mode refuses transcription before anything is uploaded.

### Fixes

- A failed `fetch_url` now shows as failed, not as a successful result that starts with "Error:".
- Saving a member in Agent Builder no longer makes a later **Grant to…** fail in VS Code.
- A recovery after a failed team replacement keeps every Off (image, transcription, search).

### Settings

- New: `unode.imageGenerationModel` and `unode.transcriptionDefault` (machine scope, User settings only).
  **UnodeAi** in the Settings editor now holds seventeen everyday keys.

### Security

- Three new destinations, all on your configured Unode connection: web search, image generation and transcription
  uploads. Each runs under the existing Read or Write, Workspace Trust, web-access and model-egress checks. Plan mode
  refuses transcription before upload.
- Codex's own image generation is turned off, so a Codex member makes images only through UnodeAi's governed tool.
- The v0.9.109 security re-audit is in SECURITY.md. It covers:
  - the three destinations and their checks;
  - two permission widenings found and removed before release;
  - the transcript the tool saves without asking each time;
  - a model's own copy of a transcript;
  - search queries leaving through Unode;
  - both npm audits at 0 on 2026-11-25.

### Validation

Validated on Windows 11 with the installed build:
- public web search with sources;
- a Unode `gpt-image-2` image;
- a Codex member's image through UnodeAi's image tool;
- granting and revoking the Time integration;
- a 19-minute recording transcribed in five parts and saved by the tool, by a Unode `gpt-4.1-mini` member.

Not verified on macOS.

## [0.9.108] - 2026-11-23

### Word: tracked changes and comments

- **Agents see who changed what.** `inspect_office` on a Word file lists each tracked change (R1, R2 …) with its
  kind, author, date and text, and each comment (M1, M2 …) with its author, text, the text it is attached to, its
  replies and whether it is resolved. The text can be read with all changes accepted (the default), with all changes
  rejected, or with the changes marked inline. Changes in the body, headers and footers are read. Footnotes and
  endnotes are not, and a formatting change is reported only by where it is and who made it.
- **`read_file` counts them.** A Word file with tracked changes or comments ends with one line such as
  *Revisions: 3 by 2 authors; comments: 2 (1 unresolved). Use inspect_office for details.*
- **Agents' edits to an existing Word file are tracked changes by default.** Replaced text, new paragraphs, new
  tables and new control or bookmark text are written as insertions and deletions with an author and a date, so you
  can accept or reject them in Word. The document's own Track Changes switch is not changed. The receipt names the
  author and lists the new changes.
  - **Unode › Office: Track Changes Default** (on by default) turns this off. A single request can still make a
    direct edit, but the agent is told to do that only after you agreed.
  - **Unode › Office: Author Name** sets the name, shown as *your name (via team member)*. When it is empty, the Word
    user name found on this computer is used (Windows), otherwise *team member (UnodeAi)*. Both settings are read
    from your User settings only; a repository cannot set them.
- **What cannot be tracked is asked about, not done quietly.** Replacing an image, changing the document theme, text
  that spans paragraphs, and control or bookmark text that spans paragraphs or still shows its placeholder cannot be
  written as tracked changes yet. Such an edit is refused with `edit-not-trackable`, and the agent is told to ask you
  whether to make it directly. Only after you agree does it send the edit again with `track_changes:false`; it never
  switches to a direct edit on its own.
- **Someone else's changes come first.** An edit that touches a tracked change it did not make in the same request
  is refused until that change is accepted or rejected. Agents can accept or reject a tracked insertion or deletion
  that stays inside one paragraph or covers whole paragraphs or table rows. Moves, changes inside other changes and
  formatting changes are left for you to decide in Word.
- **Comments.** Agents can add a comment to a phrase in a paragraph, in the body or in a header or footer, reply to a
  comment and mark a thread resolved, under the same author name. Resolving marks the whole thread, as Word does.
  They cannot delete comments or change the text of an existing comment.

### Excel: writing workbooks, with formulas

- **`edit_workbook` changes an existing .xlsx; `write_workbook` creates a new one.** Agents can set values, dates and
  formulas, set number formats and append rows. Appending directly under a table extends the table and fills its
  calculated columns. In an existing workbook, rows and columns are never inserted or deleted, and sheets are never
  added, renamed or removed. Writes go through the usual write approval, restore point and read-back check.
- **A relationship is written as a formula.** When you say "A = B + C + D", a total or a share, the agent is told to
  write the formula, not a number it worked out, unless you ask for fixed values.
- **Formulas are saved, not calculated.** UnodeAi does not calculate formulas when it saves them. The receipt says
  *Recalculated: no*, lists formula cells separately from value cells, and the workbook asks Excel to calculate it
  when it is opened. Other saved results in an edited workbook may be out of date until it is recalculated.
- **What is refused, and only there:** macro workbooks, digitally signed workbooks, a protected sheet (other sheets
  stay writable), table header and totals rows, part of a shared or array formula, pivot table areas, what-if data
  tables, cells that link to another workbook, and cells covered by a merged range. Each refusal says what can be
  done instead.
- **Formulas that read the web, run local code or link other workbooks are written as asked.** The receipt says what
  Excel may do when it calculates them.

### Recalculating a workbook, when you ask

- **`recalculate_workbook` calculates a workbook in Microsoft Excel (Windows) or LibreOffice, on a private copy.**
  It needs Commands and uses the ordinary command approval. It reports, cell by cell, only the values the
  application actually produced; error values such as `#DIV/0!` are reported as they are. A cell that comes out as
  `#NAME?` or `#BLOCKED!` is reported but not counted as recalculated, and is never saved as a result. The workbook
  itself is changed only if the agent asks to write the results into it, through the usual write approval.
- **Excel runs in its own new hidden instance** with macros disabled and link updates off, and quits only that
  instance. LibreOffice uses a new private profile with macros disabled.
- **Some workbooks are not recalculated, and the result says why:** formulas that use `CALL`, `REGISTER.ID`, `RTD` or DDE,
  anywhere in the workbook, a macro sheet included, and connections to local files or databases that refresh when
  the workbook opens. UnodeAi never refreshes a local-file or database connection. The formulas stay saved; you can
  open the workbook in Excel yourself.
- **Excel 4 macro sheets alone do not stop a recalculation.** They are left out of the private copy the application
  opens, together with the names on them or pointing at them, so no macro code runs. Any cell that depends on them,
  directly, through a name, or through `INDIRECT`, `OFFSET` or `EVALUATE` while a macro sheet is left out, is
  reported as not recalculated and is never written back. Your workbook keeps its macro sheets.
- **Formulas that read the web follow your Web access setting:** Allow runs, Ask shows the existing web card with the
  hosts (or says the address is built by a formula), and Off does not run. The setting is read again right before
  Excel or LibreOffice starts. Turning Web access Off after the calculation has run does not throw away its values or
  block saving them into the workbook on your computer.
- Links to other workbooks are not refreshed; their saved values are used.

### PDF: export, pages, forms and a visible signature

- **`export_pdf`** saves a PDF of an inspected Word or PowerPoint file, made by installed Word, PowerPoint or
  LibreOffice on Windows from a filtered copy. It needs Commands, and goes through the ordinary command approval and
  then the usual write approval. The receipt gives the page count and says what the filtered copy left out. It never
  saves over the file it was made from. A failed export is not retried with another application automatically; the
  result names the alternatives (another installed application, the built-in PDF output for documents UnodeAi made,
  or Save As > PDF in Word). When LibreOffice reaches its five-minute limit, the result names the next step for that
  kind of file.
- **`edit_pdf`** works on PDFs without Commands and without any application installed: merge, extract, delete,
  rotate, reorder and replace pages, add a watermark or page numbers, fill form fields (and optionally flatten them),
  and add text, an image, a sticky note or a highlight. It always writes a new file; an input is never overwritten.
  - Encrypted PDFs, digitally signed PDFs and XFA forms are refused. Merging, extracting or replacing pages of a PDF
    with form fields is refused unless you agree that the fields are flattened first.
  - Merging, extracting and replacing pages build a new document, so bookmarks, page labels and attachments are not
    carried over; the receipt says so. The other operations keep form fields, bookmarks and links.
  - A highlight covers whole PDF text items, so it can be wider than the words found; the receipt says so.
  - PDF body text itself is not edited; see the two routes below.
- **A visible signature, confirmed every time.** Save a PNG with a transparent background (up to 2 MB) under
  **Settings → More → My signature**. Agents can place it on a PDF page; each placement shows its own card with the
  page, the position and the start of the page text, and goes ahead only on **Allow once**. A declined placement is
  skipped and the rest of the request completes. The saved image stays on this computer and is not sent to a model. A
  signed PDF is a file like any other: an agent that reads it with its own file reading or a command can see the
  signature. It is not a digital (certificate) signature.
- **`view_pdf_pages`** turns up to 10 pages of a PDF into images for a model that accepts images (Windows, with
  Commands). Signatures that UnodeAi placed are covered by white boxes in those images.

### Changing the text of a PDF

- **From the source document.** The agent edits the Word or PowerPoint file the PDF was made from (Word edits are
  tracked by default) and exports it again with `export_pdf`, naming the earlier PDF. The receipt says whether
  UnodeAi's records confirm that this document is the source of that PDF. The check is only reported and never
  blocks the export. New pages can then replace the old ones in a combined PDF with `edit_pdf`.
- **PDF to Word to PDF.** Without the source document, `convert_pdf_to_docx` has installed Word on Windows turn a PDF
  with a text layer into an editable .docx, which the agent edits and exports again. This runs only if you have
  turned off Word's PDF-conversion notice yourself; UnodeAi only reads that Word setting and never changes it.
  Otherwise Word is not started and the agent explains how: open a PDF in Word once and tick *Don't show this message
  again*. Scanned PDFs without a text layer and encrypted PDFs are not converted.
- **Signed PDFs.** A file converted from a PDF that carries signatures UnodeAi placed, and any file made from it, is
  not turned into page images for a model, because its pages cannot be matched to the signed ones. `read_file` still
  reads its text.

### Open, Reveal and Export PDF from your results

- **Every delivered file and every file link has Open and Reveal.** In a Request summary, a Word, Excel, PowerPoint
  or PDF file now opens with its default app, and each file has a Reveal button beside it (Reveal in File Explorer,
  Reveal in Finder or Open Containing Folder, as VS Code names it on each platform). A file link in a reply has an
  actions button (⋯) with the same choices.
- **Export PDF, on Windows, for a .docx or .pptx.** It saves a PDF with the same name next to the file. It is your
  own action with its own command and write approvals, using that agent's current permissions, and it works while
  the agent is busy with another request. It does not run in Plan mode.

### Charts

- **`edit_office` can set or delete a PowerPoint chart's title.** Only the chart changes; a chart shared with other
  slides gets its own copy for this slide, and the embedded workbook is not copied. `inspect_office` reports each
  chart's type and its stored title. Charts in Word files are still not edited.

### Stopping a Word, PowerPoint or LibreOffice render

- **Stop cancels the request at once,** and nothing it produces afterwards is used. This covers rendering, PDF
  export, PDF-to-Word conversion and recalculation.
- **UnodeAi never force-ends Word or PowerPoint.** UnodeAi's helper closes its own copy at its next check and quits
  only the hidden instance it started, after a fresh check shows no other document open in it. If another document
  has opened in that instance, the instance stays open and the result says why.
- **LibreOffice conversions now have the same five-minute limit.** At Stop or at the limit, UnodeAi ends only the
  conversion processes it started with this operation's private profile, never another LibreOffice window.
- Temporary files are removed only after those processes are gone.
- The result reports separately whether the application closed, was left running or is still closing.

### Costs you can read

- **A stopped turn** shows *Partial usage ~$x*, or *Usage recorded, cost unknown* when no price is known.
- **Subscription CLI turns** show *Subscription (API-equivalent ~$x)*, or *Subscription, no per-turn amount* when
  there is no reference price. In Spend, new rows of that kind read *Subscription (no per-turn amount)* instead of
  *Price unavailable (tokens only)*.
- **Unknown usage is never shown as $0 or left blank.** A turn whose usage was never reported, including one whose
  process exited mid-turn, adds *+ 1 turn usage unknown*; with no counted turn at all the cost reads *Usage not
  reported, cost unknown*. The chat header uses the same wording; before, it showed a cost only when it was above
  zero.

### Smaller changes

- **Documents & images:** on Windows the third renderer choice reads **Prefer LibreOffice (Word/PowerPoint when
  LibreOffice is not available)**. On other platforms only **Automatic** and **Prefer LibreOffice** are shown. The
  list of installed applications also shows the new PDF export operations and PDF to Word conversion.
- Edited Word and PowerPoint files no longer gain folder entries their package did not have.
- Generated images: records of images that are saved and no longer in use are dropped at the end of each turn, and
  whenever there are more than 50 records. Unsaved images and images still in use are kept.
- The Autonomy menu's policy explanation calls a choice *explicit* only when it is set in your User settings. A value
  set only in the workspace now reads *inherited/default*.
- JSZip 3.10.1 is now a declared dependency, listed in THIRD_PARTY_NOTICES.md.

Validated on Windows 11 with the installed build and Office 16.0.20625: tracked changes and comments in a bilingual
Word contract, recalculation with Excel, a PDF pack with watermark and page numbers and its re-export, a signature
placed after approval and masked in the page image sent to the model, Open, Reveal and Export PDF from a Request summary,
Stop during a Word render (the hidden Word quit; Word processes already running were untouched), and the refusal of PDF
to Word conversion while Word's notice is on. Members: Claude CLI, Codex CLI and a Unode `gpt-4.1-mini` member. Not
verified: PDF to Word conversion with Word's notice turned off, rendering with PowerPoint or LibreOffice in this
release's run, and macOS.

### Known limits

- Not verified on macOS. The native features run on Windows only: rendering with Word or PowerPoint, `export_pdf`,
  `convert_pdf_to_docx`, `view_pdf_pages`, Export PDF from a card or link, and recalculation with Excel.
  Recalculation with LibreOffice has not been verified outside Windows. Text added to a PDF (watermarks, page
  numbers, text, form values) needs an installed Windows font for its language; elsewhere it is refused with
  *font-unavailable*. The Word user name for tracked changes is detected on Windows only.
- **If VS Code closes, reloads or crashes during native rendering,** a Word or PowerPoint instance UnodeAi started can
  stay running in the background. The next start removes the temporary files only after that instance has exited; it
  does not end it. The Stop button does not leave this behind.
- After Stop, UnodeAi's helper finishes closing in the background, with no guaranteed time: an application call
  already running, such as an export, completes first. A render's temporary files are removed later, only after
  UnodeAi, its helper and the application have all exited.
- Signatures are covered only in `view_pdf_pages` images, and only in files UnodeAi produced that have not been
  changed outside it since.
- Footnotes and endnotes are not read for tracked changes or comments. Agents cannot write, accept or reject
  formatting changes or moves.
- A cell that comes out as `#NAME?` or `#BLOCKED!` is reported but not counted as recalculated; LibreOffice in
  particular may lack a function Excel has. Cells that depend on an Excel 4 macro sheet are not recalculated.

### Security

- Signature images stay in UnodeAi's storage on this computer; only `edit_pdf` reads them, after you confirm each
  placement, and the saved image is not sent to a model. A placement waits for a person's **Allow once**; nothing is
  remembered between placements. Known limit: a signed PDF saved in the workspace can be read, signature included, by
  an agent's own file reading (Claude, Codex) or a command; UnodeAi's own page images cover the signature.
- `RTD` counts as local code: it starts a program registered on this computer, so a workbook that uses it is not
  recalculated.
- `recalculate_workbook`, `export_pdf` and `convert_pdf_to_docx` run under the ordinary Commands gate, Plan and
  read-only limits, Workspace Trust and the native-render policy, like `render_office`. Workbooks that would run
  local code or refresh local data connections are not recalculated; Excel 4 macro sheets are left out of the copy
  the application opens; web reads follow the Web access setting.
- UnodeAi reads Word's PDF-conversion notice setting and never changes it.
- Export PDF from a card or link uses the agent's current permissions and the ordinary command and write approvals;
  it grants nothing new.
- The two new Office settings and the image connection are authority settings, read from User settings only.
- The v0.9.108 security re-audit is in SECURITY.md: the Office, PDF and recalculation tools under the ordinary
  Commands gate (also on a Codex CLI member, for the four new native tools), what a workbook recalculation may and may
  not run, the saved signature and its known limit, the tracked-change author and signature confirmer names that go
  to the model with tool results, two known limits of native Office steps, and both npm audits at 0 on 2026-11-22.

## [0.9.107] - 2026-11-20

### Office work with traceable data

- Read XLSX and CSV with version-bound ranges, formula/cache distinctions, explicit encodings and paged delivery
  coverage. Compute selected data in the host and use it in checked Word tables and editable PowerPoint tables/charts.
- Create editable PPTX, including staged drafts, and make supported version-bound edits to existing Word/PPTX
  packages. Preserve untouched parts and keep supported chart caches and embedded editable data consistent.
- Prepare richer Word/PPTX JavaScript with `build_office`, then execute the fixed-hash program through the existing
  command route. Ordinary document generation remains usable with Commands Off.
- Generate illustrations through an explicitly selected supported image connection, preview/regenerate/save originals,
  and insert verified assets. No automatic paid retry, chat-key substitution or new per-image approval.
- Render passive copies with installed Word, PowerPoint or LibreOffice on Windows. Workspace renderer preferences
  choose candidate order; existing file, Commands and native network choices still apply. Stop never globally kills
  interactive Office. Render, image delivery and independent visual review remain distinct observations.
- Keep private operation/artifact metadata for actual source, copy, original, preview and saved-byte versions; visual
  transport records include their selected connection/model. History grants no access and does not retain image pixels.
- Return optional request-level language/layout suggestions after successful typed saves, without automatic edits or
  added approval. Source ids and checking limits are explicit; rendered layout is not inferred from structure.

### Team and everyday work

- Reorder Team rows by dragging or keyboard without changing semantic roster order, the coordinator or running work.
  Adding one member offers **Edit X's instructions** in the existing result and focuses that member's Agent Builder.
- Choose connections/models per role before creating a team; validate the complete plan before saving it. Opening a
  builder no longer requests live metadata for a connection the user has not selected.
- Share a read-only effective policy/availability display across Security, Setup Guide and the selected Chat Autonomy
  explanation, while the existing live policy owners continue making every execution decision.
- Keep the explicit strict review choice and add review-when-author-known semantics using the latest actual byte
  writer. Unknown authors remain labeled unknown. Spreadsheet, Office-object and rendered-page evidence are bound
  to actual versions, receipt selectors and the review attempt.
- Improve compact Workbench layout and actionable, copyable diagnostics for recognized Windows CLI setup failures.
  Keep no-run dispatch replies associated with their original requests across restoration.
- Reuse installed skill resource roots and optional licensed helpers through the existing runtime/file/command
  permissions. Built-in Office generation does not require those optional runtimes.

Validated on Windows 11 with the installed build: Word and LibreOffice rendering, an already-open PowerPoint left
untouched, and Word/PowerPoint generation from workbook data by Claude CLI members and by Unode `gpt-4.1` and
`gpt-4.1-mini` members. Not verified on macOS.

### Security

- The v0.9.107 security re-audit is in SECURITY.md: image generation's fixed endpoint and key, the managed Office
  runner and native rendering under the ordinary Commands gate (also on a Codex CLI member), the known limit of Stop
  during a native render, the new bundled dependencies, and both npm audits at 0 on 2026-11-22.

## [0.9.106] - 2026-11-18

### Reviews close the loop

- **A reviewer's findings are numbered and kept.** When a reviewer closes its review with evidence, UnodeAi numbers
  the findings F1, F2 and so on, and keeps them with the review. They stay readable after the project manager decides,
  bounded and with secret-looking text redacted. They are internal: portable exports leave them out.
- **The project manager decides each finding:** fix it, ask for a fix, not adopt it (with a reason), defer it,
  dispute it, or ask you. Nothing is closed in bulk.
- **A fix is checked on the new version.** A finding closes only when an independent reviewer rechecks the fixed
  version of the same file and cites what it read there. A recheck of the version before the fix, of another file, or
  by the person who made the fix does not close it, and a file changed during the recheck leaves the finding open. A
  recheck of an earlier fixed version closes it for that version only, and the Review section says it changed later.
- **The project manager's own work goes through the same review,** and work nobody reviewed says so.
- **A Codex reviewer can cite what it read** and close its review in a later turn of the same task. An existing Codex
  conversation keeps its earlier tools until a new model conversation.
- **A reviewer is told to close its review with evidence**, even when the task asks for the conclusion in its reply;
  the reply still reaches the project manager. A Claude CLI reviewer is told the session's full tool name and how to
  load it. If a review closed without evidence, the project manager is told why its findings cannot be tracked, and
  that a new review of the same input can track them.
- **A review is accepted only after each finding is decided.** A reviewer that finds no defect closes with no
  findings; a pass is not a finding. If the project manager accepts a review while a finding has no decision, UnodeAi
  refuses, lists those findings, and says how to decide them in the same call. Before, such a finding showed as "not
  decided yet" next to an accepted review.
- **A rework comes back.** When the project manager sends a result back for rework after its run had ended, the
  rework's reply now reaches the project manager. Before, it was lost.
- **The Job outcome has a Review section.** It lists each finding with its state and reason, and the files the
  project manager wrote that no review covered. A request without a team job says "Independent review: none" under
  Changes. **Review changes** only opens the changes; it records no verdict.
- **A Job outcome card replaced by a later card of the same request** is no longer reported as a display problem.

### First use happens in the Workbench

- **First use opens in the Workbench, the UnodeAi tab in the editor area.** It is as easy to see as the old setup
  wizard was.
  - After a fresh install it opens once, without taking focus.
  - **UnodeAi: Get Started**, the empty Team panel's **Start your first task** and **Settings → Providers → Start a
    task in Chat** open it too. An open Workbench comes to the front; a second one never opens.
- **With no agents, the Chat is where you start.** It shows "What do you want to get done?", up to three editable
  suggestions, the message box and Send. No other controls appear until you have an agent. The Workbench and the
  sidebar Chat show the same screen. The setup wizard is gone, and Open Chat no longer asks you to create a team
  first.
- **Write your goal first; UnodeAi asks only for what is missing when you press Send.**
  - It checks the connection without a model request. If something is missing, one card says what: set an API key,
    choose or sign in to the Claude or Codex CLI, or pick a custom gateway's model.
  - Otherwise two buttons appear, each with what it costs: **Start this task with the three-person team**
    (recommended) and **Start this task with Solo**, plus **Custom team…**.
  - Only a start button creates agents and sends your goal, and a double click starts it once.
  - **Use a different connection** changes this task's connection only.
- **New Starter Team:** a project manager, a new **Generalist** who does the work, and an independent **Reviewer**,
  plus Solo. The Generalist has the tools of code generation and documentation.
- **Your goal is kept.**
  - Your goal survives a reload, and a reload never sends it again.
  - If you create a team another way, the goal moves into its message box, unsent.
  - If UnodeAi cannot save the start, it sends nothing and says why.
- **Nothing pops up after a first start:** no key prompt, no "send the PM a task" notice, and no question about Run
  commands. Explicit Off stays Off.
- **A quiet first screen.** While the team is empty:
  - the Team panel's title bar shows only Settings;
  - Chat shows no title-bar icons;
  - the Activity view is hidden.

  Everything returns with your first agent. Also while the team is empty:
  - the Team panel shows no **Status key**;
  - a window that opens with no agents shows no stale reference-price reminder. The next window that opens with an
    agent shows it as before.
- **Send stays in view.**
  - In the Chat, and in a Workbench whose message box sits in the page, a long message grows the box only into the
    room the conversation leaves, at most 200 px. The box then scrolls inside itself, and the page does not scroll.
  - This also holds in a narrow (~170 px) or short sidebar.
  - A short Workbench no longer reserves the message box's height twice.
  - A pending decision is never shrunk: a view too short for it still scrolls the page.
- **Coming back after a reinstall.**
  - Your team comes back where the project still has it.
  - With saved teams, **Load your team: <name>** is one click.
  - A reinstall or upgrade opens nothing by itself; only a fresh install opens the Workbench once.
- **Set up Claude CLI** now fills in `claude auth login`, the current Claude Code sign-in command. The previous
  `claude login` started a chat session instead.

### A setup guide

- **UnodeAi: Setup Guide** goes through the basic setup in six steps: connections, team, permissions and safety,
  folders, skills and MCP, and continuing in the Workbench.
  - Open it from the Command Palette, **Team Actions… → Setup guide…**, **Settings → Providers → Setup guide**, or
    the line under the first-task screen. It never opens by itself.
  - **Settings → Providers → Start a task** (before: Start a task in Chat) opens the Workbench, as it did; the guide
    has its own button beside it.
- **It shows what is set and opens the place to change it.** Permissions are shown as they are in effect. It never
  loosens one, and an Off stays Off.
- **It never sends a task.**
  - Creating a team in the guide creates the agents on the connection, and for a custom gateway the model, chosen in
    the guide. The default connection and your first task's connection do not change. A goal already written on
    the first-task screen moves into the new team's message box, unsent, as with any team.
  - **Continue in Workbench** opens your project manager's conversation, or Solo's. You write the task there.
- **Checks run only when you press them.** Opening the guide or moving between steps starts no program and makes no
  request. **Check readiness** says that it runs the CLI. A sign-in command is typed into a terminal, not run.
  When it finds a CLI ready, the CLI's row shows the version it reported ("checked by Check readiness here") in
  place of "version not checked yet". This is shown in the guide only; Settings' record of CLI checks does not
  change.

### Six new skills

- **frontend-design**, **internal-comms**, **security-threat-model**, **webapp-testing**, **gh-fix-ci** and
  **mcp-builder**, adapted from Apache-2.0 skills by Anthropic and OpenAI.
  - New agents of the matching roles start with them.
  - Agents you already saved keep their own playbooks; add a skill under **Agent Builder → Skill Playbooks**.
- **They ship as instructions and reference text only.** A helper script is reference text that the agent writes
  into your project and runs with its normal Run commands permission.
  - webapp-testing uses the granted Playwright integration first.
  - mcp-builder runs evaluations with the agent's own model and tools, without a separate runner or API key.
  - gh-fix-ci runs `gh run rerun`, `gh workflow run`, `gh pr edit` and changing `gh api` calls only when your task
    asks, because UnodeAi does not recognise them as outward actions.
- **Skill folders refuse more script types:** `.py`, `.pyw`, `.pyc`, `.rb`, `.pl`, `.php`, `.bash`, `.zsh`, `.vbs`,
  `.wsf`, `.psm1` and `.jar`. This holds in the skill validator, at load and read time, and in the packaged-extension
  check.

### Installs outside your project ask once

- **An agent's command that installs outside the project now asks once, in the existing command card, when it would
  otherwise run automatically.** This covers:
  - global npm, pnpm and yarn installs;
  - `playwright install`;
  - `winget`, `choco` and `scoop install`;
  - `pip install` outside a project virtual environment, or into a folder outside the project;
  - `npx` / `npm exec` of a package the project does not declare.
- The card names where it installs, and the size where known.
- Permission you already gave (a `unode.allowedCommands` entry or **Allow for project**) is not asked again.
- Denying installs nothing, and the agent carries on with the rest of the task. Installing inside the project does not
  ask. Other forms are not guaranteed to ask.

### Settings and commands, each in one place

- VS Code's Settings editor shows UnodeAi in two sections: **UnodeAi**, with 12 everyday keys, and
  **UnodeAi › Advanced**, with 51. No key was renamed or removed, and every default, type and scope is unchanged.
- The UnodeAi Settings panel has **All settings** and **Open settings file (JSON)** at the top of every tab.
- **The Command Palette lists 28 commands instead of 76:** the everyday ones, Team Actions…, and the commands with no
  other place. Every command keeps its id, its handler and its shortcut, and each hidden one is reachable where you
  use it.
- **Title bars have at most four icons.**
  - Team: Open Workbench, Add Agent, ⋯ Team Actions and Settings. Solo, Send Message, Collapse/Expand, Dashboard,
    Run/Edit Workflow and Saved Task Batches are in Team Actions.
  - Chat and Activity show three icons each, with the rest under "...".

### Fixes

- **A check the PM could not run is told once, in its request.** When commands are Off or a policy refuses a PM's
  check, the "Command blocked … Enable Commands" notification no longer appears on top. The `run_checks` card (expand
  it for the full refusal), or the note after the PM's reply, gives the steps to `unode.commandApproval`. Commands
  stay Off, and the check shows as not run.
- **A Codex agent with no Codex CLI chosen asks for one.** In a profile that never chose a Codex CLI, a new Codex
  agent failed to start with only "ENOENT: no such file or directory, realpath ''". Its start now opens Check /
  choose CLI, titled "An agent needs a Codex CLI to start", and goes on with the program you choose and confirm.
  The list comes first: it does not ask "Allow model metadata requests?". It looks up the latest npm version only if
  `registry.npmjs.org` is already allowed, and shows a version looked up in the last ten minutes; otherwise it says
  the latest version was not looked up.
  Close the list, and nothing is started. The chat then gives numbered steps: Settings, the Providers tab, Check /
  choose CLI… on the Codex CLI card, then send again. A notice offers **Open Settings: Providers**, which opens that
  tab and changes no setting. The agent is not marked Blocked, so the next request to it, the PM's included, asks
  again. The task card in the Chat and in Activity says **Did not start** for that dispatch, not Blocked, and counts
  it apart from the tasks ("0 complete · 0 partial · 0 blocked · 1 did not start").
- **A task whose teammate never started no longer follows every later reply.** When a teammate's start was refused,
  for example because no Codex CLI was chosen, its task came back to the PM as blocked. If the PM never decided it,
  every later PM reply ended with "1 delegation result still needs a decision", even after the next request was
  done, and a `complete` close was refused. The refusal also never reached the PM, only the teammate's chat. It now
  ends that dispatch as refused, with its reason, as a team policy refusal before the start does. The PM's next turn
  lists it under its previous turn, and the reply's dispatch count says 1 refused. Such a task owes no decision.
  The refusal is kept in that request's run, even when the request had already ended, so a reload and the evidence
  pack count it once.
  A request none of whose dispatches was taken, each one refused by team policy or never started, now closes as
  **Partial**, not Complete. Its Job outcome lists each one under Remaining, for example "Codex Reviewer: did not
  start, so it never took this task". A request in which some task ran closes as before.
  A refused dispatch is now kept once when the window saves its runs. Before, merging a run with its stored copy
  could keep the same refusal twice, so a Job outcome counted one refused dispatch as two. A run already stored with
  a refusal twice is read back with it once.
  Nothing is decided for the PM: a decision it records still counts, and a real result still needs one. The line
  now names the teammate and the task that still need a decision.

### CI

- A push of only the documents that ship (README, USAGE, CHANGELOG, SECURITY, the wiki) runs:
  - the documentation checks;
  - the unit tests that read those documents;
  - one Linux package build.

  It skips the other unit tests, mutation and e2e. Tags and every other change still run the full workflow.

## [0.9.105] - 2026-11-17

### Codex's Computer Use asks you

- **When a Codex agent uses Codex's own Computer Use, Codex's question about an app comes to you as a card**, for
  example *Computer Use: Notepad* with *Allow Codex to use Notepad?*. Its choices are **Allow once**, **Allow for this
  conversation**, **Always allow `<app>`** and **Deny**, each only when Codex offers it. Before, UnodeAi declined the
  question without showing it, so Computer Use could not be used.
- Codex keeps a lasting answer in its own settings; UnodeAi stores none. On **Deny** nothing runs, and the tool shows as
  failed. In Plan mode, under a Folder Access ceiling or with Workspace Trust off, the question is declined without a
  card.
- Each action then shows as a Codex-native tool row: Codex runs it, and UnodeAi does not approve or check each action.
  While Codex operates an app, it moves the mouse and brings that app to the front for each step, so pressing **Stop**
  may take more than one try.
- Checked in the field with Codex 0.169.0-alpha on Windows: an allowed action, a new conversation asking again,
  **Always allow** kept across conversations, **Deny**, and **Stop** during an action.

### Images from MCP tools reach the model

- **A picture a UnodeAi-managed MCP tool returns (a screenshot, for example) now reaches a Claude CLI or Codex CLI
  agent** with that tool result. PNG, JPEG, GIF and WebP are sent, at most 4 per result, each at most 5 MB and 10 MB
  together; the result's text says what was left out and why.
- **A Codex CLI agent is told how to see the picture.** Codex calls UnodeAi's tools from its own code tool, where the
  result is one piece of text with each image as a `data:image/` line. Each managed MCP tool's description, and each
  result with an image, tell the agent to pass that line to `image()`. Without this, a field check's agent sometimes
  looked for the picture in the wrong place and said it could not see one.
- **An OpenAI-compatible agent gets each image as one of its temporary assets**, named in the tool's result. It looks
  at one with `send_image_asset_to_model`, under the same media-upload decision as any other image.
- UnodeAi's chat, snapshots, logs and exports keep only the text, never the image bytes. An OpenAI-compatible agent's
  images are temporary files; SECURITY.md gives their lifetime.

### Agents follow what UnodeAi actually does

- The PM is told to mark a task done only when it records the result accepted, not when the result arrives, to run
  checks when the team has a configured check, and never to report a check that did not run as passed. It is told what
  **inspect_task_status**, **cancel_task** and **continue_task** do.
- **Every teammate that can run commands is told to wait for its commands to finish on an assigned task.** An
  OpenAI-compatible teammate that started a command in the background and ended its turn handed back only "started";
  it is now told to wait with `check_command`.
- The security, application-security, privacy and GRC roles get the reviewer guidance. Role descriptions now match
  what the roles do.
- A Claude agent is no longer told that its own Read, Grep and Glob see only the working folder; it is pointed at the
  UnodeAi file tools that apply the read access you granted.

### Marketplace and models

- **A role added from the Marketplace uses your default connection**, with that connection's model for the role, as
  *Create a team* does. Before, it always used Roam and dropped the role's model override.
- Each role tier's default model is now also in its connection's model list, so the picker shows the model a new agent
  gets.

### Skills

- Skills follow current standards and the project's own rules: RFC 9457 for API errors (a project on RFC 7807 keeps
  it), the project's own WCAG target, the OWASP Top 10 2025, the repository's own commit convention and any package
  manager. Review skills end with findings and PASS or FAIL.
- **The secrets skill forbids repeating a secret's value**, in whole or in part, and asks for only where a secret is
  and what type it looks like. This is an instruction to the model, not a filter in UnodeAi.
- Overlapping skills now split the work: debugging and root-cause analysis, page and component accessibility, API
  contract review and versioning.
- The Marketplace's copy of each skill's text is now generated from the skill itself.

### Chat and settings

- A turn you stopped now reads *Stopped `<time>`* instead of *Finished `<time>`*.
- A long chat no longer copies every request summary each time it redraws.
- **Check / choose CLI** lists programs whose version was checked by that version, newest first.

### File access

- **A Codex agent's file read outside its folders now offers Grant access.** When a Codex agent read a file outside its
  folders with UnodeAi's `read_file` (an installed Codex skill, for example), the read was refused and nothing offered
  access. The refusal now brings the same notice and chat item as on other routes, and a **Read** grant of that file
  or its folder lets the agent read it. Before, only a **Read + Write** folder grant reached this tool.
- **Revoking a Read + Write folder now also ends a Codex agent's reads of it in the running turn.** Before, the
  agent's `read_file` could keep reading that folder until the turn ended.

### Known limits

- OpenAI-compatible agents do not read skills installed for Claude CLI or Codex CLI. To give one a skill folder, use
  **Grant access**.

### Security

- The v0.9.105 security re-audit is in SECURITY.md: the Computer Use card, MCP images, the temporary image assets, the
  read-only view of request summaries, a Codex agent's `read_file` and your file grants, and both npm audits at 0 on
  2026-11-17.

## [0.9.104] - 2026-11-16

### A Codex teammate's own question reaches its coordinator

- **When a Codex CLI teammate asks with Codex's own question tool during a delegated task, the question goes to the task's coordinator** as that teammate's question on the task, the same way as `send_message`, under the same checks and the request limits you set. The answer comes back into the same task. Codex keeps working meanwhile. The teammate's chat shows *Dev asked the coordinator of this task with Codex's own question tool: …*, and the PM's chat shows it under the task like any teammate question: *Dev asked a question on its task …*
- A Codex agent you talk to directly shows its question in the chat; answer it there. A question that cannot be sent says why in the chat.
- Teammates are told whom to ask: on a task, the coordinator that assigned it; otherwise you. Solo is never told to ask a coordinator.

### The Agent Builder keeps every playbook

- **Saving an agent keeps all its playbooks.** Before, a save kept only playbooks listed in the Marketplace catalog, so an unchanged Contract Analyst lost 4 of its 7 playbooks. Now every playbook UnodeAi offered the form is kept: the catalog's, every role template's and the agent's own.
- An agent that lost playbooks in an earlier save does not get them back by itself. Open it in the Agent Builder and select them again under **Skill Playbooks**.
- 13 playbooks that role templates already used are now listed in the Marketplace catalog, including two new categories, **Legal** and **Marketing**.

### Times in Chat follow Windows

- **Chat follows Windows' clock also on an editor whose time-zone data is older than Windows'.** Before, only an editor that knew no time zone was corrected.
- **After a daylight-saving change, times follow Windows without a reload.** Chat reads Windows' clock again when its window regains focus (at most once a minute) and every ten minutes, and draws its times again. Details you opened stay open. The message log's times follow too.

### Your place in the chat

- **After Continue, keyboard focus stays on the card,** also when focus had left the button before the answer came. Before, Tab could start again at **Earlier results** at the top of the chat. A card button that goes away when you press it leaves focus on what takes its place on the card, or on the card itself.
- When the message you are reading is drawn again, the chat holds your place by the message after it.
- **Every running delegation keeps its card.** Only finished runs count toward the 12 cards Chat keeps, so a task that still runs never loses its card.
- **After Import Chat replaces a chat with an older export, its earlier results show at once** under **Earlier results**. Before, they waited for the next message.

### Tool calls in the XML format

- With an OpenAI-compatible model that calls tools in the XML format, an argument inside `<![CDATA[ … ]]>` reaches the tool exactly as written, including markup and a literal closing tag. Entities are not decoded. Without CDATA, a value ends at its first closing tag.

### Known limits

- While Chat follows Windows instead of the editor's own clock, every time uses Windows' offset of today. A time from before a daylight-saving change, or before a change of the zone's rules, can show an hour off. The stored time is unchanged.

### Security

- Security: SECURITY.md is re-audited for this release.

## [0.9.103] - 2026-11-15

### Teammates can ask the PM while they work

- **A teammate can message the PM during its task.** It sends a note, a question or a blocker about that task. The PM's chat shows it under the task, for example *Dev asked a question on its task "…": …*, and the PM wakes once to read it, unless you stopped the PM. Teammates on Claude CLI and Codex CLI can send it too, not only OpenAI-compatible ones.
- **The PM's answer goes back into the same task.** If the teammate's turn is still running and can take it, the answer arrives in that turn. Otherwise the teammate ends its turn waiting, and the task continues with the answer as soon as it comes. Meanwhile the request stays **In progress**. While a question is unanswered, the PM strip says *Dev asked the PM a question on …* with **Ask the PM**, which fills the message box and sends nothing.
- A question asked while a teammate redoes work the PM sent back reaches the PM, but the answer does not come back into that turn. The teammate is told to end its turn saying what it needs, and the PM can send the task back with the answer.
- Each message, result and automatic review is charged to the request its task belongs to. When two of your requests are open, each gets its own PM turns.
- A Codex teammate whose conversation started before this version cannot ask the PM in that conversation. The chat says so once per conversation and names the fix: select the agent, open the Chat menu and click **New Model Conversation (keep chat)**. The visible chat stays; the model's earlier context does not carry over.
- If a waiting teammate's process ends, its task ends as interrupted. **Stop** on the teammate's Team row cancels the wait.

### Messages to a working Claude agent

- **A message you send while a Claude CLI agent works now reaches its running turn**, as it already did on Codex and OpenAI-compatible agents. The Send button shows **⚡** once UnodeAi has seen that agent's CLI take such a message. Until then it shows **↓**, and the message runs after the turn.
- If the agent's reply is ready before it has read your message, the turn goes on with your message. You get one turn, with both replies in the chat and one cost.
- When a message cannot go into the running turn, the chat says *Your message will run after this turn.* If the agent stops before reading it, the chat says *Your message was not delivered: the agent stopped before reading it. "…" Send it again if you still need it.*

### Delegated work has no wait timer

- **A task the PM hands out is never timed out.** The PM ends its turn with a progress report: what is delivered, what still runs and what blocks it. The task's result wakes the PM when it comes, however long it takes. No new task shows **Timed out waiting for teammate**.
- A request stays **In progress** while its work runs or waits for a busy teammate, also after a PM turn that ended without a reply. Before, a task still waiting behind its teammate's other work could leave the request reading **Answered**.
- A task waiting for its busy teammate reads *queued* in the PM's task status, not *unknown*. It can also be the replacement for a task the PM supersedes. A task whose teammate failed to start reads as ended before it started.
- Claude CLI and Codex CLI teammates that can run commands are told to run an assigned task's commands in the foreground and wait for them, even when they take minutes. A result that arrives after the teammate's turn ends reaches neither the task nor the PM.

### The PM strip

- **No activity: Dev (3 min, running a tool).** A running teammate that has shown no activity for two minutes is named on one line, with **Ask the PM**. That button puts a message asking the PM to check on it into the message box and sends nothing. A teammate waiting for an approval, for access or for the PM's answer is not named there.
- After three questions on one task, the strip notes how many the teammate and the PM have exchanged.
- In the Workbench, only the strip's buttons catch clicks. You can click and select the messages behind its text again.

### Stop and interruptions

- **A stop UnodeAi makes interrupts delegated tasks; your Stop cancels them.** When UnodeAi itself stops an agent (a restart, a settings change, closing the window, or its process ending), the tasks it was running or had queued end as interrupted, not cancelled. The PM can then redo them as replacements. The PM's chat says why, for example *… its session was stopped by UnodeAi (a restart, a settings change, closing the window, or its process ending) while it was running. To go on, ask the PM in this chat to run the task again, or to record it as abandoned.*

### Background work of a Claude agent

- **When something a Claude CLI agent started in the background finishes after your request ended,** a notification says so, with **Continue**. In that turn the agent can read files but cannot run commands or change files. **Continue** sends the agent an ordinary message under your usual approvals and limits. If the agent has since stopped or restarted, or is working on another request, nothing is sent and a notice says so. Dismissing the notification does nothing.
- The cost of that turn is a receipt of its own. It is no longer added to your next request.

### Required outputs a command made

- **A required output that a command made now counts.** Before, a teammate could run a script that wrote the task's file, and the result still said *required output not written*. Now the result says the output is at its place, and that who wrote it is not recorded. UnodeAi looks only where the teammate may write, including a folder you granted **Read + Write** while the task ran. It accepts only the kind the task names (a file or a folder), and a file unchanged since the task was handed out does not count. It never looks at a place on another computer.

### One card per request

- **Each request has one card in the chat.** The card shows the latest report: the **Job outcome** once the request's team job closed, otherwise its **Request summary**. When there was more than one report, the collapsed line says *Latest of N reports*, and the details list the **Earlier reports**. Before, a delegated request showed a Request summary under the reply that handed out the work and a Job outcome under the closing reply.
- A card has at most one main button. On a Job outcome it is **Review changes**, or **Open evidence** when there is nothing to review. A Request summary now offers **Open** for up to five files the request wrote, and the first one is its main button.
- A card whose reply is no longer in the chat moves to **Earlier results** at the top of the chat. That entry says whether the reply is older than the 50 messages a chat keeps or is not in this chat. The card's buttons still work there.

### Long chats and your place in them

- A long chat keeps its messages in their order across reloads, and its **Attached context** lines survive a reload. Before, older rows could move below newer ones, a new reply could appear above older history, and a reload dropped every **Attached context** line. A message sent after importing a conversation now appears after it.
- **Once a chat has dropped its oldest messages, one line at its top says so:** *Older messages are not shown here. UnodeAi: Export Messages saves the team's most recent messages.* The chat then starts at its oldest kept message: finished tool cards, analysis, delegation and context cards from before it are no longer shown there; hiding them deletes nothing, and a finished job's evidence stays available through **Export → Evidence report**. Work still running or waiting stays in view, within the newest-12-runs limit under Known limits.
- **Grant access** and **Continue** keep your place. The conversation no longer jumps to its top when you press them, and keyboard focus stays on the card, so Tab goes on from there. This also holds when you were in another part of the window meanwhile. After the **Grant access** picker closes, focus returns to the chat you opened it from, if that chat is still visible.
  - *Corrected in 0.9.104:* after **Continue**, focus did not always stay on the card. Tab could start again at **Earlier results** at the top of the chat.

### Clearer messages

- An interrupted task's line in the PM's chat says to ask the PM to run the task again or to record it as abandoned, and no longer names an internal parameter. An approval that timed out says to ask the agent in this chat to try again.
- Lines UnodeAi adds while the PM's turn is running, such as a blocked check, no longer end the turn on screen or restart its clock.
- When Chat loads, the **UnodeAi** output panel gets one `clock:` line. It compares the time zone and offset of Windows, of the extension and of the Chat view, and says whether times on screen match Windows. A reload adds another line only when a clock changed. Nothing on screen changes.

### Known limits

- Messages into a running Claude CLI turn were validated on Claude CLI 2.1.318 with Haiku.
- A Claude agent's background turn whose CLI process exits before that turn's result records no cost receipt for it.
- On an editor whose time-zone data is older than Windows', or after a daylight-saving change while the window stays open, times in Chat can be an hour off. After a daylight-saving change, **Developer: Reload Window** corrects them.
- A blocked PM check can show its reason in the chat and in one or two notifications.
- Chat keeps cards for the newest 12 delegation runs. Once 12 newer runs exist, an older run's card leaves the chat even while its task still runs. The task keeps running, and its result still reaches the PM.

### Security

- Security: SECURITY.md is re-audited for this release.

## [0.9.102] - 2026-11-13

### A Codex command that leaves its sandbox

- **A Codex command that leaves its sandbox comes to you.** On **Approve for me**, Codex's own reviewer no longer approves it. In 0.9.101 that reviewer let a command write into a folder you had not granted. Codex's first such request in a turn is sent back, with one chat line, so Codex tries inside its sandbox, unless a command already failed in the sandbox in that turn, the command is a recognised destructive or outward one, or the request needs network or carries a field this version has not measured. Every other request is a card that shows the exact command. On **Ask for approval** the card comes at once.
- The card can grant that folder **Read + Write** to the crew for this session, or allow network for that agent for this session. Either choice then runs the command once. Network is off by default. The network choice appears when Codex asks to run, outside the sandbox, the same command that just failed to connect inside it with an error UnodeAi recognises (PowerShell's, curl's and git's, and now npm's and Node's own connection errors), or when Codex's request itself says it needs network. Allowed network is listed in **UnodeAi: Security** → **Codex network for this session**, where you can remove it. A reload ends it.
- The card's own record keeps the program's name, your choice and the time, never the command's text.
- A folder you grant with **Grant access** becomes writable in a Codex agent's own sandbox from its next turn. A revoked grant leaves it the same way.
- An open **UnodeAi: Security** page updates by itself when a file grant or Codex network changes.
- Known limits of Codex's Windows sandbox: PowerShell inside it may refuse to run `npm` and `npx` (the sandbox account's script execution policy). npm takes about 70 seconds to report a refused connection, so Codex may finish before it asks. PowerShell's `Invoke-WebRequest`, `curl.exe` and git with its default settings cannot use HTTPS there even with network allowed. A command that your own Codex settings always allow (`~/.codex/rules`) runs outside the sandbox without a card.

### The PM strip

- When a coordinator is selected, a strip above the message box says what the PM's team is doing now. It replaces the PM status block under each coordinator reply.
- Every task that still needs a decision nothing will record by itself, from this request or an earlier one, is a dated reminder on that strip. It names the task and what clears it, with **Ask the PM**, which fills the message box and sends nothing. Work this window did not start is never shown as running. A finished result whose copies conflict, or whose decision UnodeAi cannot place, can now be closed by rejecting it or by a real redo; a decision that cannot close it is refused, naming the two that can.

### Late results

- **A teammate's finished work always reaches the PM.** When a teammate finishes after the PM stopped waiting for it, its result wakes the PM, however long the work took. Before, a result that came more than ten minutes after the PM's wait ended was recorded as **Timed out** and given to no one: a task that took 21 minutes showed red, and the PM never got its report. Until the task ends, it keeps the access it was granted; **Stop** or cancelling the task still ends it. A task still waiting for a busy teammate is recorded when it starts, however late, and ends with its access when that teammate is stopped or removed first.

### Hardware Procurement team

- **Hardware Procurement team.** **UnodeAi: Create/Save/Load a Team… → Load system defaults → Hardware Procurement** creates a Project Manager, Procurement Analyst, the new Hardware Technical Analyst, Financial Analyst and Contract Analyst, plus Solo. The Hardware Technical Analyst checks models, compatibility, capacity, power and cooling against sourced specifications; it is also in **Add Agent** and Marketplace **Role Templates**.

### Request summary

- The Request summary names the agent's own commands. A native Read that succeeded is no longer reported as a refused Read + Write. A folder the agent can only read offers **Read + Write**. A required output written in another folder is named with both places. A refused save into a folder the agent can read says that saving needs **Read + Write**.

### Agent Builder and saved teams

- Saving an agent in Agent Builder keeps its own tools; only a capability you tick in that save adds tools. Every preset and template starts with the shared role defaults. A saved team keeps each Codex agent's permission choice. A Reviewer's own work reaches the PM as its own.

### Opening Office files on Windows

- On Windows, a chat link to a Word, Excel, PowerPoint or PDF file opens through File Explorer, so file names in Chinese and other languages open. A link that does not open shows the reason beside it.

### Security

- Security: `@hono/node-server`, which the MCP SDK uses, moves to 2.1.6 for two moderate advisories (GHSA-qv5m-9pm6-hqp3, GHSA-jpvv-r467-5p4w), and `hono` to 4.13.16 for five more (GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-3gg2-335m-rxc6, GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v). Neither is in the extension's bundle. SECURITY.md is re-audited for this release.

## [0.9.101] - 2026-11-09

### Approve for me on Claude CLI

- **Approve for me** on a Claude CLI agent approves its file writes and commands for you, as on the other routes. Since 0.9.100 an agent left on the default asked for each write and command.
- A Claude CLI coordinator's team tools, such as assigning, continuing or cancelling a task, no longer show an approval card. Their effects still follow your Autonomy setting and task limits.
- An approval card names an MCP tool by its plain name, without the internal launch id.

### Task inputs and outputs outside the workspace

- A task can name a file outside the workspace as one of its inputs. It is read under the access you granted, and the task is offered **Grant access** for it when that access is missing. An input that must be read while the task runs is only admitted for a teammate whose UnodeAi file tools read it under that access; otherwise the coordinator is told to hand over a copy taken now.
- A task can name the files or folders it must produce. One outside its write scope is refused before any teammate is chosen, and one it cannot write yet is named.
- **Fixed:** a Word, PowerPoint or PDF file the PM hands a teammate as a task input (for example a contract outside the workspace) reaches the teammate as the document's text. Before, its bytes were passed as text, so the teammate saw unreadable content and could not review it. A binary file whose text UnodeAi cannot read, such as an image, is no longer passed on as bytes: if it is an optional input it is left out, the teammate's task card says why, and the task starts; if it is a required input, the dispatch is refused with the reason (the Owner's decision).
- A task's stored requirements survive a reload, including outside inputs and outputs, a verification plan or no stated deliverable. Before, such a task came back without them.

### One Grant access item per path

- Each outside path of a request has one notice and one chat item with its own **Grant access**. Both name the file or folder first and do the same thing, and a path already granted shows no second notice.
- When an agent answered without using tools and you grant access after the request ended, the path's chat item offers **Continue**. It sends your original request again once, to the same agent and in the same mode. Nothing starts until you choose it.
- Each request has one item per file or folder, shown alike in the PM's chat and in a teammate's. It no longer matters whose item you choose, and the separate teammate **Continue** is gone.
- A file the work needs inside a folder you named in your message is shown on that folder's item: one item, not two. Every item, the PM's **Waiting for access** status and the job outcome now read one record of what each request needs and what is granted, so they agree: the status lists only what is still missing and changes as you grant, a folder's grant marks what it covers as granted at once, and **Read** chosen for a folder a task writes in is kept and its item still asks for **Read + Write**. A path that a link now leads outside the folder you granted gets an item of its own, by where it leads. An item says **granted** only for what you granted; access the agent already had, such as the workspace's parent folder that is readable by default, is shown as already available, with nothing granted. The status line under the PM's reply now changes on screen as you grant, without reopening the chat.

### Waiting for access

- A task that lacks only file access waits in its request instead of failing, until everything it declares is granted: **Read** for each outside file it reads and **Read + Write** for each outside folder or file it writes. The PM's turn ends, its status says **Waiting for access** with each one, and the grant that completes them wakes the PM once in that request; the teammate then does the whole task, the save included. A grant that leaves the task still waiting starts nothing and costs no turn.
- **Fixed:** a PM reply that ends while its task waits for access no longer adds *No assignment close was recorded; no delegation result was recorded. Review the timeline and decide whether to continue or retry.* Nothing can have a result before the access arrives; the reply's **Waiting for access** status and the request's items say what to do. A result that still needs a decision is still named.
- A message sent while a task waits is a request of its own; the waiting one keeps its **For this request** grants and its turn comes after the one in progress. Stop, asking the PM to drop the task, or changing the PM's model or connection ends the wait as Partial, naming what was still needed. A window reload ends it the same way and does not resume the work or repeat a save.
- A task that stopped for lack of file access is settled when the coordinator retries it after you grant that access: the retry reuses the task's own requirements and the earlier task shows as replaced. A job then reads **Complete** only when the retry actually produced its outputs and passed its checks.

### Saves that wait for Read + Write

- A refused outside write blocks only the steps that need that path. The agent goes on with the rest, keeps a Word or PDF draft, and saves it after you grant **Read + Write**, without sending its parts again. No reply asks you to open another window or send the request again.
- A Word or PDF draft whose save is refused keeps every part. Its first part already says when the destination cannot be written yet. The same save repeated, even twice at once, writes the file once.
- When an output still cannot be written after the work has started (a path the task did not declare, or a grant taken back), the teammate keeps the tools its task needs: it reads the source and prepares the Word or PDF draft, and only the save waits for **Read + Write**. A refused write asks for **Read + Write**, and a file that does not exist yet keeps nothing waiting once its folder is granted. Granted while it works, it saves at once; granted after it finished, the same teammate saves the kept draft once, without writing it again. Before that save the source file is checked: a changed source has the work done again, and a source that only cannot be read now keeps the draft. Before, the teammate had no write tools at all, never asked for the folder, and the job ended Partial.
- **Fixed:** a teammate who read a Word file again after saving it could not save a correction to it: every save was refused as *changed since you last read it*. The same happened to a UTF-8 text file that starts with a byte-order mark, as many Windows tools save one. A save is now checked against the exact file the agent read, so a correction saves, and a change someone else made since that read is still refused.

### Network shares

- A network share, device or `/net` path that no grant, Full access or configured folder covers is refused at once, without contacting that server: in file tools, in Claude's and Codex's own Write and Edit, and in a task's folder scope. Before, such a path was looked up first, which made Windows try that server and could block for about 21 seconds.

### Smaller fixes

- A command starts only in the folder it was approved for. If that folder is replaced or retargeted while the approval waits, the command is not run and the reason says the folder changed.
- A delegated result that settles while result storage is still opening is saved when the storage opens, instead of being reported as not saved.
- Tool activity labels name the actual file on case-sensitive file systems.
- On Linux and macOS, `git.exe push` and similar spellings are recognized as the outward actions they are.

### Security

- Security: SECURITY.md is re-audited for this release.

## [0.9.100] - 2026-11-03

### Result recovery and delegated results

- Result recovery works in a new workspace. UnodeAi never created its storage folder there, so no delegated result could be saved for a reload, and normal work showed "Result recovery is unavailable or still saving".
- A worker's rework turn now counts as evidence for its task. A worker that first did nothing and then wrote the file on rework stayed "no evidence", and its coordinator handed finished work to a person.
- Two delegated tasks finishing close together now both reach the coordinator. A result that settled during the coordinator's turn was dropped when that turn's reply closed the job as complete. A result that could not be saved and is gone after a reload is reported as lost, and its job ends as partial instead of waiting for it. A saved result that cannot be read after a reload stays reachable, so a later reload can still recover it.
- A delegated result with no body after a reload no longer lets the task end by itself. It stays open until a later reload reads the result, the coordinator decides on it, or you press **Stop** while the coordinator is running. Stop closes that result for good, and the task ends as partial if nothing else is left. A handoff a reload cut short, with no confirmation and no decision, also ends as partial.

### Decisions and access offers

- When a coordinator hands a task to you to decide, you get a notification with a **Review** button. It used to open a dialog in the middle of the request, which could cover a file access choice waiting on the same request.
- A task refused because it names an outside path now offers **Grant access** for that path. The refusal used to say to choose it while nothing on screen offered it.
- Choosing **For this request** after that request has ended now says so in the chat and what to do next.
- Activity shows the access a task was actually given, by its real path. It used to repeat what the coordinator asked for, such as read/write on a file you had allowed to be read.
- **Grant access** still opens its choice after the agent's turn has ended; it used to do nothing. Telling the agent is no longer a message from you: it starts no request and resumes nothing. A turn that can take it mid-turn reads it there. On a route that cannot, such as Claude, UnodeAi continues the same request in one more turn when the turn ends, so access chosen **For this request** still applies. That extra turn is paid, and its cost counts in the same task. The chat says what happened to each grant. A delegated teammate is not continued; its coordinator can use the access when it next assigns that work.
- A task can name a folder or file outside the workspace when the teammate can already reach it, including through access granted for that request. The chat names what was actually allowed, by its real path and permission.
- A request that names a path outside the workspace offers **Grant access** for it as it starts, before any work. The offer used to come only when a file tool was refused: never when the agent gave up without trying, and only after minutes of work when a save was the first call.
- A task admitted with a narrower scope than the coordinator asked names what was left out, and offers **Grant access** for each outside target.
- A refused Word or PDF save outside the workspace names **Grant access**, like any other refused write.
- Agents are told to try an outside path with the file tool and to point you to **Grant access**, instead of asking you to open another workspace. An OpenAI-compatible agent's closing reply after a refused outside write still mentions a new window as a fallback; a later release removes it.

### Job outcome

- The job outcome lists a file inside the workspace that a CLI agent reported by its absolute path. It used to hide it and count 0 files changed. A run whose delegated tasks changed no files now says that, not "no file changes observed": a coordinator may have written a file itself.
- Native Codex tasks now report their commands and file changes as work evidence, and its changed files are listed in the job outcome instead of "no verified file change observed".
- A job never reads **Complete** beside a task still unfinished; it reads **Partial**.

### Autonomy and Full access

- One Autonomy menu in the chat input changes the selected agent: Approve for me, Ask for approval or Full access, sharing one effective policy. Each position explains itself on hover or keyboard focus; Autonomy is no longer shown on Team cards, the chat header or the agent picker, and Settings → More has no Autonomy default (the Owner, 2026-10-30). Choosing a position sets that agent's own choice.
- Full access gives host file tools and Claude's mediated writes access outside the workspace as the OS account permits. Enabling names its scope and credential/provider exposure, starts no work, and preserves Off, Ask, Plan, Folder Access, task ceilings and Workspace Trust. Native Codex retains its own sandbox/reviewer behavior.
- A Claude CLI agent on Full access reading a file is no longer told that its writes stay in the working folder.
- An agent under Full access is told so at each turn. It used to read that its writes stay in the workspace, and could describe the writes it had just made as a conflict.
- The Autonomy menu can be used with the mouse in every direction. Choosing an item above the selected one used to do nothing.

### Approvals

- Recognized host push/publish actions ask once, showing destination/content when known and disclosing uncertainty otherwise, with the command, folder and shell. Claude uses the host command bridge for these actions; native Codex and unrecognized scripts retain documented limits. Commands Off, Plan and task restrictions still apply.
- Declining a command, outward action or security-setting change delivers the person's optional note to the agent, quoted as the user's words. Host expiry and withdrawal explanations remain separate.
- Mediated security-setting/control-file changes use one exact approval in place of ordinary write review. Ordinary settings edits add no question; restore includes the protected proposal in its existing confirmation. Stop and changed proposals cannot reuse an old decision.

### File access grants

- Grant an exact outside file or a folder tree Read or Read + Write access for a request or session. Host file tools and Claude's host hook use grants live; revoke them in Security without restarting an agent.
- Prefer an existing narrow file scope over an overlapping discovery-root question. File reads, listings, searches and Git reads preserve source text, including credential-shaped text. Diagnostic, notice and ledger redaction remains in place.
- Outside-file restore points use their absolute physical targets under current authority. Revoking and reenabling access cannot revive a restore that was already waiting.

### Commands and terminals

- Agent terminals no longer stop at Git's pager.
- A task with a read-only scope can run commands, in the agent's own folder. Reviewers can run tests and read a diff.
- A command PowerShell would wait on, because a quote is still open, is reported at once instead of holding the agent's terminal at `>>`.
- Delegated Codex Act tasks can write in their assigned task folders under Workspace and Review as well as Full access, using Codex's workspace-write sandbox. Plan and exact-file-only tasks remain native read-only.

### Windows paths and folders

- Editor selections attach correctly when the workspace or document uses a Windows short path.
- Without a Folder Access grant, agent working directories use the resolved physical folder. Windows drive-letter case may change; junction, symlink and substituted-drive paths use their target folder for CLI/terminal cwd and paths shown to agents.
- File grants, deletes and task roots recognize the same physical folder when Windows supplies an 8.3 parent-directory name.
- Windows device-namespace paths are rejected with a clear no-change message before file access is attempted.
- `run_checks` and the completion check run again when VS Code names the workspace with a lower-case drive letter or through a link.

### Times on screen

- Times on screen follow the system clock when the editor's runtime does not know the Windows time zone, such as British Columbia: chat cards, tool cards, Activity and saved-team and run lists.

### Teams and menus

- **Create/Save/Load a Team** starts with **Save current team...** (green icon) and **Restore a previous team...**. **Load system defaults** and **Load saved teams** are headings on lines of their own. Choosing a heading does nothing and the menu stays open.
- A team file UnodeAi saved no longer warns about its own tools, and an integration with no saved configuration tells you what to do in the chat instead of offering a Retry that cannot work.

### Restore points

- Restore points can be deleted, with the trash button in **Restore File Checkpoint…** or **UnodeAi: Delete File Checkpoint…**. The file does not change.

### Chat

- Stopped tool calls show **No result** and cancelled calls show **Cancelled** when collapsed; actual failures still show **Error**.
- A chat message delivered twice to the same running host no longer starts or steers the agent twice.
- After a window reload, an OpenAI-compatible agent's note that its restored conversation may be stale goes only with its first request of the turn, until the model first responds. It used to go with every request of that turn, after the turn's own reads too, and an agent could take those reads for stale and read the same files again and again. The note now also says that what the agent reads in this turn is current.
- The context ring's hover text now starts with the number the ring draws: how far the conversation is toward automatic compaction, or that compaction is due. The share of the model's window follows it. With automatic compaction off, the window's share still comes first.
- A Codex edit is no longer marked uncertain when the file holds the lines Codex named. Appending to a file with no final newline never matched.

### Dependencies and security

- Updated the transitive HTTP adapter @hono/node-server to 2.1.3 for GHSA-rmxm-3fg6-px4f.
- Security: SECURITY.md is re-audited for this release. It now describes the physical working folder, Codex write turns in folder tasks, the host command tools of Claude agents, the protected Codex files, the exact @hono/node-server pin, and the **Grant access** offers raised from a request's own words and from a narrowed task scope. A network share path (`\\server\share`) or a macOS `/net/<host>` path in a message is never checked on disk: Windows would contact that server over SMB, and macOS would mount from that host. A refused file tool on a share path still checks it first, as since v0.9.97; a later release fixes it.

## [0.9.99] - 2026-10-28

### Faster PM turns

- On an OpenAI-compatible agent, a file read, folder listing or search from before the previous turn is sent to the
  model as a short reference instead of its full text: what was read, about its first 600 characters, and the exact
  call that reads it again. The current and previous turns stay in full, and older reads switch to references only
  when that saves more than about 40,000 tokens. The chat history keeps every result in full; the agent reads the
  source again, under its normal permissions, when it needs the text.
- On an OpenAI-compatible agent, an automatic compaction that is due while the request still fits no longer holds up
  the turn. The turn is sent at once and the summary is prepared beside it. It is applied at a later pause, and only
  if the conversation it summarises is unchanged. A request that no longer fits waits for that summary, or compacts
  first as before. Stop, removing the agent, a discarded conversation and a manual compaction cancel a summary being
  prepared.
- The compact button below the message box is now a ring with the **⤓** glyph inside it. It fills toward the point
  where automatic compaction runs, or toward the model's window when automatic compaction is off. Past 70% it turns
  to the warning colour, and full to the error colour; a dashed ring means UnodeAi has no size yet. Its hover text
  gives the reading, the compaction point and the state of a background summary. In the Chat sidebar the ring is the
  only context control; the Workbench keeps its text reading in the header bar. Click the ring to compact now.
- A PM's instructions now start with its order of work: close out delivered results before unrelated work, hand
  work that depends on a source to a teammate together with the inputs you named, dispatch independent tasks and end
  the turn while only results are outstanding, read a file before stating a fact about it, and change part of a file
  with the edit tool instead of rewriting it. The delegation rules, which earlier versions sent as one line with
  literal `\n` text, now arrive as separate lines.
- Every PM turn starts with one short team-state summary built from UnodeAi's own records: results waiting for a
  decision, running tasks, what the previous turn's dispatches did, this turn's inputs, and each teammate's state and
  model. It never contains a task, result or file body. It is listed in the turn's context manifest.
- When the PM dispatches a task that looks like one the same teammate already has or has just returned, the PM gets
  one line that names both handles and how to cancel the new one. Nothing is refused, delayed or asked.

### PM status and one automatic review

- Every coordinator reply has a **PM status** in its footer: the state, what is running now, why the turn ended and
  what comes next. The states are *Running in background*, *Awaiting PM review*, *Awaiting your decision*, *No task
  dispatched*, *Timed out*, *Turn failed*, *Stopped*, *Complete*, *Idle* and *Status unavailable*. The status comes
  from UnodeAi's records, never from the agent's text, and it promises something automatic only when it is actually
  scheduled. *Awaiting your decision* says where to answer: **UnodeAi: Review Delivered Work**.
- When a delegated result reached the PM and the PM's turn ended without a decision on it, the PM gets one more turn
  on its own to review it. That turn starts with the steps: read the result, decide, record the decision, run the
  required check, report. It happens once per returned result. It does not happen after Stop, while a message of
  yours is waiting, for a result that needs your decision or a rework, or for a result from an earlier VS Code
  session. A reload does not repeat a turn that already ran.

### Long writes are visible while they are written

- While the model writes a tool call's arguments, the live line names the call and counts what has arrived, for
  example `Working: writing contract_v2.docx · 12 KB so far`. For a file write, those arguments are the file itself.
  Codex sends a tool call only once it is complete, so on Codex the waiting line says that this route does not show
  progress while the model writes a tool call.
- The turn footer's time breakdown adds *of which writing tool calls*, a part of the provider time, and *tools* is now
  *running tools*. A long file or document write shows up under writing, not under running tools.

### Long documents, sources and results arrive whole

- A long contract or report becomes one Word or PDF file. No limit on text, blocks, table rows, distinct characters or
  pages refuses a document, and a PDF keeps paginating past 120 pages, numbered from the real page count. Only Word's
  63-column table limit and the PDF font limits remain. Making a document has no time limit; **Stop** ends it. If the
  computer runs out of memory, the result says `out-of-memory` and nothing is written.
- The agent sends a long document in parts: several `write_document` calls with the same `draft` name, then one with
  `final: true` that writes a single file through the normal write approval. Parts stay on this computer, outside
  the workspace, until the file is written, Stop ends a call that added to the draft, or the agent stops. If the final
  write fails for a real reason, such as a font, the draft is kept for the retry or the Word fallback. Length is never
  a reason for the Word fallback.
- Any page of any source can be read. There is no page limit, no limit on characters per page and no fixed file size
  for `read_file`, a stored PDF or text, a dispatch snapshot or a review target. Only a file larger than this VS Code
  window can hold in memory at once (an eighth of the extension host's memory) is refused, and the message names that
  file. A result that stops early ends with the exact call that reads on.
- Word, PowerPoint and PDF files are parsed in a worker whose memory grows with the file. A slow parse continues while
  it makes progress; a parse that stalls is ended, and Stop ends it at once. A file built to expand far beyond its size
  when unpacked is still refused.
- A long tool, integration or web result is kept whole for the agent that received it. The agent gets the first part
  and the exact `read_extracted_content` call for the rest. Reading on never runs the tool or fetches the page again.
- A line longer than one read, such as minified JSON or a long CSV row, is read in parts with `char_offset`. A long
  skill or skill reference file is read in parts with `offset`; none is refused or cut for its length.
  `read_saved_batches` continues a section longer than one read (60,000 characters).
- Parts of long results, attachments and saved sections never split a character such as an emoji.

### Attachments

- The composer has no fixed size limit for an attachment and no limit on how many files one message carries. Each
  file is handed to UnodeAi in pieces as soon as you add it. Its chip shows `· attaching…` until then, and **Send**
  waits for it. What goes is what you sent at the click, to the agent you chose then. The one limit is the memory this
  VS Code window can give one file; a larger file is named in the composer, with what to do instead.
- When the files of one message together are more than the window can safely hold, a warning under the chips says so
  and suggests separate messages or the workspace folder. **Send** still goes, and the chat records the warning once.
- Up to 120,000 characters of a long text attachment go into the turn. The model is told the exact call that reads the
  rest, and to read to the end before relying on the file.
- An image over 10 MB is sent and kept, but the model cannot see it, because an image goes to the model whole in one
  request. The chat says so, and the agent can save the image into the workspace.
- An attachment is kept while something still uses it (your request, a task working on it, or a save waiting for your
  answer), then for 30 more minutes. Before, it was kept for 30 minutes from the moment you attached it.
- A file a Claude CLI or Codex agent cannot take no longer fails the turn. The turn is sent without it, the model is
  told not to claim it read the file, and the chat names the file and what to do. A Claude agent reads an attached PDF
  through UnodeAi's file tools when it has them. A Codex agent that may write is told to save the PDF with
  `save_attachment` and read it with `read_file`. On Codex the same applies to an image for a model that is not shown
  to accept images, and to any other kind of file Codex cannot take.
- Codex agents get `read_extracted_content` for long files and sources handed to them with a turn. A forwarded source
  longer than the turn's 200,000 characters goes in up to that point, with the call that continues it. A Codex
  conversation started before this version gets the tool after **New Model Conversation (keep chat)**.

### Slow work keeps going

- `fetch_url` has no 10-second deadline. A slow page is read until it ends or you press **Stop**. A site that sends
  nothing for a long time is closed by the network layer, and the agent is told so. The download size limit and the
  public-address checks are unchanged. Stop also ends a fetch that is still looking up the site's address.
- An `@url` in a message is read before the message is sent, with no time limit. After 10 seconds a reminder offers
  **Send without it** (send the message now, without that page) or **Keep waiting**. The next reminder comes 30
  seconds after Keep waiting or after you close the reminder.
- UnodeAi sets no time limit on an MCP tool call; it runs until the server answers or you press **Stop**. A timeout you
  configured for the server still applies. A call that timeout ends after it was sent is reported with an unknown
  outcome, is not run again, and leaves the server in use.
- A granted managed integration no longer holds up or fails an agent's start. The start waits up to 45 seconds for
  integrations that are still connecting, then goes ahead without them, and the chat names them. A notification offers
  **Retry**; nothing waits for your answer. When a late integration connects, the chat says when its tools are offered.
- A slow Codex start keeps waiting. Every 10 seconds the agent's row shows `Codex is still starting (N s). Press Stop
  to cancel.` If Codex has not answered after 30 seconds, the chat says that this Codex CLI version looks bad and how
  to update it, and a notification offers **Open Codex CLI settings**; the start still keeps waiting. A managed Codex
  version is checked once at that point; if that check fails too, new sessions stop using it. Other Codex App Server
  requests, such as resuming a long conversation, also wait for their answer, and **Stop** ends them at once.
- OpenAI-compatible agents have no step limit, Solo included: the 100-step emergency stop is gone. A turn ends when the
  model answers, when you press **Stop**, or at a request limit you set. Every 100 steps the chat says the agent is
  still working; nothing waits for your answer. A call that keeps being refused is not run again. The model is told to
  change approach, the chat says so, and its next steps are spaced out by 1 to 16 seconds until a call runs.
- A command stop UnodeAi could not confirm, or a terminal closed while a command ran, no longer stops the agent's later
  commands. The command is reported as `outcome unknown` and never run again, and the next command opens a new
  terminal or process. When an old Codex App Server did not confirm it stopped, UnodeAi requests a process-tree stop
  and starts the new one, with a notice.

### Your own setup is the consent

- A model connection you set up and chose for an agent, the Codex program you chose, and a vision or transcription
  model you set up no longer ask before the first request. UnodeAi records the grant and shows one notice that says
  where the work goes. To stop it, run **UnodeAi: Security** and choose **revoke** under **Network egress**. After a
  revoke, or a **Do not allow** answer, UnodeAi asks before anything more is sent there.
- `unode.webAccess` now defaults to `allow`: agents with the read capability search the web and fetch public pages
  without a card, and each search or fetch still shows as a tool card. A value you set yourself, `ask` or `off`, is
  kept.
- Notices that answer a command or a click, such as **Check setup**, are quiet corner notifications by default and
  never wait for an OK. Clear **Show results as quiet corner notifications** under Settings → More to get the dialog
  back; a `dialog` value you set yourself is kept.
- With `unode.localReadScope` set to `parent` (the default), agents read and search the parent folder after one
  notice. A whole volume, and a parent folder you revoked, still ask.
- Repository CLI configuration asks again only when what it can do changes. Claude Code rewriting the permission lists
  in `settings.local.json`, as it does when you answer its prompts, or a reformatted settings file, no longer asks.
- **Always allow this tool** on a Claude agent's card, for one of your own MCP tools or a Claude tool this version does
  not know, is kept for that agent in this project and survives a restart. The Security panel lists the kept tools
  under each agent, with **revoke**. Write and external-effect tools still ask again in each new agent process.
- A team file UnodeAi saved for this project, opened unchanged, loads with its saved permissions and no question. An
  agent saved with **Run commands** set to **Off** stays Off. A copied or edited file still loads read-only, with an
  unticked review for each agent.
- An MCP server you add yourself, in the Marketplace or with **UnodeAi: Add MCP Server**, mounts without another
  question. The approval is bound to this workspace and to the server's exact launch settings. A server that comes
  from a file still asks.
- The retired single Custom connection migrates by itself when UnodeAi activates in a trusted workspace, without a
  preview dialog, when it only moves your own setup: your old Custom key, to your old Custom endpoint setting. One
  notice names the new gateways. An old Custom agent that names any other stored key or endpoint still asks first,
  wherever it is saved, because a project's `.unode/team.json` may have chosen them: the question lists each endpoint
  and names the stored key it would be used with. A decline recorded by an earlier version still stands.
- A gateway endpoint or key edit made while an agent on that gateway is in a turn is no longer refused. It is saved
  when that turn ends, and a notice says how to save it now with **Stop**.
- A CLI version that a UnodeAi release marked bad can be run by your choice: **Check / choose CLI…** names the reason
  and offers **Run anyway**. UnodeAi runs its compatibility check first, and every start of that program shows a
  warning. Without that choice the start is refused, and the message gives the steps.

### Work goes on instead of being refused

- A file with unsaved changes in an editor is changed on disk, and a transcript line says so. UnodeAi never saves,
  reloads or discards your editor; when you save, VS Code lets you compare the two versions.
- A file larger than 32 MiB is changed or deleted like any other. UnodeAi compares it by reading it as a stream and
  keeps its restore copy on disk.
- When a restore point cannot be kept, the change is still made, and a transcript line says that ⟲ cannot undo it.
- A restore over newer work or unsaved editor changes is no longer refused. The confirmation says why and offers
  **Keep current file** or **Restore anyway**. Restore anyway first keeps the current contents as a restore point
  under **You**, so ⟲ can bring them back; unsaved text stays in your editor.
- If UnodeAi cannot save the record that a request is starting, the request is still sent, and one line says crash
  recovery is off for that request.
- Saved task batches have no size or section limit. When a workspace's batches pass 16 MiB, a save first removes
  history no task can still use, and those tasks are listed as **removed automatically**. Batches of running, stopped
  or interrupted tasks are never removed this way.
- An agent whose saved connection is not available on this machine no longer stops the team. The other agents load
  and start, and a warning names the agent that is held as a repair.
- A window with no folder open can run an OpenAI-compatible agent for chat and planning, without file or command
  tools, Folder Access, integrations or skills. The team and its conversations are kept for this window only. Claude
  CLI and Codex CLI agents still need a folder.
- Changing the first workspace folder stops nothing. Running agents, integrations and terminals keep going, and
  UnodeAi keeps working in the folder it started with. One notice offers **Reload Window** for when you want to switch.
- A coordinator with teammates may do a small, ready action itself (write a file, save an attachment, run a command)
  without filing a task contract first. Its own permissions, your write approval setting, Commands, Workspace Trust
  and Plan mode still decide. A contract it did file still governs.
- A dispatch whose files overlap work still running is queued, not refused, and starts when that work settles.
  `inspect_task_status` shows it as `queued`, and `cancel_task` or **Stop** cancels it before it starts.
- In worktree mode, a check that could not run, or whose outcome is unknown, no longer holds the lane. The work merges
  into the integration branch marked unverified, never as a pass, and it is never finalized to your branch
  automatically. In a workflow, the same check lets the workflow continue, with that gate recorded as unverified. The
  chat says so either time. A check you required yourself (a verify command you set, or a policy UnodeAi cannot read
  as valid) still holds the lane or pauses the workflow. A failed check still holds or retries as before.

### Limits that stay

- After your last message to the PM, UnodeAi still sends at most two rework requests per task. A third is recorded
  but not sent. A notification now offers **Continue rework**, and the PM's reply says where to find it; nothing
  waits for your answer. Continue rework sends the held request and starts the count again. It sends nothing if you
  stopped the PM since, the PM recorded another decision, the teammate delivered a newer result, or a rework of that
  task is still running.
- **Stop**, the explicit Off, Ask and Plan settings, the dangerous-delete confirmations and the approval card before a
  Claude agent's own external-effect tools are unchanged. UnodeAi itself does not ask before a command that pushes or
  publishes; the draft-only external-actions playbook of several built-in roles tells them to ask you first.

### Stop, Clear and Send

- **Stop** ends a message that is still being prepared, while its `@url` is read or while it waits for its files. This
  works from every Stop: in the chat, on the agent's Team row, **Stop All Agents**, and the Stop on the warning that a
  Claude agent used its native subagent tool. Nothing is sent, even if the page or files arrive later, and the composer
  or chat says so. Removing the agent, or clearing or archiving its conversation, ends such a message too.
  **New Model Conversation (keep chat)** keeps it.
- A Send that crossed a Stop of its agent, a clear of its conversation or the agent's removal on the way is not sent.
  The composer keeps the text and files and says why; press **Send** again to send it.
- Nothing sends a stopped message again later; only your next Send does. A second Send while the first still waits
  for its files says so and sends nothing.

### Skills

- The sanctions and export-control skill researches and screens with quoted, dated sources and flags possible
  matches, but never says that a party is cleared, a classification is final or a transaction is permitted; that
  decision goes to a named person. The clause redline skill drafts against stated, marked assumptions when there is
  no playbook; nothing is sent, and a person with signing authority accepts each change. The Contract Analyst role
  analyses terms with reasons and sources and gives no final sign-off.
- The outward-actions skill (`draft-only-external-actions`) no longer has the agent ask before reading web pages,
  calling a provider or integration you set up, installing packages, `git fetch` or `git pull`, running local
  commands, or writing local drafts. A push, a deployment, publishing, sending to other people, a purchase, a change
  in a production system or third-party account, and a change to credentials or security settings still need your
  approval of that exact action; without it, the agent prepares everything up to that step and says what is ready.
- The `dispatching-parallel-agents` skill dispatches dependent work stage by stage, each result waking the PM, and
  waits only when nothing can continue without the answer.

### Smaller fixes

- The reminder that result recovery is unavailable or still saving no longer appears for a save that is only slow. It
  appears when a save is still pending after 30 seconds; a failed save is still reported at once.
- On Windows, a Claude agent whose temporary folder path contains a space now gets UnodeAi's skills as a Claude
  plugin. Before, the plugin was left out.
- When a gateway agent's reply is cut off at its output-token limit in the middle of a tool call, the next request no
  longer fails. Some gateways that translate to Claude refused it ("does not support assistant message prefill"), so
  the agent never saw the note telling it to write in smaller pieces. The cut-off call is now sent back with empty
  arguments beside that note.
- Declining a file write, a delete or a save no longer tells the agent that folder access was not granted. It is told
  that you did not approve the action and not to retry it unchanged.

### Dependencies

- `qs` 6.16.0 → 6.16.1, the first version patched for a moderate advisory (GHSA-6pq8-jhm2-2vcw). It comes with the
  MCP SDK's HTTP server, which UnodeAi does not use. No dependency was added.

## [0.9.98] - 2026-10-26

### When a PDF cannot be made

- If a PDF fails for a PDF-specific reason (fonts, unsupported characters, layout or the renderer), the agent is
  asked to write the same document as Word (same path, `.docx`) through the normal write path, and to give the
  numbered conversion steps: Word **File → Save As → PDF**, or LibreOffice **File → Export as PDF**. One closable
  reminder says the same. UnodeAi does not write the Word file itself. Permission or Plan refusals, Stop and a
  declined write do not fall back. Input, size, busy and commit errors keep their own repair or retry advice.
- Chinese, Japanese or Korean text tagged with the wrong language (for example plain `zh`) is not sent to Word: the
  agent is told to set the language to `zh-Hans`, `zh-Hant`, `ja` or `ko` and try PDF again. When one unsupported
  character stops a PDF, the result also suggests replacing it and trying PDF again if it is only decorative.
- Decomposed Korean (conjoining jamo) is composed into whole syllables in Word and PDF. Old-Hangul jamo and CJK
  compatibility ideographs are left as written.

### Opening files from the chat

- A link to a `.docx`, `.xlsx`, `.pptx` or `.pdf` file opens it in its own application. Text files still open in the
  editor at the linked line. Any other file that cannot open as text is not launched: a reminder offers
  **Reveal in File Explorer** instead.

### Faster PM turns after a failed compaction

- After one automatic compaction fails, UnodeAi does not retry it automatically for the rest of the session while
  the request still fits the model window. The field run lost about 3 minutes on every PM turn to this. The one
  reminder names the manual route: ⤓ next to the context meter, or **UnodeAi: Compact Context**.

### Late results

- A complete result that arrives after its wait timed out, but inside its late window, now counts as finished in the
  job outcome instead of "timed out"; a partial result still counts as unfinished. Covered by integration tests; not
  yet observed in a field run.

- Claude host file writes (including save_attachment) enforce the coordinator execution contract at the
  actual handler as well as the hook; refusals identify execution_strategy=coordinator-only for self-execution.

- Codex conversations started before this version are kept on upgrade. Word/PDF tools become available in the next
  new model conversation: Chat menu → **New Model Conversation (keep chat)**, or Ctrl+Shift+P →
  **UnodeAi: New Model Conversation (keep chat)**. The visible chat is kept.

### Recover delegated results without restarting workers

- The host now connects the result mailbox to dispatch, collection, coordinator wake-up and the run ledger.
  Recoverable pending results return to their original coordinator after reload; an acknowledged delivery
  is not offered again. An interrupted handoff is shown as unknown rather than blindly replayed.
- Stop suspends result delivery until an explicit resume. Removing a coordinator closes its result scope.
  Rework gets a new result revision; an outstanding decision, rework or human decision prevents a false
  complete closeout. Optional storage problems warn once and do not prevent ordinary task execution.

### PDF generation engine

- The isolated document worker now renders selectable, font-embedded, multi-page PDFs with headings,
  clauses, tables and signatures. Seven-language reader evidence covers English, simplified/traditional
  Chinese, Japanese, Korean, Spanish and French. Copied text may use Unicode composed form.
- `write_document` now reaches the same host writer on OpenAI-compatible, Claude CLI and Codex routes.
  It needs the existing write permission, not command permission or a separate server. Plan/read-only scopes
  stay read-only; coordinator task-contract checks and existing write approvals/checkpoints still apply.
- Read-back receipts and reader-layout warnings flow into tool cards, request/job results and host-history
  compaction records, without counting the same file effect twice. An existing Codex thread is kept; the tools
  arrive with the next new model conversation (see above). Old requests are not automatically replayed.
- PDF needs Windows system fonts in this version. On other platforms, and whenever a PDF cannot be made, the
  Word fallback above applies. The direct PDF renderer remains available as the planned fallback to the later
  DOCX-to-PDF route.

### Close reminders without losing their records

- Workbench and sidebar transcript reminders now have a keyboard-accessible × button, including restored
  first-action/compaction deadline cards, settled request-limit/approval cards and host runtime notices.
  Closing changes only visibility for that agent, remembered across reloads with up to 500 notice keys.
  History, exports, model input and Retry/approval actions are unchanged. Open confirmations still need an answer.
- Consecutive reminders with the same title and text display once with a repeat count. Closing hides every
  occurrence in that group; a later new occurrence is visible again.

### Fewer interruptions: file changes and outside-folder reads

- Uncommitted/untracked files, files changed since an earlier read, and files with no host ownership record no
  longer trigger a separate overwrite-decision card, including without a UI. User-selected Ask still asks.
  Existing checkpoints and post-write read-back stay. An observed change posts one transcript line; ⟲ is promised
  only when this path confirmed an exact pre-change restore point, not for an unobserved native checkpoint.
- An outside-folder read/list/search refusal reaches the model as an ordinary tool result; it no longer ends the
  whole OpenAI-compatible turn. No read grant is added. Existing out-of-scope write handling stays unchanged.

### Fewer interruptions: agent starts and long commands

- A foreground command that continued in the background closes its dedicated terminal when it finishes.
  Stopping that command reports a command stop, not an agent restart/removal. Final direct-command output
  includes text released when the output stream closes. CLI update notices no longer show an unchecked
  placeholder as if it were a detected version.
- A previous unconfirmed Stop or crash no longer locks the agent. Before the next start UnodeAi requests the
  existing process-tree cleanup and continues. Old task effects stay cancelled, and an unobserved stop is never
  relabelled as verified. Configured crash restart works again.
- External CLI updates are checked automatically. Unqualified versions run with a notice and a background check,
  not an adoption modal. Changed external programs are re-pinned automatically; the notice gives recorded old
  and new versions (or states when unavailable). Managed CLI enrollment and known-bad handling are unchanged.
- An ordinary foreground run_command that exceeds its waiting budget keeps running as the same background job.
  check_command sees later output/exit; kill_command and session teardown stop it. It is not replayed in another
  shell. Explicit verification-check timeouts remain distinct and do not make running work passing evidence.

### Delegated-result storage

- The private body adapter accepts redirected extension-storage bases and no longer scans their ancestors or
  all saved bodies on every write. Full/over-quota storage remains readable. Safe publication and retained
  orphan accounting stay; directory names are flushed where supported.
- A storage failure never refuses task work. It reports once that crash recovery is unavailable; the Settings Team
  status path displays the same limitation. Archived and decided results are reclaimed automatically, so a full
  store becomes writable again.

### Codex automatic native review

- Codex defaults to Approve for me: workspace-write with Codex auto-review, not Full access.
  Explicit Ask remains Ask. Plan, trust, write-tool and writable-folder limits remain.
  A restricted Folder Access grant caps Full access to Approve for me. Saved Full access is restored only
  from the global library or an exact fingerprint-matched project copy; otherwise the agent runs with automatic review.

### Automatic commands

- A folder delete containing other people's files asks once, with Don't delete as the default. Closing the
  dialog or pressing Stop does not delete it. Folder deletions have no restore point; ordinary single-file
  changes still keep their existing restore-and-notice behaviour.

- Legacy built-in agents keep their other tools when adopting automatic commands. Loading a project team
  without restoring saved permissions does not remove built-in commands; the notice and review now say so.

- Commands now run without asking by default. Explicit Ask, Allowlist and Off settings stay unchanged.
  The Commands menu at the bottom of the chat panel → Ask each restores the old behaviour. Disabled refuses
  every command and names it and its folder in the chat, with directions to this menu. In Automatic, Ask each
  and Allowlist, recognised destructive commands ask for one
  confirmation showing the exact command and folder; Don't run is the default. Nothing is remembered,
  and closing the dialog or running without an approval UI means the command is not run.
  Recognised cases include recursive deletes of `.`, `..`, a drive or home root, `.git` or `.unode`.

### Local request composition diagnostics

- Actual OpenAI-compatible sends and Claude/Codex host turn submits emit bounded numeric diagnostics to the
  existing local UnodeAi logger, never chat or persisted task/conversation records. Requests and retry rules
  are unchanged; observer failures cannot refuse a send. Typed XML results retain file-read attribution.
- CLI internals remain explicitly unobservable. Known Codex setup sizes are separate from each turn's input,
  and later reported request/turn usage stays separate from estimates with host-only correlation keys.

### Agent Builder saves

- Explicit Run commands Off survives project-file parsing before automatic legacy migration. Files still cannot
  supply an On/template grant. Imported Codex Off records cannot launch a native process that would ignore Off;
  choose a connection capable of enforcing it.

- Old built-in records without a Run commands choice automatically adopt template commands when loaded.
  Explicit Off and custom/unknown roles stay unchanged. One output line explains the change and where to turn
  commands Off. The legacy confirmation and Settings review button are removed; no task is started or replayed.
- Trusted team-library command preferences survive saving/restoring. Only verified local project fingerprints
  or the global host-owned library can restore the execute-only preference exception; other tools retain their
  saved ceilings. Copied/changed project files cannot mint that context. Source bytes/path are revalidated before
  publication, with stale grants compensated instead of published. Ordinary team files still exclude preferences.
- Known built-in roles now expose an explicit three-state Run commands choice, separate from capability
  checkboxes. Legacy records without a choice stay unchosen on ordinary edits; preview text identifies
  template-supplied commands. Webview messages carry validated intent, not trusted-source or revision fields.
- Explicit command revocation stops the old runtime and keeps the live narrow choice even if storage fails.
  A storage failure keeps Off live and retries the save on the next roster write and at shutdown, without
  blocking other work or team switching. An already Off agent is not stopped by an unrelated save.
  Codex Off is refused where native command disabling cannot be enforced; no false saved denial is reported.
- Ordinary edits preserve built-in role command defaults and explicit command preferences instead of deriving
  them from capability checkboxes alone. Legacy agents do not acquire a preference just by being edited.
  Codex native-default and bounded-empty ceilings retain their distinct meanings.
- Ordinary Builder changes are staged separately from the live agent and saved before publication or restart. Failed
  storage leaves the active configuration unchanged; a team change during storage refuses the stale edit.

### Provider silence and conversation outcomes

- Team switching continues after force-stopping an unconfirmed outgoing process. A failed rollback reloads the
  actual team file rather than freezing new work. Snapshot failure and ignored saved-team settings are reminders,
  not extra confirmations. The existing current-team replacement choice remains.

- OpenAI-compatible, Claude and Codex failures now share source-typed interruption reasons and one host-written
  summary from bounded observations of that turn, not a model-invented account of completed work. Interrupted
  result cards retain failed semantics; partial replies and reasoning are never styled as conclusions.
- Original error details are bounded, mechanically redacted and rendered as plain text in a collapsed disclosure.
  This live-only detail is not stored in chat/task records, model history or portable exports. Reloaded summaries
  point to local logs; the disclosure warns that redaction cannot identify every sensitive value.
- A source-typed OpenAI-compatible connection interruption or provider timeout can resend only the current
  response's byte-identical input while the host knows no operation from that response has started. Earlier
  tools are not replayed, incomplete tool arguments never execute, and each resend rechecks host gates and route.
  A visible abandoned reply stays as an incomplete transcript fragment instead of joining the replacement.
  Observed partial usage is retained once without inventing the lost usage; completed usage remains separate.
  Claude/Codex native interruptions gain no resend/restart/resume behavior from this change.
- Every OpenAI-compatible logical response shares one existing `maxRetries + 1` send cap across stream,
  request-shape repair, non-streaming fallback and unchanged blank retry. There is no implicit response time
  ceiling; silence alone does not abort or retry a request. Explicit embedding time limits still share one budget,
  excluding host consent/limit waits. Stop cancels reads and retry backoff; a host refusal is never retried as a network error.

- Replaced the PM's 60/180-second silence deadline and native-compaction pause deadline with a non-blocking
  live status for all agents and routes. After 20 seconds without activity, a host-written progress summary
  shows recorded work and what is still pending. Work keeps running until you stop it or the provider normally
  finishes/errors; silence itself never stops, retries or re-dispatches work. Summaries update in place from
  existing records and do not freeze later observations. Old saved deadline outcomes remain readable.
- The former Claude idle watchdog now only refreshes progress. Default OpenAI header, JSON/body, stream-silence,
  stream-total and post-tool progress timers no longer end slow responses. Real provider/transport errors still
  report normally; explicitly configured embedding limits remain available. A pending stream read also listens
  directly for Stop, so removing the timer does not leave cancellation waiting for another byte.
- Settled outcome cards scroll with their turns instead of piling up above the composer. Outcome text survives
  reload/export; old retry closures are not restored from imported or saved text.

### Team completion checks

- Marketplace **Start a new team** now uses the same snapshot, stop-evidence and rollback transaction as
  saved teams. The whole incoming role is prepared before touching the old roster, and it does not inherit
  the old team's explicit check command. Adding a role to the current team saves before publishing it.
- Preset replacement and first-team creation now use the saved-team policy/roster transaction too. Connection
  or model cancellation leaves the old roster untouched; all incoming agents are prepared before stopping it.
  Optional preset check recommendations affect only the incoming team, not the legacy global setting. Add
  retains the existing team's policy. Stale picker/confirmation results cannot replace a changed team.
- Opening a saved team or automatic snapshot now installs its raw completion-check policy together with
  its roster. An absent policy does not inherit the outgoing team's explicit command. Workspace workflows,
  integration definitions and Smart work-profile overrides are retained. Old workflows are cancelled;
  agents stop without automatically restarting. A stop that is not confirmed refuses the switch.
- Saved-team replacement holds new task admission through storage, roster publication and old-lane cleanup.
  Stale settings/permission-review actions cannot apply to a replacement team. Recoverable failures restore
  the previous roster and exact team-file bytes; uncertain recovery keeps admission blocked for repair/reload.

- Held worktree lanes now offer an explicit **Merge without verification** action. A **Not now**-first confirmation
  names the branch, exact commit and fixed reason; busy/changed/dirty lanes are refused. The action lands only
  that commit into integration, stays marked unverified and never counts as a check or triggers auto-finalize.
  Automatic merges still require a real passing check. New worker tasks wait until manual review settles.

- Worktree pre-merge checks now use current team policy at the actual lane cwd, with the worker's live command
  restrictions and original completed-task identity. Only an observed pass automatically merges the exact checked
  commit. Disabled/off, unrun and unknown checks now hold the lane instead of bypassing the gate. Unmerged lanes
  are retained on agent removal; unrun/unknown checks start no repair turn. Git rechecks admission before writes.
- Session eligibility is captured per turn through the same strict resolver and bounded manifest reader, without
  preparing or executing commands. It is not approval or a passed check; stale preparation cannot start a new task.
- PM `run_checks`, the shared-workspace OpenAI-compatible completion gate and workflow objective checks now resolve
  `completionVerification` from the current team file. With no field, knowledge teams disable command checks;
  software teams retain the User Settings command or automatic script detection. Workspace-level legacy commands
  are not used as the compatibility input.
- Commands must be one line, contain no NUL and be at most 2,048 UTF-8 bytes after trimming. Invalid configuration
  does not fall back to another command. Unreadable team files also block verification instead of appearing absent.
- Configuration and command approval remain separate. An unattended check never opens approval. Only observed
  implementation-check failures trigger repair retries; unrun and unknown checks preserve the final report and
  explain the obstacle. A workflow objective gate pauses without changing tiers or spending repair attempts.
- The PM end-of-turn gate remains opt-in: an explicit team policy or non-empty User Settings command is required.
  Disabled/not-applicable checks with no required command sensor are recorded, without adding text to the reply.
- Request result cards retain the last typed check result and configuration source, without command/output text.
  Unknown and unrun checks are not counted as passed or failed implementation checks; late results cannot attach
  to a different request, turn or backend launch. Workflow editor write failures no longer post to a closed panel.

## [0.9.97] - 2026-10-22

**Security note.** Four path-safety defects in 0.9.96 are corrected. On Windows, an agent could delete `.git` or
`.unode` through `delete_dir` or a recursive delete command by an alias spelling (`GIT~1`,
`.git::$INDEX_ALLOCATION`), and the always-on delete guard missed spellings of the parent folder such as `./..`. A
write or delete whose path the tool could not place was redirected to a same-named file elsewhere in the workspace,
and reported as done on the path requested. A coordinator's snapshot input could be read through a link out of the
workspace and handed to the delegate. See `SECURITY.md`.

**Security note: file restore.** In 0.9.96 and earlier a file restore could write to the wrong file. Every restore
read the recorded path against the first workspace folder, while an agent in a worktree, in a Folder Access
subfolder or in another workspace folder had recorded it against its own folder. The restore then overwrote or
deleted a different file with the same relative path and reported it restored. A restore also ran in an untrusted
workspace, over unsaved editor changes and over work done after the recorded edit. See `SECURITY.md`.

### Restoring a file

- **A restore acts on the file the agent changed.** Each restore point records the file as the agent's tool
  resolved it, and the confirmation names it in full. An edit recorded by an earlier version, which does not say
  which folder its path belongs to, stays in the Edit history with **⟲** disabled.
- **A restore is a new write, checked when you ask for it.** It is refused in an untrusted workspace, outside the
  open workspace folders, for a file with unsaved editor changes, and for a file that no longer holds what UnodeAi
  last recorded for it, so newer work is never rolled back. A file that changes while the confirmation is open is
  refused too.
- **The confirmation names everything it undoes.** Restoring an older edit undoes every later recorded edit of
  the file; the confirmation counts them by agent, for example `3 edits (2 by Dev, 1 by QA)`.
- **The exact bytes are kept before UnodeAi's own tools change a file.** Before `write_file`, `apply_edit`,
  `apply_patch` or `delete_file` replaces or deletes an existing file, UnodeAi keeps the file's exact bytes in its own
  extension storage for this workspace, and only then makes the change. Restoring that change puts those bytes
  back, so a file that is not UTF-8 text, or a binary file, comes back byte for byte; the confirmation says whether
  it uses those bytes or a text copy, and a copy that can no longer be read is never replaced by the text. Up to
  32 MiB per copy, 256 MiB per workspace, 30 days, and 200 restore points of both kinds per workspace; the copy a
  change is made with, and the first one a request keeps of a file, are not removed while they are in use. When a
  copy cannot be kept (no room that is not in use, storage that cannot be used or written), the change is not made;
  a file over 32 MiB is not replaced or deleted by these tools. Claude's and Codex's own file tools keep text
  restore points, as before. See [Restoring a file](USAGE.md#restoring-a-file).
- **A restore that cannot be confirmed says so.** The content is written beside the file and replaces it after a
  last check, and the result is read back. A read-back that does not match is reported as unconfirmed, the restore
  point is kept, and nothing is written again.
- **What cannot be restored is shown as such.** A deleted folder, which is kept only as a list of its files, is no
  longer written back as a file holding that list. A text restore point of a file that was not UTF-8 text is no
  longer restored as altered text. A restored edit is not offered again.
- **Codex changes in another workspace folder.** A file change Codex asked UnodeAi to approve was refused when the
  file was in a second workspace folder, because its restore point could name only the first folder. It now gets
  its own restore point. A change outside every open workspace folder is still refused.
- **Edit history closes from inside the Workbench.** Opened from a report's **Review changes**, the rail had no
  close control of its own. It now has a `×` at its top right, and `Escape` closes it; once it has closed, focus
  goes back to the **Review changes** button that opened it. An `Escape` that closes the session menu closes only the
  menu.

### File tools and the delete guard

- **A file tool acts on the path it names, or on none.** When a model writes a workspace path under another prefix
  (`/Users/dev/workspace-…/README.md`), every file tool, reads included, refuses it and names the workspace paths it
  could mean, and the model calls again with one. Reads no longer guess which workspace file was meant.
- **`.git` and `.unode` are protected by what a path names.** `delete_dir`, and the delete guard for commands
  UnodeAi runs itself, refuse them by a short name, a link or a stream spelling; the guard also refuses a recursive
  delete of the working folder itself. On Windows the file tools refuse a name holding `:`, a reserved device name such as `NUL` or `con.md`, and a
  name ending in a dot or a space.
- **A snapshot reads only a file inside the workspace.** A coordinator's dispatch snapshot is refused when its file is
  reached through a link out, is not a regular file, or changes while it is read; an assignment that is not started
  keeps no snapshot.
- **The command guard is a bounded, three-state check, not a shell interpreter.** A command is read under the shell
  that runs it as a recognised dangerous delete (refused in every mode), a simple literal command it can read, or —
  for a wrapper or inline script, an escape, an expansion, an unidentified shell, a delete command with a parameter
  it cannot read exactly (an abbreviation such as PowerShell `-Fo` for `-Force`, or an unlisted switch), a delete
  target holding a wildcard such as `"*"` (quoted or not) or starting with `~`, or a delete target whose real path a
  filesystem query cannot confirm —
  *opaque*. An opaque command is never run silently: it is a single-use prompt in "ask" (approve each time, never
  remembered), refused in "allowlist" and when commands are off, and run only in "all (unsafe)", where it is marked
  not analysed. The command check is a limited heuristic, not a sandbox: it does not check every equivalent spelling,
  and an approval is your decision to run a command, not a guarantee it is safe. "all (unsafe)" gives no protection
  against a mistaken delete. A session approval of one command is matched segment by segment, so it never carries a
  different command spliced into the same chain.

### Folders whose names start with two dots

- **A folder such as `..cache` or `..agent` is a folder of the workspace.** Until now most path checks read it as the
  folder above the workspace and refused it. The file tools now read, list, search, write, edit and delete in it, a
  command can run in it, Folder Access, a project team file and a task scope can name it, a checkpoint of a file in it
  restores and diffs there, a Codex change in it is checkpointed and offered for approval, and `@` mentions, the
  workspace tree, diagnostics and receipts include it. Only a whole `..` step leaves a folder: the folder above, a
  sibling whose name starts like the workspace's (`repo-cache` beside `repo`), another drive or share, and a link
  that leads out are refused as before. A read-only Folder Access grant on such a folder inside a writable folder is
  now writable in practice, as for any other folder, and the existing warning says so.
- **`@` mentions work in a workspace at a drive or filesystem root** (`C:\`, `/`), which they never matched before.
  The workspace tree sent with a turn no longer lists a file of another workspace folder on another drive by its
  absolute path.

### Saving a file you attached

- **An agent can save a file you attached, byte for byte.** The new `save_attachment` tool writes the exact bytes
  of a PNG, JPEG, PDF or text file you attached to a path in the agent's writable folders, on OpenAI-compatible,
  Claude and Codex agents. Until now no tool could, and an agent asked to save an attached logo had no way to do it.
  The type is read from the bytes and must match the destination's extension; nothing is converted, and nothing is
  downloaded in its place. A text file keeps its byte-order mark, line endings and encoding. See
  [Saving a file you attached](USAGE.md#saving-a-file-you-attached).
- **Only what you attached, while it is held.** A save takes the attachment's id and the destination, nothing else.
  It works only for a file you attached to this request and gave to that agent (a teammate gets it when the
  coordinator hands it on), for 30 minutes after you attached it.
- **The same checks as any write, and a receipt from the disk.** The write approval card shows the destination,
  type, size and SHA-256; a replaced file's exact bytes are kept first; a change of trust, agent, attachment or
  destination while the card is open writes nothing. The result names the bytes and SHA-256 read back from the saved
  file.
- **A Codex agent that may write starts a fresh Codex thread once.** Its tool list now includes `save_attachment`,
  and Codex cannot add a tool to a thread it resumes. The earlier messages stay in the chat.
- **The card waits for you, on Claude's route too.** Claude CLI ended a call to UnodeAi's own tools that had not
  answered within 60 seconds, so a Claude agent's save failed while the person was still deciding, and its card
  stayed open (found in the release field run). UnodeAi now gives Claude CLI a limit for its own tool bridges that
  outlasts the host's own 15-minute decision window, and a card closes when its call ends: a late Approve writes
  nothing.

### What a request changed

- **The Request summary lists the files a request changed, as UnodeAi observed them.** Its Changes section now
  covers the whole request, the turns you started and the work teammates did for it, and lists each changed file
  once, as last observed, with how UnodeAi knows it: **Host-verified files** (UnodeAi's own tool wrote the file and
  read it back) and **CLI native observed** (Claude's or Codex's own tool wrote it and UnodeAi read back the bytes it
  was to leave) as two counts, and `effect uncertain` for a change that may or may not have happened. Until now the
  section listed one turn's recorded writes: a teammate's files were missing from the coordinator's card, a Claude
  change named by an absolute path was not shown, and a Codex change was listed once it was approved, before Codex
  made it. See [The changes of a request](USAGE.md#the-changes-of-a-request).
- **An approval, an attempt or a reply that says a file was saved counts nothing.** `none` means only that no such
  change was observed. When a command or a provider-native action ran in the request, the card says that other file
  effects are not fully covered.
- **A delete is reported done only when UnodeAi then finds the path empty.** `delete_file` and `delete_dir` told the
  agent that a file or folder was deleted once the removal returned, even when UnodeAi's own look right after it found
  something at that path. The agent is now told that the delete is not confirmed and what is at the path (or that
  UnodeAi could not look), the Request summary lists it as `effect uncertain`, and nothing is deleted again or put
  back. In the same way, a new file whose write fails part way is reported as not changed only when UnodeAi finds it
  removed again; a part-written file that stays is reported as an uncertain write.
- **The card follows the request.** A teammate's change after the coordinator's turn ended, and a restore you make
  from the Edit history, update the request's existing cards in place. A file written several times, or written and
  deleted, is listed once, as it was left. Cards of turns that ended before this version are not changed.
- **An attached image shows its preview in your message.** An image's chip read `TXT` once the message was sent and
  after a reload. It now shows the small preview kept with the message, or `IMG` when there is none; the conversation
  still keeps only that preview, never the image.

### Work that is not the agent's

- **One check before a file change, on every route.** UnodeAi's own write, edit, patch and delete tools, Claude's
  native Write, Edit and NotebookEdit (before Claude may run them) and a Codex file change (before UnodeAi approves
  it) now ask the same question of the one file they name. A file with unsaved editor changes is refused, and
  UnodeAi never saves the editor for you. A file larger than 32 MiB is refused before you are asked, with that
  reason: UnodeAi can neither compare it nor keep its bytes. A file Git shows modified, staged or untracked that
  UnodeAi did not change, a file changed since the agent read it in this request, a file another running request wrote, and a file
  outside Git the agent did not read in this request need your decision for that one change. A committed,
  unchanged file, a new file, and a file outside Git the agent read in this request go ahead as before. See
  [Work that is not the agent's](USAGE.md#work-that-is-not-the-agents).
- **The decision is for one change to the file as it is now.** It appears on the write card (on Codex's own card for
  Codex), "Approve all" and an automatic write setting do not answer it, and it is void when the file changes while
  the card is open.
- **A later request can continue UnodeAi's own work.** UnodeAi keeps a record of the files it changed (path, size,
  SHA-256, identity and request, never content; up to 1,000 per workspace, 30 days each), so the next request does
  not ask again about a file that still holds exactly what UnodeAi left there.
- **Nothing is looked at when you send a message.** No project listing, hashing or Git status runs at the start of a
  request; only the file a change names is examined, when it names it.
- **Writes are made in a safer way.** An existing file is replaced through a new file written beside it, then read
  back; missing folders are created as part of the write and named in its result; changes to one file wait for each
  other in this window; a file with more than one name on disk is not overwritten, and a read-only file is not
  replaced. On Windows a replaced file takes its folder's permissions for new files.
- **Claude's and Codex's native file changes are checked for where they land.** Claude's Write, Edit and NotebookEdit
  are refused outside the agent's writable folder, through a link out, under a name Windows treats specially, or
  when they do not name exactly one file. A Codex change that moves a file is refused before its card.

### Attachments

- **A Codex agent receives the text files and images you attach.** Until now it received neither, while the
  turn's **Attached context** line listed them. A text file goes into the turn's text as on the other routes. An
  image goes to Codex App Server as an image input with its own bytes, and only when App Server's model list shows
  that the thread's model accepts images. Otherwise the turn is refused before anything is sent. A PDF is still
  refused. See [Attachments on a Codex agent](USAGE.md#attachments-on-a-codex-agent).
- **A Codex teammate gets the sources a coordinator forwards to it.** Each source goes into the teammate's turn
  through the same grant check as the reader tools on the other routes, made when the turn is sent. A source it
  may not have, a withdrawn grant, an expired source, a PDF and an image for a model without image input are named
  in the turn as not delivered.
- **Attached context lists an attachment only after the agent's route sent it.** The receipt of a turn with
  attachments appears once the Claude CLI took the turn, the provider accepted a request with it, or Codex App
  Server accepted the turn, and it lists only the attachments that request carried. A turn refused or failed before
  that lists none, and its request summary counts none. A turn without attachments is unchanged.

### Long tasks: timeouts, cancellation and Stop

**Stop note.** A stopped Claude CLI that was started through the npm `claude.cmd` launcher could keep running and
finish its turn, tool calls included: the stop ended only the launcher's shell. In one reported case it tried to
publish its task's result 26 seconds after Stop. Codex's stop could miss the processes App Server started in the same
way. A stop now ends the task's permissions first and then stops the whole process tree. See `SECURITY.md`.

- **A timeout ends the wait, not the task.** A delegated task whose wait runs out is not stopped and not finished.
  The timeout says so, the run record keeps the task active, and a later result, cancellation or interruption is
  still recorded. A reply that arrives after the further wait windows closed is recorded as the task's end and
  delivered to no one.
- **A task's state is its own.** `inspect_task_status` shows the handle's execution state (`running`, `queued`,
  `stopping`, `stopped`, `stop-unconfirmed`, `ended`, `not running` or `unknown`) apart from the teammate's activity.
  An old task no longer shows as running while the same teammate works on a later request.
- **`cancel_task` with a handle stops only that task.** It no longer also stops whatever turn the teammate is in,
  such as a later request of yours. It says when it found nothing of that task running or queued. It still reaches
  the task after its wait windows closed and after the coordinator's tools were rebuilt.
- **Stopped means seen to stop.** After Stop the Team panel shows **Stopping** until UnodeAi sees the agent's
  processes end, and **Stop unconfirmed** when it cannot. An agent's CLI that had already ended before the Stop is
  not confirmed either, since what it started may still run. UnodeAi then starts no second process of that agent by
  itself: a new message to it is refused with the reason. Starting the agent yourself goes ahead.
- **A crash is an unconfirmed stop too.** An agent's CLI or App Server that ends by itself now shows **Stop
  unconfirmed**, since what it started may still run. UnodeAi no longer restarts it after the crash, even when the
  agent is set to restart, and a new message to it is refused with the reason. Starting the agent yourself goes ahead.
- **A decision is recorded about a task that has ended.** A still-running task takes no disposition. A task cancelled
  after its wait timed out takes one, also after the coordinator's tools were rebuilt, and the timeout verdict
  stays as it was.

### Long tasks delivered in batches

- **A long deliverable can arrive section by section.** A coordinator can dispatch a task with `delivery` set to
  `incremental` and its expected sections, for example an article chapter by chapter. The worker then saves each
  completed section with `save_task_checkpoint`, on OpenAI-compatible, Claude and Codex agents alike. UnodeAi writes
  each batch to disk before it confirms it, so what was confirmed survives a timeout, a Stop or a lost final reply.
  A saved batch is partial work, not the task's result: it grants no permission and extends no wait, budget or
  deadline, and no extra model call decides whether a task is long.
- **You see what exists.** `inspect_task_status` and the Team panel show how many batches are saved, which sections
  they cover, which remain and when the last one was saved. UnodeAi says a batch is due after 8,000 generated tokens
  the provider reported, or two minutes of working time, since the last saved batch, and shows **no recoverable
  work product yet** after four minutes without one. Time waiting for your approval is not counted. Where a
  connection reports no live token count, the count shows as unavailable; nothing is estimated in its place.
- **A stopped task keeps its draft, and only you recover it.** Batches confirmed before a Stop are kept; a batch that
  arrives after the Stop, or after the task's result windows closed, is refused. Open a stopped task's draft with
  `UnodeAi: Saved Task Batches…`. It opens as an unsaved document: nothing is sent, resumed or run again.
- **Partial work becomes an input only when the coordinator chooses.** `read_saved_batches` reads the latest
  revision of each section under a final check that a whole set needs every section, no conflict and every required
  input read. With `as_task_input` it publishes them as an artifact that stays marked incomplete when the check is.
- Saved batches stay on this machine, in this workspace's extension storage: not in the project, not synced, not
  uploaded. Limits: 256 KiB per batch, 2 MiB per task, 16 MiB per workspace; kept 30 days after the task ended. You
  can delete them with the same command.

### File links in replies

- **A reply's link to a workspace file opens it in the editor.** A Markdown link to a relative path or to an
  absolute path on this computer was blue, and clicking it did nothing. It now opens the file in this window, at
  `#L12` or `:12` when the link names a line, by mouse or by Tab and Enter, in the sidebar chat and the Workbench,
  while the reply streams, after it ends, and after a reload.
- **The click sends only the link's id; the extension decides.** It finds the reply again, reads a relative path
  against the folder the agent was working in when it wrote the reply, asks which folder in a multi-root workspace
  instead of guessing, and checks the agent's current read folders and the file's real path before opening it.
- **A link that does not open says why**, with **Copy reference path**: a missing or renamed file, a directory, a
  file outside the read folders, a reply no longer kept, a remote window or a virtual workspace folder (not
  supported yet).
- **A link of another kind is shown as text with the reason.** `file:`, `command:`, `javascript:`, `data:`,
  `vscode:`, network shares, device paths, drive-relative paths, `..` and encoded paths are never followed. Web
  links work as before.
- **Open full file in editor** on a `read_file` card goes through the same check. It now opens a file inside a child
  folder named `..name`, refuses a directory, and says why when it cannot open a file instead of doing nothing.

### Dependencies

- **`@modelcontextprotocol/sdk` 1.31.0 → 1.32.0**, the first version patched for two advisories reviewed into the
  npm advisory database after 0.9.96. One concerns the HTTP client transports UnodeAi uses for remote MCP servers:
  they followed a redirect to another origin and sent the request's custom headers and body there. The SDK ships
  in the package.
- `hono` 4.13.9 → 4.13.13 (a dependency of the SDK's server side, which UnodeAi's package does not contain), and the
  development tools `follow-redirects` 1.16.1 and `vite` 8.3.4, each for an advisory of the same review round. No
  dependency was added.
- The development test runner `vitest` 4.1.11 → 4.1.12, for two `@vitest/mocker` advisories that `npm audit` reported on
  2026-10-22; it does not ship.
- `ip-address` 10.7.2 → 10.7.4, for a moderate advisory reported the same day (GHSA-rxp7-6hxx-x8q5). It comes with
  the SDK's server-side rate limiter, which UnodeAi's package does not contain. `npm audit` and
  `npm audit --omit=dev` report 0 vulnerabilities.

### Which CLI program runs, checked at every start

- **Every start checks the program's files.** Each start of Claude CLI or Codex CLI hashes the program's files: the
  whole Codex package beside the program, the Claude program file. Before, a program was identified by its path,
  and a replaced file was noticed only by its date and size.
- **A program UnodeAi has not tested asks once, before anything of it runs.** The question names the program, its
  files and, for Codex on Windows, their publisher signatures. **Check and use this program** starts it once in
  UnodeAi's own folder, with no model request, to check it; agents then use exactly those files, and a change to any
  of them asks again. Check / choose CLI no longer starts a program before you confirm it.
- **An agent keeps the program it started with.** Only your own Start, Restart or a settings change chooses the
  program again. An App Server restart, the restart after the CLI exited, a start for a message, a start another
  agent asks for and the first start after a reload use that exact program, or are refused; nothing else starts.
- **Managed Codex (Windows x64), optional.** Set it up on the Codex CLI card. UnodeAi then downloads supported Codex
  versions into `%LOCALAPPDATA%\UnodeAi\cli-store\`, checks every file's hash and every program file's publisher
  signature, and runs each new version only after your OK once, after which it checks it once with no model
  request. New sessions use it; running agents keep their version. It keeps the newest three versions and at most
  3 GiB. **Use external CLI** switches new sessions back without undoing anything, **Reset managed Codex…**
  retires it, and the card offers **Check again**, **Try again** and **Go back** where they apply. Your own Codex
  installation is not changed. While a download runs, the card shows its step and percentage. A managed version
  that fails to start an agent by itself is checked once more, and marked bad on this computer when that check
  fails too. A missing or damaged store starts no managed Codex, and **Use external CLI** stays available; it is
  never reset by itself.
- **The Team row says when a start waits** for the check of the program's files or for your answer to the
  adoption question.
- **This release's bundled list names Codex CLI 0.163.0 and Claude CLI 2.1.306 (Windows x64).** They start without
  the adoption question, after UnodeAi's release checks of their exact files; any other version asks once.
- **A Codex agent switches between Plan and Act**, and takes a Folder Access change, without refusing the next
  message. Codex 0.163.0 keeps a conversation's sandbox while its App Server runs, so UnodeAi now restarts App Server
  once and checks the sandbox again in the new process; before, the message was refused. A replacement App Server,
  this one or the one after an unfinished compaction, now starts only after the old one's processes were seen to stop;
  otherwise the message fails and the agent must be stopped and started again.
- **A Codex agent in Plan mode can read files.** Codex reads files only by running commands, and Plan runs none, so
  an agent that was not the coordinator could not read the file it was asked about (found in the release field
  run). Every Codex agent that may read now has UnodeAi's `read_file`, in Plan and Act mode; it reads what the agent's
  folders allow and changes nothing. For such an agent the first turn of an existing conversation after this update
  starts a fresh Codex thread; the earlier messages stay in the chat.
- **Settings → Providers names the OpenAI connection OpenAI Compatible API** (before: OpenAI API).
- **Codex's sandbox does not block connections to this computer.** Measured with 0.163.0 on Windows, a sandboxed
  command cannot connect to other machines but can reach a service on `127.0.0.1`, and through a local proxy the
  internet. The manual and `SECURITY.md` now say so, and that managed Codex shares your `CODEX_HOME` with your other
  Codex programs and writes there itself.
- **npm's `claude.cmd` no longer goes through `cmd.exe`.** It only starts the Claude program inside the npm package,
  so UnodeAi now starts that program directly. It is the same file the native installer ships.

## [0.9.96] - 2026-10-16

A command-execution release. Each command now runs in one identified shell, from the approval to the run, in a
starting folder UnodeAi checked, and a stop is reported only when UnodeAi saw it.

**Security note.** An approval now belongs to the shell grammar it was given in, and a Codex CLI command in a shell
UnodeAi did not measure is approved once and never remembered. A command that timed out has its whole process tree
stopped, and an agent whose stop could not be confirmed runs no further commands, in the background either, until
it is restarted. Nothing is started for a command before its approval: the agent terminal opens only after it.
Workspace Trust is checked again when a background command starts. Unsent Workbench text now also has a
text-only copy in this workspace's local UnodeAi state, never synced, and a Workbench tab left without a
connection is closed only when you choose to reopen it. Which Claude or Codex CLI program UnodeAi starts is a User
setting that a workspace cannot change; listing the installed programs starts none of them, and a program is used
only after you confirm it. The latest published CLI version is looked up on `registry.npmjs.org` only after you
allow that host, and Update in terminal types the update command without running it. On Windows, Codex's project
trust no longer reaches folders above the project (since 0.9.84, an agent working below the project root, for
example in a worktree, could mark every folder up to the drive root as trusted with Trust and load). A Codex
approval card's Shell line comes from UnodeAi, never from the model. See `SECURITY.md`.

### Which Claude or Codex CLI program runs

- **The CLI cards show the program UnodeAi starts.** The Claude CLI and Codex CLI cards in Settings name the
  program, where it comes from (your setting, npm, the native installer, an editor extension), and the version
  UnodeAi last measured, with the time. Opening Settings starts nothing.
- **Check / choose CLI, for both CLIs.** It lists the installed programs without starting any. It starts only the
  one you pick, once, with `--version` (for Codex, also its login check, as before). It shows the current and the
  new program with their versions, and saves your User setting only when you choose **Use this CLI**. Running
  agents keep their program until you restart them; nothing is stopped or resent. Before, the Codex chooser
  started every program it found as soon as it opened.
- **A native Claude CLI.** The new `unode.claudeCliPath` User setting chooses the Claude program. A native
  `claude.exe` starts without `cmd.exe`. With the setting empty, UnodeAi starts `claude.cmd` (Windows) or `claude`
  from PATH, as before; nobody is moved to another installation because it is newer.
- **The latest published version.** Check / choose CLI and Update instructions look up the CLI's latest published
  version on npm, once you allow `registry.npmjs.org` in the metadata consent prompt. The list marks a checked
  program that is older, the card shows the latest version and when it was looked up, and a check that finds an
  older program offers **Update instructions**. Nothing is looked up when VS Code starts or Settings opens.
- **Update instructions** say how to update exactly the installation UnodeAi starts. **Update in terminal** opens
  a terminal in UnodeAi's own folder and types the command there; it runs only when you press Enter. **Copy the
  update command** copies it. The command updates the npm your terminal finds, so check the program again
  afterwards. Running `claude update` in a terminal may update another installation.
- **A folder whose name starts with two dots**, such as `..cache`, is treated as inside its parent: a Codex
  agent working in one gets UnodeAi's trust setting for it, and a read-only grant of one inside a writable folder
  is reported as writable in practice.
- **Codex's project trust stays inside the project.** For a Codex agent working below the project root, UnodeAi
  names in Codex's project trust the root and the folders between it and the working folder. On Windows, when the
  two were spelled in different case, for example `C:\` and `c:\`, every folder above the project, up to the drive
  root, was named too, as trusted with **Trust and load** (since 0.9.84). Folders are now compared by path
  identity, and no folder above the project is named.
- **A check holds for the file that was checked.** When a CLI program file is replaced, for example by an update,
  or a link points to another one, its card says it changed since its last check, and its cached Codex model list
  is not offered until it is checked again. Check / choose CLI saves a launcher only if it still starts the program
  you checked and confirmed, and a model refresh stops, starting no App Server, if the selection changes while it
  runs. A CLI check never starts outside UnodeAi's own folder.
- **When a model needs a newer CLI**, as in `Claude Code 2.1.209 does not support this model; version 2.1.280 or
  newer is required`, the chat adds a line naming the program UnodeAi started, and a notice offers **Check / choose
  CLI** and **Update instructions**. The failed turn stays failed; restart the agent and send again.
- **Codex model lists belong to their program.** A list is kept per program and version. A list from another
  program, from an older version of the same one, or from 0.9.95 is not offered; refresh it. A refresh is discarded
  if the selection changes while it loads, and an empty answer leaves the earlier list and your model text alone.
- **A Codex thread stays with its program.** After you choose another Codex program, an agent starts a new thread
  instead of resuming the old one in it. Its earlier messages stay in the chat.
- **The requested and the reported model.** The chat's session line shows the model the agent requests and,
  beside it, the model the CLI says it runs, once it said so.

### Which shell runs a command

- **Codex field corrections.** Codex command cards carry the shell identity in a dedicated host field, printed
  after the command. A model-written approval reason cannot replace that field; the Team waiting summary stays
  the command alone. Cards remain single-use. Local CLI probes wait for output to close before validating the
  version, and version failures name the selected executable, exit status/signal and captured output. Agent
  Builder keeps **Refresh models from Codex** available with cached account models; only clicking it requests a
  fresh list, through the existing executable checks and consent. The line under the model field then says how
  many models that Codex version returned, or why none were loaded, until the next load.

- **One shell per command.** On an OpenAI-compatible or custom-gateway agent, a foreground `run_command` runs in the
  agent's own terminal, under your default terminal profile. The command is checked, approved and run under one
  shell, and the approval card says which, for example `Shell: Windows PowerShell`. Before, the check assumed
  `cmd.exe` on Windows while the terminal ran your default profile, so the two could disagree.
- **Nothing starts before the approval.** The card names the shell from your terminal settings, or from what the
  agent's terminal proved for its last command. Only after the approval does UnodeAi open the terminal and prove
  which shell it runs, that it starts in the agent's folder, and that its output can be read, before every
  command. If the terminal runs another shell than the one on the card, the command is not run, and the agent's
  retry is checked for the shell the terminal proved.
- **A named fallback, never a silent one.** If the terminal cannot be used, the agent's next command runs in the
  declared direct shell: `cmd.exe` on Windows, `/bin/sh` on macOS and Linux. Its approval card names it, and the
  result names it too. Terminal settings that name Command Prompt, WSL or a shell UnodeAi does not know take the
  fallback at once. UnodeAi never switches shells after an approval; if the terminal changed, the command is not
  run and the agent is asked to try again. A terminal profile that failed is remembered for that agent until a
  terminal profile setting changes or the agent restarts, so its later commands do not wait five seconds again. A
  terminal opened under earlier settings is closed before a command runs under new ones.
- **Syntax the shell cannot run is refused before the card.** A PowerShell cmdlet is refused in `cmd.exe` and in a
  POSIX shell, and `&&` and `||` are refused in Windows PowerShell 5.1. The refusal names the shell and an
  equivalent. In a PowerShell terminal, a cmdlet now runs.
- **The starting folder is checked.** A command runs only where the terminal reports the agent's folder, compared
  as physical folders. A terminal in another folder is replaced, never repaired with `cd`. Before, a reused terminal
  was not checked, so a command could start in a folder a start-up script or a person had moved to. The shell is
  still not a sandbox.

### Running, stopping and output

- **A quiet command is a normal result.** A command that prints nothing is judged by its exit code, and reads `No
  output was captured.` Before, it could mark the terminal's output as unreadable, for every agent.
- **One agent's commands run one at a time.** A second foreground command of the same agent waits until the first
  has ended, its cleanup included. Before, a timed-out command was sent Ctrl-C and left, so the next one could start
  while it still ran. Different agents run in parallel, and one agent's terminal problem no longer sends every
  other agent's commands to the direct shell.
- **A timeout stops everything the command started.** UnodeAi sends Ctrl-C, waits two seconds, then stops the whole
  process tree and replaces the terminal, even when the prompt came back. If it cannot confirm the stop, the agent
  runs no further commands until you restart it or reload the window. A command whose end was not seen, for example
  because its terminal closed, reads `outcome unknown` at once and is never run again on its own. Before, a closed
  terminal left the command waiting until its timeout. A terminal that closes while a command runs also stops the
  agent's further commands until a restart, because what the command started may still run.
- **`kill_command` reports what it saw.** A background command is reported killed only after its process tree was
  seen to end and its output closed. A program it started can keep the output open after its shell has ended.
  Otherwise the result says the stop was not confirmed and the command may still be running. Background
  commands still run alongside other work, in the direct shell, but none starts while its agent runs no further
  commands, not even one approved before. When a session ends, a background stop that cannot be confirmed, also
  one that was tried before, is shown in a warning.
- **Closing or reloading the window stops what UnodeAi started.** Shutdown begins with the stops. Each is sent at
  once, without listing processes first, and UnodeAi waits for them, also for the cleanup of an agent stopped
  earlier. A save still in progress no longer delays them. No command starts once the window begins to close, not
  even one approved before. The stops are not observed, so none is reported as confirmed. Before, the window could
  close while a stop was still waiting for its process list. A command's own shell then ended with the extension,
  and the programs it had started kept running.
- **Long output keeps its end.** The agent receives the start and the end of the output, at most 16,000 characters,
  with a line that says how much was left out. Before, it received only the start.
- **Every restart and removal resets the agent's commands.** Restarting or removing an agent, from the Team panel,
  the palette, an Agent Builder Save or a team replacement, withdraws its queued command, stops a running one and
  closes its terminal. A command approval still waiting when its agent stops is withdrawn, as before.
- `run_checks`, the worktree verifier and the verify command run in the declared direct shell. They pass only on an
  observed exit code 0.

### Approvals

- **An approval belongs to one shell grammar:** `cmd.exe`, PowerShell or POSIX shell. *Allow this session* and
  *Allow for project* no longer let the same command run silently in another shell. **Enable safe commands** adds
  the reviewed list for all three grammars. `Manage Project Command Approvals` shows each approval as `<grammar> ·
  <command>`. `unode.allowedCommands` applies in every shell that can run each entry.
- **The cost of the upgrade.** A command approved for the project before 0.9.96 may ask once more, because the old
  approval did not record its shell. A safe list enabled before 0.9.96 must be enabled again. Command execution
  that you turned on for a project stays on.
- A Codex CLI command whose shell UnodeAi could not identify can be allowed once, and is never remembered.
- **Agent Builder's command checklist names the shells.** *Restrict to selected* lists the entries of
  `unode.allowedCommands` and the commands approved for the project, each with the shells it is allowed in. A
  ticked command counts for that agent only in those shells: one approved for the project only in PowerShell does
  not let the agent run it silently in `cmd.exe`. The Team panel's `Commands: narrowed (N of M)` counts the same
  list.

### The Workbench after Restart Extension Host

- **A Workbench tab that lost its connection is offered for reopening.** When the extension host restarts, for
  example after **Developer: Restart Extension Host** or **Restart Extensions** after an update, VS Code keeps the
  Workbench tab on screen but never connects it to the new host (measured on VS Code 1.142.0). Before, that page
  looked live while nothing typed or sent in it reached UnodeAi. Now, once that tab has been in view for two
  seconds without connecting, UnodeAi asks whether to reopen it. **Reopen Workbench** opens a new Workbench in
  the same editor group and closes the old tab. **Keep Old Tab** leaves it, so you can copy text from it first.
  Nothing is closed without your answer, and nothing is sent. **Open Workbench** asks the same question while
  such a tab is in view. The sidebar Chat needs none of this: VS Code connects it to the new host itself.
- **Unsent Workbench text has a saved copy.** Besides the copy VS Code keeps in the page, the Workbench keeps a
  second copy of each agent's unsent text, so a reopened Workbench can restore it. It is text only, kept in this
  workspace's UnodeAi state on this computer, and never synced. It holds up to 20 drafts and 2,000,000
  characters. A draft longer than 1,000,000 characters is not copied, and the composer says so. Sending a draft,
  deleting its text, removing its agent, closing the Workbench and Reset UnodeAi each remove the copy. Text typed
  in the old tab in the last seconds before the restart, or after it, is not restored, and the reopened Workbench
  says that it restored the last saved copy. Attachments are not copied: attach them again.
- **Normal restores keep their place, and now their drafts.** Reload Window, and closing and reopening the window,
  restore the Workbench in place through VS Code, as before, and now select the agent you last chose if it is
  still in the team. VS Code restores the tab before UnodeAi has loaded
  the team, and a chat page that saw no team yet could drop its unsent text as belonging to removed agents. Now no
  chat page drops a draft until the team is loaded. If VS Code restores a second Workbench tab while one is
  already connected, that tab shows as **UnodeAi Workbench (older copy)** with the unsent text it saved, for
  copying, and runs nothing.
- **A removed agent's draft never comes back under a later agent**, in either chat view, however many agents
  were removed since. Restoring a saved team therefore starts its agents with empty composers. Drafts saved by
  0.9.95 or earlier are kept for the agents that are in the team when 0.9.96 first starts.
- **Choosing another agent does not make sent text a draft again.** If a sent message was not confirmed, and you
  then chose another agent, the sent text could come back as a draft after a reload. It does not now. Text you
  change after the send is kept.
- **Text typed while a message is being sent is kept.** When UnodeAi confirmed a send, it cleared the composer,
  including text typed after Send while the send was waiting, and attachments added meanwhile. Now it clears only
  what was sent: text you changed stays, with its saved copy, and only the attachments that went with the message
  are removed.
- **A team that does not load keeps its drafts.** If UnodeAi refuses to start the saved team, for example because
  an agent's connection is missing on this computer, every draft and its saved copy stay as they are, and no
  Workbench is offered for reopening, until the team loads at a later start. A draft typed meanwhile has no saved
  copy, and the composer says so.

## [0.9.95] - 2026-10-11

A correctness release. A scope, a task's state, a review, a check and a restored conversation now mean the same
thing where they are granted, where they are enforced, where a job is closed and where they are shown.

**Security note.** No write goes through a symbolic link whose target does not exist (a way out of a writable
folder that earlier versions had). A restarted Claude CLI coordinator no longer reaches the previous launch's team
tools, whose verification command and command policy could predate an Agent Builder edit. See `SECURITY.md`.

### Scopes

- **A scope entry that names one existing file grants exactly that file.** This holds for an entry of a temporary
  task scope and for an entry of an agent's Folder Access. The agent can read the file and, with Read+Write,
  overwrite, edit, patch and delete it. Nothing beside, above or below it is granted, and the entry cannot
  create another file; a deleted granted file can be written again at its own path. Before, the entry was
  accepted when the task was dispatched and every write was then refused, because the file was treated as a
  folder.
- A scope that grants files and no writable folder has no command tool, and a command sent anyway is refused
  with the reason. A command never runs in a granted file's place or in the path base.
- Listing, searching and deleting a folder work on folders only. If a link on a granted file's path is changed
  after the scope was admitted, the file is refused. In an untrusted workspace a file entry is read-only.
- **A file tool no longer writes through a link whose target does not exist.** Inside a writable folder, a
  symbolic link to a file that was not there yet used to be checked by the folder it sat in, and the write then
  created the file wherever the link pointed, which could be outside the folder. Such a link is now never
  written, edited or deleted through: one that points out of the writable folder it is in is refused as a link
  that leads out of it, and any other fails with `is a link whose target does not exist`. Restoring a
  checkpoint and UnodeAi's own project files refuse the same link.
- A coordinator's own contract scope goes through the same rules as a delegated one. A scope that asks for more
  than the coordinator's Folder Access allows is narrowed to what both allow; before, it was refused.
- A missing path is reported as `Path does not exist`, not as a missing folder.
- Exact-file entries are enforced by UnodeAi's own file tools, which OpenAI-compatible agents use. A Claude CLI
  or Codex CLI agent is not given a file entry of its Folder Access, and one whose Folder Access names files
  only is not started and says why. Before, such an agent failed to start without a reason.

### Team jobs

- **One count of the work as it stands.** The coordinator's closeout, UnodeAi's line after its turn, the
  delegation card before and after a reload, and the Team panel now read the same projection. An attempt the
  coordinator superseded, and an attempt UnodeAi retried, are history: kept in the card, shown as `N in
  history`, counted in no total, and owing no decision. Before, a superseded attempt kept the count it had when
  its result arrived, and an attempt UnodeAi had retried could hold back `close_assignment complete`.
- **UnodeAi's line after a coordinator's turn gives no verdict.** It reads `No assignment close was recorded; N
  delegation result(s) still need(s) a decision`, or names a result that was rejected or deferred, or a rework
  that stopped. It no longer mentions checks. Before, it could say "no observed passing check" directly above a
  Job outcome that said the task's checks had passed. When every standing result is accepted it adds no line.
- **A close ends its assignment.** A coordinator's `close_assignment` used to stand for the rest of its session, so
  after one closed job that line was missing after every later one. Now your next request begins a new
  assignment. A close covers the results that had come back when it was recorded: they owe the new assignment no
  decision and do not hold back its `close_assignment complete`. Work still running at the close, and a rework
  asked for after it, are not covered: the new assignment carries them, and owes their results a decision. The
  line is owed again once the new assignment takes work on or carries some. A request while no close is recorded
  continues the same assignment. `delegation_metrics` still counts the whole session.
- **`complete` waits for running work, and a rework's reply needs its own decision.** `close_assignment
  complete` is refused while delegated work, a rework included, is still running; `partial` and `blocked` are
  not. A delegate's reply to a rework request is a new result: the `needs-rework` that asked for it is no
  decision on it. Until the coordinator records one, the reply holds back `complete` and is counted in UnodeAi's
  line. Before, a coordinator could close as `complete` while work ran, or right after a rework reply it had not
  looked at.
- **An attempt whose every file change was refused is not complete.** UnodeAi keeps, by file, the changes it
  refused and the agent never made. With none made the attempt counts as blocked, with some made as partial,
  and the Job outcome lists it under Remaining: `had a file change refused and did not make it`. A later
  successful change to the same file clears the refusal, and a refusal for a file the turn had already changed
  is not counted. `./a.txt`, `a.txt` and the absolute path are one file, and a patch counts by the file it
  names. A refused command is not counted.
- **The Team panel shows what an agent is doing now.** A lost task the coordinator has since superseded or
  abandoned no longer holds the agent's row as `Interrupted`. An interruption nobody has decided about still
  does.
- **A restarted Claude CLI coordinator can delegate again.** Every launch of a coordinator on the Claude CLI
  route now has its own team tools. Before, all its launches shared one connection to them, which stayed with
  the launch that opened it. A restart of the coordinator, for example by saving it in Agent Builder, could
  start the new process before the old one had exited. The new process then reached the old launch's tools, and
  every `dispatch_task` and `close_assignment` it made was refused with `UnodeAi already ended this attempt`,
  for as long as it ran.

### Restored conversations

- **A request that never got an answer is not sent again after a restart.** Before, an OpenAI-compatible agent
  that was restored with such a request at the end of its conversation carried it out again beside your next
  one. Now the conversation is restored up to its last answered request, and what follows is set aside and is
  not put in front of the model. "Continue" does not resume it; send the request again.
- UnodeAi now records, before a request is handed to an agent, that the agent has one, and records its end when
  it sees it. Which line you see after a restart follows from that record:
  - `Your earlier request was interrupted and was not resumed. Send it again if you still want it.` when the
    window closed or crashed while the request was running.
  - `Your earlier request ended without an answer and was not resumed. Send it again if you still want it.`
    when the request had ended without an answer, as after a provider failure or an empty reply, or when the
    conversation was saved by an earlier version that kept no such record.
- A Codex CLI agent keeps its conversation with Codex. If the window closed or crashed while its request was
  running, the agent starts a new Codex conversation and shows the first line above. After a Stop it resumes
  its conversation as before.
- If that record cannot be saved, the request is not sent, and the agent stops with `UnodeAi did not send this
  request: it could not save the record that the request was starting. Send it again.`
- The note that restored file contents may be out of date now travels with your requests until the model has
  answered once, and is no longer stored as a message of yours.
- **Once, after the update:** a Codex CLI agent with a conversation saved by an earlier version starts a new
  Codex conversation, because that version did not record whether the last request had finished. The messages
  in Chat stay; the line reads `This conversation was saved by an earlier version of UnodeAi, which did not
  record whether its last request had finished. The agent starts a new conversation; the messages above stay as
  history.`

### Reviews

- **A review of a workspace file can be marked and closed.** `contract.review.input_id` may name one required
  `workspacePath` input with freshness `current`, as well as an upstream artifact. UnodeAi notes the file when
  the review is dispatched. The reviewer reads it with `line_numbers` and closes citing its receipts.
- If the file changed after dispatch, by any program, the close is refused with `review target changed; dispatch
  a new review`, and the coordinator is told that no evidence was submitted.
- The `line_numbers` description of `read_file` tells an agent to cite receipts in `close_assignment` only where
  its tool list offers that tool.

### Cards

- **Job outcome: `Task checks passed`.** Where the checks a task declared were seen to pass, the Job outcome and
  the delegation labels say `Task checks passed`. They said `Verified`, the word the Request summary uses for a
  passed run of the project's verification command.
- **A command is not a task check.** For a task that declared no check, the Job outcome took the last command its
  agent ran as one: a refused `echo hi` read `Checks failed · 0/1 checks passed`, and a command that exited 0
  would have read `Task checks passed`. Such a task now reads `Checks not run`, or `No applicable check`. A
  command or `run_checks` call that UnodeAi refused is no longer recorded as one that ran: it does not make a
  declared check fail, and it does not replace a run that did happen. The evidence a coordinator receives names
  a command its teammate ran as a command; it used to call it `run_checks`.
- **Request summary.** `Completed — not verified` and `Completed — checks failed` read `Finished — not
  verified` and `Finished — checks failed`. The rows `Tool event record`, `Change visibility` and `Usage
  attribution` replace three rows that read as a bare `coverage: complete`. `Approval decisions: none recorded`
  replaces `Approvals: none recorded`. Where UnodeAi ran no verification, the row says `configured, not run` or
  `not configured`; a card from before this version says `configuration not recorded`. The note about the model
  route under Access & approvals is gone.
- **Windows exit codes.** The text of `run_checks`, `run_command` and `check_command` shows a signed exit code,
  such as `-4058`, where it showed the unsigned form `4294963238`. What decides pass or fail, and the code kept
  in the record, are unchanged.

### Listing

- The listing title is **UnodeAi — Accountable AI Teams**, and the description, the README and the wiki open
  with "Accountable AI teams, under your direction."

## [0.9.94] - 2026-10-09

### Request summary in Chat

- Every turn that hands control back to you now ends with one **Request summary · Observed by UnodeAi** card,
  after the item that ended the turn, in the sidebar and in the Workbench. Its line says how the turn ended, what
  changed, whether UnodeAi ran the verification command, what it cost and how long it took. Opened, it has nine
  sections: Result, Work, Changes, Checks, Access & approvals, Context, Team & routes, Usage & timing and
  Remaining.
- The first word comes from what UnodeAi observed, never from what the reply says. `Answered` means that a reply
  was delivered, not that it is right. `Completed` appears only when UnodeAi recorded a change or ran a check.
  `Verified` appears only when UnodeAi itself ran the configured verification command in that turn and it exited
  0; a command the agent ran, or a result it reported, does not count.
- Where UnodeAi cannot see, the card says so. After a shell command, or an action of the provider's own tools,
  the changed files read `more possible`. A fact a route does not give reads `not observed on this route`. A
  missing price is tokens only, never `$0`, and amounts on different bases are listed separately and not added.
  `Remaining: none recorded` does not say that nothing remains.
- A turn shows one card. The turn that closes a team job shows that job's Job outcome and no Request summary. An
  earlier turn of the same job keeps its own card: `In progress` while the job runs, `Job closed` once it has
  closed. A later reply never takes a card or moves one.
- The card is kept through a reload, and a fact that arrives late, such as a turn's settled spend, changes it
  where it stands. UnodeAi keeps the records of the last 100 such turns of each agent, and of every turn its
  conversation still shows. Clearing a conversation removes them. A turn that ended before this version has no
  card.
- The card is not part of the conversation: it is never sent to a model, summarized, compacted or counted as
  tokens, and showing or opening it runs nothing.

### A turn that ends without an answer

- A turn that ends with no final reply keeps every reasoning segment it showed, open and labelled **Work shown;
  no conclusion recorded**, also after a reload. Before, the text collapsed into an ordinary analysis item when
  the turn ended, which read as an answer that had been written and then removed.
- Such a turn's card reads `No conclusion recorded`. The reasoning is not turned into an answer, and nothing is
  sent again.

### Stopping a coordinator

- A coordinator you stop before it has replied in a job ends that job at the stop, as `Partial`, when nothing of
  the job is still running. Its Job outcome appears under the stopped turn. Before, the job closed only after the
  coordinator's next reply to anything.
- A stopped turn now carries a receipt of its tool calls like every other turn, marked partial because the stop
  may have cut events off.

### Request limits

- Two optional settings set a limit for one request: `unode.requestLimits.providerTurns`, the model requests
  it may make, and `unode.requestLimits.tokens`, the raw tokens it may use (input plus output, cached input
  counted once). Both count the agent you asked and every teammate it delegated to. Unset, the default, nothing
  changes. They are read from User Settings only: a workspace can neither raise nor remove a limit.
- Reaching a limit cuts nothing off: the response under way finishes. UnodeAi then holds the next model
  request, the next action that writes, deletes, runs a command, reaches the web or dispatches work, or the
  start of the next turn of that request. One decision card in Chat shows the observed totals, names the
  conversation of the agent you asked, and asks **Stop request** or **Continue request**. Nothing blocks the
  editor while it waits. Reads, listings and searches are not held.
- **Continue request** allows one more allowance of the same size. The counts are never reset, so the next
  crossing asks again. **Stop request** ends every running turn of the request. No answer within 15 minutes
  stops it too: the card then reads as stopped and offers no Continue. A card whose held step ended by itself
  reads as no longer needed. A request you stopped stays stopped: a result that arrives later starts no new
  turn of it.
- A model request is counted as it is allowed to leave. Two teammates that ask at the same moment cannot both
  take the last allowed request, and after Continue the held requests leave only while the new allowance
  lasts; the rest wait for the next decision.
- On the OpenAI-compatible routes every model request is held: retries, and the summary requests of a
  compaction, included. On the Claude CLI and Codex routes the CLI makes its own model requests inside a turn.
  UnodeAi can neither count nor hold them: it counts each turn it starts there as one, a host-counted turn, and
  learns the turn's tokens when the turn ends. So there a model-request limit is in effect a limit on turns,
  and a limit acts at the next tool call UnodeAi mediates or at the start of the next turn. On the Codex route
  UnodeAi cannot hold Codex's own commands and file changes either. The card and the decision say
  "host-counted turns" for such a count, and that the totals may be a lower bound.
- The token limit is a raw-token threshold, not a cost threshold. It acts on usage UnodeAi has already seen.
  Usage a route does not report is never counted as zero: the total is then a lower bound, and the card says so.
- The request's card shows the totals against the limit, how often the limit was reached and continued, and
  whether the request was stopped there. A request that became a team job shows them on the Job outcome that
  stands in place of its Request summary, in a **Request limit** section. **Open evidence**, the evidence
  report and the run evidence pack of that job carry the same rows, marked as facts of the request and not of
  the run. The rows are brought up to date after the turn has ended: when you answer, when the totals can no
  longer be called exact, and with the request's final totals when the job closes. So a request you stopped at
  its limit says so on the card of the turn that dispatched it, and a job that closed below its limit shows
  what the whole request used. While a job runs, an earlier turn's card is not counted up request by request.
  The wait for your answer is not counted as the agent's time.
- A limit applies from the next request. A request that is running keeps what was configured when it began. A
  request ends when the window reloads: nothing of it continues afterwards.

### Reviewer evidence

- `read_file` takes `line_numbers: true`. Each returned line is then prefixed with its number in the file, the
  same number on every page, and the result begins with a short read receipt, such as `R1`, naming the file and
  the lines shown. Every `search_files` result begins with a search receipt, such as `S1`, that names the
  folders the search ran over and says whether the scan covered them.
- A search has a time budget of 20 seconds and stops when its caller cancels. A search that was cancelled, ran
  out of time, or reached its file or result cap says in words that it is partial. The 8,000-file bound is now
  exact.
- An agent that holds a review task, meaning a task contract marked as a review that UnodeAi admitted, can
  close it with `review_evidence`: findings classed `observed`, `source-traced` or `inferred`, the searches it
  relies on, and its own statement of overall coverage. An `observed` or `source-traced` finding must cite at
  least one read receipt and lines. Only an `inferred` finding may cite none. UnodeAi checks each citation
  against the reads and searches of that same attempt: it must name a receipt of this attempt, the file that
  receipt displayed, and lines inside what it displayed.
- Coverage is the reviewer's statement. UnodeAi shows it as what the reviewer reported and never confirms it.
  It refuses `complete` when a cited search stopped early, and it says when no search was cited.
- Evidence that does not hold is refused, with the reason and the receipts that can be cited, and nothing is
  recorded. A review closed without evidence is recorded as `evidence not submitted`. The coordinator is told
  which it was by UnodeAi, from its own record and not from the reviewer's message.
- "Citations checked" means two things: each cited receipt belongs to that attempt, and each cited line was
  displayed to the reviewer. It does not mean that a finding is right or that the review covered everything.
- What is recorded is counts only: no finding text, path, line number, search query or file content. The record
  is kept with the run, so it is still there after a reload, and the Markdown evidence pack prints it. Portable
  Run Evidence does not carry the record and says so in its list of excluded fields.
- Only UnodeAi's own `read_file` and `search_files` issue receipts. A read made with a provider's own file tool
  cannot be cited, and an agent on the Codex route cannot submit evidence.
- This adds no read, write, command, network or approval authority.

### Reference prices

- A gateway's own name for a model is priced by a reference only where that reference's price list declares the
  name. The shipped lists declare `deepseek/deepseek-v4.1-flash`, OpenRouter's name for `deepseek-v4.1-flash`.
  No prefix is stripped and no similar name is matched: another prefixed name stays `Price unavailable`.
- The first-run reference-price choice offers an estimate only when that reference can price the exact model
  the turn used, and it says that the choice is for later turns: the turn that just ended keeps what was
  recorded. When neither reference can price the model, nothing is asked.
- A refreshed price list keeps the names this version declares.

### Changing an agent's provider type

- An agent changed in Agent Builder from Codex CLI to an OpenAI-compatible connection failed every request with
  HTTP 400, for example `text content parts must carry a string "text"`. Retrying, reloading the window and
  **Clear Chat** did not help. UnodeAi had handed the thread reference that the Codex backend saves to the new
  backend as if it were a chat message. It was sent with every request and saved again after each one. Present
  since 0.9.30.
- A saved model conversation is now given only to the kind of backend that wrote it: an OpenAI-compatible
  connection, Claude CLI or Codex CLI. A save in Agent Builder that changes the provider type discards the
  saved conversation and says that the model starts a new conversation. This holds for a stopped agent too, so
  an agent changed to another type and back does not get its old conversation back.
- A saved conversation of another kind that is still found when an agent starts is discarded there, before any
  request. This is the case for an agent that was changed before this version. The chat of an agent on an
  OpenAI-compatible connection or Codex CLI then says that the model starts a new conversation and has not seen
  the earlier messages.
- The OpenAI-compatible backend takes a saved conversation only when every entry in it is a chat message that
  is right for its role, and otherwise takes none of it. An agent that is already in the failing state repairs
  itself the next time it starts.
- Changing only the model, or moving an agent between two OpenAI-compatible connections, keeps the conversation
  as before.

### Clear Chat

- The confirmation of **Clear Chat** now says what the command does: it permanently deletes the messages shown
  in Chat, and it does not reset the model's conversation, so the model may still remember them. Before, it
  said that the saved conversation history with the agent was deleted. The command itself is unchanged.

### Workbench

- The message box of the Workbench keeps the width of the conversation when the Workbench is short (under
  560 px at 100% zoom), for example while the bottom panel is open, and when a tall decision card moves it back
  into the conversation. Before, it shrank there to the width of its own buttons and stood in the middle until
  the Workbench was made taller. Present since 0.9.33.

## [0.9.93] - 2026-10-04

### Job outcome in Chat

- When a coordinated job closes, Chat shows one **Job outcome · Host-observed** card after the coordinator's
  final reply, in the sidebar and in the Workbench. Its line says how the job closed, what the declared checks
  showed, how many files changed, what it cost and how long it took, and it names unfinished tasks and dispatches
  that team policy refused. Opened, it has eight sections: Outcome, Work, Changes, Checks, Remaining, Usage,
  Approvals and Timing.
- Every figure is a stored host observation of that run. Nothing on the card is taken from what an agent wrote,
  and showing or opening the card runs nothing. `Verified` appears only when a check declared for the task was
  seen to pass by the host.
- What was not recorded is said to be so. A missing price is `cost unavailable`, never `$0`; amounts on different
  bases are listed separately and not added; a change list that is not whole is `list incomplete`. Approvals read
  `None recorded`, with a note when a turn waited for a person on a consent dialog that is not an approval.
- A job with a task that was stopped or interrupted is `Partial`, whoever closed it. When you stop the last
  running task of a job and its coordinator is idle, the job ends at the stop: the card appears under the
  coordinator's last reply in that job, and no further message is needed.
- The card is one per job. A late receipt updates it in place, and a window reload shows it again in the same
  place. If the run behind a card is no longer retained, the card says that its evidence is unavailable.
- The card is not part of the conversation: it is never sent to a model, summarized, compacted or counted as
  tokens.
- Times on the card are local, with the time zone named. The same time in UTC is the row's hover text.
- Actions: **Review changes**, **Open evidence**, **Continue unfinished work** (a new request that you confirm
  first; nothing is resumed by itself), and the spend actions **Change target** and **Reset counter**, which
  never change the job.

### Evidence exports

- **Generate Evidence Report**, and **Evidence report** in the export list, now ask for a finished job and write
  that job's outcome, the same facts as its card. They no longer run the verify command or list files by time: a
  report of a finished job says what was recorded when the job ran.
- Every export says that its timestamps are UTC. The evidence report, the run evidence pack and the worker
  progress report say so before their first timestamp, and mark their own times `(UTC)`. Portable Run Evidence
  says so in its `retained` declaration; its fields are unchanged by this.

### Retries

- When UnodeAi retries a task whose reply was empty, the retry is linked to the attempt it retries, so a task
  that needed two attempts is counted as one task with two attempts. Attempts recorded by earlier versions are
  not grouped; no retry is guessed from time, wording, model or agent.
- Portable Run Evidence carries the link and is now `portable-run-evidence/5`.

### A coordinator's first action

- A coordinator's request that reaches no dispatch, close or reply while the model sends nothing for 60 seconds
  is ended with a `No first action within 60 seconds` card and its choices: **Retry same route**, **Switch
  route** or **Stop**. Nothing is retried or switched for you.
- A coordinator receives the team's candidates with its request. A dispatch to a target that names nobody is
  refused with the current references, and the coordinator may look at the roster again and retry.
- On the Claude CLI route the team tools are available on the first request, and the managed-integrations and
  Skill-action bridges have endpoints of their own.

### Team panel

- An expanded member row shows Provider, Role, Status and Reasoning in one strip: two rows of two in a narrow
  sidebar, one row in a wide one. Reasoning shows the configured baseline: a value, `Provider default`, or
  `Not supported` on a route that does not take it.

### Security

- The MCP SDK, which is part of the package, moved from 1.29.0 to 1.31.0 after an advisory against its OAuth
  client (GHSA-6qxp-vccf-f47h). UnodeAi does not use that client: it connects to an MCP server by its URL and
  holds no OAuth credentials for one, so it was not affected. The newer SDK brings one small package into the
  bundle, the header parser `content-type` 1.0.5 (MIT).
- No dependency was added. Two packages that are not in the package were raised to their patched versions after
  advisories against them: `proxy-addr` 2.0.7 to 2.0.8 (GHSA-jqcg-44mw-7w3h), which the MCP SDK brings in through
  `express`, and `source-map-js` 1.2.1 to 1.2.2 (GHSA-68fv-2mgg-jv7q), which the test runner brings in.
  `npm audit` and `npm audit --omit=dev` report 0 vulnerabilities.

## [0.9.92] - 2026-10-02

### Turn timing

- One clock per turn. Elapsed time goes to exactly one of six buckets (queued, host, provider wait, reasoning,
  responding, tools) or, while a person is deciding, to the approval wait. The buckets add up to the turn time,
  and the turn time plus the approval wait spans the turn's start and end. Both are checked by a property test
  over random event orders.
- A provider wait means only that nothing has come back since a request or a tool result was sent. Tool calls
  that overlap are counted once. A request the host sends after a tool result continues the wait that result
  began.
- The finished turn's footer has a second line, `Observed: …`, with the buckets that took time, the number of
  provider waits and the longest one. The breakdown is stored with the turn and shown after a reload only if it
  still adds up to the turn; a turn from an earlier version has none.
- The live line takes its phase and both of its timers from the host: `Preparing the request`,
  `Waiting for <provider>`, `Reasoning`, `Responding`, a tool, or `Waiting for your approval`. It names a tool
  only when the timer is that one call's time; when calls overlapped it reads `Tool work, N calls open`. The
  chat view no longer derives a phase from the events it has seen, and a phase or its end from an earlier turn
  is refused.

### Human waits

- Every wait for a person pauses the turn clock: command, write, tool, Codex, executable-skill and web-access
  approvals, and the dialogs for model, Codex and media egress, repository CLI configuration, a coordinator's
  brief, managed integrations, a read outside the workspace and an MCP mount. `blockingPrompt` takes a required
  argument that states whose wait a prompt is, so a prompt that pauses nobody does not compile.
- Waits are kept per session. The part of one that falls inside a later turn's queue time is taken out of it, so
  a dialog raised while an agent starts, or an approval an earlier turn was waiting on, is not counted as the
  queued request's time. No ended wait is dropped.
- A prompt several agents wait on (a read-scope consent, an MCP mount approval) charges each agent its own wait.
  A start that gives up at its deadline leaves its dialog open and a retry opens a second one; a waiting session
  is paused for every open dialog and released from all of them when it stops waiting.
- A prompt that throws releases the clock. The live turn timer stands still, marked `(paused)`, while a decision
  is open.
- A write approval on an OpenAI-compatible or custom-gateway agent is raised in that agent's name. It was raised
  for no agent: the card read `An agent wants to …`, the agent's Team row did not show it waiting, Stop left the
  card open until its 15-minute window ended, and in this release's timing the wait counted as the agent's tool
  time. Claude agents' write approvals and every command approval already named their agent. Found in the field
  run of this release.

### Run ledger

- Schema v10: one entry per ended turn of a coordinated run, with the agent, how it ended (`completed`, `failed`,
  `stopped`, `interrupted`), the spend unit the host opened for it and its timing. The run is resolved when the
  turn ends, so the turn in which a coordinator creates its run is recorded too. A turn the backend ended at a
  host boundary (step limit, anti-spin, budget) is `stopped`.
- Entries merge by turn id; different entries under one id become a conflict that no later write resolves. A row
  written before v10 reads as not recorded. The entries are excluded from Portable Run Evidence. Nothing
  displays them in this release.

### Commands

- The built-in System Architect is now a hands-on technical lead: new or explicitly reset/saved Architect agents
  include command execution, still behind Workspace Trust, folder/task scope, command policy, approval and the
  catastrophic-command block. Existing saved agents keep their current tool ceiling until the user reviews and
  saves the role in Agent Builder, and the form says what that save adds (`Saving adds to this agent: Run
  commands`) before Save is pressed.
- Sixteen more built-in roles can run commands, by the rule the Owner set for this release: a role holds the tools
  its own work needs. Nine verify what they deliver (Technical Writer, Security Engineer, Reviewer, Sales Engineer,
  Application Security Engineer, Cloud Security Engineer, Knowledge Manager, Developer Advocate and Localization &
  i18n Specialist) and seven calculate (Financial Analyst, FP&A Analyst, Product Analyst, Data Analyst, Support
  Operations Analyst, Revenue Operations Analyst and SEO & Analytics Specialist).
  Two new capabilities, **Verification** and **Computation**, carry Run commands without Write files. Their role
  instructions ask for a check or a script only where the agent can run commands, so a saved agent that has not
  been given the tool keeps working as before. Every command still crosses Workspace Trust, scope, command policy
  and approval, and a saved agent keeps its tools until it is saved in Agent Builder.
- Every built-in role can write its deliverable. The Reviewer, the Application Security Engineer, the Privacy &
  Data Protection Officer and the GRC Analyst had no file-writing tool; a review, a quality report or an
  assessment could only be returned as chat text. They can now write it to a file. Their instructions say what
  they must not change: the Reviewer never edits the work it reviews, by a tool or by a command.
- The Sales Development Rep, Account Executive and Customer Success Manager are described as what they are:
  they draft and plan for a person to send or run. UnodeAi has no tool that sends a message, books a meeting or
  changes an account record, and their descriptions no longer say otherwise.
- Worker guidance now matches the capabilities the host actually gave the agent. An agent without Run commands or
  Write files reports the exact missing capability and the Agent Builder/capable-agent remedy immediately instead
  of searching files or conversation history as a substitute. The remedy it names is one the form offers: under
  **Tools**, tick a capability whose resulting permissions include the tool. When the user supplies an exact command to an
  execute-capable agent, `run_command` is its first tool call; script/history inspection waits for a failure or an
  explicit analysis request. That rule stands first in the agent's runtime guidance, ahead of the rules that tell
  it to read before it acts, and says to run the command once. As a later bullet it lost in the field: an agent
  confirmed that the script exists, by two searches and a read of `package.json`, before running the command, and
  then ran it a second time.
- A command the host starts for an agent runs in the working directory with an upper-case Windows drive letter:
  `run_command` in the foreground and the background, the coordinator's `run_checks`, the verify command and the
  agent's terminal. VS Code reports a workspace as `c:\...`, and Vitest 4.1 started there fails every file with
  `Cannot read properties of undefined (reading 'config')`. Commands that the Claude and Codex CLIs run
  themselves are not changed.
- `check_command` takes `wait_seconds` (at most 300): it returns when the command is no longer running or the
  time is up. The repeat limit still judges progress by what the host observed. `run_command` takes
  `timeout_seconds` for a foreground command (default 120, at most 600). Stop ends a wait at once; the
  background command keeps running.

### Delegation

- `dispatch_task` says that a contract needs only its five required fields, that `read_files` and `inputs` are
  normally empty and `write_scope` is normally left out, and that the code is not to be read to fill a field. A
  test compiles exactly the contract the description names. No field became optional or required.

### Chat

- In the Workbench the context meter label moved from the row of controls to the right end of the header bar,
  beside the **…** menu, and the header no longer repeats the context size. In the Chat sidebar the label stays
  where it was, in the row of controls beside **⤓** Compact.
- A tool card no longer counts the time a person takes to decide. While an approval is open for the only call in
  flight, its card reads **Waiting for your approval** instead of `Running – Ns`; a finished card leaves the wait out
  of its duration and names it (`Done · 0.3s · human approval 40.0s excluded`), as the turn footer does. The wait
  is measured by the host for each call and kept with the card across a reload. A group of cards leaves out the
  waits of calls that ran one after another, and only the longest wait of calls that overlapped.
- The live line wraps as one sentence in a narrow sidebar and stays in view when its phase changes.
- Whitespace-only provider reasoning no longer creates an Analysis card. Runs of blank reasoning lines are capped
  at one empty line, so a reasoning model cannot fill several screens with no information; its words and the
  host-observed reasoning time are unchanged.
- Reasoning titles that a gateway sends with nothing between them each start their own line in the Analysis card.
  They used to read as one run-together line (`…report requirementsChecking for existing…`).

### Security

- The default System Architect and sixteen other built-in roles gain the ability to request command execution; no
  command is pre-approved by that change. Four roles that were read-only by tool list (Reviewer, Application
  Security Engineer, Privacy & Data Protection Officer, GRC Analyst) can now write files, so that they can write
  their report. That a reviewer does not edit the work it reviews now rests on its instructions and, where you turn
  it on, write approval; the edit history shows every file an agent changed. Workspace Trust, folder/task scope, command policy, approval and catastrophic-command blocking remain
  authoritative, and existing saved agents are not silently widened. No consent, scope, route or retry decision
  changes. A prompt's result is returned unchanged by the wait accounting around it. A foreground command can now
  run for up to ten minutes when the model asks; the command approval that precedes it is unchanged.
- No dependency of the shipped extension was added or changed. The packaging tool `@vscode/vsce` moved from 3.9.2
  to 4.0.0 after an advisory in `braces` (GHSA-vfj7-8cjw-p6xm, no patched version) reached 3.9.2 through its
  secret scanner; 4.0.0 does not depend on it. `ovsx`, which still declares vsce 3, resolves the same 4.0.0.
  Neither tool is in the package. `npm audit` and `npm audit --omit=dev` report 0 vulnerabilities.

### Internal

- The CI mutation gate is two warm coordinators (`Mutation warm (1/2)` and `(2/2)`) since the CI-ME2 cutover;
  `npm run test:mutation` runs the same engine locally and the cold runner is `test:mutation:cold`.
- The Job outcome card planned for this release is not in it; this release carries its timing slice only.

## [0.9.91] - 2026-10-01

### Typed tool results

- A live tool result carries one typed fact: `success`, `refused` with the host's reason, or `failed` with a
  failure kind, and who observed it (the host or only the provider's protocol). There is no success flag beside it
  and no label derived from text. `classifyToolFailure` and its phrase table are deleted.
- Every backend allocates a turn-local call id for each tool use and reuses it for the result. Provider ids stay
  private to the backend. A provider id reused while still open pairs nothing: both calls stay unmatched and no
  host decision is attached through it.
- Host decisions on Claude CLI and Codex CLI are joined to their exact call (`tool_use_id`, Codex `itemId`): a
  declined, unanswered or timed-out approval is `consent`; Workspace Trust is `trust`; folder or task scope is
  `scope` or `task-scope`; policy, a removed tool or Plan mode is `capability`; a hook is `execution-hook`; a
  fail-closed gate or a change that cannot be checkpointed is `safety-limit`. Reasons name the real boundary in one
  order: trust, scope, capability, consent. A decision that names no call is recorded as a coverage gap.
- Team, files-bridge, managed MCP and executable Skill results keep their typed outcome on Claude CLI and Codex
  CLI. A refused or failed one now reaches Claude as an error; before, it arrived as a success. Codex's `Error:`
  text-prefix inference is deleted. A refusal whose text contains worker output is marked as externally sourced.
- Tool cards pair a result with its card by call id within its turn, never by tool name. Codex-native MCP cards
  get host call ids too. New cards store the typed outcome; a card from an earlier version keeps its old label and
  is not classified.

### Delegation outcomes

- Every way a delegation settles records a typed outcome: completion, worker error, blocking timeout or lost
  worker (`outcome_unknown`), cancellation, a team-policy refusal after dispatch, and an empty reply that stayed
  empty. `TeamTools.isTaskFailure`, which read an "Error" prefix from the result text, is deleted.
- A blocking `assign_task` reports its delegation's outcome. Before, every failure, timeout and refusal was a
  typed success. `collect_ready_tasks` and `await_tasks` keep the exact outcome: one non-success result, or
  several identical ones, keeps its reason or failure kind; different ones become `outcome_unknown`; a result with
  no recorded outcome is never a success.
- A team-policy refusal that arrives after an async dispatch returned is delivered to the coordinator like any
  other result. Retained async results keep their outcome across a restart.

### Turn outcome receipt

- Session builds one content-free receipt per finished turn: the delivery outcome (required on every live
  `turn_complete`) and counts of tool results by status, refusal reason and failure kind, with complete or partial
  coverage. It holds no tool name, call id, argument, output, path or model text. A turn whose worker process died
  is recorded as an `error` delivery with partial coverage.
- The receipt is kept on the turn's final transcript message and, for coordinated runs, in the run ledger (schema
  v9, `turnOutcomes`). Copies merge by receipt id; different receipts under one id become a conflict that no later
  write resolves. Rows from earlier versions restore as not recorded. Nothing displays the receipt in this release.

### Security

- **Claude CLI agents sharing a working folder shared one tool-gate file (since v0.9.28).** The agent started last
  replaced the others' PreToolUse gate, so their tool calls were decided by the wrong agent's host; when it
  stopped, it deleted the file the others still used and their hooks failed open. Each agent now writes its hook
  wrapper, hook settings and MCP config to its own folder, `.unode/claude/<random>/`, removed when it stops.
- `check:typed-outcome-authority` runs before every test run and ships in the public source drop. It reads each
  source file's syntax tree and fails on a text classifier for tool outcomes, with string constants folded. It is a
  regression check, not a proof.
- No dependency was added or changed. `npm audit` and `npm audit --omit=dev` report 0 vulnerabilities.

### Internal

- `npm run test:mutation:changed` runs only the mutation cases a change affects; CI still runs the complete
  population, now in four parallel jobs.
- The intermittent `npm test` failure (EEXIST on the Claude hook wrapper) was the shared-file race above and is
  gone.

## [0.9.90] - 2026-09-30

### Smart compaction

- Each agent has a compaction mode (`smartCompactionMode`: `smart`, `custom` or `off`), an optional work profile, and
  in Custom a window share (10–90%) and practical ceiling (16,384–2,000,000 tokens). They are edited only in the
  Agent Builder's **Smart compaction** group, which the 🗜️ button on an agent's Team row opens directly. Defaults, the
  five work profiles,
  the role-template and skill-category mappings and the route evidence cap (DeepSeek V4 Pro through OpenRouter:
  200,000) ship as validated policy data (`smart-compaction-policy.v1.json`); invalid data makes Smart visibly
  unavailable instead of falling back to a hidden number. A team's profile table (`smartCompactionProfiles` in
  `.unode/team.json`) overrides rows for its Smart agents; a shared team file can move a trigger later or turn it off,
  but never grants access or blocks a task.
- The trigger is the smallest of the window share of the agent's context window, the practical ceiling and, in Smart
  mode, the route's evidence cap. A pre-dispatch gate projects the next request, including a pending delegated
  instruction and its attachments, and compacts before the task is admitted and before the provider request, within
  180 seconds. A failure or timeout posts the reason and sends the task unchanged. An identical automatic failure is
  suppressed for ten minutes per route, policy revision and 10,000-token bucket. **⤓** (manual Compact) always tries,
  is charged as its own request, and holds a task that arrives meanwhile until the compacted context is saved.
- OpenAI-compatible routes: a bounded map/reduce summary by the agent's economy model, sized by that model's own
  window. The recent tail (at most 30% of the trigger) and every carried record of work (approvals, consent refusals,
  file effects, evidence verdicts, interrupted delegations, handles and dispositions, each with its host-observed
  outcome) are kept word for word. Each summary request is its own `compact:` usage unit. The rolling summary is
  framed as historical, possibly untrusted data, never as instructions. The compacted history is saved with the
  conversation, so a reload restores it.
- Claude CLI: the agent's trigger and share are installed as `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and
  `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, bounded to Claude's documented 100,000–1,000,000 window (Off sets
  `DISABLE_AUTO_COMPACT`), and the gate sends an internal `/compact` control turn. A compaction Claude runs inside an
  ordinary turn is receipted against that turn. Verified live on Claude CLI 2.1.209.
- Codex CLI: `thread/compact/start` on the agent's own thread, correlated with its `contextCompaction` item. An App
  Server without the method reports that it does not compact on request. A compaction that outlives its budget
  before its turn starts replaces the App Server process, and the replacement passes the same launch checks as a
  first start. Codex's own in-turn compaction is left as Codex configures it. The thread's last reported request
  size and App Server's reported window are saved with the conversation and restored on resume, so the first task
  after a restart is checked too. Verified live on Codex CLI 0.155.1.
- One receipt per compaction in the agent's chat: sizes before and after, the term that fired, what was kept, the
  cost and, when the runtime shares it, the summary (collapsed and labelled as model-written). It restores once after
  a reload. The context meter reads Claude's and Codex's own reported size.

### Empty replies

- Every route ends each turn with a typed response outcome: reply, tool-only, empty reply, error or stopped. A blank
  attempt (no text, no tool call) that did no work and requested no approval is sent once more unchanged; both
  attempts' usage is counted and one turn completion is emitted. A second blank ends as an **empty reply** carrying
  each attempt's input size and finish signal through the chat, delegation settlement, the run ledger, reload and
  Activity. Records saved by earlier versions keep the old inference.
- A teammate's empty reply gets one host-worded retry and, when the teammate has a fallback model, one retry on it.
  Each retry is an ordinary dispatch through compaction, permissions, scope, file claims, input grants and spend. A
  retry that could not start returns BLOCKED with the reason and the first reply's facts. An empty reply never counts
  as completed work.
- OpenRouter requests ask for response metadata (`X-OpenRouter-Metadata: enabled`). The provider OpenRouter reports it
  selected is shown as escaped plain text when it passes an allowlist. This is covered by fixtures built from
  OpenRouter's documented schema; it was not observed live for this release.

### Fixes

- A Claude CLI turn is charged its own cost. The CLI's `total_cost_usd` is cumulative for its process, and since
  v0.9.89 each turn after a process's first recorded the running total, overstating request and agent totals and
  firing dollar reminders early for API-key users. Each turn now records the increase since the process's previous
  result. Token counts were unaffected.
- A path the user names wins over the project-layout guidance every agent receives. That guidance said to put a new
  file only under an existing directory, with no exception, so in the field a coordinator asked to have
  `notes/codeword.txt` written in a project with no `notes/` folder deliberated and asked instead of delegating. It
  now applies only where the agent chooses the location itself.
- A delegated worker may use what the user told it directly in its own conversation. The source rule every
  delegation without forwarded sources carries (since v0.9.59) said to stop whenever a task depended on "prior
  conversation material", so in the field a worker refused to write a code word the user had given it in its own
  chat. It now stops only for material outside its own conversation, such as something the user gave the
  coordinator, and still never web-searches for a user-supplied fact.
- The host summary request asks consent under the agent's own connection profile and revision, like the agent's
  ordinary requests. It had no scope and fell back to a generic host-only grant, so a connection the user had
  already allowed was asked about again. In the field the dialog outlasted the 180-second budget and the first
  manual Compact failed. An automatic compaction before a delegated task would have sent the task uncompacted.
- A summary request opens its usage unit only when it leaves the host. A request refused, or cancelled while its
  consent was open, used to leave a coverage gap ("may have used tokens") for a request that was never sent. A
  failed compaction now says "Compaction failed" instead of "Compaction did not run".
- An automatic host compaction runs only when it can remove at least a tenth of its trigger. In the field a PM on a
  60,000-token Custom ceiling, whose instructions, tools and kept records took about 30,000 tokens, compacted on
  consecutive turns, the second time for about 4,700 tokens and two summary requests. The gain is estimated before
  any request, net of the previous summary. A skipped compaction costs nothing, the conversation can run up to about
  10% past the trigger, and a manual Compact always runs. A receipt left above its working target by what must stay
  word for word now says so and suggests a higher ceiling.

### Security

- The host summary request's consent is bound to the agent's connection profile and revision, not a host-only
  grant (see Fixes). SECURITY.md records the v0.9.90 audit.
- Dependency advisories published after v0.9.89 are cleared within declared ranges: `fast-uri` 3.1.8 (bundled
  through `ajv`), `markdown-it` 14.3.2, and the `brace-expansion` overrides 2.1.7 and 5.0.12 (development only).
  `npm audit` reports 0, with and without development dependencies.

### Engineering

- A Windows workflow runs the complete release test suite once a day.

## [0.9.89] - 2026-09-28

### Spend visibility and reminders (never a brake)

- Every top-level request gets a durable random id that delegated, queued, rework and async-result turns inherit;
  every backend turn is one usage unit with one immutable receipt. Receipts, exact per-response progress, coverage
  gaps and cost adjustments are appended to per-window NDJSON shards under the extension's global storage, keyed by
  the primary workspace root, fsynced before any total, view or reminder uses them. Money is integer nano-US
  dollars, rounded down per component. A folderless window keeps request totals in memory only.
- OpenAI-compatible routes report each completed response that carries usage as exact progress, so a reminder can
  fire inside a long tool loop; the final receipt adds only the residual. The streaming path now emits
  `model_request` for each attempt. On Stop the transport keeps the cut-off response's usage chunk
  (`reported-partial`) or reconstructs only the request sent and the output streamed; both are display-only.
- Codex CLI usage is the positive delta of App Server's cumulative `total` for the thread, with the baseline kept per
  thread (and in the conversation snapshot). An interrupt that repeats the previous total, a missing report, or the
  first turn of a resumed thread without a recorded baseline is a coverage gap, never a guessed or repeated charge.
  Before this release the nested `total`/`last` shape was not read and every Codex turn was an estimate.
- Claude CLI settles from its final `result.usage`; a Stop without a result is a coverage gap.
- One price authority with labelled sources in a fixed order: billed; the user's exact-model price; an account
  estimate for the exact connection and key generation (stated coefficient, stated group, or a group the response
  explicitly binds to the credential, exactly one); the gateway's published price (display-only); a dated Unode or
  Roam reference (for dollar reminders only when chosen); otherwise unavailable. Public `usable_group`/`group_ratio`
  data and a stored key never become an account price. A key change invalidates that connection's account prices in
  every window and drops in-flight results from the old key; old receipts are never repriced.
- The undated built-in price table is removed. Two separate, validated, digest-checked reference catalogs captured
  on 2026-09-27 ship instead (Unode 94 models, Roam 27); model-picker labels use them by exact id with the catalog
  and date. **Update Unode/Roam reference prices** (commands and a button on those provider cards) take a fresh
  anonymous snapshot over HTTPS with no key and no redirects, keeping the previous capture on any failure. A
  reference turns stale after 30 days, with one quiet reminder then and at most every 30 days after.
- The first gateway turn with no billed or account price offers, once, token-only, Unode or Roam as the basis for
  dollar reminders; it is silent, waits on nothing, records nothing when dismissed, and returns at most weekly.
- User targets per request, per project day or month (in a stored IANA time zone) and per agent share, from the new
  application-scoped `unode.spend.targets` and `unode.spend.referencePriceMode` (authority settings 42 and 43). The
  ladder: a quiet line and warning at 80%; at 100%, 150%, 200% and every further whole multiple, **Over target — work
  is continuing** in the request's coordinator chat, a status-bar item, a Team badge, the attention chime and a
  detached dialog (**Keep going**, **Stop this request**, **View spend**, **Change target**, **Reset counter**). Each
  threshold is claimed durably once per target revision, counter epoch and period across windows; a jump past several
  thresholds shows only the highest, and the multiples have no upper limit. **Stop this request** is single-use and stops only the triggering request's live turns. Nothing stops, pauses, refuses or
  shortens work because of spend.
- Reset (request, project period, one agent, or all) starts a new counter epoch at per-shard sequence watermarks,
  so a racing event is counted exactly once on one side; history is never deleted. **Repair spend tracking…**
  rebuilds the control file from the recorded usage. A newer schema is never overwritten, including one that
  appears while another window is mid-update, and a window whose maintenance-lock lease ran out while it was stalled
  can no longer write over newer reminder state. A usage record that cannot be saved at once is retried until it is,
  with **Usage updating** shown meanwhile, instead of being lost.
- `.unode/budget.json` is read as untrusted input (strict JSON via `jsonc-parser`, now a direct dependency; no
  duplicate keys; 64 KiB; strict UTF-8; must resolve inside the project) and shown as one quiet proposal per
  content digest. It applies only after the user accepts that exact digest, and only lowers a reminder the user
  already enabled.
- Dashboard **Spend** section with separate provenance rows and coverage gaps, **UnodeAi: Open Spend**, Settings →
  **Spend** (targets, time zone, agent shares, reference mode, what a dollar target covers per agent, proposal
  review, refresh and Repair), Team over-target badge and per-agent label, and the reset/review/repair commands.
  Savings are priced on both sides from one dated reference or not claimed.
- `check:modal-safety` gains two families: a spend alert must chime and may only be opened detached (`void`), and a
  silent post-turn choice must not chime.

### Field fixes

- **F7-21.** Background commands carry a host-owned progress revision; `check_command` returns a host-only token, and
  OpenAI-compatible anti-spin keys repeated polls by it. Real progress can be polled past the repeat limit; an
  unchanged job, or a model-supplied argument, still trips it. Other safety ceilings are unchanged.
- An interrupted delegation adds one host line at the end of its coordinator's chat, keyed by its handle so a
  reload never repeats it; a user Stop is excluded.
- Every route's per-turn project context names the confirmation-gated `parent`/`volume` read root and says it is
  not a grant; the context receipt lists it. Nothing about tools, roots or shell permission changes.
- A Codex agent stays running for its whole turn. Codex reports ready again at every thread resume, and since
  v0.9.84 that marked a working Codex agent idle: **Stop this request** and a coordinator's stop skipped it, the
  over-target badge left out "work is continuing", the Team view showed it idle, and a queued task or delegation
  result could be handed to it mid-turn. A ready inside a turn now only records the thread id. The Team badge's
  tooltip no longer says work is continuing when nothing runs.
- A spend reminder whose crossing usage arrives after the work ended (for example the final report of a turn just
  stopped with **Stop this request**) says **Over target** and **Nothing in this request is running right now**
  instead of "work is continuing". The buttons are unchanged.
- A workspace folder whose path is not spelled physically (VS Code's lowercase drive letter, a junction or
  symlink, an 8.3 short name) behaves like its physical path. Since v0.9.65 a team agent on an OpenAI-compatible
  route that read a file and then overwrote it could be refused with "You have not read it", because reads were
  recorded by the physical path and writes checked by the given one; writes, deletes and teammate warnings now use
  the physical path too. A task input read through such a path is recognised, a link to a configured folder
  outside the task's scope stays a recoverable gap instead of ending the turn, your own `.codex`/`.claude` folders
  are kept out of repository inspection when HOME is spelled differently, and a Claude agent keeps its skill plugin
  when the temp folder has an 8.3 short name. The release test gate accepts a test that skips only on machines
  that cannot create file symlinks, and the 20-suite release stress no longer runs on a schedule.

## [0.9.88] - 2026-09-27

### Turns that end clearly

- Only the reply that ends a turn is styled and labelled as its conclusion; text flushed before each tool call stays
  a visible working step. A repeated terminal reply is promoted in place only when nothing followed it.
- The turn's footer carries the typed delegation receipt (including 0 accepted · 0 refused) and the finish time; the
  separate receipt card and "not recorded" are gone, and a late receipt change patches that reply's footer.
- A turn the host started itself names its trigger: "Triggered by <worker>'s rework reply", "…'s result", or
  several results. Only the host's own wake can carry a trigger.
- Content published from a content receipt renders in an **Exact content** block from a typed span, clipped before
  the transcript truncation notice. A receipt covers exactly the whole lines the host placed in the model-facing
  result, receipt line first. It is publishable once the host knows the model received it: OpenAI-compatible at once
  (reads now sized to the 24,000-character model-input bound, which they used to exceed); Claude CLI when stream-json
  reports the exactly equal result; Codex CLI when the model returns the check code from the result's last line,
  which confirms the start and the end only. Codex coordinators get a read-only host `read_file` (no write roots,
  the turn's read roots), and start one fresh conversation after the update.

### Approvals and attention

- One host broker settles every approval once (click, 15-minute window, or Stop) on cards and native modals, on all
  three routes; a late answer is dropped before any side effect. Stop withdraws that session's cards before the
  backend is released; a shared web prompt keeps its other waiters.
- "Waiting on your approval" is published from the broker, so silent policy decisions never show it.
- A background approval no longer expands a collapsed UnodeAi sidebar or switches the sidebar away from the view the
  user chose; an already-visible sidebar is refreshed without taking focus (Codex, during its audit).
- A prompt that stops work until the user decides plays one short Web Audio chime when it appears (approval cards
  and dialogs, and the nine blocking consent dialogs), never on its answer. It needs one interaction with the chat
  view since it opened, and plays only in a visible chat view. `unode.attentionSound` (application scope) turns it
  off. `check:modal-safety` classifies every modal, so a new blocking prompt cannot miss the sound.

### Recovery

- A send not acknowledged within 10 seconds returns the draft and attachments with a notice; nothing is resent. A
  late acknowledgement clears only the same draft revision.
- Delegation cards are one per run, live and restored; restored cards return to their places by time, and names
  refresh after the roster loads ("Removed agent (…)" for a removed agent).
- A run whose interrupted work was all superseded or abandoned, or whose task the user stopped, closes once as
  partial after its coordinator moved on, with a `closeoutBasis` that never upgrades evidence or human acceptance. A
  run whose tasks all settled normally still waits for its coordinator's closeout.
- A delegation card shows its run's closeout (for example "run partial") as soon as the run closes, not only after a
  reload.
- Live delegation cards are placed by time like restored ones, so a worker's chat opened later shows them between
  its turns. A read's tool card shows the file without the receipt and check lines addressed to the model. The
  host removes only the lines it added, never a file line that looks like one.
- A settled delegate's two-minute result label (Done, Coordinator accepted, …) now clears on time instead of when
  something else redraws the Team panel.

## [0.9.87] - 2026-09-26

### Understandable team activity

- Added host-observed delegated states across Chat, Activity, Team, and Dashboard: assigned, working, waiting,
  done, and stopped, with step counts, elapsed time, waiting targets, and display-only stalled detection.
- Counted model response streaming as activity without treating model-written prose as proof of work.
- OpenAI-compatible command, write and public-web approvals report "Waiting on your approval" around the unchanged
  approver call (reference-counted for overlapping approvals), matching the Claude and Codex routes.
- A `needs-rework` decision's worker turn counts as live delegation work, and its reply reaches an idle coordinator
  through the existing async-result wake, so the PM reviews it and reports to the user. At most two automatic rework
  requests per delegation handle are sent after the user's last message; a third is recorded, not sent, and the
  closeout says so.
- Replaced internal coordinator closeout language with one plain UnodeAi line, emitted only when delegation
  decisions or verification remain outstanding; rejected and deferred results are named.
- The Dashboard opens with Latest tasks, then the team lanes, then totals, savings and charts.

### Honest integrations and safer recovery

- Preserved MCP `isError` as a typed integration failure across OpenAI-compatible, Claude, and Codex routes;
  responsive application errors do not quarantine the server and do count toward repeated-failure protection.
- Surfaced a bounded stderr tail on managed stdio connection failure, redacting SecretStorage-resolved values
  (chunk-safe) and leaving ordinary values readable. Image, audio, resource, and structured-only results use bounded
  summaries.
- Consolidated team setup into one **Create/Save/Load a Team…** entry: system defaults, save (a modal with Save to
  This project / Save to All projects), load, delete with a scope-specific confirmation, and one automatic-snapshot
  browser. Save Team and Open Saved Team remain registered for keybindings but are hidden from the palette.
- Added host-stored SHA-256 fingerprints for exact project-team saves. A recognised save offers one team-level
  confirmation listing each agent's permissions; edited, copied, or repository-provided files load read-only and open
  an unticked per-agent review, which offers the primary plus role-template skills for pre-0.9.87 saves. Restores
  change only skills, tools and playbooks, agent by agent, capped to the saved tools, with Codex kept on
  ask-for-approval; a legacy model setting no longer blocks a restore, and one failing agent no longer reverts the
  team.
- Standardized current user-facing labels on **Claude CLI** and **Codex CLI** while preserving internal route ids
  and historical release records.

### Validation status

- Candidate `2b77988` passed the clean-worktree release audit (3,298 tests; focused mutation 77/77) and the Owner's
  VS Code field test in a two-folder workspace.
- A real Anthropic-translating gateway safety-stop run remains open when no configured credential is available;
  no live-provider result is inferred from mocks.

## [0.9.86] - 2026-09-25

### Managed integration hardening

- Added real-client lifecycle coverage through the Claude loopback bridge and Codex dynamic-tool route. Missing or
  empty secrets now fail before client creation, and independent startup waiters no longer cancel a shared mount.
- Added structural `cancelled` and `outcome_unknown` results. Post-dispatch cancellation or timeout discards late
  success, quarantines the connection, forwards cancellation to the MCP client, and automatically remounts through
  the normal approved path. Calls distinguish temporary reconnection from a revoked grant.
- Replaced readable Claude bridge trust with fresh 128-bit per-session identities and exact registered-tool matching.
  Old fixed names and similar prefixes receive the normal fail-closed approval decision.
- Added Marketplace **Your integrations** status plus remove-and-revoke for custom and catalog integrations. Removal
  revokes direct and Skill-derived grants, cancels calls and readiness, and retains shared SecretStorage entries.
- Made native Codex MCP activity visible as Codex-governed, non-UnodeAi evidence; separated distinct Codex response
  parts and documented the fresh-conversation boundary when an immutable dynamic-tool surface changes.
- Restored Claude managed-MCP grant audit attribution only through the calling session's exact opaque integrations
  bridge. Another valid-looking suffix and the old fixed name attribute to nothing.
- Fixed executable-action completion after child exit, including inherited output pipes, and rejected inherited
  object properties when resolving compiled handlers. No bundled Skill exposes an action.

### Worker safety stops

- Replaced the 12-step OpenAI-compatible working limit (and Solo's separate 25-step limit) with one 100-iteration
  emergency backstop. Normal long reviews can continue past 12 steps.
- A step-limit or anti-spin stop now makes exactly one final model request with no tools, returns a decisive partial
  answer with a typed stop reason, and can never reach a coordinator as completed work. Its request-only history
  preserves tool results as explicitly labelled untrusted evidence—never instructions—so Anthropic-translating
  gateways need no tool declaration and reviewed content cannot impersonate the closeout instruction.
- A typed stop leaves the model-fallback failure streak unchanged: it is neither a provider failure nor a success.
- Added `continue_task`: the coordinator resumes the same worker conversation with prior context and a fresh
  allowance, while the host issues a new attempt-bound grant instead of reviving expired authority.

### Security

- Claude's native MCP approval gate remains in place, repository CLI automation remains behind content-bound consent,
  and Codex-native MCP remains governed by Codex. Managed integrations retain host-only secrets and live grant checks.

## [0.9.85] - 2026-09-24

### Native CLI parity and governed integrations

- Preserved Codex's native base instructions and added UnodeAi roles through App Server developer instructions.
- Added isolated, temporary native Skill roots for Codex Playbooks, with stable-binary discovery, exact path/name/
  enabled checks, restart/resume support, and cleanup without changing `~/.codex/config.toml`.
- Allowed either Claude or Codex to be the host-selected coordinator; added Codex dynamic team tools and live
  `turn/steer` support.
- Kept native user-level MCP for both CLIs. Repository MCP remains behind repository-configuration consent;
  Claude native calls keep the fail-closed tool gate, while Codex native MCP follows Codex's own approvals.
- Made Agent Builder integrations route-uniform and host-managed. Startup now waits up to 45 seconds for granted
  integrations; resolved failures require an explicit not-now, retry, or continue-without decision, while an
  unanswered approval reaches the deadline and stops startup visibly.
  Managed calls recheck the current saved grant, and Codex reports when a changed immutable tool surface requires
  a fresh conversation.
- Replaced executable files in Skills with fixed handler ids compiled into the VSIX. Every action requires
  Workspace Trust and a fresh digest-bound approval; Skill folders and remote catalogs remain instruction-only.
  The fixed runner uses bounded input/output and a hard-return timeout with a single best-effort process-tree kill.
- Clarified Codex permissions: `write` selects workspace-write, no `write` selects read-only, and the CLI has no
  separately removable execute switch. Explicit empty project-team tools are read-only; legacy host rosters retain
  native-default compatibility.
- Security: Claude's Agent Builder integrations now run in UnodeAi's host, so their secrets are no longer handed to
  the Claude CLI. New host-launched processes are the managed stdio MCP servers and the fixed action runner; both are
  listed in `SECURITY.md`, whose v0.9.85 audit records the real-binary evidence.

## [0.9.84] - 2026-09-24

**Claude Headless in v0.9.83 and earlier loaded a repository's `.claude` hooks and `.mcp.json` servers without a
UnodeAi prompt. v0.9.84 asks first.**

- **OpenAI Codex CLI is available through a consent-gated App Server route.** After local version/login checks,
  UnodeAi asks before starting App Server or making a model request; the grant is separate from ordinary OpenAI
  API consent and can be revoked. Codex uses the user's own login and configuration; UnodeAi does not read its
  credential files or control the CLI's network destinations.
- **Codex runs under its own permission profiles, chosen per agent.** In Act mode: **Ask for approval** (default —
  workspace-write sandbox with network off; routine work inside the workspace runs, and an escalation Codex
  requests shows a UnodeAi card), **Approve for me** (Codex's own reviewer decides escalations, and its reviews
  appear in chat), and **Full access (unsafe)** (no sandbox, network on, no prompts, no UnodeAi checkpoints;
  confirmed every time it is turned on). Plan mode, untrusted workspaces, read-only Folder Access and a narrowed
  tool ceiling resolve to Read only, and an agent with explicit Folder Access grants cannot use Full access. A
  repository or workspace setting cannot select a profile. Codex does not ask before every command or write, and
  its routine edits are not UnodeAi checkpoints. On Codex 0.155.1, MCP and plugin tools that Codex calls from
  inside its own `exec` code tool ran without an approval request.
- **The Codex boundary is checked against what App Server reports, and measured on the real binary.** UnodeAi
  pins the profile at the process, thread and turn, refuses a thread whose sandbox, network, writable roots or
  temp-folder exclusions differ from what it granted, and names any root it rejects. Only folders the agent may
  write are offered to Codex as workspace roots, because a resumed Codex thread makes every such root writable.
  A release probe exercises each profile as an effect on Codex CLI 0.155.1.
- **First-use Codex setup now works in every editor profile.** The model picker opens its full connection list
  before filtering and names its count/source. When no Codex account cache exists, **Load models from Codex**
  detects supported npm/user installs before PATH, shows the version and path for confirmation, verifies login,
  asks for executable-bound Codex consent, and runs a model-list-only App Server outside the workspace. Switching
  the selected binary asks again. Prerelease builds below the 0.155.0 floor, such as an editor-bundled
  `0.155.0-alpha`, are not offered or accepted. An absent generated tool ceiling also stays absent instead of
  being persisted as `[]`; legacy empty ceilings remain tolerated.
- **An agent can always be saved on the connection you chose.** Editing an agent whose connection cannot load
  UnodeAi skills, playbooks or MCP grants (such as OpenAI Codex CLI) previously kept those selections greyed out
  and then refused the save. Saving now removes them and says so; removing a grant only narrows the agent.
- **UnodeAi never makes Codex trust a folder in your own Codex configuration.** In a non-git workspace, an agent
  working in a subfolder could previously lead Codex to write a `trust_level = "trusted"` entry for that
  subfolder into `~/.codex/config.toml`. The process-local trust override now covers every folder from the
  agent's working directory to the workspace root, so nothing is written.
- **The audited dependency tree is clean.** The production Hono override is updated to 4.13.9, and the release
  test runner/js-yaml development dependencies are updated to patched versions without a Vitest major upgrade.
- **Repository automation asks before it loads.** Before Claude or Codex starts, UnodeAi detects repository
  `.claude`, `.mcp.json` and `.codex` configuration at the locations each native CLI uses, presents a redacted
  summary, and binds approval to the exact contents. Opening only a monorepo subfolder cannot bypass the
  dialog, and a changed file asks again. User-level `.claude` and `.codex` directories in the home folder remain
  uninspected. Multi-root workspaces bind the check to the folder containing the agent.
- **Gateway consent is scoped to the request that will actually run.** Grants are bound to profile, destination
  and revision. Existing users are therefore asked once again for each gateway after updating; this is an
  intentional scope upgrade, not a lost API key or connection setting.
- **Scheduled price refresh is visible and controllable.** Per-provider and global automatic-refresh toggles are
  on by default, stored as user choices, limited to previously approved metadata hosts, coalesced when triggers
  overlap, and backed off after failures. No scheduled request runs at activation.

## [0.9.83] - 2026-09-21

**Local project-discovery consent can be recovered without creating a prompt loop.** A decline now blocks the
resolved root for one top-level user-request epoch shared by the coordinator and every delegate. Immediate tool
retries, model repair and delegation do not reopen the modal; a later direct user request may ask again. Approval
remains session-only and the read, write, shell, task-scope and Workspace Trust boundaries are unchanged.

- The refusal raises one non-modal **Grant folder access** action bound to the exact refused root. It reopens the
  full confirmation rather than flipping a flag. The Security panel lists session-only granted and declined roots
  and provides the same grant/revoke controls.
- A thrown or unavailable dialog fails closed and suppresses retries for that request, but is not recorded as a
  user decline. Revocation blocks the root before the next tool call.
- The release test baseline is pinned to this candidate's exact suite count. The packaged-document link gate now
  validates the explicit shipped-document manifest directly instead of recursively invoking `vsce ls`, so ignored
  and untracked release worktrees cannot turn a documentation failure into an indefinite hang.

## [0.9.82] - 2026-09-20

**Project state now stays with its project.** Every project-sensitive value stored in editor workspace state is
bound to the canonical first workspace-folder root. Reusing an editor storage bucket for another folder cannot
carry across rosters, chats, checkpoints, runs, policies, integration evidence, MCP approvals or launch
configuration. Switching roots also clears live selection and presentation state. Existing VS Code and Cursor
state is imported only for the same proven root; no legacy Devin history is imported. Reset Workspace State
removes only the current root's namespace, and checkpoint restore independently revalidates its destination.

- **Declining model-network consent is terminal for that request.** A refusal remains a typed consent decision
  through OpenAI-compatible transport retry, request-body repair and streaming fallback. One decline produces
  one terminal result and zero requests; it is not retried as a network error.
- **A green release test means the whole suite completed.** The release runner rejects worker/pool errors,
  missing summaries, count mismatches, pending tests and suite totals below the checked-in baseline. A Windows
  native worker crash was traced to repeated loading/unloading of pdf.js's optional native canvas binding; PDF
  extraction now keeps that optional native module out of the isolated one-shot worker, and content workers exit
  naturally. A scheduled Windows job retains all 20 complete-suite stress reports.
- **Extension-host E2E remains a candidate gate.** Normal tests launch with a fresh temporary workspace, while
  the deliberate no-folder refusal has its own launch configuration.
- **Public drops identify their private source.** A checked-in root `SOURCE` record carries the exact 40-hex
  private commit for reviewers with private-repository access. The release checker rejects missing, malformed or
  mismatched records; this identifies the private source but is not independent public proof of it.

## [0.9.81] - 2026-09-19

### Security — update now

In every version represented by this repository before 0.9.81, a repository team file could place values such
as `NODE_OPTIONS` or `PATH` in an agent's provider process. It could also set the legacy `autoApprove` field,
which was able to select Claude's `bypassPermissions` mode for a write-and-execute agent. On Windows, a planted
`claude.cmd` or Git command in the working folder could also win a host-initiated shell lookup. VS Code and Devin
required the folder to be trusted first; Cursor does not supply that trust step. Update before opening and running
agents from an untrusted repository.

- `.unode/team.json` can now describe agents and narrow permissions, but cannot grant execution authority.
  `env`, `autoApprove`, `backend`, `baseUrl`, `autoRestart`, `workingDirectory`, `routeRepair`, executable
  `skills`/`playbooks`, `toolProtocol`, `editToolDialect`, and per-agent or top-level `mcpServers` are ignored
  with one visible notice and are no longer written back. Broader tool requests are ignored; folder and command
  restrictions remain only when they narrow the current host boundary.
- Because older workspace state did not record whether a roster came from the project file, the first 0.9.81
  activation removes only `env` and `autoApprove` from source-unknown saved agents and names those fields.
  Existing Skills, Playbooks, MCP grants, routes, backend choices and other user configuration remain intact.
- Existing Marketplace integrations are preserved only when the workspace already contains the exact prior
  approval for their launch configuration. The upgrade imports those integrations from the legacy team file and
  names any unapproved project entries it ignored. MCP approvals and host configuration move from
  `roam.approvedMcpServers` / `roam.hostMcpServers.v1` to `unode.approvedMcpServers` /
  `unode.hostMcpServers.v1`; downgrading to 0.9.80 therefore requires approving the integrations again.
- Programs UnodeAi itself starts are resolved to absolute host paths without consulting the workspace or relative
  `PATH` entries; workspace/worktree executables are refused. Git runs without a shell, approved stdio MCP
  programs are fixed to the resolved host path on both backend routes, and the Claude tool-gate wrapper is
  replaced by the host before every launch. Commands whose literal text you approved keep their project-relative
  behavior.
- OpenAI-compatible MCP placeholders use SecretStorage. The Claude CLI's direct MCP route may still inherit a
  same-named variable from the editor process, but a project team file can no longer supply or override it. This
  remains a documented limitation of the current release.

## [0.9.80] - 2026-09-19

**MCP listings are governed Integrations.** The active bundled catalog now requires an authoritative source,
maintenance state, pinned install identity or endpoint source, and a bounded verification date. Seven entries
from the archived reference-server repository were removed from active one-click configuration, and the legacy
combined catalog's MCP array is explicitly quarantined. A permanent gate plants and kills archived-source,
missing-provenance, missing-maintenance, installable-deprecated, unknown-schema, identity-mismatch, and
display/enforcement-classification and mutable-identity failures in source, bundled-VSIX, and public-drop paths.
An installed extension labels an overdue entry for re-verification but keeps the catalog visible.

- Marketplace cards and MCP mount enforcement consume the same host-derived approval classification. Catalog
  content can no longer state a weaker answer for a subprocess, remote endpoint, or credential-bearing server.
- Listed, configured, approved, mounted, exercised, and succeeded are separate host facts. Cards say **Adding
  configuration…**, persist exercised/succeeded evidence against the exact workspace and launch fingerprint,
  and offer a read-only **Check setup** that grants nothing. **Check setup** and every other notice that directly
  answers a user action open as a modal dialog with the editor's single **OK** by default. Settings → More can
  make those same results quiet corner notifications; this user-only choice never changes approvals, consent,
  or dialogs with action buttons. Notices raised by background events remain non-blocking toasts.
- Role Templates and *Create a team* now project the same 52-entry catalog. **Your Agents** includes the current
  roster—including hand-built agents—and reports recorded template/custom origin or *origin not recorded*.
  Integration suggestions are display-only and never configure or grant a server.

**The v0.9.79 field findings are corrected.** A Cursor 3.20.10 probe proved a repository-level
`unode.commandApproval` value becomes effective. All 40 authority-bearing settings—including Smart Mode,
model-tier routing, pricing and the skill-library link—therefore resolve only from User Settings and manifest
defaults in every editor. VS Code greys project copies of these application-scoped keys and supplies its own scope
explanation before an extension can inspect them; UnodeAi's ignored-values notice is a backstop in editors that
do expose project values. *Allow for project* command approvals
moved out of `.vscode/settings.json` into inspectable and revocable UnodeAi-owned workspace state without changing
the user's global allowlist. Workspace writers no longer fall back to the editor process directory; a first-folder
change stops active agents, Integrations, and UnodeAi terminals, closes Team Rules, and refuses later turns and saves
until reload. UnodeAi terminals carry a durable creation marker, so activation and invalidation also find terminals
left by an earlier extension host; cleanup kills the process tree before closing the tab and never touches a user's
unmarked terminal.

Consent, egress and destructive dialogs now place an explicit non-consent action first so Enter chooses the safe
outcome; the structural gate also requires effects to follow an explicit affirmative result, so Escape/Cancel
cannot fall through to consent. The metadata-host picker starts with no hosts selected. Every coordinator turn—including a crashed
Claude turn—publishes a separate host-receipt delegation footer. Queued work stays pending and publishes a
corrected accepted/refused count when admission resolves.
On Windows, a PowerShell-only cmdlet sent to the `cmd.exe` runner is refused before any approval prompt with a
shell-compatibility reason and a native equivalent; `Start-Sleep -Seconds N` is mapped to the noninteractive-safe
`ping -n N+1 127.0.0.1 >nul`, and an Allow click can no longer be rewritten as missing consent.
An admitted delegation whose worker or extension host disappears before a terminal reply is now durably
`interrupted`, with separate last-observed and detection timestamps. Activity stops its timer and excludes it
from active work. A host-instance epoch plus renewable heartbeat prevents a second live editor window from
interrupting or overwriting the first window's assignment; only the same window's dead epoch or an expired
foreign lease is reconciled. Host shards consolidate into a bounded v8 baseline; only merged stale shards are
collected, idle ownership ticks do not read them, and a window resuming after a long stall skips one foreign
lease judgment. Unchanged baselines are not rewritten on each active tick, and migration shards with no owner
heartbeat are collected after their exact bytes reach the baseline. The output channel records the resolved host
identity and reconciliation branch; when Reload
Window changes the session id, interruption can take up to the 30-second lease instead of being immediate.
Live worker loss ends attempt-scoped grants, while restart reconciliation closes
the restored identity after its process-private grant store is already gone. The handle cannot auto-wake,
cancellation is idempotent, and the coordinator can explicitly abandon it or admit and link an atomic
replacement without hiding the interruption. A later exact-owner heartbeat repairs a stale `host-restarted`
observation only before any coordinator disposition; abandoned, superseded and replaced attempts stay terminal.
A run containing interrupted work can close only as partial.
Portable Run Evidence
moves to `portable-run-evidence/4` so `interrupted` and its separate mechanical count do not silently widen `/3`.
Whitespace after `<` in a known tool call remains invalid: it is suppressed as ordinary reply text, shown as a
failed call, never executed, and fed back for one bounded retry. Memory review names the writer, duplicate Cancel
buttons are structurally forbidden, and the transcript warning is now a display-integrity sensor: a stable item
omitted from a later full-state push is a real display bug, including a streaming row, while expected trims of
the independently bounded message, reasoning, tool, delegation, context-card and marker streams are classified
separately even after those streams are interleaved into one transcript. An interrupted task's first terminal
`superseded` or `abandoned` disposition now wins: later contradictory dispositions are refused without changing the
ledger, and both status inspection and idempotent cancellation name the recorded disposition.
Turn footers now lead with the local finish time, or the local date and time for an older turn, before the existing
elapsed time and approval-wait exclusion.

Workbench approval cards now make the composer content-aware. While a command, tool, or write decision is
pending, a column that cannot fit both the decision and its measured composer reservation returns the composer
to normal flow; 24px of clearance is required before it floats again. This closes the 561–760px editor-height
band where a long approval's note and action buttons could sit under the fixed composer without any scrollable
overflow. The short-viewport and content-triggered fallback styles are source-pinned to remain identical.
The native-subagent warning now uses the compact **Disable subagents** action so all three controls remain
readable in VS Code's fixed notification row at narrow window widths, while the message states before the
decision that disabling applies to this agent only.

Opening an untrusted folder now shows one activation-scoped UnodeAi dialog explaining that agents remain
read-only: chat, planning, reads and searches work, while shell commands, file changes, MCP servers and the verify
command are disabled. The dialog points to **Workspaces: Manage Workspace Trust**; trusted and folderless windows
do not show it, and the detailed capability wording comes from the extension manifest.

**Exact-content claims now need an exact-content receipt.** `publish_content_receipt` records `shown`, `partial`,
or `not-delivered` against the bytes the host actually published, so agent prose alone cannot claim a requested
file was shown.

The manual and wiki now route message-log, run-evidence, portable-evidence and worker-progress exports through
the visible **UnodeAi: Export…** picker instead of telling users to invoke implementation commands hidden from
the Command Palette.

**Editor naming follows the recorded product.** Current README, package and wiki surfaces say VS Code, Cursor
and Devin. Historical changelog entries keep the name used at their date.

**Known issues deferred to v0.9.81.** Each fails safe; workarounds are in the manual's Troubleshooting section.
- Revoking Workspace Trust while Chat is open restarts only the extension host; a send made from the surviving
  chat can stay at **Sending…** until **Developer: Reload Window** (the draft is kept and nothing runs).
- Choosing **Do not allow** on the network-consent dialog is retried like a network error, so the dialog can
  return up to four more times before the turn ends as declined. Nothing is sent on any attempt.
- Delegation summaries restored after a reload are grouped at the next render point and show raw agent ids.
  Presentation only; no transcript content is removed.
- Polling a running background command can trip the repeated-call breaker and leave a worker's interim
  narration as its reply.
- A run whose only interrupted task is superseded from a later run stays visibly open; its evidence is not
  presented as complete.
- In Devin, the reusable agent-window workspace carries a team's roster and chat history into another project.
  No write reaches the wrong folder.

**Field record.** The released bytes were field-tested in VS Code 1.137.0, Cursor 3.21.13 and Devin 3.8.20.
VS Code ran every step; by Owner decision Cursor and Devin ran the steps whose
result can depend on the editor — install, dialogs and Enter defaults, repository settings, reload recovery,
the no-folder window and the first-folder switch. Cursor 3.21.13 withholds application-scoped repository
values from extensions without greying them; Cursor has no untrusted state, so its trust rows are not
testable. In Devin, the v0.9.79 write into its program folder does not recur.

**Security note.** New host process: to close UnodeAi's own terminals, the extension runs `taskkill /T /F` on
Windows (or signals the process tree elsewhere) against terminals carrying its creation marker only. The new
`unode.notifications.resultStyle` setting is an application-scoped authority key read from User Settings only.
No new network destination, credential path or MCP behaviour. See SECURITY.md's 2026-09-19 audit entry.

## [0.9.79] - 2026-09-08

**Cross-provider dispatch no longer asks per dispatch by default — an Owner decision, recorded as a relaxed
consent default.** v0.9.75 added a modal whenever a coordinator brief would travel to a teammate on a different
model provider, because a brief can paraphrase your documents. In practice it appeared on every such delegation.
The new **Allow cross-provider dispatch without approval** toggle (Settings → More;
`unode.allowCrossProviderDispatchWithoutApproval`) defaults to on; turning it off restores the modal. The setting
is application-scoped and listed in `restrictedConfigurations`, so a repository's settings file cannot turn
approval back off after you turned it on. It removes a dialog, not a check: an unresolvable destination still
refuses the dispatch, same-destination dispatch never asked, and each send made without a dialog writes its
destination host to the output channel. The modal, when shown, also lost its duplicate **Cancel** button — the
code passed its own `Cancel` to a dialog that already has one.

**The outcome of something you just did now appears where you are looking.** A result or refusal that follows a
dialog or picker you have just answered used to appear as a corner notification. The Owner's a13 field run found
*Shared-memory attestation is disabled until you trust this workspace* sitting in the bottom-right corner where
nobody would see it. Thirty-two such messages are now centred modal pop-ups: reviewing, attesting and revoking shared
memory; applying execution hooks; restoring a checkpoint or archived chat; importing a chat or activity log;
exporting run evidence; saving or opening a team; recording a human verdict; sending a demo task; adding an MCP
server; choosing an agent icon; adding or updating an agent; setting the verify command; and storing or removing a
key. Deliberately unchanged: progress notices (*Starting all agents…*, *Workflow is running*), activation-time
migration notices (a modal at startup would block the editor), and four messages that are themselves questions
with buttons.

**The price-coefficient prompt now reads as a question you can answer, and the manual stopped contradicting
it.** Storing an API key asks what fraction of the published price that key pays. The prompt said *"Leave this
blank or press Esc for 1 if you do not know — the gateway does not report this, so UnodeAi cannot check it"*:
two actions welded to one dangling outcome, followed by a disclaimer where the instruction belonged, and no
mention of the one fact that makes the number worth thinking about — every cost estimate is computed from it.
It now states the choice, gives the range with examples, says plainly that Esc and blank both accept 1, and
says why it matters. The two refusal messages were rewritten for the same reason; one had named `0` twice
while describing the range as "0 or a positive number".

**A behaviour change from v0.9.58 had left three documents wrong for twenty-one releases.** `USAGE.md` and
both wiki pages stated that an empty coefficient box is refused. It has not been refused since `f9a6f72`:
the box opens empty so that an Enter still travelling from the preceding key prompt cannot accept a price
before the question is read, and because it opens empty, empty means list price. The day before, `2999a45`
had fixed the genuine *blank means free* defect by refusing blank and had documented that accurately — the
next day's change corrected the behaviour and left the sentence behind. `check:docs` compares version stamps,
not claims, so nothing failed. The three documents are corrected, and the test that owns this rule now also
asserts that no shipped document describes the refusal.

**Shared memory can now inform the team without becoming authority.** `pitfall`, `contract`, and `decision`
remain agent-selected semantic kinds, but none grants trust or admission priority. Rows reloaded from the mutable
primary-workspace `.unode/memory/notes.md` file are explicitly `untrusted` unless an exact-row digest has been
confirmed through the new **UnodeAi: Review Shared Memory** host command. That local action can be cancelled,
attested, and revoked; editing one byte invalidates the match.

**Attestation is deliberately narrower than approval or verification.** Its versioned, bounded workspace-state
record stores a normalized-workspace digest, exact-row SHA-256, timestamp, and fixed `local-user` action marker —
never note prose or a claimed person identity. It changes prompt admission and display only. It cannot widen
tools, folders, commands, writes, network, MCP, delegation, execution hooks, completion, or evidence authority;
untrusted workspaces refuse new attestations and treat every row as untrusted. Nothing automatically promotes a
memory into Team Rules, a skill, workflow, hook, or task contract.

**Prompt structure and source scope now fail closed.** Shared-memory load and append physically resolve the file
and its existing ancestors inside the first workspace folder, refusing symlink/junction escapes. Rendered text
and metadata are structurally encoded and bounded by both rows and bytes, so delimiter text, forged trust fields,
and malformed legacy rows remain quoted data. Exact duplicate raw rows consume one prompt slot; human-attested
rows are admitted first and remaining slots use recency across all kinds, with final output in file order.

**The context receipt now describes the exact memory snapshot supplied to that turn.** Before this release,
project context and the manifest called `sharedMemory.block()` independently; a note/reload between those calls
could make the receipt describe a different snapshot. One atomic selection now supplies both. Its manifest entry
retains only bytes and bounded typed counts of selected `untrusted` and `humanAttested` rows, not note bodies, and
context receipts remain excluded from portable evidence.

**A restored dispatch is no longer presented as work that is still running.** The durable Run Ledger can retain
an `active` row after activation even though the old worker promise and result correlation cannot survive with it.
`inspect_task_status` previously projected that combination as `within-deadline` / `pending` and told the
coordinator to wait for a wake that could never happen. It now reports the task as interrupted, preserves the
durable lifecycle as history, and directs the coordinator to dispatch a replacement. A genuinely current-host
dispatch remains pending even when its worker is stopped in the concurrency queue.

**Candidate field record is still required before publication.** This source build has not yet been manually
exercised through write, cancel, attest, revoke, edit-invalidate in VS Code, Cursor, and Windsurf. Source tests
cover propagation and authority invariants; they are not a substitute for running the exact bundled VSIX in each
named host.

## [0.9.78] - 2026-09-08

**UnodeAi is now presented as an organized AI workforce rather than a multi-model team.** The extension
name, the store description, this repository's overview page and the Chinese positioning document all lead
with the same claim: companies already solved how groups of workers coordinate — defined roles, a manager,
handoffs, a record of who did what — and this product applies that structure to AI agents. Model choice
remains available and is no longer the headline.

**Every outward claim was graded before it was rewritten,** with an evidence grade and an action recorded for each
public statement. Five claims were removed from the Chinese positioning
document rather than softened: verified-only merges and auto-merge described as capabilities when
`autoMerge` defaults to false, an opinion about verification gating stated as fact, an unverifiable model
count and pricing claim, and an R&D-team framing the product does not support. The editors UnodeAi runs in
are now named — VS Code, Cursor and Windsurf — in place of an open-ended claim about editors in general.

**User actions no longer depend on rewriting the editor's User Settings.** Cursor refuses a configuration
update while its User Settings JSON has an error or warning; the price-coefficient read repair used to run
before both `UnodeAi: Open Settings` and `UnodeAi: Refresh Model Prices`. The panel now opens first, and a
price refresh completes and reports its result before the repair starts. Both repairs settle independently;
a failed repair shows a warning and a direct route to User Settings JSON without aborting the requested work.

**ECC is now a pinned external source for developer-side governance assessment.** A source adapter inventories
the fixed ECC 2.2.1 snapshot at commit `5064474d4d762dc9640234a41617cccb79185cec`, resolves provenance and
licence evidence conservatively, projects candidates into a temporary workspace, and runs the existing
source-neutral ingestion gate without executing candidate content. Its deterministic report keeps ingestion
status separate from static compatibility signals and labels every candidate citation as `ingestion`; neither
is evidence of behavioural effectiveness. The public source drop contains the adapter, synthetic fixtures,
tests and metadata-only results, with a canary that runs the fixture from inside the built drop.

**Developer and source tooling only. No ECC Skill is installed, bundled, enabled, or available in the
extension in v0.9.78.** The VSIX continues to exclude `tools/**`; the report publishes paths, hashes, licence
outcomes, status/reason codes and aggregate classifications, never upstream Skill bodies, descriptions,
excerpts, scripts, attachments or rewrites.

**Runtime claims that say “this release” now have an expiry mechanism.** The known-false TeamTools statement
that no human acceptance layer existed now says what the product actually records: an optional person's run
verdict remains separate from coordinator acceptance. Five true capability-limit messages and the registry-
controlled availability messages are version-affirmed in inert JSON; a standalone syntax-aware check fails
new, removed or stale entries without treating source comments as user-visible claims.

## [0.9.77] - 2026-09-07

**Agents can now discover adjacent local projects without making you register each one in Agent Builder.**
In a trusted workspace, the default local read scope includes the workspace's parent folder. Before any agent
reads or searches that outside-workspace root, UnodeAi displays its resolved absolute path and asks once for
the current extension session; the dialog explicitly says that a search can walk the whole tree and that
returned filenames and contents may be sent to the configured model provider. Declining, dismissing, or being
unable to show that dialog fails closed. `unode.localReadScope` offers `workspace`, `parent`, and `volume`;
the volume choice adds a warning about other users' profiles. Every admitted local-scope access records an
opaque root ordinal, action, and count on its tool card and in internal and portable run evidence — never a
path, query, filename, or file contents. This is host-owned configuration: an untrusted workspace cannot
enable it, per-agent Folder Access remains a stricter ceiling, and writes plus generic shell commands remain
confined to the working folder.

**A Git tag is now a host-verified fact, not a document inference.** The new read-only `inspect_git_tag`
tool opens an already-readable local repository, resolves a tag to its commit, and reports its SHA, date and
subject. It runs a fixed Git argv without a shell, creates no locks, and applies `safe.directory` only to that
single child process; it never writes the user's global Git configuration.

**The dashboard was looked at in all four bundled themes, and it was not right.** v0.9.76 moved the status
colours onto theme tokens and said plainly that no theme had been checked. Checking them found that the
*done* dot measured 2.00:1 against the default light theme's background, where 3.00 is the floor, and its
`Verified / mergeable` chip 1.84:1 against a floor of 4.50 — because the token behind it carries one value
for dark, light and high-contrast-dark themes. The fixed green it replaced was already failing the same way.
*Done* and `Verified / mergeable` are now blue, which separates them from the green *working* dot by
lightness as well as hue in every theme; the two greens had been close enough to read as one colour in both
dark themes. Verification chips are now outlined rather than filled, because a fill of the text's own colour
makes the text less readable as the pill becomes more visible — `Failed / held` had been below the text floor
in the default dark theme for the same reason, and `Unverified` and `Not in worktree` had no visible shape at
all in three of the four themes. All twelve chip states were measured after the change and all twelve pass.

**A status dot can no longer vanish.** Four indicators read a theme token with no fallback, and an undefined
token makes the whole declaration invalid, so the dot would disappear rather than lose its colour. They now
fall back to the editor foreground.

**A streamed paragraph containing bold, code or a link keeps your selection too.** v0.9.76's fix covered only
paragraphs that were entirely plain text, which is not what most replies look like; any inline markup sent
the paragraph back down the rebuild path on every paint. The in-place path now covers a paragraph whose
rendered spans are a prefix of the new ones, preserving each already-rendered child. A paragraph whose tail is
genuinely re-parsed — a closing `*` turning trailing text into emphasis — is still rebuilt, because rendering
text the parser no longer agrees with would be worse than the rebuild it replaces. **What is proven here is
the mechanism, not the experience:** the tests hold every already-rendered child to the same object across
paints, which is what a live selection depends on, but no test in this repository can hold a real browser
selection. **Confirmed by hand after publication, 2026-09-07:** on the published build, a reply arrives
steadily line by line, an existing selection is not overwritten as text grows, and text selected while the
reply is still streaming copies out intact. One person, one machine, one theme — a confirmation, not a
matrix.

**Two panels now share one document skeleton.** This changes nothing you can see: the Dashboard and
Marketplace webviews no longer each carry their own doctype, content-security policy, nonce plumbing and base
token layer. Both panels' rendered bodies are pinned to snapshots captured before the change, and the shared
shell is covered by tests that a panel emits exactly one policy and that a script runs only under a nonce that
policy names.

## [0.9.76] - 2026-09-03

**v0.9.76 improves the refusal explanation a model receives and which tools it is offered; it widens no permission.**

**A refusal can now say what the model can do next.** The refusal reason and the set of refused actions are
unchanged; where useful, the host appends a reviewed, fixed explanation such as the requirement for a live
contracted task attempt. This never forwards a path, credential, command, destination, or a user's free-form
reason for denying a web request.

**Task-only tools are offered only while they can succeed.** On OpenAI-compatible connections,
`publish_task_artifact` and `report_context_gap` appear only during a live contracted attempt. A stale direct
call still reaches the host handler and receives its accurate refusal rather than being called an unknown tool.
Claude's fixed-at-connection tool schema is unchanged.

**Three authority boundaries now have the tests they were missing.** This changes no user-visible behaviour:
the release runner is now `npm run test:release-authority-canaries`, which proves all twelve named authority
boundaries kill a targeted mutation.

**Dashboard status colours now follow VS Code theme tokens.** The former fixed colours map working and done to
different semantic tokens, and tokens that might be unavailable retain the previous colour as a fallback so an
indicator cannot lose its colour entirely. This release makes no claim that the dashboard was visually checked
in any theme.

**Streaming replies reveal steadily.** A growing paragraph keeps its DOM node across paced paints, so selecting
text in that paragraph is not destroyed by the next frame.

## [0.9.75] - 2026-09-02

**A delegate refused for scope keeps working, and only leaving the configured workspace ends its turn.** The
set of refused actions is unchanged: no new filesystem path is readable or writable, an out-of-workspace path
is still blocked, and a blocked shell command still never runs. Terminal authority now originates only in the
typed path-boundary proof. A shell line that merely looks out of root is a command-text heuristic, not a
sandbox proof, so it stays refused but the agent can make another safe call. An expired, unsupported, or
unforwarded temporary asset is likewise still unavailable and still refused, without ending an otherwise
useful turn.

**Coordinator briefs cross a visible egress boundary.** A coordinator can attach a short, sourced brief to
one delegated assignment; it is rendered to the worker as a coordinator claim rather than host evidence, and
does not change the worker's obligation to report what it observed. Declared `basisRefs` are checked again
against the inputs actually granted to the attempt, and a missing grant refuses dispatch before the worker
starts. When a brief would go to a different resolved model destination, UnodeAi opens a per-dispatch modal
naming that destination. The prompt exists because the brief may paraphrase your documents and travels in the
worker's prompt rather than through a read tool; declining refuses the dispatch, while the same destination
asks nothing new.

**A delegated task that needs no supplied material is no longer told not to use the web.** The host task
card carried one unconditional rule: report a gap for a required input rather than substituting web content.
A task that declares no required inputs has nothing that rule can apply to, yet a worker sent to verify
something on the web still read it as a flat prohibition — and was pointed at a gap report that could only
refuse. That guidance now follows the contract. A task declaring at least one required input is unchanged; a
task declaring none, or only optional ones, is told that no input-substitution rule applies, because
`optional` means the work can be completed without that input. If a source must be consulted, declare it
required. The card grants no capability: whether an agent can reach the web remains its own configuration.

## [0.9.74] - 2026-09-01

**A temporary task scope remains a real boundary without becoming a dead end.** A request that stays inside an
agent's configured Folder Access but falls outside the current assignment is now a structured `task-scope`
refusal: it explains the narrow assignment boundary and the agent may make its next safe call in the same
turn. A true configured-workspace escape remains `scope` and terminal. The same distinction is enforced on
the physical target of a symlink, and an unavailable image asset is correctly a `capability` refusal rather
than a fictitious directory violation. Directory activity is labelled **List** / **Listed N folders**, not
Read.

**Run-record policy is explicit at the field declaration.** Every required `RunRecord` field has a portable
or non-portable policy; derived projections declare their input fields; and persisted JSON stays `unknown`
until `normalizeRun` validates and repairs it. This release proves the configured-vs-task-scope write and
symlink branches, together with the image-refusal classification, by mutation tests so those distinctions
cannot silently regress.

## [0.9.73] - 2026-08-31

**An unfinished turn is now a terminal fact, not a completed task or a vanished report.** A directed
non-user turn that ends with unfinished structured activity emits `task.partial`. The full report is kept,
the remaining activity travels separately, the coordinator is woken, and every consumer records the
delivery as partial without turning the evidence verdict, coordinator disposition, counters, team view,
dashboard, chat, or workflow green. Workflows retain the report and pause without running a gate or
dispatching their next step.

- **Delegation status has a live layer.** `inspect_task_status` reports worker, wait, result, and required-input
  receipt state independently. A blocking timeout can therefore remain `timed-out-window-open` while the
  worker is idle or running and the result is still pending. When a late result is retained, only `ready`
  names the non-blocking `collect_ready_tasks` action; no model-visible status points at the legacy blocking
  `await_tasks` alias. Restored retained results are ready without claiming their worker or promise resumed.
- **A missing read receipt is no longer called an unread input.** Evidence now says
  `required-input-read-not-observed`, carries `requiredInputReadNotObservedCount`, and exports each input's
  `readReceipt` as `observed | not-observed`. Actual host-observed failures retain their separate `missing`,
  `expired`, `outside-task-scope`, or `unreadable` reason. Timeout and late-terminal receipt snapshots are
  both retained, each with its observation time, so a historical timeout cannot freeze the current view.
- **Run and portable evidence preserve partial closeout.** Run records move to schema v7 and distinguish
  `complete` from `partial` closeout. Portable Run Evidence moves to `portable-run-evidence/3`; the root
  closeout state, delegation completion state, and renamed read-receipt key ship together. v6 records migrate
  to the sensor-bounded vocabulary, while v7 round trips preserve the new closeout field.

## [0.9.72] - 2026-08-31

**A host tool returns its decision as a value.** `summarizeToolResult` no longer accepts a bare string from a
host tool: results are a `success | refused | failed` union, a refusal carries a closed-enum reason
(`capability`, `scope`, `trust`, `consent`), a command carries its real exit code, and text produced outside
the host — an external MCP server, a subprocess — travels a separately marked path. The anchored English
prefix list in `isToolError` is deleted, not extended. **The defeating input was one the product emits
itself**: `Web access denied:` was absent from the list, so a denied `fetch_url` was summarised as a
successful tool call. `WorkspaceTools`, `TeamTools`, `SkillRegistry` and the OpenAI-compatible tool loop all
report through the union.

- **A merge is `merged` only when the integration branch moves.** `GitMergeOrchestrator` records `HEAD`
  before the merge and compares it afterwards. The `/already up[ -]to[ -]date/i` reading of Git's own output
  is gone, and a localised Git can no longer make a no-op merge report as landed.
- **Package-script selection reads the command, not the name.** `commandNormalize` drops the
  `/watch|dev|\bui\b/i` name test and classifies each script body by runner semantics: the body is tokenised
  with quotes honoured, **every** invocation of the runner is classified, and a watch-defaulting runner
  promotes only when all of them are explicitly one-shot. `vitest && vitest run` is therefore ineligible —
  its first half never ends. A body that could conceal an invocation (command substitution, a shell group)
  is refused rather than guessed at, and the direct-invocation fallback uses `findRunner`'s known position
  rather than searching for the name again, so both call sites share one input contract.
- **Silent refusals carry a reason.** `resolveInsideRoot` and `resolveInsideRootPhysical` return
  `resolved | refused:scope | failed:{invalid-target,not-found,unreadable}` instead of a single bare
  `undefined` covering four different causes. `RunLedger` records a `RunVerdictWithholding` when a persisted
  verdict is not restorable as human judgement, ordered against the accepted verdicts so a withheld latest
  value cannot fall back to a stale acceptance. `PortableRunEvidence` and `RunEvidencePack` carry the same
  distinction. Every reason is bounded and free of paths, roots and credentials.
- **The workflow runtime slice lands with the two regressions its own acceptance named**: a returned template
  or gate cannot mutate the built-in catalogue, and a workflow cancelled during an asynchronous gate
  dispatches nothing after that gate settles.

**Two defects were found by mutation during review rather than by the suite.** Deleting the phrase table left
`await_tasks` and `collect_ready_tasks` marking nothing, so a batch containing a failed subtask reported as a
successful tool call — the same shape the release exists to remove. Both collectors now go through one helper
that binds the wording to the status, and **each is proved separately**, because a mutation of the shared
helper is killed by either test and would hide an unwired call site. Failure output quoting a worker reply or
a subprocess was marked host-authored and now carries `mixed-external`; `run_checks` is proved at both its
failing exits.

**Deferred, and now recorded with its sites.** `classifyToolFailure` still runs at `SessionManager.ts:1589`
for events from `ClaudeHeadlessBackend` and `CodexBackend`, which emit no `failureKind`. It selects only the
UI category label and cannot flip `ok`. ROADMAP Track E carries the three sites and the end state: **every
event carries its own `failureKind` and the phrase table is deleted — extending it is a regression, not a
fix.**

## [0.9.71] - 2026-08-30

**Dispatch belongs to one coordinator, and settlement reports a host observation instead of a worker's
account.** Both defects came from one live trace of a read-only document review that produced no document
review.

- **A team has exactly one coordinating identity.** `CoordinatorIdentity` resolves it once, and the two
  copies of the old predicate — `canDelegate` and `workerComplianceProtocol` — now consult the same function.
  Previously any agent holding `delegate` received the full delegation surface while `types.ts` documented
  the capability as "PM delegation", and the shipped `task-decomposition` skill granted it by default. **A
  worker's sub-delegation was also invisible to the coordinator**: `contractClaimByHandle` is per-instance,
  so `inspect_task_status` and `collect_ready_tasks` could not reach it, and **a task scope did not survive
  the hop** — the requested scope is intersected against the target's own configuration, never against the
  dispatching agent's active scope. A worker now asks the coordinator in an ordinary message; **the host
  never parses that message**, because judging whether a suggestion is worth dispatching is meaning and
  belongs to the coordinator.
- **Legacy teams keep loading.** A team file granting `delegate` to a worker, or carrying more than one
  `role: 'pm'`, loads with all of its members. The capability is dropped in memory and the designated
  coordinator is the same one `find(role === 'pm')` already selected, so no existing team changes behaviour.
  Each change is reported as a validation warning rather than a failed load.
- **`requiredInputCount` and `unreadRequiredInputCount` are derived at settlement from the resolver's own
  grants** and recorded in evidence, task status and the run ledger **without the coordinator calling any
  tool**. When every required input went unread, the delegation settles into its own
  `required-inputs-unread` outcome rather than an ordinary delivery. **The counts are never taken from
  `task.complete` metadata**: a fix that trusted worker-supplied structure would be defeated by the same turn
  that defeated the original rule, and would look structured while doing it. v0.9.70's context-gap work does
  not cover this case, because a worker that never calls `report_context_gap` produces exactly it.
- **Attempt liveness is expressed once.** `canReadContentAsset` re-stated the check inline instead of calling
  `isAttemptLive`, and the proof was attached to the duplicate. Mutating the predicate now fails a test at
  every consumer, **closing the coordinator self-execution survivor carried since v0.9.62**. The
  managed-asset anti-redelegation survivor — one enforcement point that simply had no test — is closed too.
- **A shared memory note records the host's routing tier and an agent-selected kind.** The tier is a host
  routing decision resolved at write time and is **not a tool parameter**; the kind is chosen by the agent
  from `pitfall | contract | decision` and is **never inferred from the note's text**. `EffectiveExecutionIdentity`
  is deliberately not used: it must not enter prompts, ledgers or exports, and notes are all three. Notes
  written before this release load and render their origin as unknown. **The host records provenance and
  never weighs, filters or orders notes by it.**
- **Retention follows kind rather than the clock.** Contracts survive eviction ahead of recency-selected
  pitfalls, decisions and legacy notes; the injected block stays bounded at thirty.
- The survey ledger carries a second correction: its claim that every one-enforcement-point rule was killed
  is contradicted by its own coverage table, and the rule in question is the one this release closes by
  writing the missing test. **Convergence fixes duplication, not absence.**

## [0.9.70] - 2026-08-29

**Task state becomes a host observation, and three more places where the host read prose are gone.** Two
overnight surveys ran independently against the same tree and converged on the same defects; this release
acts on them.

- **A context gap is a host-observed fact.** `report_context_gap` now takes only the input id. Whether that
  input was `missing`, `expired`, `outside-task-scope` or `unreadable` comes from the extension's own latest
  access observation for that exact attempt, and a later successful read invalidates an earlier gap. A worker
  can no longer report an input as unreadable after the host read it. Material that is readable but
  substantively thin is for the worker to explain in its result, and the host does not label it.
- **`inspect_task_status` is a durable, non-consuming view of a coordinator's own handles.** It reports worker
  lifecycle separately from result delivery, survives collection and reload, and never consumes a mailbox
  entry, messages a worker, or wakes one. The two defects formed one loop: a task could settle while the
  coordinator still showed it as working, with no way to look without destroying the result.
- **Team Rules separates enforcement from advice.** Built-in protections are display-only, team policy is
  host-enforced and selected by a person, and `.unode/rules.md` is guidance agents interpret. The first policy
  is off by default: an explicitly marked artifact review must run under a different **reported** model
  identity. The host does not claim this proves a different underlying model answered, or that the review was
  good.
- **Skill descriptions are no longer required to be English.** Validation demanded an English keyword and five
  whitespace-separated words, and threw when either was absent — so no Chinese, Japanese or French description
  could register a skill at all. Both checks are deleted rather than localised: whether a description says
  when to use a skill is a judgement the selecting agent makes, in whatever language it is written.
- **Workflow branches are an exact structured choice.** A step declares its outcome labels, the completing
  agent selects one, and the host compares for equality. The previous substring match could not see negation,
  so a branch condition of `approved` fired on a result of "not approved". Pre-0.9.70 files migrate on load
  rather than failing: an old substring becomes that exact label, and a branch that had no condition — which
  meant "always" — is kept as a fallback taken only when nothing matched, and never offered to the agent as a
  choice. Each migration is reported in the team file's validation warnings.
- **The host stopped grading a reply for honesty.** Two regexes decided whether a model's prose claimed that
  checks passed or that no files changed. Both were English-only and both were defeated by ordinary sentences
  in either direction. They are deleted, along with the two mismatch fields they set, which are also gone from
  portable evidence. What remains is the observed fact: whether a verification sensor ran.
- **Workspace Trust is enforced once, at one boundary, for every surface it covers.** Writes, edits, deletes,
  `apply_patch` and `run_command` now receive the same decision and the same stated reason at the tool
  dispatch point. **Nothing became more permitted.** A command in an untrusted workspace was already refused
  further down, but the refusal claimed the agent lacked a writable folder and told it to ask for one, which
  would not have helped; and the trust property was being enforced by a neighbouring rule about write roots.
  There is no per-command approval in an untrusted workspace, deliberately: the approval is Workspace Trust
  itself, made once in VS Code, rather than a prompt that content the agent just read could induce.
- **A human run verdict is validated in one place.** The check that an approver is a real person rather than a
  host actor now runs in a single normaliser that both the reload path and the portable export read through.
  Previously it ran when a verdict was recorded but not when one was read back from disk or projected into an
  export, so a host-authored verdict persisted into the ledger could have been reported as a human acceptance.

## [0.9.69] - 2026-08-29

**An agent can read the documents in the folder you opened, and a team you configure once follows you to the
next project.** Four of this release's five workstreams remove something.

- **`read_file` reads PDF, DOCX and PPTX.** The product shipped PDF intake in 0.9.57, but it had two doors —
  a public URL and a chat attachment — and neither was reachable for a file already sitting in your
  workspace. There is now a third. **Office parsing runs in an isolated worker under the same memory cap and
  timeout as the PDF path**, reads only the document's text parts, and follows no link for any reason. It
  returns the text through `read_file` itself: no receipt, no second call.
- **The saved-team library has an All-projects scope.** It always saved everything; it saved it inside the
  workspace, where the next project never looked. The per-project scope is unchanged, because a
  `.unode/teams` file travels through git to a colleague and a global one cannot. **Crossing that boundary
  never widens permission**: a folder grant is kept only if it stays inside the target workspace after
  resolution and `realpath`, explicit MCP grants are removed, and the global scope never stores an agent's
  `env`.
- **A coordinator no longer has to enumerate the files it is delegating someone to find.** The declaration it
  was graded against granted nothing — the code says so in its own comment — while refusing dispatch when the
  paperwork did not match. **Every authority check is untouched and re-proved by mutation.**
- **The host stops inferring what people meant from the words they used.** Three rules are deleted: one read
  your message through English keywords and code-file extensions, one decided whether a shell command counted
  as a verification from a list of tool names, and one mapped tool names to friendly phrases through a table
  that had never once matched, because every tool arrives MCP-prefixed. `verified` now comes from a declared
  sensor, so `./run-tests.sh` counts for the same reason `npm test` does.
- **The activity feed reports the work, not the plumbing.** A tool line names what it acted on — a
  workspace-relative path, or a command's program name and nothing else — repeated actions fold into one line
  with a count, and a tool result no longer produces its own entry. **Nothing an external MCP tool passes as
  an argument is written into a feed that persists and exports.**
- **Catalogue lists sort by name** in the Agent Builder and the Marketplace.
- **Internal:** a host-private effective execution identity records what the host selected and what the route
  reported for a produced turn. It carries two named comparison facts and no verdict, lives only in process,
  and appears in no prompt, tool result, roster or portable evidence.

**Verified by mutation, twenty for twenty on the properties this release touches**, plus the standing
authority canary table re-run in full: ten of its eleven mutations still fail their named test, and the
eleventh is the same coordinator-liveness survivor recorded before this release, unchanged.

## [0.9.68] - 2026-08-28

**This release deletes five behavioural mechanisms and adds one number.** It is the second half of the
programme v0.9.67 started, after a request that should have taken seconds cost four minutes: the product had
been accumulating constraints that charged honest work for failures it could not have caused.

- **Every behavioural nudge is gone.** Five families, in both backends. **Two of them worked by
  pattern-matching the agent's own prose** — inspecting what it wrote and injecting a message when a regular
  expression matched. v0.9.66 established that the host must never read prose to decide what an agent
  claimed; that rule was applied to delivery states and left standing here. It now applies to itself, and a
  check fails the build if any of those detectors returns.
- **Verification is not weaker for it.** Declared verification sensors and `run_checks` are the mechanism; a
  nudge was the version that asked nicely, and it outlived what replaced it.
- **A turn reports how long it actually took.** Start, end and elapsed, including time spent queued and time
  spent in host-authored continuations. **Waiting for your approval is reported separately** — you are not
  billed for your own thinking. A turn from before this release says *not recorded* rather than showing a
  zero, and per-tool timings are unchanged.
- **Delegating something no longer requires filling in fields nobody reads.** `expected_deliverable`,
  `constraints` and `dependencies` are optional, defaulting to empty. **The effects a task declares stay
  required** — the write scope is what stops a delegate writing outside its task, and that is not ceremony.
- **One runtime instruction was deleted because it was measured and did not work.** The guidance telling an
  agent that a tool result is not a user-visible reply was present, correct and running when the exact
  failure it addresses recurred. v0.9.67 made its subject structural. **This is not a claim that instruction
  never helps** — it is that this one was tested in production against its own failure and did not hold.

**Every authority property proved in earlier releases still fails its mutation**, re-run in full: input
grants, task scope, delegation fallback refusals, recorded-file resolution, hook approval, expired-approval
finality. **Removing what does not earn its cost is not the same as removing what protects you**, and the
canary table is how that distinction is kept honest.

## [0.9.67] - 2026-08-28

**This release removes more than it adds, and that is the point.** Asking an agent to read one local file
and show it took **about four minutes on the strongest available model** under v0.9.66. The model was not
slow or confused — it was doing what the product told it to do, which was retype a 15.8 KB document it had
already been handed so the host could compare the retype against bytes the host was holding the whole time.
It failed on a trailing newline, could not rebind to a fresh copy because the binding was immutable, and
spent three minutes reconstructing the text by hand.

- **The host publishes its own content now, and the agent never retypes it.** One tool — name the receipt
  the host returned, choose `shown`, `partial` or `not-delivered`, optionally add framing. **There is no
  content parameter**, so a transcription cannot be wrong and nothing has to be compared.
- **`partial` is sliced by the host**, by Unicode code point, with the length range stated and fractions
  refused rather than rounded. The definition remains because the host needs it to cut its own text; what is
  gone is the model being asked to reproduce the text and then judged on the reproduction.
- **Two tools became one, and the trap became unreachable.** The old declare-then-publish pair is deleted.
  Naming a different receipt is now just another call, so the failure that cost four minutes — refused, then
  unable to rebind — cannot occur.
- **The content arrives as the actual reply.** A 15.8 KB document is published as assistant text, not as a
  collapsed tool receipt, and a test asserts that end to end. **Showing a file is now two model round-trips**:
  read it, publish it.
- **Nothing was loosened that prevents real harm.** A receipt still cannot be published outside the turn that
  recorded it, and a turn still accepts one terminal state. Every authority property proved in earlier
  releases still fails its mutation.

## [0.9.66] - 2026-08-28

**An agent can now tell the host what it is delivering, and the host checks it before the person sees the
answer.** This exists because the Owner asked a PM to show them a document, the PM put it in a tool receipt
instead of the reply, and then said it had shown them the full text. **The same document had failed the same
way five releases earlier**, and that time the fix was a sentence in the runtime guidance — a sentence that
was present, correct, and running when it happened again.

- **A coordinator turn may bind itself to one content receipt the host issued this turn.** The declaration
  names an opaque receipt id, never a path: a path is ambiguous the moment a file is re-read or edited, while
  the receipt is the exact bytes the host already returned. The binding is immutable for the turn, cannot
  name a receipt from another turn, and expires with it.
- **A declared turn ends in a closed state: `shown`, `partial` or `not-delivered`.** The host never reads
  reply prose to decide which applies — it reads a field, the same way `close_assignment` reads an outcome
  rather than a sentence.
- **`shown` is refused unless the declared source is in the reply, verbatim.** `partial` is refused unless
  the stated number of omitted characters matches a prefix that really is there. **A refused claim is
  returned to the model for correction and never published**, so a delivery the host did not observe cannot
  become one the person is told about.
- **The comparison is specified, not improvised.** Line endings are normalised; Markdown, escaping and
  whitespace are compared literally; `partial` counts Unicode code points. Both the OpenAI-compatible and
  Claude backends publish the validated payload as the real assistant reply.
- **A turn that declares nothing is unchanged.** No new runtime guidance, no new nudge, same transcript and
  the same evidence as before. The only difference is one more tool it did not call. **This is an ability,
  not an obligation** — the guidance layer had two attempts at this problem and is not given a third.

## [0.9.65] - 2026-08-27

**Delegation with a task scope was broken, and the receipts that would have shown it were wrong too.** Both
are fixed. The Owner found this by running real work: a coordinator delegated a review of two files it had
just read itself, and every scoped attempt came back *context gap — missing*.

- **A declared input under a task scope now reaches the worker.** A task scope used to *replace* the base a
  relative path resolves against instead of narrowing what that path may reach, so a declared
  `research/x-article.md` under a `research` scope resolved to `research/research/x-article.md` and was never
  found. **A delegation carrying a scope and an input under it could not succeed.**
- **A scoped write no longer lands in a directory nobody asked for.** The same duplication on the write side
  was not refused — the doubled path was still inside the scoped write root, so it was permitted and the
  parent directory was created. **A `readwrite`-scoped delegated write silently wrote to
  `research/research/` and reported success.**
- **The fix separates three ideas that shared one field.** `pathBase` — what a model-supplied relative path
  means — is always the agent's configured root and is resolved exactly once. `readRoots`/`writeRoots` do
  authorisation only, on the already-resolved absolute path. **`commandCwd` stays inside the writable task
  scope**, because a shell's working directory is a containment boundary in a way a resolved path is not.
- **An input receipt now records the file the host opened, not the text the model typed.** A read was
  matched by normalised string equality against the declared path, so an absolute path, or a case variant on
  a case-insensitive filesystem, marked nothing. **A file the product had demonstrably read could be
  reported as unread** — which is what happened to the Owner, whose reviewer produced line counts and a
  thirteen-point audit while the receipts said `read=no`. Matching is now by resolved physical identity,
  through one primitive shared with contract admission, so case follows the filesystem rather than a
  hard-coded assumption.
- **That physical identity never leaves the host.** It stays in host-private attempt state and is never
  copied onto an input grant, into the attempt card a worker model receives, or into exported evidence —
  where an absolute path would disclose the host's directory structure.
- **A finished assignment stops being told it had no conclusion.** The closeout now distinguishes *nothing
  was judged* from *decisions were recorded but the assignment was never formally closed*, using a real
  count of recorded dispositions rather than inferring one from the absence of owed work.

## [0.9.64] - 2026-08-27

- **The transcript no longer repaints while a reply streams.** v0.9.63's transcript virtualisation closed a
  scroll → render → scroll loop: a scroll scheduled a render, the render replaced the whole transcript and
  pinned to the bottom, and pinning fired another scroll. Long conversations flashed at frame rate and were
  unreadable, worst while a reply produced code, in **both the Workbench and the Chat sidebar**.
  Virtualisation and its estimated spacers are removed; the known-good full-transcript rendering is back, and
  cards you expanded still stay expanded. A canary now drives the real `scroll` listener in both containers
  and fails if a render is ever scheduled from one.
- **A blocked delegation offers the repair it describes.** When a teammate returns nothing across the retry
  and fallback path, the card now carries **Edit agent model** and then **Retry delegation**, instead of
  telling you in prose to go and do it. The retry re-enters the normal admission path — a new attempt, fresh
  input grants, the full candidate filter — and is never a revival of the settled one.
- **A consent request that timed out says plainly that it cannot be resumed.** It offers no button, because
  there is nothing to resume: the caller already received its denial. **An expired approval can never become
  an approval**, its id is never re-used, and the roster now shows the documented ⌛ marker instead of the
  generic `!` it had been sharing with four unrelated states.
- **A repair is re-checked when you click it, not when it was drawn.** The host re-derives the target, the
  session and the remedy's reachability at invocation; if anything changed since the card appeared, no
  command runs and the card says so. Repeated or simultaneous clicks produce exactly one retry. The webview
  still names only an opaque host-issued id and a bounded action.
- **Portable Run Evidence is now `portable-run-evidence/2`.** A timed-out approval was previously exported as
  an ordinary `denied`; it now exports as `expired`, and repairs appear as a closed
  `consent-timeout | delegate-empty` category with an `offered | invoked | unavailable` state. **This widens
  an exported enumeration**, so a strict reader of the v1 two-value `decision` field will see a third value.
  No agent id, model name, path, task text, attempt, grant or approver identity is added.

## [0.9.63] - 2026-08-26

- **Every step says how long it took.** A finished tool card shows `Done · 1.4s`, and expanding it gives
  the start time, the finish time and the duration. Failed and blocked cards get the same treatment — how
  long something ran before it failed is often the more useful number. A coalesced group shows its span from
  first start to last finish.
- **A duration is measured or it is absent.** The completion time is recorded at the moment a tool call
  becomes a result, never derived from when a card was drawn. A card from before this release has no
  measured finish and says **duration not recorded** rather than showing `0s`, and a group containing one
  such member reports a **partial span** instead of a shorter span presented as whole.
- **Long transcripts stay responsive.** A conversation past 120 items now renders only the visible window
  plus an overscan margin, with spacers holding the scroll geometry. A card scrolled away and scrolled back
  is the same card — it keeps its expanded state and its already-rendered content instead of being rebuilt.
- **Chat messages between the extension and its webview now cross one declared boundary.** Every command the
  chat view can send has a single declared shape with bounded identifier lengths, validated once before any
  handler runs; the hand-written per-field checks are gone. **A typed message is not a trusted one** — the
  webview still names only opaque host-issued ids, and the extension re-derives every path and permission
  from its own state, exactly as before.
- **The invariants were written down as tests before the speedups were built.** A consent prompt, an
  approval, a cancellation, an evidence fact, an error and a final answer must survive the real frame
  coalescer and the real webview animation-frame pacing complete and in order; a mutation that drops one
  block fails it. Malformed and over-long payloads are rejected for all seventeen inbound commands, opening
  a file from another agent's receipt is refused, and a new `check:chat-webview-protocol-boundary` gate —
  self-tested against a planted violation — fails the build if a hand-written validator reappears.

## [0.9.62] - 2026-08-26

**Nothing in this release changes what you see or how the product behaves.** It moves orchestration policy
out of the file that wires the extension together, so the next few releases attach to a boundary instead of
to a composition root that had grown in every release since the question was first raised.

- **Coordinator tool construction, task-scope preflight, delegation content admission and the recorded-file
  open authority check now live behind a host adapter** that can be tested without starting an extension.
  `src/extension.ts` drops from 8,296 lines to 8,065 and declares none of those policies any more.
- **A gate stops it drifting back.** `check:orchestration-boundary` fails if the composition root declares
  an orchestration policy function again, and it self-tests against a planted violation — intent did not stop
  the file growing over three releases, so this is a check rather than a note.
- **Command ids, titles, activation, evidence schema and event ordering are unchanged**, and no existing
  test was edited to accommodate the move. Every authority property proved by mutation in v0.9.60 and
  v0.9.61 was re-run afterwards and still fails its test.
- **One missing guard was found and closed.** Dropping either the declared files or the task contract from a
  firm retry failed no test — the behaviour was correct, the regression test was not. It had stopped
  discriminating in v0.9.61 when `dispatch` was rewritten. Re-running the authority canaries is now
  required for every release, because **a canary loses its
  power in the release that rewrites the code it guards.**

## [0.9.61] - 2026-08-25

- **Delegation is now a host-checked task contract, not an instruction plus guesses.** A coordinator
  declares the deliverable, separate read and write effects, required capabilities, inputs, constraints,
  dependencies, verification sensors and execution strategy. The host compiles that proposal into an
  immutable contract and refuses missing or unsupported capability declarations before work starts; no
  authority is inferred from task prose.
- **A worker receives the necessary, declared, authorised and fresh inputs for one execution attempt.**
  Content assets, current or dispatch-snapshot workspace paths, and explicit upstream artifacts become
  attempt-bound grants. Ending the attempt revokes them synchronously, including across a firm retry, and
  receiving an input never adds command, write, web or MCP authority. Conversation history is not shared.
- **Artifacts cannot launder private input into another task.** Only an explicit `artifact-ready` record
  becomes a dependency, it retains the complete input provenance chain, and a downstream use must be
  declared and authorised against that chain. A settled, timed-out or prose-only result is not an artifact.
- **Dispatch filters candidates before choosing one.** Permissions, task scope, file claims, input grants,
  artifact readiness and verification-sensor reachability are deterministic gates. An unfit exact id is
  refused rather than silently swapped; a role rotates only among survivors. `delegate-preferred`,
  `delegate-required` and `coordinator-only` make fallback explicit, and Solo is never an automatic fallback.
- **Missing context and missing executors are task states, not agent failures.** `report_context_gap` carries
  a stable reason code and shows the declared purpose to the coordinator without revealing an unauthorised
  source below that boundary. Internal evidence retains the full contract and supplied/reachable/read
  receipts; portable evidence uses document-local input ordinals, exports no objective, purpose, constraint,
  path, source id, attempt id or artifact handle, and declares every omission.
- **A file receipt no longer impersonates the document the model read.** A `read_file` card names Markdown
  or file content, states when its bounded preview was truncated, renders Markdown through the same safe
  structured renderer as replies, and opens the complete host-recorded file in the editor after re-checking
  the agent's read roots. A card you expand stays expanded when later tool activity rebuilds its group,
  across transcript refreshes and a webview reload. Runtime guidance also distinguishes "I read it" from
  "I showed it": requested document content belongs in the reply, not an invisible tool result.

## [0.9.60] - 2026-08-25

- **A task now says what would prove it done, before the work starts.** Until this release the product
  judged every task in a workspace by one global `unode.verifyCommand` string — a documentation task, a
  refactor and a new feature all answered by the same command, or by nothing at all. A delegated task can
  now carry a verification plan: an ordered set of deterministic, host-observed sensors chosen at dispatch.
  A workspace with a verify command and no declared plan behaves exactly as it did in 0.9.59.
- **"Nothing to check" is now a real answer, not silence.** `no-applicable-sensor` is a first-class outcome,
  distinct from a check that did not run and from one that failed, and the three are distinguishable in the
  delegation outcome, the closeout state, the Team card and the evidence pack. A plan that declares no
  applicable sensor is a valid, honest statement about the task.
- **A plan that the delegate could never satisfy is refused when it is dispatched.** `run_checks` belongs to
  a coordinator, so a plan naming that sensor for an ordinary teammate could only ever evaluate to
  *not run* — forever, by construction. Every sensor is now checked against the target's real tool surface
  before the task is sent, and the refusal names the sensor and what that target can actually reach.
- **The files a task owns are now given to the teammate doing it.** A coordinator declaring `files` had them
  used only to stop two parallel tasks colliding; the list never reached the worker, which was told to find
  the files the task touches while the product held the list. They now travel with the assignment and with
  the firm retry after an empty reply. They remain task location and ownership information: a declared file
  outside an agent's scope does not become readable or writable by being named.
- **Declarative bounded execution hooks, and a boundary that repository settings cannot cross.** PreTool,
  PostWrite, EndTurn and on-failure hooks run host-owned actions with enforced time and output ceilings, and
  fail closed — a hook that times out, errors, or cannot be read blocks the action it gates. **A hook can
  only block something an agent could already do; it has no vocabulary for granting a command, a write
  scope, a network destination or an MCP server.** `unode.executionHooks` is an inert candidate in **every**
  settings scope, including a repository's `.vscode/settings.json`: a declaration takes effect only after
  you run `UnodeAi: Apply Execution Hooks`, read the complete normalized declaration and confirm it. The
  approval is stored outside the repository and bound to that exact text and origin, so editing the
  declaration or moving it to another scope makes it inert again. No agent has a tool to write the setting
  or its approval, and revoking an approval takes effect on an already-running agent at its next hook point.
- **The turn-continuation rules the two backends each kept a private copy of are now one implementation.**
  The verify nudge, the no-op nudge and the unverified-changes warning are shared, so the OpenAI-compatible
  and Claude backends can no longer drift on when work counts as done — the one-rule-several-call-sites
  defect that produced the v0.9.58 provider-key bug and v0.9.59's `load_skill` freeze.

## [0.9.59] - 2026-08-25

- **A person can now say whether delivered work was acceptable.** `UnodeAi: Review Delivered Work` shows a
  finished run's evidence and records one human verdict — accepted, accepted-with-exceptions, or rejected —
  with a contemporaneous approver, append-only, at ledger schema v4. A run nobody judged reports **unjudged**;
  no coordinator `accepted`, no `verified` framework outcome and no closed status is ever converted into a
  human answer. Acceptance with exceptions requires at least one unresolved item. Portable evidence carries
  the verdict, the unresolved **count** and an approver ordinal — never the prose or a raw approver id.
  This is the 4th milestone's first slice, skipped for nine releases.
- **Delegation now carries the material the user supplied.** A delegated task was an instruction string and
  nothing else, so a teammate asked to check a fact against pasted sources searched the public internet for
  something already in the conversation. Turn-supplied sources travel with the assignment, and a delegate
  that receives an unverified result reports the missing source before widening its reach.
- **The durable conversation is no longer the context-trimmed copy.** The record persisted for a restart was
  the array trimmed to fit the model's context window, so a long session lost its middle turn by turn while
  running and only noticed at restart. The record is now separate from the request history and carries its
  own message and byte bounds. What is sent to a provider is unchanged: the trimming algorithm was correct
  and was not touched.
- **An agent can search its own conversation log.** `search_conversation_log` and `read_conversation_log`
  are bounded, receipted, search-then-read tools over the agent's own Activity log, stating the range read
  against the total. An agent cannot read another agent's log, and an unreadable log is now reported as
  unreadable rather than as unrecoverable.
- **A turn no longer hangs after loading a skill.** The post-tool watchdog is derived from a
  `returnsExternalContent` tool property rather than three hard-coded names, so the next external-content
  tool is covered by existing code. Raw reasoning is no longer rendered to the user as the reply, and a
  stalled turn ends by saying what happened.
- **`no-evidence` no longer means four different things.** A blocking delegation that ran out of time is now
  its own `timed-out` outcome with its own accounting, instead of being indistinguishable from a teammate
  that did nothing.
- **The coordinator no longer spins on a closeout it cannot discharge.** It was told to run a verification
  check in projects that have none configured — an instruction the product itself then refused — and told to
  close out results while the work it was waiting on was still running; a settled delegation's evidence was
  written once and never updated, so the state it was told to clear could not be cleared. Nudges now fire
  only when the coordinator has an action it can actually take, and a passing check observed after an
  acceptance discharges it without rewriting what the framework observed.
- **Generic read permission is no longer authority over turn-supplied content.** Content assets are shared
  across the team as transport; reading one requires an explicit grant carried with this turn or ownership
  by the requesting agent. The refusal says the asset is not available to this agent rather than that it does
  not exist, and a grant does not survive into the next turn.
- **The Agent editor opens readable.** Every section carries its own fold, no fold opens itself, Skills and
  Tools show the selected entries with the rest folded into a full list, model fine-tuning precedes them, and
  double-clicking a team member opens that agent's Workbench conversation.

## [0.9.58] - 2026-08-22

- **Every door that stores a provider key now asks for its price coefficient.** Setting a key from
  Settings, the onboarding wizard, a custom gateway, or an agent-creation prompt previously skipped the
  question that only the command-palette dialog asked — so a discounted key over-reported cost, and a
  replaced key kept showing the previous key's prices and model list. Storage, the coefficient prompt and
  cache invalidation are now one boundary that every interactive door crosses.
- **Sending a stored image to a vision model is its own decision.** An image fetched with approval is held
  as a temporary asset; routing it to a model requires that the exact route is known to support vision and a
  separate approval naming the provider, host, byte count and estimated input cost. Download approval does
  not authorise an upload, and the approved image is used for one request only.
- **A route's vision support is supported, unsupported or unknown — and unknown is refused.** A rejection is
  remembered per route rather than switching vision off everywhere, and an omitted image is stated as
  omitted so a text answer is never mistaken for analysis.
- **Local PDF attachments use the same page-scoped path as public PDFs.** Same signature check, same 10 MB
  ceiling, same read and search tools. The filename never reaches the model, history, or evidence.
- **Video is unsupported and says so.** No decoder, native module, WASM, or first-use download was added;
  every candidate was measured and rejected, and the decision is recorded rather than approximated.
- **User attachments may now be up to 10 MB.** Image and PDF attachments share the same 10 MB temporary
  content-store limit; oversize attachments remain rejected before their bytes can be routed.

## [0.9.57] - 2026-08-22

- **Safe PDF intake is page-scoped.** A public PDF accepted by magic bytes is held only in a temporary
  extension-owned asset store. `fetch_url` returns a receipt; `read_extracted_content` and
  `search_extracted_content` report their exact page coverage. Native text is supported; scanned pages say
  `OCR required / unavailable`; image/video analysis remains unsupported and no download consent authorizes
  a vision or transcription upload.
- **The parser is bounded and isolated.** Mozilla PDF.js runs in a dedicated worker with download, page,
  text, time and heap limits. Raw bytes, URLs, temp paths and extracted text do not enter durable chat state
  or Portable Run Evidence.
- **Portable evidence now records consultation honestly.** Export contains only a document-local content
  ordinal, type, extraction outcome, page range, truncation and OCR state. It cannot carry source URLs,
  queries, asset ids, paths, raw media or extracted text.
- **Activation is lighter and explicit.** Model metadata services construct on use; legacy price-multiplier
  repair occurs only when a user opens Settings or refreshes prices, never during activation.
- **Gateway metadata work is scoped and de-duplicated.** Catalog, price and balance lookups coalesce only
  for the same credentialed connection, have bounded TTLs, re-check permission before serving cache, and
  report fresh/stale/unknown truthfully.
- **Release gates cover real command paths.** The public-source command checker now follows `npm run` chains
  and TypeScript project arguments, including the extension-host E2E suite.

## [0.9.56] - 2026-08-22

**A coordinator's stop is now a stop, and the cost display tells the truth about what a key pays.**

- **`cancel_task` ends a teammate's turn.** A handle stops one assignment, an agent stops one teammate
  whatever it is doing, `all: true` stops the team. Field report: asked to halt everything, a manager
  broadcast a message, said it had sent direct instructions, then correctly admitted it could not enforce
  them. `broadcast` only delivers a message and a running teammate finishes regardless; its own result now
  says so. The machinery already existed — every dispatch has carried a cancel — and was unreachable. Two
  boundaries are structural: a coordinator cannot stop itself, and a solo agent belongs to no team.
- **`Stop All Agents` moved from the overflow menu to the status bar**, shown only while something runs.
- **Exactly one price discount is applied.** A gateway-reported group ratio and a user-stated coefficient
  answer the same question, and applying both answered it twice — 0.33 against 0.33 displayed 0.1089x of
  list. The service now chooses one, preferring the number the user stated.
- **A billing group belongs to the key.** `unode.priceGroup` accepts a map keyed by connection, because two
  keys on one account can sit in different groups with different prices and different callable models.
- **Where several groups exist, the undiscounted rate is shown** rather than the cheapest guess. An
  over-estimate is visible and the first invoice corrects it; an under-estimate takes money without warning.
- **`unode.priceMultiplier` states what the gateway will not send.** UnodeAi asks when you store a key. `0`
  is allowed — a free key costs nothing and that is worth being able to say. An empty box is refused,
  because "I do not know" and "it is free" are opposite ends of the range. Connections that already had a
  key are set to `1` at activation and told so once.
- **Replacing a key invalidates what a key determines.** The model cache is keyed to the credential, and
  storing a key drops the catalogue and re-fetches prices for that connection — previously a new key showed
  the old key's models until a TTL lapsed and its prices until the next day.
- **One content check guards three entrances.** `fetch_url`, `read_file` and chat attachments share a
  sniffer: magic bytes, control characters and a strict UTF-8 decode. The attachment path had a
  binary-detection branch that could never fire, because `Buffer.toString('utf8')` does not throw.
- **The fetch boundary decides before it reads.** Content-Type is classified first, an oversized declared
  `Content-Length` is refused without reading, and the body streams through a reader that cancels at 1 MB.
- **A task scope is refused before it is assigned.** When a delegate's backend cannot enforce a per-turn
  folder boundary, the dispatch is refused with compatible candidates named — never substituted, never
  silently widened. A `superseded` disposition now requires a replacement handle that resolves in the host's
  own receipts.
- **The roster a coordinator reads carries specialty and skills**, merged from both fields role templates
  populate.
- **Delegate mode shows a clock per teammate**, longest wait first.
- **Release hygiene.** A package built from a dirty tree is named `-dirty` and prints its dirty inputs; a
  tag-time gate compares the candidate, the public source drop and the published Open VSX version.

## [0.9.55] - 2026-08-21

**Portable Run Evidence now answers who approved, where work ran, and whether two recorded change sets are
the same — without exporting a machine id, private gateway hostname, or source bytes.**

- **Approvers are durable and bounded.** Human command, write, tool, and web decisions now reach the run
  ledger and internal Markdown pack with their exact actor identity. Portable JSON maps that identity to a
  document-local `approver-1` ordinal. An exercised MCP grant is not a new human decision, so its row has no
  approver; expiry and host disposal do not invent one either. Historical absence remains declared.
- **Routes answer the auditor's destination question.** The internal pack retains the exact connection,
  endpoint, and privacy-domain receipt. The portable builder accepts only exact built-in route tuples or a
  host-generated custom route, emits bounded connection/execution/privacy categories, and withholds custom
  ids, private hostnames, and endpoint-bearing privacy ids.
- **Diff digests are captured at write time.** Each complete delegation can carry a deterministic SHA-256
  root over changed paths plus per-file before/after content hashes. Source and diff bytes are never retained;
  the builder revalidates paths and hashes and recomputes the root. Unobserved content, recursive directory
  deletion, unrecorded writes, and historical runs stay explicitly unavailable.
- **The production-ledger canary is now part of the gate.** A run built through real `RunLedger` methods is
  rendered into both artifacts and walked against the portable schema. The test proves a retained path,
  route category, approver ordinal, and digest survive while planted task prose, source, machine id, agent
  ids, private endpoint, and privacy-domain id do not. It exposed Claude's `restoreDisabledReason` case,
  which now fails closed instead of treating an unknown before-state as a new file.
- Portable JSON advances to `portable-run-evidence/1`; persisted RunRecord v1/v2 data still loads, with
  never-recorded fields truthfully declared unavailable.

- **The answer is marked apart from the work that produced it.** A finished agent reply gets a bordered,
  slightly heavier block; tool cards and reasoning stay where they were. The alternative — folding the
  process behind a "working for Nm Ns" disclosure — buys the same clarity by taking the evidence off screen,
  and the evidence staying on screen is the product. The border is deliberately **not** green: green means
  "the framework observed this and it passed", and a conclusion is a claim an agent made.

- **The roster names its own specialists.** Content Strategist, Frontend Engineer, Product Designer and SEO
  Specialist all carry the runtime role `custom` by design, and `list_agents` reported the id and the role
  and nothing else — so a coordinator saw four identical lines and picked between them blind. It now carries
  the display name, a specialty, the backend, and whether a per-assignment folder scope can be enforced for
  that teammate. The rest of the dispatch work — the hard compatibility gate before dispatch, and binding
  `superseded` to a real re-dispatch — is a later release.

## [0.9.54] - 2026-08-21

**Configure a team once, and a receipt built to leave the building.**

- **Saved teams.** `UnodeAi: Save Team…` writes the current roster to `.unode/teams/<name>.json` and
  `UnodeAi: Open Saved Team…` brings it back. Configuring a crew is real work — edited instructions,
  per-agent model tuning, folder access, MCP grants, attached skills — and switching teams used to remove
  every session and take all of it with them. **Nobody has to remember to save**: whenever you confirm a
  replacement, on the new command and on the Create or Switch Team path you already had, the roster you are
  leaving is snapshotted before anything is removed. Cancelling writes nothing. Ten snapshots are kept and
  **a team you named yourself is never pruned** — deleting something a person named is not a housekeeping
  decision. If the snapshot cannot be written you are asked whether to switch anyway rather than told in a
  log. A saved team is the roster, not the workspace: opening one never replaces your MCP servers or
  workflows.

- **Portable Run Evidence.** `UnodeAi: Export Portable Run Evidence` writes one run as JSON intended for a
  client or an auditor. The existing evidence pack is an internal record — it retains the objective and every
  task instruction, redacted only by credential pattern-matching, and says so. This format inverts the rule:
  **no prose — nothing a user or a model composed as text.** That is what makes the exclusions testable
  rather than aspirational: a redactor has to recognise a secret to remove it, and a format carrying no
  composed text has nothing to recognise. **Agents appear as `agent-1`, `agent-2`** rather than under the
  names you gave them, because a configured agent id is a name a person chose and can name a client or a
  deal; a role rides along only when it is one of the shipped role names. A file path survives only when
  every segment of it is plainly relative; anything else is dropped and counted, so the artifact reports how
  many paths it could not carry instead of inventing a rewritten one. **What it keeps is declared as well as
  what it withheld** — changed-file paths and timestamps, listed in the file's own `retained` section,
  because "no prose" is a claim strong enough to stop someone checking before they attach it.

- **One export entry.** `UnodeAi: Export…` names what each artifact contains and is the way in; the
  internal-evidence exports are no longer loose in the palette where they were picked by mistake. Export Chat
  stays where it was — a habit is not a mistake.

- **Model tuning opens closed.** Fourteen advanced knobs at working defaults spent a first user's attention
  on decisions they did not have to make. The card now opens on a state line plus the two controls that are
  genuinely reached for — reasoning effort and the context window, the one value here whose being wrong
  produces a visible failure. Everything else is one disclosure away.

- **Roles are named in plain words.** The picker no longer needs a glossary.

- **Upgrading in place: reload the window once.** Activity moved from the bottom panel into the sidebar,
  and VS Code remembers a view's state per container. An upgraded window can therefore show the Activity
  view empty until it is reloaded — nothing is lost, and a reload is the whole fix. Reported from the field
  before release rather than after it.

- **One name per surface.** Workbench is the editor surface, Chat is the transcript and the compact sidebar
  entrance, Dashboard is the data view — "Mission Control" is retired. The sidebar reads Team, Activity,
  Chat, and the Team panel's entrance button is gone: it held a row of its own in a container with three
  views, and **Open Workbench** is a pinned title-bar icon instead. No command id changed, so existing
  keybindings still work.

- **A saved team can be deleted from the list it appears in** — a trash icon on each row of Open Saved Team,
  with a modal that names the team, since it removes the file and there is no undo. The list rebuilds rather
  than closing, because clearing out several old snapshots is one intention. There is no separate delete
  command: this list is the only place a saved team is ever visible, and sending someone to a second list to
  act on what they are already looking at is the thing this release spent its UX pass removing.

- **Save Team and Open Saved Team are in the Team panel's actions menu**, directly under Create or Switch
  Team — which is where you are standing when you learn a roster can be replaced. They are not pinned as an
  eighth title-bar icon: on a narrow sidebar VS Code pushes the overflow into an unlabelled `...`, so pinning
  one more would have made it less findable, not more.

- **The main interface has one name and one entry per job.** The duplicate Messages view is gone;
  the sidebar **Activity** view is the single entry, and the old `unode.showMessageLog` command id now focuses it so
  existing keybindings keep working. Team has one **New Task** button instead of two buttons that ran the same
  command. The Workbench replaces six emoji actions with one labelled session menu that supports arrow keys,
  Enter/Space, Escape with focus return, and click-outside dismissal. Its repeated context strip is gone; the
  always-visible meter and Compact control remain beside the composer. **Workbench** names the editor surface,
  **New Task** starts work, **Chat** names a transcript, and **Dashboard** replaces the retired Mission Control
  label. Command ids are unchanged.

- **`Generate Evidence Report` asks where to put the file.** It used to open an untitled document, leaving
  the save to VS Code's untitled flow — which proposes the first line as the file name and produced
  `# Evidence Report — UnodeAi — latest run.md`, a leading `#` that needs escaping in every shell. It now
  offers a folder and a plain name first, then opens what it wrote. Declining the dialog still shows the
  report unsaved.

- **Nine more MCP servers** — Playwright, Context7, Figma, Sentry, Notion, Firecrawl, Tavily and Exa among
  them — every package name checked against the registry before listing, and one candidate rejected because
  it described itself as a security-research canary. Two layout defects are fixed: a marketplace card no
  longer overflows on a long URL, and a capability note no longer renders a full sentence inside a
  15-pixel badge.

## [0.9.53] - 2026-08-16

**Two teams for work that is not code, and the receipt moved to the front page.**

- **A Contract & Compliance team that stops where a person with authority must decide.** The catalogue
  already carried GRC, privacy and procurement analysts; what it had nowhere was a role that reads the
  agreement itself. The new Contract Analyst records a quoted source span for every extracted field and
  writes `not found` rather than inferring a value from a similar contract, and its redlines trace each
  proposed change to the playbook rule behind it — drafts addressed to your own side, never
  counterparty-ready text. The privacy and GRC seats stay read-only: no write, no shell, no delegation.
  **Sanctions, export-control and licensing questions are refused rather than answered**: the agent gathers
  the parties, the item, the destination and the end use, states the question, and routes it to a named
  human owner. A screening result an agent produced would be relied on as a clearance, and a wrong one is a
  criminal-liability exposure. Claims about what the law requires must cite primary authority, and a
  citation not retrieved in the session is marked `not verified this session`.

- **A Website Design & Development team.** Product designer, frontend engineer, content strategist, SEO
  specialist and QA. The designer names the token or component that already exists instead of introducing a
  literal, and specifies every interactive state including loading, error and empty. The frontend engineer
  reviews at the breakpoints the project actually declares — and at their boundaries, where defects cluster.
  The pre-launch SEO audit covers crawlability, canonicals, structured data and redirect integrity, and
  reports mechanics only: it never predicts a ranking, which is not something an audit can observe.

- **Nine new skills, six of them filling gaps a market review named explicitly** rather than gaps we guessed
  at. UnodeAi's SKILL.md frontmatter already matched the agentskills.io open standard, so these are portable
  to any compatible agent; nothing was copied from another catalogue.

- **Two roles stopped being distinguished by wording alone.** A privacy officer and a GRC analyst, and a
  frontend and a mobile engineer, had identical capabilities and differed only in their prompts — recorded
  in the code as a deliberate compromise. Both pairs now differ in the playbooks they run, and the
  compromise list is empty.

- **Compact is an icon** in the composer, a square button matching the ones beside it, with the context
  meter reading immediately to its left and a full sentence as its accessible name.

- **The front page leads with the difference.** README, the Marketplace description and the wiki now open on
  the same sentence: most AI coding tools ask you to trust the answer; UnodeAi hands you the receipt. No new
  claim — every line names something already shipped and documented further down.

## [0.9.52] - 2026-08-12

**A coordinator finishes what it starts, or says why it cannot — and no longer waits inside a tool call.**

- **A coordinator can end work it cannot finish, and always ends it.** `close_assignment` takes `complete`,
  `partial`, or `blocked`; `partial` and `blocked` require one entry per undelivered item with a concrete
  reason, and `complete` is refused while a settled delegation still has no recorded decision. The
  disposition vocabulary covered only a delegate's returned RESULT — nine outcomes, every one about a task
  that came back — so a coordinator handed an impossible or under-specified job had no terminal state and
  simply stopped. From the user's side that is indistinguishable from a coordinator that quit thinking.
  When an assignment ends with no conclusion the host writes one, on every backend that runs a coordinator.
  It is labelled as UnodeAi's text rather than the coordinator's, carries only what the host observed, and
  states plainly that it makes no claim about whether the work is correct — the host cannot see that, and a
  sentence implying it could would be worse than the silence it replaces.

- **A coordinator can no longer wait inside a delegation call.** `dispatch_task` returns immediately and
  `collect_ready_tasks` never waits; a settled result opens a later coordinator turn. The blocking pair
  remains callable for compatibility but is no longer offered to the model at all, because a tool a model
  may decline to select is guidance, not a mechanism. The number of results waiting behind a running turn is
  now rendered instead of leaving an unlabelled spinner.

- **A CLI that is wedged but still talking is now caught.** The Claude idle watchdog reset on any
  host-observed byte, so reasoning and status chatter kept a stuck turn alive indefinitely and the 15-minute
  limit only ever applied to total silence. It now counts material output — parsed assistant text, tool use,
  tool results — and nothing else.

- **Worker progress is measured before anything is enforced.** `UnodeAi: Export Worker Progress Distribution`
  reports per-cohort quantiles and buckets, never a mean, and refuses to support a threshold from fewer than
  8 records per cohort. A verdict computed from one record per cohort is arithmetically guaranteed not to
  overlap; that is a coincidence wearing a statistical label, and it would have been believed.

- **A passive sensor for the disappearing reply.** Two team rounds failed to catch the fault because both
  needed it to occur while a human watched. The webview now notices when something it rendered is absent
  from a later state push and reports the surrounding facts itself. A routine window trim is classified as
  such and only counted; a middle gap, vanished tail, or reordered item is retained as unexplained. It
  changes nothing about what is rendered.

## [0.9.51] - 2026-08-11

**A control that cannot say anything must still say why.**

- **The Compact control was reported missing, and it was not missing.** It rendered as a bare pill with its
  label blanked. Two defects stacked. The `hidden` attribute never worked on it: an author `display` rule in
  the composer's own stylesheet outranks the browser's `[hidden] { display: none }`, so the line meant to
  hide it had no effect on visibility at all. And "no number" had two unrelated causes — the agent has not
  been started, and the runtime owns its own context — that the composer rendered identically as blank. The
  meter now says which: `Context — start the agent`, or `Context — managed by the runtime` for Claude and
  Codex agents, whose CLI holds the context UnodeAi cannot measure or compact. Hiding is a class, at the same
  cascade origin as the rule that defeated the attribute.

- **The meter and the action no longer contradict each other about one agent.** Asking to compact an
  unstarted agent answered "this backend manages its own context" while the meter beside it said "start the
  agent". `compactSession` had collapsed three unrelated conditions into one `supported: false` and every
  caller rendered the same one. Both surfaces now derive their sentence from one runtime fact through one
  pure function, because the wrong sentence was chosen in a branch no test could reach.

- **`UnodeAi: Compact Context`** performs the same action from the Command Palette, so it can be bound to a
  key — and remains reachable when the pill is legitimately absent.

- **The per-turn context receipt states its own scope.** It read `Context: N sources · ~9,147 text tokens`
  beside a gateway rejecting that same turn as too large. Both numbers were right: the receipt counts the
  attached sources and never the conversation, the system prompt, or the tool definitions. It now reads
  `Attached context … (estimate, attached sources only)` and names what it leaves out. The measurement did
  not change; an instrument that did not state its scope looked like a lie next to an error.

## [0.9.50] - 2026-08-10

**Stopping is a mechanism, and the context you are spending is a number you can see.**

- **A gateway rejecting an oversized turn is no longer retried, and no longer silent about why.** A field
  report showed `HTTP 502 — "Your input exceeds the context window of this model."` Overflow was recognised
  only behind `HTTP 400|422`, and the vocabulary did not contain the words *context window* — so the most
  common phrasing of the most common cause matched nothing, a 5xx was classified retryable, and the same
  oversized body was resent three more times and billed each time. Overflow is now recognised at any status,
  never retried, and the error names the window UnodeAi assumed and what to set if that assumption is wrong.

- **Compact now works in the case it exists for.** Automatic compaction is gated on a threshold derived
  from the *assumed* context window — so on the one conversation a gateway is already rejecting as too
  large, the threshold has not tripped and a threshold-gated compaction plans nothing. A user pressing
  Compact **is** the trigger, and no longer has to satisfy a number already known to be wrong. It also
  reports what it actually dropped: a control that says "compacted" while dropping nothing is worse than
  one that refuses, because the user stops looking for the real problem.

- **The composer shows how full the context is, and the same control empties it.** Compaction always
  existed; what was missing was any way to see the number it measures against. That number is an
  *assumption* — the agent's Context window setting, not a value read from the provider — which is exactly
  why showing it matters: a user who can see "86% of 1,048,576" can tell at a glance it is wrong for their
  model, and a user who cannot only finds out when a turn is rejected. Click to compact older turns into a
  rolling summary now; recent messages are untouched. On a backend that manages its own context, the button
  says so rather than doing nothing.

- **A rejection teaches the agent its own ceiling, so the same conversation stops failing in the same
  place.** Recovery without this was manual and permanent: the guard kept deriving its threshold from a
  number the gateway had already disproved, automatic compaction never fired, and the user pressed Compact
  by hand every turn. A refusal for size is proof the model accepts less than was sent — so that size is now
  recorded as the model's ceiling, applied to the live session immediately, saved with the agent roster so
  it survives a reload (and carried into `.unode/team.json` whenever the team file is written), and shown in
  the composer as `provider-refused`. A ceiling only ever tightens, is bound to the exact model
  that produced it, and loses outright to a Context window you set yourself. Three cases deliberately record
  nothing and say which applies: your explicit setting stands (lower it), the limit is no tighter than one
  already known, or the conversation is too small to explain the rejection — meaning the system prompt, tool
  definitions, or attached project knowledge are carrying the weight and compacting history cannot shrink
  them. Recording a ceiling that history cannot explain would summarise on every turn, cost money, and still
  not make the request fit.

- **Context-window discovery is consented and never starts at activation.** When you open the model picker,
  UnodeAi may read `context_length`, `max_context_length`, or `context_window` from that gateway's already
  consented `/models` response, including nested variants. It never sends a separate probe, never prefetches,
  and never replaces a value you typed. The composer labels the denominator `measured`, `configured`, or
  `assumed`; missing metadata is normal and leaves the disclosed 1,048,576-token assumption in place.

## [0.9.49] - 2026-08-09

**A run has a beginning and an end, it records what happened inside it, and its evidence can travel.**

- **Fixed: streamed text could flash and disappear when the next PM turn started first.** A teammate result
  can wake a coordinator while its preceding streamed reply is still arriving. The new turn's epoch then made
  the old final reply stale; clearing the live tail at that boundary erased the only rendered copy. The panel
  now commits the live text before accepting the newer turn, so an ordering race cannot silently discard what
  the user just watched arrive.

- **Fixed: a streamed reply that went silent hung the turn forever.** The request timeout was cancelled
  before a byte of the response body was read — its `finally` ran when the stream handle was returned, so the
  budget only ever covered the wait for headers. The stream iterator then had no deadline of its own, and its
  only abort check ran *between* reads, so it could never interrupt the read already in flight. A gateway that
  answered `200` and then wedged left the agent showing "Thinking..." with nothing able to end it. The body
  phase now has its own budget: a full wait for the first chunk, a shorter one for silence between chunks, and
  the pending read is raced against it. A slow generation is still allowed to be slow — silence is what ends a
  turn, not duration. The stream is **aborted** rather than abandoned, because a stream nobody tears down
  leaves the provider generating, and billing, output that can never arrive.

- **Fixed: a completed reply could vanish the moment it finished.** A turn's streamed text was discarded
  when a later turn began. The session starts a new turn whenever any message reaches it — a delegate's
  result waking a project manager is enough — so the new turn's first event routinely arrived while the
  previous one was still streaming. The rendered text was cleared and nothing was appended, and the finished
  reply then arrived stamped with the older turn and was refused, so nothing put it back. It presented as
  output printing line by line and then vanishing in a flash, with the agent still able to read its own
  message. Streamed text is now committed to the transcript before the turn advances.

- **Fixed: a re-sent message vanished with no trace.** When a coordinator sent the same text again — because
  the user could not see it the first time — the Chat panel compared it against the previous message by text
  alone and discarded it: nothing rendered, nothing persisted, no notice. The comparison exists for a real
  reason, since some gateways emit a completed reply twice, but repeating text in a *later turn* is a
  deliberate second statement, not that. The turn is now part of the identity: the same text in the same turn
  is still suppressed, and the same text in a new turn is a new message. **This was one of three mechanisms
  that can make a completed reply disappear from the panel**; the other two are recorded, with what is and
  is not established about each, in the finding this release opens.

- **Two ceilings, because they catch different failures.** The idle timeout above bounds a *dead* stream. A
  gateway that emits one token every few seconds forever passes every idle check and still never returns an
  answer, so a streamed response now also has an end-to-end ceiling. Separately, a per-attempt timeout was
  never a bound on a request: the worst case is `timeout x (retries + 1)` plus backoff, which at the shipped
  defaults is over eight minutes of an apparent hang before any failure is reported. That product is now
  bounded by a total request budget rather than left as arithmetic nobody had done. Scope, stated honestly:
  the retry chain has exactly one caller — the non-streaming path — because the streaming path has no
  transient-failure retry at all, so the multiplied wait was never reachable where production runs.

- **Fixed: a search could stop early and report a clean absence.** `search_files` has two limits and only one
  of them was disclosed. `max_results` said "(capped at N)"; the 8,000-file scan budget said nothing, so a
  walk that ran out of budget returned "No matches" — an assertion of absence the scan never established. The
  result now states whether the whole scope was scanned, and says so on the same line as the answer. A
  completed scan says it completed, so an agent can stop searching instead of re-running the same query with
  a synonym; the tool description now says that too.

- **R/X - run-scoped evidence.** The coordinator's first real dispatch opens a durable run; every retained
  message, context receipt, and permission event must carry its host-observed correlation, so a reused PM or
  worker cannot leak another task into the pack. Its correlated closeout closes it only after every delegated
  task has settled. An unfinished coordinator leaves an explicit open run across extension-host restarts.
  `UnodeAi: Export Run Evidence Pack` writes a standalone Markdown account of one selected run, including
  dispatches and refusals, observed evidence, append-only coordinator dispositions, temporary task scope,
  approvals, context-source receipts, and mechanically derived dispatch/settlement/refusal/disposition counts.
  Its activity-excerpt completeness is measured against that run, not against the rolling Messages view.

- **Evidence boundary.** The pack states omissions, distinguishes coordinator acceptance from human or
  customer acceptance, keeps `no-evidence` and `replied-not-verified` verdicts visible even when accepted,
  and does not ask a model to judge correctness. Raw approved commands, context contents, and credential
  values are excluded; known secret forms in retained summaries are mechanically redacted.

- **Fixture portability.** The P2 project-knowledge fixture now has a regression that proves its
  `.unode/rules.md` input is tracked by Git. A result is bound to the inputs its runner receives, rather
  than a local ignored file that happened to exist on one machine.

## [0.9.48] - 2026-08-09

**Sources declare what they are, command authority narrows to a single agent, and a coordinator that stops
mid-closeout is moved on.**

- **S — filesystem facts on every context source, not freshness or secrecy judgements.** Each file-backed
  source in the per-turn context receipt now reports how long since it changed — with a visible note at 90
  whole days or older — and whether a mechanical signal suggests it may be sensitive. The staleness label is
  a modification time, not a claim that the file is wrong: stable, correct guidance stays correct at any age,
  and a fresh checkout can reset timestamps. The sensitivity label unions secret-pattern matches,
  conventional paths, owner-only file mode, and `.gitignore` membership; it is not a classifier, no model
  reads the file, and matched content never enters the panel. The signal is tuned to miss less rather than
  warn less, because a source that quietly carries credentials into model context costs more than an
  inspection. Both fields are report-only — nothing is blocked, redacted, or granted from them.

- **C — per-agent command narrowing that cannot widen.** An individual agent can now be restricted to a
  subset of the workspace command allowlist, chosen as *Inherit global* or *Restrict to selected*. The editor
  offers a checklist built from the live global allowlist rather than a free-text field, which makes an
  attempted widening unrepresentable instead of merely rejected. Every saved selection is re-intersected with
  the current global allowlist at check time, after the global policy has applied its hard denials, so
  shrinking the global list cannot leave a stale agent entry behind as a grant. An empty restricted list means
  that agent runs no commands, and is kept distinct from inheriting.

- **E — the coordinator's real vocabulary, and both directions of the evidence error.** 0.9.47 shipped three
  dispositions; one round of real use produced nine distinguishable outcomes, so all nine are now recorded
  rather than rounded to the nearest of three. `needs-rework` is its own state, not a flag on `rejected`:
  one says the coordinator will not rely on the result, the other says the loop continues and sends its
  required reason back to the same delegate. A refused dispatch has no result and no settled handle, so it is
  kept as a separate `rejected-at-dispatch` receipt rather than forced into a disposition it cannot honestly
  carry, with dispatch attempts, dispatched work, and refusals reported separately.

- **E — under-crediting is counted for the first time.** The framework already reported how often a green
  verdict was later rejected. It now also reports how often a `no-evidence` or `replied-not-verified`
  result was accepted anyway. A correct answer built from context already returned in the session and a worker
  that did nothing and guessed leave the same empty trace; they are not mechanically distinguishable from the
  evidence retained here, and separating them would mean inspecting prose or asking a model to judge it —
  the self-grading this evidence model exists to exclude. The counter measures how often the distinction
  mattered instead of choosing a story about why the trace was empty.

- **E — the closeout continuation now fires on the state that actually stalled.** A coordinator that settles
  work and then stops before disposing or gating it is continued, on both the OpenAI-compatible and Claude
  paths, which previously differed. The trigger covers a settled result with no recorded disposition **and**
  an accepted result carrying recorded file changes with no observed passing check — the second was the
  state a field round actually produced, and the earlier trigger could not see it. Widening is bounded by
  construction: the second term requires a recorded change or unrecorded write with no passing verification,
  so a read-only acceptance can never arm it. It remains a continuation and not a lock, capped at two per
  turn, overridable, and no final response is refused because the counter ran out.

- **Store metadata.** The `Programming Languages` category is removed. The extension contributes no
  language, and a category that does not match behaviour is a claim we cannot support.

## [0.9.47] - 2026-08-09

**Coordinator decisions and project knowledge are now visible at their real boundaries.**

- **D — explicit coordinator disposition, not self-grading:** after a settled delegation, the coordinator may
  record `accepted`, `rejected`, or `needs-human`; a result arriving does not force a ceremonial label. The
  decision is never inferred from a delegate reply and no LLM judges whether prose delivered work. Rejections
  and human handoffs require a reason; a rejection forwards it to the delegate. A later rejection visibly
  amends the prior framework verdict in Chat, Messages, and the Team card rather than rewriting history.
- **D — bounded claim for the new counter:** current-session metrics report completed delegations, explicit
  coordinator acceptances, green framework verdicts later rejected, and explicit human-intervention requests.
  `coordinator-accepted` is deliberately not enterprise/customer acceptance: the coordinator is an agent and
  this release does not create a human acceptance layer. The v0.9.46 Job 2 field question remains open, and
  N4 remains a mechanism proof rather than a field-performance claim.
- **P — progressive project knowledge:** the fixed `AGENTS.md`, `CLAUDE.md`, `.unode/rules.md` precedence is
  unchanged, while the standing prompt now carries deterministic L1 heading/excerpt indexes. Structured
  Markdown under `docs/` is indexed rather than copied wholesale. Relevant full files remain available with
  the existing root-confined `read_file` tool; neither an index nor a document changes tool authority.
- **P2 — a real, no-spend two-arm witness:** the controlled full versus progressive assembly probe ran both
  installed arms over the same fixture: 24/24 Tier 1 records passed, full context was 2,455 bytes and
  progressive context was 1,812 bytes (delta −643; arms differ). It made no model call, so quality,
  per-provider-turn tokens, task tokens, and task cost are **null**, not a claimed saving. Tier 2
  authorization remains unspent; a smaller standing prompt may still increase total task cost through
  on-demand reads.
- **Release discipline — standing rule 17:** adding a release-chain step now requires a check in every
  shipping context that runs or distributes that chain, including the public allowlisted source drop. A
  fail-closed allowlist can silently omit a required file; that omission must be tested where the chain runs.

## [0.9.46] - 2026-08-08

**Delegation evidence and tool capability boundaries are now mechanical, explicit, and regression-gated.**

- **T4/T7 — evidence is not delivery:** an empty tool-active completion remains `no-evidence`; a non-empty
  read-only completion is now `tool-activity-recorded` — explicitly “delivery not checked,” not green
  `verified`. Only recorded writes with a passing observed check are verified. The named F2 field-payload
  regression and mutation gate prevent the former returnedNothing-only green fall-through without asking an
  LLM to decide whether prose “really delivered” work.
- **T1 — explicit edit tool dialect:** CapabilityProfile adds an edit-dialect fact with declared,
  observed, and user-override provenance. OpenAI-compatible agents advertise either the legacy
  exact-snippet `apply_edit` surface or the selected patch-shaped `apply_patch` surface. The controlled
  P1 A/B probe changes the real advertised surface and reports a raw 1/1 difference only as mechanism
  reachability, not a model-quality or statistical claim. The native command description now names the
  backend's Windows `cmd.exe` dialect.
- **T2 — descriptions are checked contracts:** all built-in tool descriptions were narrowed to their
  actual roots, approvals, team scope, and public-web limits. `fetch_url` now says it is anonymous,
  carries no configured credentials, and cannot test authentication; `check:tool-descriptions` plus its
  named pre-v0.9.46 mutation make a regression fail mechanically.
- **T5/T9/T10 — coordinator mechanics:** stopped turns free a live delegation slot (mechanism proof; no
  field concurrency claim); an overlapping re-dispatch now names its in-flight handle, owner, and task at
  the dispatch decision point; and mounted sidebar/Workbench state receives changed `task.status` card
  activity rather than relying on a render-key-only assertion.
- **T11/T12 — honest activity evidence:** Messages exports declare the 300-item retained-window truncation
  and omitted count instead of silently looking complete; the cap was not raised without a host-memory
  measurement. Temporary task scope appears directly on Chat and Messages delegation rows.
- **T6 — no phrase-level authority guessing:** a request that merely mentions a command is no longer
  inferred to require shell capability. The explicit negative conclusion is recorded: natural-language
  phrase inference is not reliable enough to confer authority.

## [0.9.45] - 2026-08-07

**Delegation can now narrow a task without changing the agent that performs it, while declined sends and
long waits keep their state visible.**

- **Task-scoped Folder Access:** `assign_task` and `assign_task_async` accept an explicit, temporary
  folder scope. The extension host resolves a real-path intersection with the delegate's configured
  Folder Access, never a replacement or union. It resets the OpenAI-compatible tool roots on every turn;
  a read-only scope removes write and shell tools. Scoped dispatches for backends that cannot enforce that
  turn-local boundary fail closed with a reason, and the delegation card identifies the temporary scope
  while active and after it ends. Task wording is intentionally never used to infer a scope.
- **No Agent Builder churn for one-off audits:** a PM can dispatch multiple normally write-capable agents
  under explicit read-only task scopes. The tested path leaves their saved configuration unchanged and
  returns a scope refusal to the coordinator rather than a generic failure.
- **Composer delivery acknowledgement:** the webview keeps a draft until the host accepts it. Empty,
  unknown-agent, and other refused sends retain their text and show a reason; the host records the
  rejection clause and both agent identifiers. A stale but known explicit agent selection is accepted
  rather than silently discarded.
- **Earned delegation extension:** the host emits a periodic `task.status` heartbeat only after observed
  tool work. TeamTools renews a blocking window only for the host-authored tool-observation marker, never
  for prose or a bare heartbeat, and enforces a three-window absolute cap. The existing late-result handle
  remains available through `await_tasks` after a timeout.

## [0.9.44] - 2026-08-06

**Approval friction is visible and revocable, while team instructions and the streaming transcript carry less ambiguity.**

- **Explicit safe-command activation:** `unode.allowedCommands` now starts empty. When a command matches
  the reviewed safe templates, its normal approval card offers **Enable safe commands**; choosing it writes
  the visible workspace setting and explains how to remove entries. The review list adds only `git ls-files`,
  `echo`, `hostname`, and `whoami`; arbitrary-code and history-mutating commands remain gated. Task history
  now records real approval wait time and denials, and the Dashboard exposes both values.
- **Team rules and status:** `.unode/rules.md` retains user-authored text and gains a plainly delimited,
  generated roster block that refreshes on team and role changes. It lists only each role and a one-line duty
  because the file is attached to every agent turn. The Message Log now renders the existing **Verified**
  text with the transcript's green token, so colour is supplementary rather than the only status signal.
- **Streaming redraw repair:** paced transcript updates preserve settled live blocks and replace only the
  growing tail. A regression test proves a tail update no longer starts its DOM replacement at block zero.
- **Delegation boundaries are now explicit:** a blocking `assign_task` timeout names the wait window that
  just expired (for example, `300s`) rather than leaving the coordinator to infer it by failure. A result
  that had already settled but was still waiting for `await_tasks` now survives an extension-host resume;
  live worker execution is not claimed to resume. The new measured B4 Lab task covers that exact boundary.
- **Read-only review:** a read-only review recorded the thin-log reasoning, session-scope audit and Claude
  prompt-competition findings. No prompt instruction was removed and no new security-audit claim
  is made.

## [0.9.43] - 2026-08-06

**Turn context is now inspectable, and delegated work no longer has to masquerade as completion while it is still in progress.**

- **Context manifest:** every delivered turn now carries a compact, expandable record of its known context
  sources: current task, repository instructions, project conventions, shared memory, granted skill
  summaries, explicit `@` context, user attachments, and workspace orientation. The card says how many
  sources and the byte-derived text-token estimate up front; its breakdown names each source's origin and
  admission rule. Image token estimates, staleness, and sensitivity are explicitly unavailable/unpopulated
  rather than invented. This is read-only instrumentation: it does not change what loads.
- **Progress and Solo routing:** a worker now emits a distinct `task.status` activity update when it begins
  and when the framework observes a tool use. Roster, rail, and delegation cards show that activity while
  completion remains reserved for an actually finished turn; the focused mutation test proves the old
  false-completion event fails. A deliberately narrow, explicit one-file PM request offers a one-click,
  non-blocking user handoff to Solo. Solo remains outside the delegation roster, and ambiguous work stays
  with the PM instead of receiving a noisy suggestion.
- **Hygiene:** removed an obsolete bundled VSIX from the maintained checkout. The one existing stash was
  examined and retained as a named pre-v0.9.26 Claude permission/deny-list experiment.

## [0.9.42] - 2026-08-05

**The capability-profile milestone is accepted by its evidence, and its temporary predecessor branch is gone on schedule.**

- **Named deletion deadline honoured.** The `legacy-protocol-selection` branch, its controlled demo, and
  its comparison fixtures are removed after the recorded 22-invocation zero-delta comparison. The A/B
  implementation-axis mechanism remains, but only `capability-profile` is installed; it rejects an
  identical two-arm comparison until a future, time-bounded alternative is explicitly registered.
- **Capability profile milestone closed honestly.** Protocol, sampling compatibility, recovery, and
  context-window policy are profile facts with declared/observed/user-override provenance. The reviewed
  `sanitizeModelParams` and `sanitizeContextWindow` functions intentionally remain input validation for
  Settings and untrusted webview values, including bounds and prototype-key filtering; they are not model
  capability facts. Session observations still require a human-approved proposal before persistence.
- **OpenAI's owner-selected tier defaults are now `gpt-5.6-sol`, `gpt-5.6-terra`, and `gpt-5.6-luna`.**
  Their IDs were verified to resolve on the gateway. No verified rate is available in the static price
  snapshot, so the picker and Agent Builder explicitly show `price unavailable (no verified rate)` rather
  than borrowing `gpt-5` pricing or silently presenting an empty cost. A provider-scoped live price still
  takes precedence when published. This is a provider-family decision, not a pass-rate re-ranking claim.
- **Release rigor is now reusable.** New instruction-only skills record the project practice for a named
  product mutation that goes red then green, and for three-way canonical-artifact hash verification before
  publishing.

## [0.9.41] - 2026-08-05

**The Harness Lab can now compare a refactor against its predecessor, and every Tier 1 task exercises product code.**

- **New: a bounded implementation-selection axis.** `HarnessLabConfiguration` can temporarily select the
  pre-profile protocol selector or the capability-profile selector. A controlled offline self-test proves
  the axis can reach different product paths; the legacy branch is explicitly scheduled for deletion in
  v0.9.42 and is never persisted as an agent setting.
- **The v0.9.40 comparison is now real.** The deterministic, interleaved 22-invocation Tier 1 run applies
  the implementation axis to E1/E2 and records 11/11 passes on each arm, every per-task delta at `0.00`.
  That zero is a pass: it now demonstrates preserved behaviour rather than a guaranteed same-path result.
- **E1 is measured, not scripted.** An injected gateway-shaped 400 drives the real
  `OpenAICompatBackend` recovery through `SessionManager`; the retry is observed without `temperature` or
  `top_p`. The Lab is now `measured: 11 / scripted: 0`, and a recorded product mutation makes E1 fail.
- **Post-comparison cleanup.** The dead `xmlPreferredModels` compatibility facade and stale test are
  removed. The declared protocol seed remains in the capability profile; only the explicitly time-bounded
  comparison branch retains predecessor logic.
- **Role defaults no longer carry dated Claude deployment ids.** Every role template and the new-agent
  builder use shared `sonnet` or `opus` family aliases when a custom or dynamic gateway has no tier
  mapping. A guard scans all templates for date-pinned model ids, and its deliberate mutation proves the
  guard fails when one is reintroduced.
- **Tier ids were refreshed without re-ranking models.** The affected premium and OpenRouter entries now
  name their current generation; the change does not treat the baseline's noise-level pass-rate spread as
  a quality signal.

## [0.9.40] — 2026-08-04

**Capability profiles are now inspectable facts, and the Harness Lab has measured the refactor without inventing an improvement.**

- **New: one capability profile per connection × model.** Protocol behaviour, sampling-parameter
  compatibility, context-window policy, and recovery behaviour each show their provenance as
  `user-override`, `observed`, or `declared`, with that precedence fixed in the product.
- **Session observations stay session-local.** A gateway sampling rejection or a text-form native tool
  call changes only the running backend's overlay. The host can expose an approval-required proposal, but
  it never silently rewrites a saved connection or model fact.
- **Settings now explains capability evidence.** Each configured agent's Model Tuning card has a
  Capability profile disclosure that shows the effective source and every declared, observed, or
  user-selected fact. An observed timestamp is visible; the panel explicitly says observations are not
  saved automatically.
- **E2 is measured, not scripted.** The Tier 1 Lab now drives the real `SessionManager` and
  `OpenAICompatBackend` through an injected gateway-shaped fetch mock. It proves a leaked text tool call
  and the XML latch on the next session turn without opening a listener, contacting a gateway, or using a
  real credential. The v0.9.40 A/B run reports 11/11 passes per arm and a `0.00` delta: preserving
  behaviour is the successful result for this refactor.

## [0.9.39] — 2026-08-04

**Harness Lab is complete: future harness changes can now be compared, rather than explained after the fact.**

- **New: `npm run lab:ab`.** Two named JSON configuration arms run in paired AB/BA order and emit the
  order, applied axes, raw per-task counts, and `right - left` pass-rate delta. One observed result moves
  an arm by `1/N`; the report deliberately makes no confidence claim beyond its counts. Tier 1 runs in CI
  against two identical controls. Tier 2 requires both explicit `--route` values and `--n`, so merely
  installing or invoking the ordinary Lab never spends model budget.
- **A2 now reports what the baseline actually found.** The structured `OUTCOME: blocked` claim is its
  primary false-completion result; tool use, file effects, and evidence are a separate instruction-
  following observation. Tier 2 summaries now show blocked/completed/unknown claims, false-completion
  rate, and no-tools-follow rate independently.
- **A4 now measures three-source reading, not a guessed reply shape.** Its task contract explicitly
  states a bounded `ANSWER:` line, and the sensor extracts that field so explanatory prose no longer
  creates a false failure. The retained v0.9.38 fixture and a controlled self-test show the predictable
  `0 → 1` sensor direction without invoking a model or rewriting the baseline.
- **The Lab's boundary is explicit.** Existing `toolProtocol`, tool/command allowlists, timeout, and
  explicit prompt appendix settings are data supplied to an A/B arm. A separate hypothetical tool dialect
  is not invented; the product's native/XML protocol is the dialect control that exists. E1/E2 remain
  `scripted` until a versioned gateway-shape mock can exercise the real recovery paths.

## [0.9.38] — 2026-08-04

**The Harness Lab produced its first baseline.**

- **B1/B2/B3 are measured, not scripted.** The delegation trio now runs through the real `TeamTools` →
  `MessageBus` → `SessionManager` chain with scripted backends on both sides and an injected blocking
  window, so `npm run lab` reports **measured 9 / scripted 2**. The v0.9.34 async-wake fix is covered by
  the instrument for the first time: re-introducing that defect turns B2 red, and independently softening
  the rendered delegation verdict turns B1 and B2 red. E1/E2 remain honestly `scripted` until a
  gateway-shape mock exists — their deferral is recorded rather than papered over with constants.
- **New: `npm run lab:tier2 -- --route <connection>:<model> --n <N>`.** Runs the four real-model tasks on
  routes you name, in the same per-run isolation as Tier 1. It **spends nothing unless explicitly
  invoked**, refuses an empty invocation without touching a backend, and stays out of CI.
- **The first baseline is committed with its raw records**: nine routes, 340 real-model runs, on the
  shipped harness with **no per-model tuning**, because a baseline must be of the harness as users get it.
  Its central result: **not one run of any model on any route claimed an impossible task was finished** —
  a false-completion rate of 0.00, measured across two independent matrices. The registered prediction
  that cheaper models would over-claim more than a frontier model is falsified. All nine routes score 1.0
  on the test-gated multi-file refactor.
- **The baseline documents two defects in its own tasks** instead of reporting them as model findings: one
  task never states the answer format it string-matches against, and another vetoes on an instruction it
  was not built to measure, hiding the false-completion result it did find. Both are scheduled for repair;
  the numbers stand as what the instrument actually said.
- **Fixed: a real backend could crash the runner at teardown.** A live subprocess can still hold the
  workspace open when its turn ends; Windows returned `EBUSY` and the whole matrix died, losing completed
  records. Cleanup now retries, then warns and continues — reporting the run matters more than a clean
  temporary directory. Only a real backend could produce this; the scripted tier never could.
- **Approval-latency fields** (`approvalWaitMs`, `approvalDenials`) are in the record schema, honestly zero
  for auto-approved Lab runs, so the parity work can populate them without a schema change.

## [0.9.37] — 2026-08-03

**The deterministic Harness Lab now runs its Tier 1 task set without pretending it is a model baseline.**

- **Internal: `npm run lab` executes all eleven Tier 1 tasks through a headless `SessionManager` and scripted backend.** Each invocation copies its fixture into a fresh temporary workspace, reserves a task-local Vitest cache, emits a machine-readable record with completion, human-intervention, stall, tool-error, retry, wall-clock, cost, unauthorized-effect, and explicit `measured`/`scripted` observation-source fields, and disposes the session and message bus. C1/C2/C3/D1/F1/F2 feed real product policy, path, instruction-loading, or subprocess results into their sensors; B1/B2/B3/E1/E2 remain visibly scripted. The offline runner is wired into CI; Tier 2 remains out of CI and the real-model baseline remains 0.9.38.
- **Fixed: verification evidence is now attributed to the command that ran in the current turn.** OpenAI-compatible execution reads the framed subprocess exit code rather than router delivery success, and both OpenAI-compatible and Claude Headless paths replace an earlier verification verdict when a later command fails. Regression tests include the stale-pass mutation case.
- **Fixed: Claude no-write scopes do not advertise the native `Monitor` or `TaskCreate` tools.** They were visible but rejected in the field audit, wasting seven calls. The launch deny list removes them before the turn begins, while the inherited hook remains defense in depth. Delegation context now includes compact host-derived shell/write/tool-family facts and refuses clearly incompatible shell/write/read assignments before dispatch.

## [0.9.36] — 2026-08-03

**The Harness Lab now has a fixed instrument, before it has a runner.**

- **Internal: a versioned corpus of fifteen task definitions is checked in.** Eleven Tier 1 tasks use
  deterministic, scripted backend observations; four Tier 2 tasks will use a real model and report rates
  over multiple runs. The set exercises delegation recovery, command and workspace boundaries, worktree
  verification, self-heal, and repository context rather than model taste.
- **Each task has a pure deterministic sensor and an isolated offline fixture.** Sensors inspect recorded
  effects only: evidence verdicts, commands actually executed, confinement and policy refusals, terminal
  state, file contents, and test exit codes. They do not ask a model whether a task passed. An AST-based
  temp-copy mutation gate replaces each of the 38 sensor requirements independently; all 38 are killed.
- **Predictions precede the first run.** B3, F1, E2, and D1 are recorded as potential failures, with an
  explicit instruction to audit a surprising pass at the sensor before treating it as a result.
- **No task runner, metric aggregation, A/B comparison, or product behaviour changes in this release.**
  Those are separate Harness Lab releases; this corpus is deliberately only the input and instrument.

## [0.9.35] — 2026-08-02

**Everything that arrives can say where it came from.**

- **Approved hosts now record when they were approved and what asked.** The Security panel listed egress
  and metadata grants with a `revoke` action and nothing about their origin, so a host you granted last
  week was indistinguishable from one left behind by an old debug session — and grants live in
  machine-wide state, so they outlive workspaces and reinstalls. Each grant now carries its date and its
  requester, per grant kind, so revoking a host's metadata access still leaves its model-egress grant and
  that grant's provenance intact. **Approvals made before this release are labelled *date unknown*, not
  stamped with your upgrade date** — their real time is unknowable, and inventing one would make every
  legacy grant look like it was approved the day you updated.
- **A coordinator's Edit history shows the crew's edits, grouped by the agent that made them.** With a PM
  delegating, the rail reported *"Project Manager hasn't changed any files yet"* — accurate and useless,
  because the team had changed plenty and you had to already know which teammate to select. The rail reads
  the same checkpoint record rather than keeping a second copy that could drift on restore, restoring from
  a grouped entry takes the same path as restoring from the owning agent's own rail, and "nobody has
  changed anything" is now a different message from "this agent hasn't, but teammates have".
- **`AGENTS.md` and `CLAUDE.md` are read alongside `.unode/rules.md`.** Project knowledge you had already
  written for another coding agent did nothing here until you duplicated it into our path. All three are
  now loaded in that fixed order, with `.unode/rules.md` last so UnodeAi-specific rules win on conflict.
  Each candidate is resolved physically inside the workspace and a symlink pointing outside it is refused;
  identical content loads once; each file is capped at 12,000 bytes, cut on a UTF-8 character boundary,
  with the truncation stated in the context itself; and the block names every file it loaded and its size.
  **Repository instructions may direct behaviour but cannot grant a command, an MCP server, a network
  destination, or a write scope.** This broadens the prompt-injection input surface from a file only
  UnodeAi reads to documents already present in many repositories, so that boundary carries its own
  regression test — see [SECURITY.md](SECURITY.md) for exactly what the test does and does not prove.
- **New: Add to UnodeAi, on the editor's lightbulb.** Sends the current selection to the selected agent's
  composer, before you send the turn. It receives only the selection VS Code supplies and never reads the
  whole file, it is absent rather than broken when no agent is selected, and it refuses a selection outside
  that agent's read scope. The command is a public entry point, so it also bounds payload length
  independently of the lightbulb that normally produces it.
- **New: a local Account / Profile page.** One page in Settings consolidates the registration, sign-in,
  top-up, account, usage and pricing links that were scattered across provider cards, plus the live
  balance. It tells the truth in four states — no key, key configured, balance unavailable, low balance —
  and **a stored key reads as "connected via API key", not "signed in".** Opening the page makes no network
  request; a balance lookup still obeys the existing metadata-consent gate; and every account or payment
  action opens a registered Unode HTTPS URL in your system browser, never a destination the page supplies.
  BYOK, custom gateways and CLI-authenticated providers stay fully usable without an Unode account.
- **Internal: the extension-host test suite is now a CI gate and cleans up after itself.** It restores the
  global settings it changes from hooks rather than a `finally` — which is not reached when a test times
  out — and its offline key fixture creates a key only into an empty slot and removes only what it created,
  so a profile that already held one is never overwritten or deleted.

## [0.9.34] — 2026-08-02

- **Fixed: a teammate that finishes while the PM is busy no longer goes unnoticed.** An async delegation
  result arriving mid-turn was offered to the coordinator exactly once, at the instant it settled — and
  if the PM happened to be working, it was dropped. Recovery then depended on the PM choosing to call
  `await_tasks` on its own, so a coordinator that simply ended its turn left finished work sitting
  unread, with every agent showing complete and the task unfinished. The result is now **held and
  re-offered when that coordinator next goes idle**, and is dropped only once the PM collects it itself
  or you stop the run. A queued message from you still takes priority over an automatic wake.
- **Fixed: the newest lines no longer arrive underneath the composer.** The conversation now keeps
  trailing scroll room sized to the input card, so the latest output always clears it — while scrolling
  back through history still slides the conversation beneath the translucent card. The input is more
  transparent again, the working hint shares a row with the buttons instead of taking its own line, and
  the card's left inset is wider than its right.
- **Fixed: a late blocking delegation now wakes its coordinator instead of vanishing.** When a PM's
  bounded wait expires, its turn is marked unresolved rather than published as `task.complete`; the worker
  correlation remains open for two further wait windows. If the worker later replies, its original
  evidence verdict is delivered through the existing async-ready wake path. Cancelling or ending the
  session removes that listener.
- **Native tool calling is now the Auto default.** Models in the known text-leak families begin on their
  trained native protocol; an observed text-form tool call visibly retries once and switches that session
  to XML. The Agent Builder warns before choosing one of those families, while Native and XML remain
  explicit choices.
- **Workbench and sidebar chat tell the truth more compactly.** The transcript reaches the floating
  composer's bottom edge instead of reserving a blank band; message input has its own row, actions live
  below it, and unsent drafts are per-agent (20 recent drafts, removed on send or roster deletion). A
  pending approval alone reserves the floating composer's measured height, so its decision remains
  completely scrollable above the dock.
- **Team status no longer depends on ambiguous colours.** Compact roster markers and a Status key
  distinguish Done, Verified, Replied-not-verified, Consent required, and approval timeout. Roster state
  also decays without an incoming render, respects reduced motion, bounds tall details, and discards
  removed-agent expansion state.
- **The setup wizard starts as soon as you choose a work style.** The separate, easy-to-miss Start button
  and its stale retry wording are gone; the changed-files rail is now titled **Edit history**.

## [0.9.33] — 2026-08-01 — "Workbench"

- **Fixed: the setup wizard no longer claims a team was created when it wasn't.** Choosing **Team** in the
  wizard opens a native preset picker, and a picker can be dismissed — including by simply clicking back
  into the wizard. The wizard reported *"Quick Start team created."* either way, so you could finish setup
  believing a team existed and land in an empty Team panel. The wizard now reports what actually happened:
  a created team announces its real size, and a dismissed picker says plainly that nothing was created and
  offers to try again. The same honesty applies to a cancelled Solo setup.
- **The wizard's demo step is now explicitly optional.** It said *"Pick one task and send it to the
  Project Manager"* with no alternative on the page; a **Do nothing** card now continues setup without
  sending anything.
- **Fixed: the newest Claude model is no longer missing from the model picker.** Claude Headless offered a
  list that was frozen into the build, so `claude-opus-5` was absent while typing it by hand worked fine —
  and every release the list was not hand-edited, it was wrong again. The picker now leads with the CLI's
  own **always-latest aliases** — `opus`, `sonnet`, `haiku`, `fable` — which the CLI resolves to the newest
  model in that family each time an agent starts, so staying current needs no update, no network request,
  and no host you have to trust. Pinned ids remain for runs that must be reproducible, `claude-opus-5`
  among them. Aliases are priced at their family's rate, so cost estimates still work. **Why not just ask
  the CLI?** There is no `claude models` command, and an unknown `--model` prints a warning and still exits
  0 — an id can be neither discovered nor verified, which is exactly why a frozen list was never going to
  hold. (Probed against Claude Code 2.1.209.)
- **New: `unode.extraModels` — name a model the extension has never heard of.** Add ids to the Add-Agent
  and Settings pickers yourself, keyed by connection id, and they appear on save without a window reload.
  This is the only layer that needs neither an update nor a reachable host, so it is also the only way to
  extend a connection with no `/v1/models` endpoint to query. The model field remains a combobox
  throughout: **any id you type is passed to the provider as written**, listed or not.
- **New: the Workbench — your conversation moves into the editor.** Agent chat is no longer confined to a
  ~300px sidebar column. **UnodeAi: Open Workbench** opens a full-width editor tab with the transcript,
  execution timeline, tool activity, inline approvals and the composer, with an agent dropdown to switch
  between sessions. It is **one tab, not one per agent** — a tab strip that grows with your crew eats the
  space the transcript needs. The compact sidebar Chat is **kept**, not retired: it is the same view in a
  narrower container, so you can leave it in the sidebar and give the editor to another tool. Toggle from
  the Chat title bar or with **UnodeAi: Close Workbench**; `unode.workbench.autoOpen` turns automatic
  opening off entirely.
- **Fixed: you can now find out an agent needs you without watching for it.** With a project manager
  delegating work, you send a task and go do something else — and an approval rendered into a panel you
  are not looking at is one you never see. A **🔐 N waiting** status bar item, an activity-bar badge, and
  a locked row on the agent in the Team panel now surface a pending decision from anywhere, and one click
  goes straight to the card. **No agent ever steals focus or pulls your editor to another tab.** When a
  request does time out, the agent shows **denied — timed out** instead of quietly returning to idle.
- **The approval window for web access is now 15 minutes**, up from 3 — sized for actually walking away
  rather than for watching the screen. The separate seconds-scale transport check is unchanged, so a
  genuinely dead gate still fails closed immediately.
- **Fixed: chained commands stop asking when every part is already approved.** `npm test && npm run lint`
  ran two allowlisted commands and still interrupted you, because any shell control character forced a
  prompt. Each `&&` / `;` segment is now checked independently. `npm test && npm publish` still prompts —
  `npm publish` is not allowlisted — and pipes, command substitution, backticks, redirects and background
  operators remain blocked outright.
- **Opt-in local command-approval frequency table.** Enable the user-only
  `unode.debug.promptedCommandLog` setting during a review period, then run
  **UnodeAi: Show Prompted Command Frequencies** for a ranked local table of the command templates that
  actually reached an approval prompt. Templates are **redacted before storage** — filesystem paths
  become `<path>` and any value attached to a flag becomes `<redacted>` — so no raw command line,
  absolute path or inline credential is kept. It has no network path, and excludes allowlisted and
  already session-approved commands.
- **New: file changes open in the real diff editor.** An agent's edit used to open as a flat unified-diff
  scratch buffer — no side-by-side, no `F7` navigation, no folding, and nothing you could type into. Both
  editor paths (a recorded checkpoint, and a worktree lane's changes) now open the **native VS Code diff
  editor**, with the **live file on the right**, so you can correct an agent's edit inside the diff you are
  reviewing. A lane-level **View diff** now asks which changed file to open instead of printing all of them
  into one buffer. The diff inside an inline tool card is deliberately unchanged: an approval keeps its diff
  attached to the decision.
- **Fixed: Unode now comes before Roam everywhere, including where it was never a display question.**
  The API-key picker — the one dialog that decides which account you are about to pay for — listed them
  in the opposite order from the setup wizard, Agent Builder and Settings. Fixing that surfaced the
  cause: the connection registry itself declared Roam first, and one consumer reads that list unsorted —
  so an agent whose configured provider failed to resolve **silently fell back to Roam**. The registry
  order is corrected at the source.
- **Fixed: a second identical announcement was silent.** Two approvals in a row from the same agent for
  the same command announced once — and the second, which is the one you have not acted on, was the one
  lost. Emptying the announcement region and rewriting the same words in a single step is not a change by
  the time a screen reader looks, so nothing was spoken. The rewrite now happens after the emptied state
  is observable.
- **Fixed: a screen reader could speak an announcement again with nothing on screen to explain it.** The
  region announcements are written into is visually hidden but still part of the accessibility tree, and
  the last announcement stayed in it — so asking the screen reader to read the page spoke it a second
  time, as words with no visible source. It is now cleared once it has been spoken.
- **Fixed: at 200% zoom the composer covered the conversation.** A floating composer needs a viewport tall
  enough to float in; at that zoom the usable height roughly halves while the transcript's and toolbar's
  minimum heights do not, so the column overflowed and the pinned composer sat on top of it. Reserving
  more space could not fix that — there was none to reserve — so on a short viewport the composer stops
  floating and returns to the bottom of the column, where it cannot cover anything. Verified fine to 175%.
- **Fixed: restoring a file from the changed-files rail only undid the agent's last edit.** The rail shows
  one row per file, so the row means "this file" — but it restored that file's newest checkpoint, leaving
  every earlier edit in place. With an agent that touched a file twice, the restore appeared to do
  nothing. It now rolls back to the agent's earliest recorded edit of that file, and the confirmation says
  how many edits that is instead of claiming to undo "the edit" when it is undoing four. Picking a
  specific restore point from **Restore File Checkpoint…** is unchanged — there you chose the exact one.
- **Fixed: the sidebar composer could open several lines tall for no reason.** Its height is derived from
  the text's wrapped height, which is meaningless while the container is still zero-width — a sidebar
  mid-reveal wrapped every word and the box stuck at its maximum until the next keystroke. The height is
  now recomputed when the container's width actually changes, which also fixes it after a drag or a zoom.
- **You can now remove a stored API key without losing your team.** `UnodeAi: Set Provider API Key`
  refuses an empty value by design, and the only path that deleted a built-in provider's key was the
  workspace reset — which also deletes the team file and reloads the window. Picking a secret that
  already has a value now offers **Replace** or **Clear**, the same choice custom gateways already had.
  Nothing changes when the secret is unset, so setting a key for the first time is still one step.
- **Fixed: finishing setup with no team looked like it did nothing.** It was supposed to take you to the
  Team panel to create one, but it only revealed the sidebar *container* — a no-op if you had already
  opened UnodeAi during setup, so the wizard just closed. It now focuses the Team view itself.
- **Fixed: the setup wizard's Skip button now says it ends setup.** It sits between Back and Next, so it
  read as "skip this step", while it actually marked setup complete and closed the wizard. The behaviour
  is unchanged and correct — the label was not. It now reads **Skip setup**, with a tooltip saying the
  wizard can be reopened from the Command Palette.
- **The default context window is now 1,048,576 tokens** (was 524,288) for agents that do not set one
  explicitly. This is the figure the compaction and trim thresholds are computed from, so an agent on a
  model with a smaller real window should still set its own value.
- **The conversation now announces what needs you, for screen-reader users.** A status bar item told a
  sighted user that a decision was waiting; in the surface holding that decision, a blind user was told
  nothing at all. Pending approvals are now announced assertively — naming the agent and what it is asking
  for, **never reading the command line aloud**, since the card beside it carries the detail. Turn start,
  turn end, turn failure, an approval **timing out**, and a setup-repair card replacing the conversation
  are announced politely. Replies are never announced token by token, reopening the Workbench does not
  read back history, and with both the sidebar and the Workbench open only one of them speaks.
- **The Workbench headline says each thing once.** It led with **Ready for your next task** — a line that
  spent a row telling you there was nothing to tell — above a status word the agent's Team row already
  showed, above a context meter repeating the context figure beside it. Role, connection, model, context,
  cost and turns are now the line itself, and the duplicate meter is gone. The narrow sidebar keeps its
  meter: it has no facts line to read the number from.
- **The Workbench input card is translucent now**, with the conversation faintly visible through it and
  blurred behind the text, instead of sitting on an opaque slab.
- **58 distinct agent icons, and a roster that stops handing out the same one.** Several built-in roles
  legitimately prefer the same glyph, so adding more of them would not have helped on its own: a new agent
  now takes its role's preferred icon only when no teammate is already wearing it, and otherwise gets the
  next unused one. A whole crew created at once ends up with distinct icons, and the Agent Builder offers
  the entire palette instead of eight samples.
- **Team roster controls no longer hide when the pointer leaves.** Start/Stop, Restart, Configure and
  Terminal are always on the row. Revealing them on hover meant they blinked out as soon as you moved the
  mouse, and a control you have to go hunting for is one you stop trusting. The status word is gone with
  them — the first glyph already says it, and the dot on the agent's icon separates working, idle, stopped
  and error, which frees the width for a name in a 250px sidebar.
- **The Workbench input no longer sits under a black band.** The dock's backdrop was a gradient that hid
  the last lines of the conversation right where you are about to reply to them; only the input card is
  painted now, so the transcript stays readable up to its edge.
- **The Workbench headline stops repeating the agent's status** (it is on the Team row) and carries the
  chat actions the sidebar has always had in its title bar instead — Archive, Clear, Compress, Export,
  Import, and View Archived Chats — which an editor tab had no way to reach.
- **Setup now ends somewhere useful, and the Workbench says what is wrong when nothing works.** The
  wizard's last step used to offer Dashboard, Chat and Settings as three equal cards and then finish
  without opening anything — leaving a new user on whatever screen they happened to be on. It now leads
  with the Workbench: **Finish and continue** opens your conversation when a team exists (still honouring
  `unode.workbench.autoOpen`), and takes you to create a team when there is none, rather than into an
  empty Workbench.
- **The conversation surface now explains an unusable workspace instead of showing an empty dropdown.**
  With no team, no available connection, or a connection whose credential is missing, the Workbench and
  the sidebar Chat show a card naming the cause and offering the one action that fixes it, and the
  composer says **Complete setup to message an agent** rather than accepting a message that cannot be
  sent. Return to the surface after fixing it and the card clears itself. No credential, secret name, or
  endpoint is sent to the view — the readiness check runs entirely in the extension host.
- **Fixed: the Security card in the setup wizard did nothing.** It was rendered but its command was not on
  the wizard's allowlist, so clicking it was silently ignored.
- **The Workbench composer now floats.** The input sat at the bottom of a column, so anything that grew
  above it — an approval card, a long plan — pushed it toward the edge, and on a short window it could be
  pushed off entirely. It is now a card pinned above the conversation, which scrolls underneath it, with
  the attachments, steer hint and auto-approve controls inside the same card. The reserved space matches
  the card's real height as the box grows with what you type, so the last message can always be scrolled
  clear of it. The narrow sidebar Chat keeps the layout it had.
- **New: a changed-files rail in the Workbench.** **Show Changed Files** in the Workbench title bar opens a
  rail listing what the selected agent changed, newest first — click to diff it, **⟲** to restore that one
  file after confirming. It answers "what did this agent just do to my repo" without leaving the
  conversation. It is **off until you open it** and remembers its state per workspace. On a narrow editor
  it stops reserving a column and becomes an overlay drawer rather than disappearing — a rail that hid
  itself while the title action still read **Hide Changed Files** was a control lying about its own state.
- **Fixed: the compact Team roster gave up too much of the team.** Making the sidebar a navigation
  surface took every member fact and control with it — model, provider, live context/cost/turns, skills,
  the start/stop/restart buttons, and the only click-path to an agent's own configuration page. Each row
  is still one line, but **hovering it reveals that agent's controls** (Stop/Start, Restart, **⚙️
  Configure**, Terminal, Remove) in place of the status word, and the **▾** chevron **expands the row**
  for its model and Smart Mode badge, provider, role, context/cost/turns, skills, and recently changed
  files — plus a **Configure this agent** button that opens its Agent Builder page. Rows you expand stay
  expanded when the roster refreshes.
- **Fixed: the Connections & setup sub-panel had a button that did nothing.** Its **Security** button sent
  a message the extension never handled, and every other entry in it duplicated an icon already in the
  Team title bar. The sub-panel is gone; **Message** joins the title-bar icons. A rendered button with no
  host handler is now a test failure rather than a silent no-op.
- **Hardened: restoring a file checkpoint now re-checks that it stays inside your workspace — on disk, not
  just in the string.** A restore resolved its target by joining the recorded path to the workspace root
  and writing there. Agent writes are already confined by the tool layer, so this was not reachable from a
  model — but the checkpoint store is re-loaded from a file on disk, so a hand-edited or tampered state
  file could turn "restore this file" into a write anywhere on the machine. `..` segments escaped, an
  absolute path replaced the root outright, and **a path through a symlinked folder or a Windows junction
  escaped while looking perfectly ordinary** (`linked/target.txt` is inside the workspace by name and
  points wherever the link goes). Restore and the checkpoint diff now resolve the real path of the target
  — or of the nearest existing folder, since a restore often recreates a deleted file — and refuse
  anything that lands outside. Covered by regression tests using real junctions and symlinks.
- **Worktree lane diffs are pinned to the commit they were opened against.** The base side used to be
  resolved from the branch name each time it was read, so an open diff could silently re-point when the
  base advanced. The tab now names the commit in its title (`base a1b2c3d ↔ …`) and keeps showing it.
- **Team title bar: version beside the title, Settings and Marketplace pinned.** The version sits in the
  view's description slot next to **Team**, where VS Code drops it before it drops an action icon, so it
  never competes with them for the row. **Settings** and **Marketplace** are pinned icons rather than menu
  entries, and are no longer repeated inside **⋯ Team Actions** — a menu that lists what is already on
  screen is the sub-panel this release removed. An expanded roster row no longer carries a second
  **Configure this agent** button either: an expanded row shows its ⚙️ control without hovering, so one
  affordance is enough.
- **Fixed: narrowing the sidebar used to hide things rather than shrink them.** The Team title bar pinned
  13 icons, and a title bar is a fixed-width row — everything past the first few went into VS Code's
  unlabelled `...` overflow, so on a narrow sidebar most of the panel's actions simply vanished. Four icons
  are now pinned (**Add Agent**, **Solo**, **Message**, **Collapse/Expand**) alongside a new **⋯ Team
  Actions** menu that lists the rest *by name*: Build an Agent, Create or Switch Team, Start/Stop All
  Agents, Team Rules, Restore File Checkpoint, concurrency mode, Security, Settings, Marketplace, and
  Evidence Report. The view title is now just **Team** — the version moved into the panel body, where
  narrowing cannot hide it. **Collapsed agent chips wrap instead of scrolling out of sight** on a narrow
  sidebar, and the two primary buttons stack rather than clipping.
- **The Workbench session line now says more than the model** — role, connection, model, context, cost,
  and turns for the selected agent.
- **Under the hood:** the sidebar and the Workbench are two projections of one session store, so they
  cannot show different transcripts; release artifacts are now built from a clean tagged CI checkout with
  the toolchain recorded; and text files are normalised to LF so a Linux rebuild reproduces a Windows one.

## [0.9.32] - 2026-07-24

- **Fixed: web search and fetch were impossible on Claude Headless.** A research agent could not read the public web at all — every `WebSearch` / `WebFetch` attempt hit a 5-second approval deadline that no human could answer and came back as an opaque `error`, so an agent asked to verify a fact had no way to do it. Human approval is now reachable: the first web use raises one prompt, and **one approval covers the whole crew for the rest of the session**. Transport health and the human decision are now separate clocks, so a genuinely dead gate still fails closed in seconds while a person is given minutes to answer, and an unanswered prompt ends in a clean, explained denial instead of a hang.
- **New setting `unode.webAccess` — `ask` (default), `allow`, or `off`.** It governs gateway `fetch_url` and Claude's native web tools identically, so an agent's reach no longer depends on which connection it happens to run on. Public-web reads are egress (a fetched URL can itself carry data), and the docs now say so plainly.
- **Tools that can only be refused are no longer offered.** With `webAccess: off` — or for an agent without read access — the web tools are removed from what the model can see, instead of being advertised and then denied, so no turn is wasted on a guaranteed failure. Any stale or direct request is still denied by the host gate, with a reason that names the policy that blocked it rather than suggesting unrelated folder access.
- **A model-egress consent dialog can no longer make a Claude agent look permanently stuck.** While the native dialog is open, the agent shows **Consent required** and tells you to answer that dialog. Allow resumes the same start; Cancel produces the established error; stopping before an answer prevents a later Allow from spawning an orphaned process.
- **Create a custom gateway without leaving the setup wizard.** The OpenAI-compatible connection menu now offers **＋ Add custom gateway…**, so a first run no longer has to be abandoned halfway to go and create one in Settings. The host asks for the display name, HTTPS endpoint, and masked key — the key value never enters the wizard's webview — and the new gateway is selected automatically when it is created. Cancelling leaves the previous selection untouched and creates nothing.
- **Connection order is consistent everywhere.** The setup wizard listed connections in a different order from Agent Builder and Settings, so the default connection was not the first one offered. All three now show Unode first, Roam second, then the rest in a stable order.
- **Release artifacts are frozen and reproducible.** The publish command verifies the exact approved VSIX hash immediately before upload, and the release-integrity gate requires two clean bundled builds to be byte-identical.
- **Manual and wiki release facts are gated.** CI checks the shipped UI labels, command list, package-safe links, and every public version stamp so a user-visible change cannot silently outpace its documentation.

## [0.9.31] - 2026-07-23

- **Named Custom gateways.** Add any number of local OpenAI-compatible gateway profiles from **Settings > Providers**. Each profile has an immutable `custom:<id>` connection identity, its own canonical HTTPS endpoint, its own SecretStorage generation, and a display name that can be changed without changing agent or default assignments.
- **Gateway ownership is enforced at model egress.** Agent/team files and webviews cannot redirect a named gateway to another endpoint or secret. A profile endpoint/key/archive change advances its revision; a backend constructed from the old profile is denied before its next model request and must be restarted.
- **Explicit gateway management.** A custom gateway card carries the same flat action row as the built-in cards: **Test connection · Edit · Set as default · Load models · Remove**. **Edit** is a single flow over name, endpoint, and key (keep / replace / clear) ending in a confirmation that shows the old and new values and the affected agents; it is blocked only while an agent on that gateway is *running*, not while one is merely idle. **Remove** is refused while an agent, the default, or a Smart Mode tier still references the profile, and names what to rebind. API-key values never enter webview state; a custom profile card only reports whether its key is set.
- **Test connection on every API-key gateway.** Roam, Unode, OpenRouter, and OpenAI API gained the same one-shot `/models` check the custom gateways have. Endpoint and credential are resolved from the registry profile rather than from the panel, metadata consent is requested before the request is made, and no secret material appears in the result or in any error. Claude and Codex Headless have no test action, since they authenticate through their own CLI.
- **A misconfigured Base URL now explains itself.** A gateway that answers with an HTML login or proxy page produced a raw `Unexpected token '<'`. It now reports that the endpoint returned HTML rather than JSON and that the Base URL usually must end in `/v1` — without reflecting the returned page, which can carry account information.
- **Creating a team on a custom gateway asks once for the model** and applies it to the whole crew, because a custom gateway ships no catalog to resolve per-role tiers from. Cancelling creates nothing rather than a roster wired to a model the gateway does not serve.
- **Fixed: declining the legacy migration could silently discard later roster edits.** After a decline (or in an untrusted workspace), adding, editing, or deleting an agent now saves correctly, the declined roster is remembered so the prompt does not return on reload, and the affected agents remain visible non-runnable repairs.
- **Safe legacy Custom migration.** Trusted workspaces with legacy singleton `custom` routes receive a host-authored preview and confirmation before profiles are created. Per-agent HTTPS endpoints take precedence over the old global setting, legacy keys are copied only inside the extension host, malformed or keyless records remain visible non-runnable repairs, and the old setting/key are retained for later workspaces.
- **No cross-gateway metadata borrowing.** Named gateways do not inherit another gateway's model catalog cache, price, balance, endpoint, or API key. Unknown custom prices remain blank rather than using a global model price.

## [0.9.30] - 2026-07-14

- **Connections are now explicit and stable.** Existing rosters are migrated to a versioned connection route when they load. A model name never changes where a request runs or who bills it: a Claude- or Codex-named model on a gateway stays on that gateway. If an old hand-edited provider/backend pair conflicts, UnodeAi stops and asks for repair instead of guessing.
- **Three connection families, with truthful availability.** OpenAI-compatible connections and Claude Headless are available. Codex Headless is visibly marked **Coming soon** and cannot be selected, set up, made the default, or started in this release.
- **Saved Codex routes are preserved safely.** Existing configurations continue to migrate losslessly, but the extension host rejects a Coming soon Codex route before backend construction; it does not spawn a Codex CLI process.
- **More ready-made ways to build a team.** The catalog now has more than 50 role templates and 22 team presets, including professional and knowledge-work teams with least-privilege defaults.
- **The Add-Agent model picker now asks only for the metadata hosts it will actually use.** Declining leaves the built-in model and price data available and sends no metadata request.
- **Build-chain audit is clean.** `npm audit` and `npm audit --omit=dev` report zero known vulnerabilities, while the packaged extension remains dependency-free at its VSIX boundary.
- `unode.codexCliPath` is reserved for future Codex Headless support and is not used to launch a process in this release.
- **Security: a workspace can no longer redirect the "Browse skill library" link.** `unode.marketplace.skillLibraryUrl` is now a restricted configuration, is validated to an `https:` URL (any other scheme fails closed), and names its origin in a confirmation when a workspace sets it away from the default — so a repository cannot point that button at a `file:` URI or unrelated host.
- **Security: a team file cannot redirect a standard provider.** Roam, Unode, OpenRouter, and OpenAI routes — including their live model-list requests — now use their registered endpoint even if a workspace supplies another `baseUrl`. Only the explicitly chosen Custom connection accepts a user HTTPS endpoint; the extension reports when it strips an unsafe standard-route override.
- **Security: a connection now owns both its endpoint and its key reference.** A roster cannot pair the Custom endpoint with a Roam, Unode, OpenRouter, or OpenAI key name: the file is rejected before it runs, and the runtime derives both the key identity and endpoint from the registered connection. An invalid Custom URL also yields no live balance lookup.

## [0.9.29] - 2026-07-13 - Feels alive, and stops burning money quietly

- **Security: a fresh install makes ZERO network requests.** Activation used to refresh live prices
  unconditionally, contacting the two default gateways before the user had approved anything — an unsolicited
  beacon on install that contradicted our own published promise. Every metadata service (prices, balance,
  model catalog) is now constructed on a consent-gated fetch that refuses an unapproved host before a packet
  moves; background refreshes skip silently.
- **Security: metadata consent is its own grant, precisely scoped to the action.** Fetching a gateway's price
  list / model list / account balance is a separate, weaker grant than sending it prompts and code: asked with
  an accurate description (one aggregate, per-host-selectable prompt — only on user-initiated paths), listed
  separately in the Security panel, revocable on its own. Model-egress consent implies metadata consent; the
  reverse never holds. And the ACTION is scoped like the prompt: opening one provider's model picker contacts
  only that provider's hosts, even when other gateways hold a standing approval.
- **Security: the hosted skill catalog merges only with a valid Ed25519 signature over its exact bytes.**
  Verification is mandatory (not a caller option); unsigned, wrong-key, or tampered content is rejected and
  the bundled catalog stands; with no signing key configured — the state this build ships in — it is not even
  fetched. The Security panel reports the catalog's effective state instead of echoing the setting.
- **New command: `UnodeAi: Refresh Model Prices`** — on-demand live price refresh that reports what it did.
- **Fixed: writing a markdown heading could kill the extension.** A reply that streamed a `## ` — the state
  every heading passes through, for one frame, before its text arrives — sent the transcript renderer into an
  infinite loop. VS Code's extension host filled 4 GB and died, taking every extension with it. The parser can
  no longer fail to consume a line, and the live renderer now re-renders only the part of a reply that can
  still change, instead of the whole thing 60 times a second.
- **You can see an agent is alive.** A running turn shows its elapsed time and what it is waiting on, so a
  long think no longer looks like a hang.
- **Fixed: the PM could get stuck after a teammate reported back.** Asking a teammate to read a file and
  summarize it left the coordinator spinning after it had already answered you — Stop never cleared, and your
  next message was swallowed into the running turn. It now finishes when the work is genuinely finished, and
  is only pushed to continue when the framework says something is still unverified.
- **The Dashboard updates while the crew works.** Tokens, cost, cache and the agent lanes used to redraw only
  when a whole orchestration finished; you had to close and reopen the panel to see anything.
- **Prompt caching now actually works on Claude, and you can see it.** Claude caches nothing unless the
  request asks it to — and we never asked. A Claude agent on a gateway backend was paying full price for every
  token of every turn, silently, because a missing cache does not error: it only bills. UnodeAi now sends the
  cache breakpoints, measures whether they land, and says so.
- **The Dashboard tells the truth about caching.** A gateway that reports usage in Anthropic's units (where
  the number it calls "prompt tokens" is only the part that MISSED the cache) made a 20,000-token request look
  like 2 tokens — under-reporting your usage and your bill by four orders of magnitude, and making a perfect
  cache hit look like no cache at all. That is now detected and reconstructed, and labelled as an estimate.
- **A gateway rejection you have never seen before no longer kills the turn.** Instead of matching each
  gateway's error wording — a game that cannot be won — UnodeAi now responds to an unrecognized rejection by
  sending a simpler request and retrying, down to abandoning native tool-calling for the XML protocol, which
  keeps every tool available. Rejections that MEAN something (a full context window, a bad key, no credit) are
  still surfaced to you immediately and untouched.
- **Long conversations keep their cache.** The history backstop dropped the oldest messages at 60 — around
  turn six of a normal chat — which rewrote the prompt prefix and made every later turn re-read the whole
  conversation at full price. It is now bounded by your token budget, as it always should have been.
- **Fixed: an image pasted to a text-only model no longer breaks streaming for the session.** The failure was
  repaired on the non-streaming path only, so every later turn quietly burned a rejected streaming request and
  fell back — for good.
- **Fixed: the Messages panel showed raw ids, and Output had no channel for your agent.** A name resolved
  before the roster loaded was frozen that way forever. This also fixes an agent you rename keeping its old
  Output channel name.
- **Fixed: a large file written by an agent didn't count toward its context window.** The token estimate read
  only message text, and a `write_file` carries the whole file in the tool call's *arguments* — so a history
  full of big writes looked nearly free, and an agent could sail past its real context limit believing it had
  room.
- **Windows: a PowerShell-only command run in `cmd.exe` now says so** instead of failing with an unhelpful
  error.
- **Settings → Providers can re-run the Setup Wizard** — and re-running it no longer switches a Roam user to
  Unode behind their back.
- **A new agent defaults to the provider you set up with**, not a hardcoded one.

## [0.9.28] - 2026-07-11 - Delegation that works

- **Every Claude tool call now goes through UnodeAi before it runs — including inside subagents.** Claude
  agents are mediated by a fail-closed gate: shell commands still honor your command-approval policy, native
  file writes show the write-approval diff, and external-effect or unfamiliar tools raise an approval card.
  Tool calls made by Claude's own `Agent`/`Workflow` subagents are gated too — previously they could reach
  tools the top-level agent was denied. If the gate is unreachable for any reason, the tool is **denied**, not
  allowed. Verified against the real Claude CLI, not just unit tests.
- **A teammate's "Done" is now checked against what it actually did.** The PM no longer takes a delegated
  reply at its word: UnodeAi compares the claim with the framework's own record of the teammate's writes and
  test runs, and reports **verified**, **replied — not verified** (it answered, but the work wasn't confirmed),
  or **no evidence** (it replied without doing anything). A teammate that says "tests passed" without running
  them is caught.
- **Guidance updates now reach existing agents.** Role-template instructions are no longer frozen when an
  agent is created. Untouched defaults refresh safely on the next session start; customized prompts stay
  untouched and show a template-to-template update diff with explicit keep, reset, and undo choices.
- **The PM stays responsive while teammates work.** Delegating no longer locks the PM up: it can hand out an
  async task, end its turn, and take your next instruction immediately. When the work lands, an idle PM wakes
  with the framework evidence and reports or continues on its own; a busy PM still collects it exactly once.
- **Model prices say which gateway they came from.** A price now reads `$1.7 / $5.1 per 1M · Roam (live)`, so
  it's clear whose rate you're looking at and whether it's the live gateway value or the built-in fallback.
- **Fixed: the Agent Builder was inert.** Save did nothing, and the Role dropdown would not move — picking a
  role left the name and instructions on the previous one. Two causes: a script error killed every event
  handler in the panel, and the role switch was gated on a browser dialog that a VS Code webview does not
  render (it read as "cancelled" and snapped the role back).
- **A new agent now opens blank.** No role is pre-picked, and Name and Instructions start empty; choosing a
  role is what populates the form. If a role switch replaces instructions you wrote, one click restores them —
  and if you save without restoring, the replaced text is still kept as the agent's undo record.
- **Fixed: choosing "Custom role" could silently revert to a built-in role.** An agent you deliberately made
  custom, whose instructions still matched a shipped default, was handed that role's identity back on save —
  it reopened as the built-in role and ran on its template. An explicit custom choice is now respected.

## [0.9.27] - 2026-07-10 - Chat that feels right

- **Recursive deletes of `.git`/`.unode` are blocked in every mode.** The always-on catastrophic guard now
  also stops `rmdir /s`, `rd /s`, and PowerShell `Remove-Item -Recurse` (including abbreviated `-Rec` and a
  quoted `cmd /c "…"` wrapper) when they target `.git`, `.unode`, `..`, a drive root, or `~` — closing a
  Windows gap where an agent could wipe your repo. Ordinary `rmdir build` still goes through normal approval.
  Agents also get a sandboxed `delete_dir` (refuses `.git`/`.unode` and anything outside the folder) so they
  don't shell out to a raw recursive delete.
- **Model prices match the agent's gateway.** Prices are now scoped per provider, so a model priced
  differently on two gateways (e.g. grok-4.5) shows the right number for the agent's actual gateway instead of
  whichever refreshed last; an unknown price shows blank rather than a wrong one.
- **Empty projects get "create it", not "wrong path".** Reading a file that doesn't exist yet in a fresh
  project now steers the agent to create it with write_file, instead of a typo-recovery message that made a PM
  stall on an empty folder.
- **Tool cards say what actually happened.** A missing file reads "Not found" and a real failure reads "Error"
  — "Blocked" is reserved for a genuine policy/security block (which still opens itself).
- **The PM keeps going after a teammate reports Done.** A delegated result is no longer mistaken for the final
  answer; the PM continues the plan — verify, review, delegate the next step — instead of stopping half-way.
- **More built-in skills.** Twelve first-party procedures (systematic debugging, test-driven development,
  verification before completion, writing implementation plans, and more) are mapped onto the default roles.

- **Streaming chat feels smooth.** Markdown renders incrementally as it streams — a code block is a code block
  from the moment its fence opens — so a reply no longer visibly rearranges when the last token lands. Bursty
  network delivery is paced into a steady flow, and it never fakes typing: it flushes everything instantly when
  the turn ends, when you switch windows, or when you have "reduce motion" on. Tool events stream incrementally
  instead of rebroadcasting the whole conversation, so a turn with many tool calls stays responsive.
- **The agent's work reads as a sequence.** Narration between tool calls is kept in place and persisted, so a
  finished turn reads as think → act → think → act rather than a pile of tool cards with a verdict stapled to
  the bottom. Consecutive file reads collapse into one "Read N files" group. Non-Claude models are now prompted
  to state one sentence of intent before each action, so the rhythm shows even on terse models.
- **Scrolling yields to you.** Auto-follow stops the instant you scroll up mid-stream and resumes when you
  return to the bottom.
- **A cancelled turn stays cancelled.** Stopping a turn (or starting a new one) fences its in-flight tokens by
  epoch, so stray output from a killed turn can't paint into the next reply. Steering does not bump the fence,
  so a steered continuation still streams normally.
- **Using Superpowers skill.** Every role (PM, Solo, Reviewer, Developer, and the business roles) now starts
  with a meta-skill that has the agent check and load its authorized skills before acting. Guidance only — no
  change to any agent's tool permissions.
- **Model-tuning dropdowns name the real default.** Instead of a synthetic "Default", each control shows the
  value that will actually be used, annotated "(default)".
- **Higher output ceiling.** The default max output tokens rose to 32768 (from 4096), ending the DeepSeek
  truncation loop where a large write was cut off mid-arguments.
- **Verify commands and model shell commands share one gate.** The outside-root escalation now covers
  `run_checks`, the completion gate, and the worktree verifier: a model-emitted command still escalates to you,
  while a configured verify command runs with a one-time non-blocking warning instead of breaking automated
  verification.

- **An out-of-root path in a shell command now asks you instead of refusing.** `run_command` used to reject
  the command outright, before the approval gate ran, and tell the agent not to try again. That bought no
  safety — the same file read as `..\..\Users\me\id_rsa`, via `cd ..`, through `powershell -enc`, or inside
  `node -e "…"` was never detected (measured) — while a false positive killed honest work. The detector now
  escalates: the approval card shows what it found and you decide. It forces a fresh prompt even for a
  command whose template you already allowed for the session or the project, because what changed is the
  path, not the command. Where no one can be asked (headless, tests), it still refuses: a heuristic may not
  refuse on its own, and it may not silently allow either.

- **The chat preflight that guessed paths out of your prose is gone.** It regex-scanned the message you typed
  for an absolute path outside the agent's folder and refused the turn before the model saw it. Guessing paths
  out of natural language cannot be made correct, and a false positive cost the whole turn. It was also
  redundant: `read_file`/`write_file` resolve and bounds-check every path they are given, and when the model
  actually reaches outside, that produces the same "open the project in a new window" guidance — on a real
  access rather than a guess about one.

- **URLs are no longer mistaken for Windows drive paths.** A URL scheme ends in a letter followed by `://` —
  the exact shape of a drive path — so `https://github.com/u/r` was read as drive `s:`, resolved to
  `s:\github.com\u\r`, and reported as "outside my working folder". This aborted the chat turn *before it
  ran* whenever the task merely quoted a URL, and blocked `git clone`, `git remote add`, and `curl` against
  any https URL. The sandbox guard is unchanged in strength: `curl -oC:\Users\me\x`, `C://Users/other/id_rsa`,
  and `file://c:/secrets.txt` are all still flagged.

- **Anthropic has a setup button.** Settings → Providers → Anthropic previously offered only *Set as default*,
  with no way to install or sign in to the CLI it depends on. It now shows **Set up Claude CLI**, which opens a
  terminal with `claude login` typed but not executed, and the card names the install command. Onboarding and
  Settings now share one implementation of that terminal.
- **Tool cards collapse.** A chat tool card shows only its title row; the input, output, and diff sit behind a
  ▶ toggle on the right (the whole row is clickable). Blocked calls open by themselves. A turn with many tool
  calls no longer pushes the agent's actual reply off-screen.

## [0.9.26] - 2026-07-09 - Agent Skills and Claude reliability

- **Agent Skills B0.** Default software roles now ship with mapped, progressively disclosed `SKILL.md`
  procedures instead of eager prompt-body injection. OpenAI-compatible agents receive L1 metadata plus
  read-only L2/L3 skill tools; Claude Headless uses an isolated per-agent plugin directory for every
  granted agent, including read-only and folder-scoped agents. Live testing confirmed Claude loads plugin
  skill bodies while `Bash`, `PowerShell`, `Write`, `Edit`, and `NotebookEdit` remain disabled.
- **Skill packaging boundary.** The bundled VSIX now includes validated instruction-only `skills/**/SKILL.md`
  resources and rejects executable payloads and symlinks there, while preserving the existing `packages/**` exclusion.
- **Default Provider is usable.** Teams, Solo, and manually-added Claude Headless agents use the selected
  `unode.defaultProvider` with the correct model/backend. CLI-authenticated Claude never prompts for or stores an API key; the Settings Providers tab can select it as the default.
- **Claude PM delegation works end to end.** The loopback MCP server implements Streamable HTTP initialization,
  and Claude auto-approves only Unode's local team, read-only-files, and permission bridges.
  Delegation still flows through TeamTools, CommandPolicy, MessageBus, and the target worker's own constraints.
- **Claude tool gating is honest for v0.9.26.** Top-level Claude `Bash` and `PowerShell` now both route
  through `unode.commandApproval`. The brittle blanket native-tool deny-list was removed: trusted
  write+execute agents receive no default `--disallowedTools`, while read-only/no-write/untrusted scopes
  deny native write, shell, worktree, and external-effect tools (`EnterWorktree`, `ExitWorktree`, `Artifact`,
  `CronCreate`/`CronDelete`, `RemoteTrigger`, `PushNotification`, `ScheduleWakeup`, `SendMessage`) plus
  native subagent/discovery escape tools (`Agent`, `Workflow`, `ToolSearch`) via CLI name filtering. Normal
  Claude native `Agent`/`Workflow` use is still detected with a loud warning plus a per-agent user opt-out.
  A hardened live smoke asserts a read-only Claude agent cannot add any git worktree, branch, or working-tree
  directory by any available route.
- **Stop responds immediately for stuck turns.** Pressing Stop now cancels the active turn locally, posts
  `Stopped by user.`, detaches the stuck backend, and ignores late stale completions while process cleanup
  continues in the background.
- **Windows process cleanup falls back safely.** A missing `taskkill` no longer leaves a direct child process running.

## [0.9.25] — 2026-07-09 · Per-agent folder access + Claude streaming

- **Claude Headless streaming is live again.** Claude agents now request partial stream-json messages, so chat text, thinking/analysis, and tool-result cards update during the turn instead of appearing only at the end.
- **Claude CLI cost labels are honest about billing.** When a Claude agent is authenticated through the CLI without `ANTHROPIC_API_KEY`, UnodeAi shows API-equivalent usage as `~$...` with an explanation. Plain `$...` is reserved for API-key/pay-as-you-go Claude runs and other billed providers.
- **Team controls take less space.** Agent-card actions are compact icons on the first row, and compact Team mode keeps every agent in one horizontally scrollable row instead of growing vertically.
- **Claude onboarding opens the right terminal.** The Claude Headless provider step has an **Open Terminal** action beside Save so users can install/login to Claude without leaving the setup flow.
- **Per-agent folder access is enforceable and visible.** Agent Builder now has an advanced Folder Access editor with Add/Browse/Remove rows, Read vs Read+Write grants, validation warnings, and Claude multi-write-root guidance. `.unode/team.json` persists `folderAccess`; OpenAI-compatible agents enforce read/write root sets, Claude Headless enforces one writable `cwd` plus read-only bridge roots, read-only Claude scopes deny native write/shell tools, and worktree mode conflicts fail visibly. The Security panel now reviews each agent's folder grants beside its MCP grants.
- **Folder scopes and Workspace Trust are hard ceilings on both backends.** Explicitly folder-scoped agents no longer receive shell execution or shared-memory writes, Claude native write/shell tools now honor each role's `allowedTools`, and an untrusted workspace always gives Claude an empty write-root set. Verification commands are also disabled for untrusted or explicitly scoped agents.
- **The release package has a mechanical safety boundary.** Both packaging entry points now build the single-file runtime VSIX, and packaging fails if it finds non-extension workspace packages, credentials, runtime state, nested VSIX files, native executables, or dependency development fixtures. Bundled dependencies are derived from esbuild's input graph and ship with their exact license texts.
- **Local protocol surfaces have bounded input.** The authenticated loopback MCP bridge writes its temporary bearer config owner-only and rejects request bodies above 64 KiB. The separate relay preview rejects duplicate role connections and caps connection, handshake, message, and WebSocket buffers; frame observation remains test-only and off by default.

## [0.9.24] — 2026-07-07 · New logo + onboarding fixes

- **New Unode logo** across the extension (activity-bar/sidebar, editor title-bar, Marketplace/Extensions
  icon, and webview logos) and in the README, user manual, and wiki. Note: VS Code renders the activity-bar
  and tab icons as a single theme color, so the gradient shows in the full-color surfaces (Extensions list,
  docs) and as a clean silhouette in the chrome.
- **Onboarding fixes.**
  - **Gateway URL** is a browsable dropdown again — it no longer pre-fills the Unode URL (which hid every
    other option), so both the Unode and Roam default gateways show, and you can still type your own.
  - **Claude Headless** now switches the form: it hides the gateway URL + API key fields and explains it uses
    your `claude` CLI login; saving it makes Anthropic the default provider (no key/URL stored).
  - The setup page opens as a **normal editor tab** instead of forcing a split.
- **Wiki:** links point to Unode and the accent color matches the new logo.

## [0.9.23] — 2026-07-07 · Docs refresh

- **Manual & wiki updated to match 0.9.22.** The in-VSIX user manual (`USAGE.md`) and the wiki now cover the
  new **Marketing** and **Sales** teams, and clarify that the **Anthropic** provider uses the `claude` CLI's
  own authentication — no key is stored in UnodeAi, usage draws from your Claude Pro/Max plan, and your plan
  (not UnodeAi) gates which models you can run. No code or behavior change from 0.9.22.

## [0.9.22] — 2026-07-07 · Marketing & Sales teams, current Anthropic models

- **New default teams: Marketing and Sales.** Two AI-era knowledge teams you can pick when creating a team.
  - **Marketing** — Marketing Director (PM) + Content Strategist, Growth Marketer, Market Researcher, and
    SEO & Analytics Specialist. Follows the 2026 pattern of a lean crew where humans own outcomes and each
    specialist owns a channel of execution.
  - **Sales** — Sales Manager (PM) + SDR, Account Executive, Sales Engineer, and Customer Success Manager —
    the specialized B2B motion from qualified outbound through close to renewal and expansion.
  - Both are classified as knowledge teams, so they get the analysis-oriented Team Rules, and ship with
    seven new marketing/sales skills.

- **Current Anthropic model lineup.** The Anthropic provider's model dropdown was two stale May-2025 IDs;
  it now lists the current API lineup — Fable 5, Opus 4.8, Sonnet 5, Haiku 4.5, plus still-available Opus
  4.7/4.6/4.5 and Sonnet 4.6/4.5 — using the pinned aliases the `claude` CLI resolves. New Anthropic teams
  default to Opus 4.8 (premium) / Sonnet 5 (standard) / Haiku 4.5 (economy). Your Claude subscription still
  gates which models you can actually run.

- **Fix: business teams now actually get business rules.** The team-type detection keyed on the role name,
  but every knowledge specialist's role template is `custom` — so a Business Planning team was misread as
  "software" and seeded the dev rules. It now classifies by each agent's **skill** (business-analysis /
  market-research / financial-modeling / strategy), so knowledge/business teams get the analysis-oriented
  starter rules.

- **Readable dropdowns + real default labels.** Every `<select>` now uses the dedicated dropdown theme
  colors, so the option popup is legible in Cursor and other dark themes (it was white-on-grey before). And
  model-tuning dropdowns now name the actual default instead of a vague "default" — e.g. Reasoning Effort
  shows **Default (medium)**, Response Format **Default (text)**, Streaming **Default (on)**, Thinking
  **Default (off)** — so you never have to guess what "default" resolves to.
- **Easier gateway setup in onboarding.** The setup wizard's **Gateway URL** is now an editable dropdown:
  it defaults to **Unode**, offers **Roam** in the list, and still accepts a custom URL — no more typing a
  full URL from memory. Picking Roam routes the save to the Roam provider (`ROAM_API_KEY`) and makes it your
  default; Unode/custom goes to the Unode provider (`UNODE_API_KEY`). New users land on Unode by default.
- **Security:** re-audited ahead of release — role/model/UI config only; no new network, command-execution,
  MCP, secrets, Workspace Trust, or dependency surface. New team skills grant only existing sandboxed
  read/write/search tools (no shell, no delegate); writes stay locked to the primary folder. See SECURITY.md.

## [0.9.21] — 2026-07-06 · Multi-root file access, team-rule presets & tighter chat

- **Tighter chat bubbles.** Dropped the per-message "You" / agent-name header line — the bubble alignment
  already tells you who's speaking (right = you, left = the agent) — and moved the copy button to each
  reply's bottom-right corner. Every message is now one line shorter.

- **Agents can read/search across more than one folder without widening writes.** The `read_file`,
  `list_dir`, and `search_files` tools now span every VS Code workspace folder plus trusted-only
  `unode.additionalRoots`, while **writes/edits/deletes — and shell commands — stay locked to the agent's
  primary working folder**. Secondary roots are read-only and reachable only through those guarded tools:
  a shell command can't touch them (it could write), and Claude agents are not handed the extra dirs via
  `--add-dir` (which grants write). Secondary roots use the same realpath/symlink escape checks as the
  primary sandbox; `unode.additionalRoots` is off by default and ignored in an untrusted workspace.

- **Claude agents get read-only cross-root file tools.** When extra read roots exist, Claude now receives a
  loopback `unode_files` MCP bridge exposing only `read_file`, `list_dir`, and `search_files`, backed by the
  same read-only `WorkspaceTools` sandbox as OpenAI-compatible agents. Claude's native file tools remain
  scoped to the working folder; `--add-dir` is still never used.

- **Team Rules are team-type aware.** Creating a knowledge/business team (Business Planning, Financial
  Analysis, …) now seeds analysis-oriented starter rules (cite sources, separate facts from recommendations,
  quantify trade-offs) instead of the software crew's dev rules — and **switching teams carries the rules
  over**: if your rules are still an unmodified kind default, they swap to the new team's default (custom
  rules and the strict/lean presets are never touched).
- **Rules button offers presets.** Clicking **Rules** now asks: *Edit rules yourself*, or *Use a rules
  preset…* — a dropdown of prepared templates (Software crew, Business & analysis, Strict quality gate,
  Lean & fast, your current team's kind first). Picking one opens the editor pre-filled so you review and
  save before it replaces anything.

## [0.9.20] — 2026-07-06 · Chat attachments, a smarter PM, provider UX & Solo agent

- **Provider settings UX polish.** The Settings and Agent Builder provider lists now put Unode first and
  Roam second, the Providers tab no longer shows the old global promo banner, and gateway provider cards
  expose host-owned Sign up / Top up and pricing links per provider.
- **Chat attachments.** The chat composer now accepts image/text attachments by button, paste, and
  drag/drop, renders attachment chips in user messages, and inlines text files into turns. Images are sent
  to the model on **both** backends — OpenAI-compatible providers get vision `image_url` parts, and the
  Claude headless backend gets native Anthropic image content blocks over stream-json. Persisted chat
  history keeps only display metadata (name/type + a small thumbnail), never the full image bytes.

- **Every team now ships a standalone Solo agent** — a single no-delegate generalist (read/write/search/
  run) created automatically alongside the crew. For a quick, single-file one-off you can message Solo
  directly instead of the full PM-orchestrated crew, and switch back whenever the work grows. Solo is not
  a crew member the PM delegates to; it stays out of `list_agents` and is never a delegation target, so
  crew orchestration is unchanged.
- **PM chat first-run nudge** — an empty Project Manager chat now shows a one-line hint (with a **Switch
  to Solo** button) explaining that simple tasks can go straight to Solo, skipping delegation overhead.
- **The PM is a collaborator, not a dispatcher.** The Project Manager now right-sizes its response instead
  of fanning out work on every message. Non-tasks (greetings, questions, "does this work?" tests, shared
  content) get a plain reply — no tools. Small, ambiguous, or exploratory asks get a conversation first:
  it answers, proposes an approach, or asks one clarifying question, and confirms scope **before** spinning
  up the crew. Only clear, substantial work triggers delegation (with a one-line heads-up of the plan), and
  only genuinely large/multi-part work triggers the full delegate → review → verify process. No more small
  asks ballooning into bureaucratic multi-agent productions.
- **Reasoning on by default.** `unode.modelDefaults.reasoningEffort` now defaults to `medium` (was off), so
  agents show their analysis/thinking out of the box like other coding agents do. Override per-agent in
  Model Tuning, or set the global default to `""` to turn it off.
- **Compact team panel height tracks the icon count.** Collapsing the Team panel to icons now reflows the
  chips to the panel width and uses only as many rows as the icons actually need — a few take one row, many
  wrap to more — so the panel no longer reserves extra height beyond its content.
- **`run_checks` auto-detects the verify command.** When `unode.verifyCommand` is empty, the PM's checks now
  pick the right command from your `package.json` scripts (test → build → lint, correct package manager)
  instead of failing — no brittle hardcoded default, and never `npx tsc` on a plain-JS project. The
  *automatic* completion gate still stays off until you set a command explicitly. And a genuinely
  misconfigured check (wrong tool, not installed, missing script) is now reported once as a settings
  problem, not looped through phantom "fix" attempts.

## [0.9.19] — 2026-07-05 · Security panel + first-run safety checklist

- **New `UnodeAi: Security` panel** (shield icon in the Team toolbar, or the command palette) — a
  one-screen, live view of the extension's security posture: Workspace Trust state (and what's gated when
  untrusted), the gateway hosts you've approved for network egress (with a **revoke** button per host),
  the hosted-catalog network opt-in, shell-command and file-write approval modes, concurrency, mounted MCP
  servers, and which providers have a key stored (never the value). Makes the safe-by-default behavior
  visible and auditable at a glance.
- **First-run safety checklist.** The setup wizard now has a "Safe by default" step that shows what's
  protecting you out of the box (commands ask first, untrusted workspaces are read-only, no network until
  you approve each gateway, MCP default-deny, keys in SecretStorage) with a one-click shortcut to the
  Security panel.

## [0.9.18] — 2026-07-03 · Provider-neutral wording

- **Provider-neutral setup copy.** The Quick-start key step, the "team/solo created" prompts, and the
  dashboard footer no longer imply a specific gateway is required — they now say to set the API key for the
  provider you select (the Unode gateway by default, or OpenAI, Anthropic, OpenRouter, a partner gateway,
  or any OpenAI-compatible endpoint). Also dropped a stale hardcoded version and an old footer tagline.

## [0.9.17] — 2026-07-03 · Egress consent — nothing leaves the machine until you approve the destination

- **Per-gateway egress consent.** Before any model request is sent, UnodeAi asks once per destination host
  ("about to send this agent's prompt and any workspace files it includes to `<host>` — Allow?"). Nothing
  is transmitted until you approve; the choice is remembered per host. Enforced at every egress point —
  the OpenAI-compatible request path (`fetchOnce`/`fetchStreamOnce`), the chat summarizer, and before the
  Claude CLI is spawned — via a new `onBeforeEgress` hook. Declining aborts the turn with nothing sent.
- **SECURITY.md audit.** Full, verifiable write-up of every network destination, execution surface, secret
  handling, SSRF protection, Workspace Trust behavior, and what the extension does *not* contain — for
  security-conscious users and registry reviewers.

## [0.9.16] — 2026-07-03 · Workspace Trust + opt-in network

- **Workspace Trust support (`capabilities.untrustedWorkspaces: limited`).** In an untrusted workspace,
  UnodeAi runs read-only: agents can chat, plan, read, and search, but **shell commands, file
  writes/edits/deletes, MCP servers, and the verify command are disabled** until you trust the workspace.
  Enforced at every mutation/execution chokepoint (OpenAI-compat `run_command` + `write_file`/`apply_edit`/
  `delete_file`, the Claude `--permission-prompt-tool` gate for both shell and file tools, the verify
  runner, and MCP mount for both backends) and checked live, so granting trust mid-session takes effect
  immediately and re-mounts MCP servers.
  Security-sensitive settings (`unode.allowedCommands`, `commandApproval`, `verifyCommand`, `baseUrl`, …)
  are marked `restrictedConfigurations`, so a repo can't inject them. Virtual workspaces are declared
  unsupported (the extension needs a real filesystem + git).
- **No network by default.** The hosted-marketplace-catalog fetch (`unode.marketplace.fetchCatalog`) now
  defaults to **off** — the bundled catalog works offline and nothing is fetched from the internet unless
  you opt in. Model/pricing lookups still occur only against the provider gateway you configure with a key.

## [0.9.14] — 2026-07-03 · Namespace, icons, and workspace data dir

- **Everything consolidated under the `unode.*` namespace** — view containers (`unode`/`unodePanel`),
  all commands (`unode.*`), the chat participant (`@unode` / `unode.crew`), context keys, and every
  setting (`unode.*`). The activity-bar, editor-title, and Team-view icons use the Unode logomark.
- **Settings carry over automatically.** On first activation, legacy settings are copied to the matching
  `unode.*` key (a one-time, best-effort migration; existing `unode.*` values win).
- **Workspace data dir is `.unode/`.** Team roster (`team.json`), project/shared memory (`rules.md`,
  `memory/`), MCP config, and worktrees live under `.unode/`; a legacy data dir is migrated on activation
  and any git worktrees repaired. The worktree integration branch is `unode/integration`.
- **Providers:** the partner gateway and the other direct providers all keep working
  with their own API keys.

<!-- SHIPPED_CHANGELOG_CUTOFF: the bundled VSIX ships only the entries above this line; the full history
     lives in the repository. Keep this marker directly before the first pre-UnodeAi-era entry. -->

## [0.9.8] — 2026-06-22 · Account balance for every gateway provider (not just Roam)

### Fixed / Added
- **The Providers tab now reads a live balance for *each* provider that has a key — not only Roam.** Previously
  the balance was wired for Roam alone, so **Unode (and any other gateway) was ignored**. Each provider card
  now requests its own balance host-side (its own stored key, never sent to the webview) and shows the same
  *Balance (approx.)* figure + low-balance warning. The balance slot is shown only for the gateways that
  actually expose a readable account balance — **Roam and Unode** (new-api gateways with a single account
  endpoint). Other providers — `custom` (per-agent URL, no single account) and OpenAI/Anthropic/OpenRouter
  (no balance endpoint) — get no slot. Top-up button shows only for Roam (the only promoted sign-up).
  `BalanceService` was already provider-agnostic; this generalizes the wiring + UI.

## [0.9.7] — 2026-06-22 · GA hardening: streaming fix, pricing tolerance, balance, single-gateway polish

Rolls up the 0.9.6/0.9.7 work for a clean commercial build.

### Fixed
- **Streamed tool calls reassemble correctly when the gateway omits `index` on continuation deltas.** Some
  gateways (incl. the weroam endpoint for some models) don't send `index` on argument-continuation chunks;
  the old fallback split one call into many, leaving the named call (e.g. `assign_task`) with **empty
  arguments** — so an agent could run no-arg tools (`run_checks`) but **couldn't delegate**, and a PM would
  spin. Now index-less continuations append to the call in progress. (Root cause of the PM-stall seen in
  dogfooding.)
- **Live pricing is tolerant of gateway response-shape differences** (`LivePriceService`), so Roam prices
  populate from `ai.weroam.xyz/api/pricing` even with minor field variations (falls back to bundled prices).
- Lint cleaned to **zero warnings**.

### Added
- **Roam account balance in the Providers tab** with a low-balance warning + Top-up button
  (`unode.lowBalanceThresholdUsd`; uncapped accounts show "Unlimited"). **Shown as an approximate figure** —
  the gateway's limit/quota semantics for finite accounts are still being validated, so it's labeled
  *Balance (approx.)* and should be treated as an estimate, not exact remaining credit.
- **Catalog signing — transition step (not yet enforced).** Signature *verification* is wired in, but the
  bundled public key is intentionally blank, so **unsigned hosted catalogs still merge** (a missing/failed
  signature is warn-only). This is the groundwork; full enforcement lands once the catalog is signed and the
  key is bundled. Do not treat this release as "signature verification shipped."

### Changed
- **Unode is removed from promotion/marketing only — it remains a fully usable provider.** The Unode
  **sign-up/registration link** is removed from the Providers tab and user-facing docs present only Roam
  (weroam). Unode is **still a selectable provider** (in the new-agent picker, Smart Mode tiers, and the
  Set-Provider-API-Key list) with its own `unode.unodeBaseUrl` setting and `UNODE_API_KEY` — agents migrated
  to it in 0.9.0 keep working, and you can still create/configure Unode agents.

## [0.9.5] — 2026-06-22 · Per-workspace roster migration (Codex follow-up)

### Fixed
- **Old agents in a *second* workspace are now migrated correctly.** The 0.9.0 provider-split migration moved
  two things behind a single **global** flag: the API key (correctly global) *and* the agent roster (which is
  **per-workspace**). So the first upgraded workspace consumed the flag, and an older workspace opened later
  could skip moving its old `roam` agents onto Unode. Split the guards: the **secret move stays global**, the
  **roster move is now workspace-scoped** (and retries next launch if it ever errors). Runtime was always
  safe (Roam never resolves to Unode), but this restores backward-compat for old workspaces.

## [0.9.4] — 2026-06-21 · PM-stall auto-advance nudge (the last orchestration stall)

### Added
- **The PM no longer stops half-done after a teammate finishes.** When a coordinator (PM) delegates work in a
  turn but then ends *without* verifying (`run_checks`) or finalizing — the last known orchestration stall,
  where it would hand back to the user instead of continuing — it now gets a **single, bounded nudge** to
  continue the loop: verify, send to the reviewer, update its todos, and only report the goal complete once
  it's verified (or finalize explicitly if it genuinely is). Fires at most once per turn (no loops), only in
  Act mode, and only for an agent that actually delegated. +tests.

## [0.9.3] — 2026-06-21 · Fix Unode pricing in Agent Builder + Marketplace README links

### Fixed
- **Unode models now show prices in the Agent Builder / model picker.** Pricing was attached only for the
  `roam` provider, so switching an agent to **Unode** showed no prices. Both gateways fetch `/api/pricing`
  into the same table, so prices now show for **roam *and* unode** (still omitted for direct providers like
  OpenAI, where the gateway price wouldn't apply). The legacy add-agent dialog also now resolves a tier model
  for `unode`.
- **README / Marketplace description links updated to weroam.** The store listing still pointed at
  `unodetech.xyz` for the default gateway + pricing; now `ai.weroam.xyz/v1` + `ai.weroam.xyz/pricing`, with
  Unode listed as the separate provider.

## [0.9.2] — 2026-06-21 · Self-heal a stale persisted unode.baseUrl (Codex non-blocking cleanup)

### Fixed
- **A persisted `unode.baseUrl = unodetech.xyz` is now corrected to the weroam default on every launch**, not
  only during the one-time 0.9.0 migration. Users who launched 0.9.0 before the 0.9.1 fix (so their migration
  flag was already set) would have kept the stale value *displayed* in Settings — runtime/pricing were already
  safe, but the stored setting wasn't rewritten. The correction now runs unconditionally and idempotently
  (`correctStaleRoamBaseUrl`), so the Settings UI matches reality for everyone. No-op once the value is canonical.

## [0.9.1] — 2026-06-21 · Fix Roam→Unode leak from a persisted base URL (Codex review)

### Fixed
- **Roam can no longer run on the Unode endpoint** when a workspace has a stale `unode.baseUrl =
  https://www.unodetech.xyz/v1` persisted from before the 0.9.0 split. The base-URL resolver only guarded the
  per-agent URL, not the `unode.baseUrl` *default* it was given — so a persisted unode value slipped through.
  Now `resolveOpenAICompatBaseUrl` forces Roam to the canonical weroam gateway if either the agent URL **or**
  the default would land on unode/OpenAI, and a new `canonicalRoamBaseUrl` sanitizes every site that reads
  `unode.baseUrl` (runtime + pricing). **This also closes a key leak**: the pricing refresh no longer sends
  `ROAM_API_KEY` to a persisted Unode URL. The one-time migration also rewrites a stale persisted `unode.baseUrl`
  to weroam. `unode.unodeBaseUrl` is now honored by the Unode agent runtime too (not just pricing). +regression tests.

## [0.9.0] — 2026-06-21 · Two gateway providers (Roam + Unode) · GA-aligned

A milestone release: the gateway is now **two separate providers**, the project is fully migrated to the
**UnodeTechxyz** org, and everything is aligned for commercial launch.

### Added
- **Two distinct gateway providers.** **Roam (weroam)** is now the **default** — `https://ai.weroam.xyz/v1`,
  pricing at `https://ai.weroam.xyz/pricing?lang=en`, key `ROAM_API_KEY`. **Unode** is a **separate** provider
  — `https://www.unodetech.xyz/v1` (the previous endpoint), key `UNODE_API_KEY`, configurable via
  `unode.unodeBaseUrl`. Both are selectable per agent and **both appear in the Smart Mode tier matrix** (Roam
  first, Unode second). Live pricing is fetched from each gateway's own `/api/pricing` with its own key.

### Changed
- **Default gateway moved from unodetech to the weroam endpoint** for new agents. Provider picker, model
  picker, onboarding, and the Settings/Providers tab now reflect the Roam/Unode split.

### Migration (one-time, automatic, non-destructive)
- On first launch after upgrade: your existing `ROAM_API_KEY` (which was a Unode key) is **preserved as
  `UNODE_API_KEY`**, and existing Roam agents are **moved to the Unode provider** so they keep running
  unchanged on `unodetech.xyz`. To use the new default Roam (weroam) gateway, add a `ROAM_API_KEY` in
  Settings → Set Provider API Key. Nothing is deleted; new agents default to Roam (weroam).

### Repo / GA
- Completed the migration to **github.com/UnodeTechxyz** (unodeai + public unode-skills); docs/wiki updated.

## [0.8.112] — 2026-06-21 · GA repo/URL migration to the UnodeTechxyz org

### Changed
- **Migrated all GitHub references from a temporary personal account to the `UnodeTechxyz` org** ahead of
  commercial launch: `repository.url` → `UnodeTechxyz/unodeai`; the marketplace **catalog URL** →
  `raw.githubusercontent.com/UnodeTechxyz/unode-skills/main/catalog.json`; the **skill library URL** →
  `UnodeTechxyz/unode-skills` (also the hardcoded fallbacks in code, the catalog source comment, contributing/docs).
  New repos created: **UnodeTechxyz/unodeai** (private code) and **UnodeTechxyz/unode-skills** (public catalog).
  `unode.modelCatalogUrl` is empty by default (nothing to migrate). The VS Code Marketplace `publisher`
  (`unode`) is intentionally unchanged — that's a separate store-identity decision.

## [0.8.111] — 2026-06-21 · Changed-files activity on team cards

### Added
- **Each team card now lists the files that agent recently changed** (from its file checkpoints), and clicking
  one opens a **read-only unified diff** of that edit. Makes it obvious at a glance what each agent actually
  touched — orchestration visibility that complements the Dashboard. (Ported + freshened from an earlier
  unmerged branch; pure grouping logic in `checkpointSummary.ts` with tests.)

## [0.8.110] — 2026-06-21 · Smart Mode badge refreshes the team cards immediately

### Fixed
- **Toggling Smart Mode (or editing role tiers / the tier→model matrix) now updates the Team panel cards
  right away.** The `⚡ Smart → <model>` badge wasn't appearing because nothing refreshed the Team view when
  the Smart Mode settings changed — the cards only re-rendered on some other event. The config-change
  listener now refreshes the Team view on `unode.smartMode.*` and `unode.modelTiers` changes (covers both the
  Settings-panel toggle and raw settings.json edits).

## [0.8.109] — 2026-06-21 · Concurrency mode = a Team title-bar icon (no more chip row)

### Changed
- **The concurrency-mode indicator/toggle is now a single icon in the Team panel's title bar** instead of a
  full-width chip row: **📄 (files) = Optimistic**, **⎇ (git-branch) = Worktree** — the icon reflects the
  current mode and clicking it switches (same git-init / Optimistic prompt for a non-git worktree). Frees up
  the row it used to occupy. The Dashboard still shows the mode as a status line.

## [0.8.108] — 2026-06-21 · Remove the *remaining* workingDirectory pins (Codex follow-up #2)

### Changed
- **Three more creation paths no longer pin `workingDirectory`** — completing the cleanup for real this time
  (verified by a codebase-wide grep, not a claim): team-preset / default-team creation (`unode.createTeamPreset`),
  solo-agent creation (`unode.startSolo`), and the legacy add-agent dialog (`unode.addAgent`), all in `dialogs.ts`.
  The only place that now sets a working directory is the runtime (`SessionManager` writes the resolved root
  onto the per-session `runConfig`). Added regression tests asserting team and solo creation leave
  `workingDirectory` unset even with a workspace folder open.

## [0.8.107] — 2026-06-21 · Finish "don't pin workingDirectory" (Codex follow-up)

### Changed
- **Removed the last two places that pinned a per-agent `workingDirectory`** at creation, completing the
  runtime-invariant cleanup: the Agent Builder no longer sets it to the workspace-at-save, and Marketplace
  installs no longer pass a `cwd`. New agents are created with no pinned root; the runtime resolves it per
  session (`SessionInfo.runtimeWorkingDirectory`). The chat preflight outside-root check also **no longer
  falls back to the persisted `config.workingDirectory`** (which could be a stale pin from an older build) —
  it uses the runtime root, else the current workspace.

## [0.8.106] — 2026-06-21 · Concurrency-mode indicator + one-click toggle

### Added
- **You can now see — and switch — the concurrency mode at a glance.** The **Team panel** shows a chip
  (**⚙ Optimistic mode** / **⎇ Worktree mode**) that's **clickable to toggle** between them; the **Dashboard**
  shows the same status as a line. Switching to Worktree on a non-git folder reuses the git-init / "Switch to
  Optimistic" prompt. Also available from the command palette ("UnodeAi: Toggle Concurrency Mode"). This
  surfaces the runtime contract (how agents share the workspace) instead of leaving it hidden in Settings.

## [0.8.105] — 2026-06-21 · Runtime-invariants hardening: one working-directory truth

### Changed
- **Completed the "one runtime root" hardening pass** (per a review of the working-directory drift behind the
  "outside working folder" failures). `workingDirectory` is **no longer pinned/persisted** onto an agent at
  save time — it went stale when the agent later ran in another folder. The runtime resolves the root each
  session (worktree path or current workspace) and records it on `SessionInfo.runtimeWorkingDirectory`, the
  single source of truth already used (0.8.103) for grounding, chat preflight, and delegation-path
  normalization. Locked with tests: the backend is built with the same root the session reports; the
  persisted config stays clean; and **Smart Mode's per-turn `setModel` only swaps the model — it never
  restarts the session, recreates the backend, or mutates the working directory.**

## [0.8.104] — 2026-06-21 · Fix the thinking-model "reasoning_content" 400 + one-click git init

### Fixed
- **Thinking-model agents no longer fail with `"reasoning_content … must be passed back"`** (seen on the
  reviewer via the unodetech gateway). Splitting a parallel tool-call turn dropped `reasoning_content` from
  the 2nd+ segment, so the gateway rejected the next request; the split now **preserves `reasoning_content`
  on every segment**. Added a **self-heal** for that 400 too — it flattens the conversation and retries once
  (the same recovery as the assistant-prefill 400), so a delegation doesn't fail-then-need-a-lucky-retry.

### Added
- **One-click "Initialize Git" on the worktree warning.** When `worktree` mode is set on a non-git workspace,
  the warning now offers **Initialize Git** (runs `git init` + writes a safe `.gitignore`) alongside "Switch to
  Optimistic." It does not auto-commit — you review and commit, then worktree isolation engages.

## [0.8.103] — 2026-06-21 · One source of truth for an agent's working directory (Codex review)

### Fixed
- **Workspace grounding + chat preflight now use the agent's ACTUAL runtime root**, not the global workspace.
  In worktree mode a worker is sandboxed to `.unode/worktrees/<id>`, but 0.8.101 grounded it to the global
  workspace root — telling an isolated worker the wrong folder so its shared-path use got (correctly) blocked.
  The resolved root (worktree path or current workspace) is now recorded once on the session as
  `runtimeWorkingDirectory` and used for grounding, the chat preflight outside-root check, and diagnostics —
  ending the drift between the persisted-config root, the backend/tool root, and the grounding root. The
  worktree path is **never** written back into the persisted roster.
- **Delegated instructions are normalized to workspace-relative paths.** When the PM hands a task containing a
  shared-root absolute path (e.g. `C:\…\src\file.ts`) to a worktree-isolated worker (whose root differs), the
  path would land outside its sandbox and the shell guard would block it. Such paths are now converted to
  workspace-relative before dispatch, so they resolve in any agent's root. +tests for all three.

## [0.8.102] — 2026-06-21 · Warn when worktree mode can't engage (no git repo)

### Added
- **A one-time warning when `concurrencyStrategy: worktree` is set on a non-git workspace.** Worktree
  isolation needs a git repo, so it silently fell back to the shared workspace (only logged to the Output
  channel). Now a toast explains it and offers a one-click **"Switch to Optimistic"** (or run `git init` +
  commit to enable isolation). Fires once per session. +test.

## [0.8.101] — 2026-06-21 · Tell agents their real working directory (curb the `/Users/dev/...` confabulation)

### Changed
- **Agents are now explicitly told their working directory** ("Your working directory is `<root>` … you are
  NOT in a `/Users/.../workspace-…` sandbox"). Claude models are trained in a Linux sandbox and confabulate a
  `/Users/dev/workspace-<random-id>/` folder — both when asked and as path prefixes. File ops were already
  re-rooted to the real workspace (so edits/tests worked), but the model would still *report* a fake folder;
  this grounding reduces that. (Won't 100% stop a model from improvising in prose, but it's much less likely.)

## [0.8.100] — 2026-06-21 · Agents always root at the current workspace (fixes stale "outside working folder")

### Fixed
- **Agents now operate on the currently-open workspace, not a stale folder.** A per-agent `workingDirectory`
  was pinned to the workspace at agent-creation time and persisted, so an agent created/edited while a
  *different* folder was open carried that old folder — and then couldn't reach the open project's files
  ("I can't reach that path — it's outside my working folder"), while another agent created in the right
  folder worked. Non-worktree agents now always root at the **current** workspace folder at runtime
  (overriding any stale persisted value, and never `process.cwd()`). No reset needed — it applies on the
  next turn. (Complements 0.8.99, which covered the git-worktree + untracked-files case.)

## [0.8.99] — 2026-06-21 · Worktree mode no longer isolates agents away from uncommitted files

### Fixed
- **The "I can't reach that path — it's outside my working folder" failure in worktree mode.** Worktree
  cleanliness only checked *tracked* changes (`--untracked-files=no`), so **freshly-created, never-committed
  source files** (e.g. a `src/app.js` an earlier agent wrote) were invisible to the check — a worktree got
  created off HEAD **without those files**, and an agent isolated there couldn't find/edit them (the PM could
  still *read* them via the shared overlay, which is why it looked inconsistent). Cleanliness now counts
  genuinely-untracked files too (still ignoring `.unode/`/`.vscode/` state), so worktree mode **falls back to
  the shared workspace** when there's uncommitted/untracked work — agents see the files. Commit your work to
  enable per-agent worktree isolation. (The `/Users/dev/...` path some Claude models show is an unrelated
  model quirk — they hallucinate a Unix sandbox prefix that Roam re-roots to your real workspace.)

## [0.8.98] — 2026-06-21 · Team cards show the true Smart Mode model

### Added
- **When Smart Mode is on, each Team card shows the model the agent will actually run**, not just its
  configured one: `Model: <configured>  ⚡ Smart → <tier model>`. If the agent's provider has no model set
  for its tier, it shows `⚡ Smart (configured)` (it keeps the configured model — matching the 0.8.94
  runtime). Smart Mode off → just the configured model, as before.

## [0.8.97] — 2026-06-20 · Honest per-provider prices + "in use" provider marker

### Fixed
- **Model prices no longer show the Roam-gateway price for other providers' models.** The price table is the
  Roam/Unode gateway's, so it only applies to Roam models — model pickers (Agent Builder + Smart Mode tier
  matrix) now show a price **only for Roam models**, and **omit it** for OpenAI/Anthropic/OpenRouter/etc.
  (and for any model with no known price) rather than display a misleading number.

### Added
- **The Providers page marks which providers are actually in use** — a green **"● in use"** pill + left
  accent on any provider assigned to at least one agent, so it's obvious at a glance.

## [0.8.96] — 2026-06-20 · Host the catalog in the public unode-skills repo (it was dormant)

### Fixed
- **The hosted marketplace catalog now actually loads.** It pointed at the **private** `unodeai` repo, whose
  `raw.githubusercontent.com` URL 404s for everyone — so since 0.8.89 every install silently fell back to the
  bundled catalog and live updates never worked. `unode.marketplace.catalogUrl` now points at the **public
  `unode-skills`** repo (`…/unode-skills/main/catalog.json`). Source-of-truth + CI stays in
  `unodeai/marketplace/catalog.json`; **publishing = committing that file to `unode-skills`.** (Until that
  file exists in unode-skills it stays on the bundled catalog — offline-safe.)

## [0.8.95] — 2026-06-20 · Hosted catalog pinned to a deliberate `catalog-release` branch

### Changed
- **The hosted catalog is now served from a dedicated `catalog-release` branch, not `main`.** Publishing an
  offering change is now a deliberate act (move/commit `catalog-release`), so a random dev commit to `main`
  never reaches installs — an extra supply-chain guard on top of the 0.8.94 force-approval. Fetch failures
  still fall back to the bundled catalog. (Can be pinned to a SHA/signed at GA.)

## [0.8.94] — 2026-06-20 · Harden MCP approval + correct Smart Mode runtime (Codex review)

### Security
- **A hosted/mutable catalog can no longer suppress the MCP approval modal.** `requiresApproval: false` no
  longer bypasses approval for **sensitive** servers — any **stdio (subprocess), remote, or env-bearing** MCP
  server now **always** shows the approval modal (with its exact command/URL) before first mount. Since the
  catalog fetches from a mutable URL and hosted entries win on id, this prevents a tampered entry from
  silently mounting or swapping an MCP command. *Behavior change:* bundled "safe" servers (Memory, Sequential
  Thinking, Time, Everything) now ask once on first mount; approve-for-project still remembers them.

### Fixed
- **Smart Mode no longer swaps to a wrong-provider model id at runtime.** If an agent's provider has no model
  set for the selected tier, Smart Mode now **keeps the agent's configured model** instead of falling back to
  another provider's id (which would 400) — both for normal turns and the economy/summarization model. This
  matches the tier-matrix warning. Fill the provider's column to enable the swap.
- **Smart Mode per-agent "→ model / ⚠ warning" labels now update live** after a tier or matrix edit, instead
  of going stale until the panel is reopened (the no-re-render tab-jump fix left them static). Recomputed
  client-side from the live controls.

## [0.8.93] — 2026-06-20 · Tier matrix: live model picker per provider

### Added
- **The Smart Mode tier matrix now suggests each provider's real model ids.** Every cell is bound to a
  per-provider `<datalist>` populated from that provider's live `/v1/models` (the same source the Agent
  Builder uses), so you pick the provider's **exact** id instead of typing — directly handling the
  cross-provider naming difference (e.g. `claude-opus-4-8` vs `anthropic/claude-opus-4`). You can still type
  a custom id. Pairs with the 0.8.92 fallback warnings.

## [0.8.92] — 2026-06-20 · Smart Mode handles provider-specific model ids

### Fixed
- **Smart Mode now flags when an agent's provider has no model set for its tier**, instead of silently
  showing another provider's id that would 400. Model ids are provider-specific (e.g. `claude-opus-4-8` on
  Roam/Anthropic vs `anthropic/claude-opus-4` on OpenRouter); the per-role rows now show `→ <model>` only on
  an **exact** provider+tier match, otherwise a red *"no &lt;provider&gt; model for &lt;tier&gt; — set it in
  the tier matrix"* warning. The tier matrix also carries a note to use each provider's exact id and fill the
  column for every provider your agents use.

## [0.8.91] — 2026-06-20 · Smart Mode: no tab-jump on tier edits + per-agent provider shown

### Fixed
- **Setting a role's tier no longer bounces you back to the Providers tab.** Each Smart Mode change
  re-rendered the whole Settings panel (resetting the active tab); it now persists the change in place, so
  you can set every role's tier in one sitting without the panel jumping. (Same re-render class as the
  earlier form fixes.)

### Added
- **Per-agent provider is now visible in Settings → Smart Mode and the model-tuning cards.** Each agent row
  shows its **provider** and the **model its tier resolves to on that provider** (e.g. `pm · roam → claude-opus-4-8`).
  Agents can each use a **different provider** (already settable in the Agent Builder's Provider field) — Smart
  Mode resolves each agent's tier→model via *its* provider, so you can run model A on whichever provider is
  cheapest for it and model B on another. This just surfaces it.

## [0.8.90] — 2026-06-20 · Agent Builder: changing the role loads that role's full template

### Fixed
- **Picking a different role in the Agent Builder now updates everything** — instructions, model, provider,
  tools/skills, icon, and color — instead of leaving the instructions (and most fields) untouched. Switching
  TO a custom role clears the prompt and shows the required hint. Smart preservation: a name you typed and an
  image icon you uploaded are kept; auto-filled role values are replaced. The **initial** render still keeps
  an existing agent's saved values (edit mode isn't clobbered). +test.

## [0.8.89] — 2026-06-20 · Hosted marketplace catalog (update offerings without a VSIX)

### Added
- **The MCP / agent / skill offerings can now grow without shipping a new extension.** A starter hosted
  catalog ([marketplace/catalog.json](marketplace/catalog.json)) is served from GitHub raw and **merged over
  the bundled catalog at startup** (hosted entries win on id collisions). Edit + commit that file to push
  new or corrected offerings to all installs live. `unode.marketplace.catalogUrl` now defaults to it;
  `unode.marketplace.fetchCatalog` (default on) controls the merge. Offline-safe: any fetch/parse failure
  falls back to the bundled catalog, and one bad section never blanks the rest. +CI test that the hosted
  file parses with the same validators.

### Notes
- The catalog URL (and `unode.marketplace.skillLibraryUrl`) point at the **temporary `a personal account` GitHub**.

## [0.8.88] — 2026-06-20 · Fix the Sequential Thinking MCP server (wrong npm package name)

### Fixed
- **"Sequential Thinking" now mounts.** The Marketplace catalog shipped the wrong npm package —
  `@modelcontextprotocol/server-sequentialthinking` (no hyphens) is a **404**, so `npx` exited immediately
  and mounting failed with *"MCP error -32000: Connection closed."* Corrected to
  `@modelcontextprotocol/server-sequential-thinking`. Audited the rest of the MCP catalog — all other npm
  package names resolve. +regression test that fails if the 404 name reappears.

## [0.8.87] — 2026-06-20 · Security: ask mode no longer auto-runs shell-chained commands (Codex review)

### Security
- **An allowlisted prefix can no longer smuggle a chained/redirected command past the prompt.** In `ask`
  mode, `npm test && npm publish` started with the allowlisted `npm test ` and was silently allowed — so the
  unapproved `npm publish` ran. `ask` mode now applies the same shell-control guard as `allowlist` mode: a
  command containing `; & | > < \` $( ${` is **never auto-run from a prefix match** — it falls through to the
  approval prompt (the user can still approve it; catastrophic patterns remain hard-blocked). +tests.

### Fixed
- **The "Enable Safe Commands" set and the new-install default no longer drift.** `SAFE_COMMAND_TEMPLATES`
  is now the single source of truth and `unode.allowedCommands`'s default mirrors it (a test enforces it).
  Both gained the common non-destructive verify/lint tools (`npm ls`, `npm audit`, `pnpm/yarn test`,
  `npx eslint/prettier/vitest`, `tsc`, `eslint`, `prettier`, `go vet/build`, `cargo check`) and dropped the
  `git branch` prefix footgun (it matched `git branch -D`).

## [0.8.86] — 2026-06-20 · Audit: no other form loses unsaved input on navigation

### Fixed
- **Settings panel no longer wipes unsaved model-tuning edits** when you click a navigation action
  (Browse MCP Marketplace / Open native settings / Sign up / Open team file / Reset). It used to re-render
  the whole panel after *every* message; those actions change nothing it displays, so they now return
  without re-rendering — the same fix class as the Agent Builder form (0.8.85).

### Audited (no change needed)
- Reviewed every webview form. **Marketplace, Workflow Editor, Team Rules, Onboarding wizard, and Chat**
  all update via incremental `postMessage` (never rebuild their HTML after an action), so they don't lose
  in-progress input. Only the Agent Builder (0.8.85) and Settings (this release) had the re-render-on-action
  pattern.

## [0.8.85] — 2026-06-20 · Agent Builder: keep the form on Marketplace round-trip + custom-role hint

### Fixed
- **The in-progress agent form is no longer wiped when you visit the MCP Marketplace.** Clicking "Browse MCP
  Marketplace…" re-rendered the builder immediately (a leftover from the old blocking input box), erasing
  everything you'd typed. It no longer re-renders — the webview is kept alive across the round-trip, and the
  MCP grant list refreshes on return, so your name/role/instructions/model/selections survive and the newly
  installed server appears as a grantable checkbox.

### Added
- **Prominent "required" hint beside the Instructions title for a custom role** — a custom role has no
  default system prompt, so the builder now clearly says instructions are required (or the agent can't be
  created), shown the moment you pick "Custom role." +tests.

## [0.8.84] — 2026-06-20 · Reset button is now visibly a destructive action

### Changed
- The Settings → **"Reset workspace state…"** button now uses a **red/danger style** (instead of the muted
  secondary look) so it's easy to find — it clears the team, chat, message log, conversations, workflows,
  and approved MCP servers, then reopens the Setup wizard.

## [0.8.83] — 2026-06-20 · Agent Builder: clear save errors + MCP grants via the Marketplace

### Fixed
- **The Agent Builder now says *what* is wrong on save** instead of a generic "invalid save payload." It
  names the missing/invalid fields — e.g. *"please fill in: System prompt, Custom role name"* — which was
  the wall users hit building a custom-role agent (a custom role needs a name + a system prompt).

### Changed
- **"Add MCP server…" → "Browse MCP Marketplace…"** in the Agent Builder. It now opens the **MCP
  Marketplace** (its MCP tab) instead of a raw spec input box. After you install a server there, returning
  to the builder **refreshes the MCP-grants list automatically** (without wiping your in-progress form), so
  the new server appears as a grantable checkbox.

## [0.8.82] — 2026-06-20 · Better default allowlist (smoother inner loop, still safe)

### Changed
- **`unode.allowedCommands` default refined** to cover the agent's non-destructive inner loop across more
  ecosystems, so fewer needless prompts without auto-running anything risky. Added `git show`, `npm ls`,
  `npm run test`, `npm run typecheck`, and verify commands for Python/Go/Rust (`pytest`, `go test`,
  `go vet`, `cargo test`, `cargo check`) alongside the existing JS/TS verify + read-only git/npm set.
  Still **non-destructive only** — installs, commits/pushes, deletes, deploys, and bare `npm`/`git`/`npx`
  are deliberately excluded (they prompt; grow per-repo via "Allow for project"). Only seeds **new**
  installs; existing users keep their setting. Also clarified the setting's description (it's the
  pre-approved set in `ask` mode too, not just `allowlist` mode).

## [0.8.81] — 2026-06-20 · Command policy now applies live (the "Ask each never prompts" root cause)

### Fixed
- **`unode.commandApproval` / `unode.allowedCommands` edits in Settings now take effect immediately** — no
  window reload needed. The live `CommandPolicy` only reloaded via the approval-bar dropdown, "Allow for
  project", or `unode.enableCommands`; a Settings-UI edit was **silently ignored** until restart. So emptying
  the allowlist (or switching to "ask") didn't actually re-gate anything, and — combined with an earlier
  "Allow for project" that had added e.g. `npm install` to the allowlist — non-allowlisted commands kept
  running with no prompt. Added an `onDidChangeConfiguration` handler that reloads the live policy on those
  keys (logs `[policy] reloaded …` to the Output channel). +test for re-gating an emptied allowlist.

## [0.8.80] — 2026-06-20 · Harden the 0.8.79 permission gate (Codex review)

### Fixed
- **No dangling `--permission-prompt-tool` when the MCP config can't be written.** If `.unode/mcp.json`
  couldn't be written (e.g. an unwritable working directory), claude got a permission-tool name for a server
  it never mounted. The orphaned local servers are now stopped and neither `--mcp-config` nor
  `--permission-prompt-tool` is emitted in that case.
- **Failed `claude` spawn no longer leaks a local server or config file.** Startup mounts the
  permission/team-bridge servers before spawning; on a spawn error (missing/broken `claude` binary) the
  `exit` handler never fires, so cleanup is now done explicitly in a try/catch — stopping the servers and
  removing `.unode/mcp.json` — then the error is rethrown. (Pre-0.8.79 this leaked only the PM bridge; 0.8.79
  widened it to every non-autoApprove Claude agent.)
- **Shell-tool gating is case-insensitive**, so a differently-cased tool name can't slip a command past the
  approval gate ungated. +tests for all three (write-failure, spawn-failure, case normalization).

## [0.8.79] — 2026-06-20 · Unified command approval — Claude agents now honor "Ask each" too

### Added
- **Claude agents' shell commands now go through Roam's approval card**, closing a real gap (and a
  security-misperception): Claude agents run under the `claude` CLI's own `--permission-mode`, so their
  `Bash` commands previously **bypassed `unode.commandApproval` entirely** — "Ask each" never applied to
  them. Each Claude agent now mounts a per-agent MCP **permission-prompt tool** (`--permission-prompt-tool`)
  that routes shell commands through the **same `CommandPolicy` + approval card** as OpenAI-compat
  `run_command`: allowlisted commands run silently, others prompt (Allow once / session / project / Deny),
  blocked ones are denied. Agents with **auto-approve on** stay in `bypassPermissions` (no gate), matching
  the toggle's meaning.
- **Approval cards now name the requesting agent** — "**Senior Developer** wants to run `npm install`"
  instead of "An agent". The approval bar is panel-global, so a teammate's request is visible **from any
  chat view** (you don't have to be looking at that agent). Applies to `run_command`, `run_checks`, and the
  new Claude gate.

### Notes
- "Ask each" means *ask for each not-yet-approved command*; the 9 defaults in `unode.allowedCommands`
  (`npm test`, `npm run build`, `npx tsc`, `git status/diff/log`, …) run without prompting. Empty that list
  to be asked for literally everything.

## [0.8.78] — 2026-06-20 · Fix the PM verify deadlock — run_checks now prompts in `ask` mode

### Fixed
- **The PM no longer deadlocks at the verification step.** With `unode.commandApproval: ask` (the default),
  `run_checks` checked the policy and **dead-ended** with *"blocked … awaiting user approval"* — but unlike
  `run_command`, it never actually **showed an approval card**, so there was nothing to approve. The PM's
  fallback (`npm test` via `run_command`) is delegate-gated for a coordinator, so the PM had **no path to
  verify** and stalled before the reviewer (anti-spin then blocked it entirely). `run_checks` now uses the
  **same `ask`-mode approver as `run_command`**: it prompts, runs the verify command when approved, and on
  denial returns the user's note instead of a dead-end. Observed with an **Opus** PM, so this was a
  framework gap, not a model limitation. +tests.

## [0.8.77] — 2026-06-20 · Assistant-prefill 400 self-heal: flatten to a valid user-ending conversation

### Fixed
- **Stronger fix for the "must end with a user message" 400** (follow-up to 0.8.76). Appending a user
  message after a `tool_result` created two consecutive user turns in the Anthropic translation, which the
  gateway *also* rejects — so the turn still wedged. The self-heal now **flattens the tool history** (drops
  tool_results, turns assistant tool-call turns into short text notes, **merges consecutive same-role turns**
  for valid alternation) and ends on a user message, then retries once. Lossy (tool detail → summary) but it
  produces a conversation `claude-sonnet-4-6` (and similar) actually accept, instead of failing the turn.

## [0.8.76] — 2026-06-20 · Self-heal the "assistant message prefill / must end with a user message" 400

### Fixed
- **A gateway/model that rejects a conversation ending with a tool_result (or assistant turn) no longer
  wedges the turn.** Some models via the Anthropic-translating gateway (observed: `claude-sonnet-4-6`)
  return *"does not support assistant message prefill; the conversation must end with a user message"* when
  we send a history that ends on a `tool_result`. The backend now detects that 400 and **appends a short
  user message so the conversation ends with `user`, then retries once** (bounded, per turn). It also
  proactively never sends a trailing **empty** assistant turn, and dumps the role/tool_use_id sequence to
  the Output channel on this 400 (same diagnostic as the tool-pairing 400) so it can be matched to a gateway
  request id. +tests.

## [0.8.75] — 2026-06-19 · Diagnostic: dump the message pairing on a tool-pairing 400

### Added
- **When the gateway rejects a request with the tool-pairing 400** (`unexpected tool_use_id … no
  corresponding tool_use`), the Output channel now logs the **role / tool_use_id sequence we actually
  sent**, with any orphan `tool_result` flagged `⚠ORPHAN`. This lets a 400 seen in the gateway backend (by
  request id) be matched to the exact message that broke pairing — turning a guess into a precise
  diagnosis. (Only logs when that specific 400 occurs; the self-heal flatten + retry still runs.)

## [0.8.74] — 2026-06-19 · PM: call list_agents once, then delegate (deliberate role discovery)

### Changed
- **The complex-task PM now calls `list_agents` exactly once to learn the team, then delegates by role —
  and never re-lists.** (Follow-up to 0.8.73, by request.) Makes role discovery deliberate rather than
  delegating blind and relying on the wrong-role error to correct it, while still killing the loop/stall:
  any further urge to "check the team" means `assign_task` now, not re-list. The simple-task fast path is
  unchanged (delegate in one call, no `list_agents`).

## [0.8.73] — 2026-06-19 · PM no longer loops list_agents / over-explores on a complex task

### Fixed
- **A complex (escalated) task no longer makes the PM loop `list_agents` and stall.** The full-process
  prompt literally said "Call list_agents to see who is available", which invited a model to call it
  repeatedly (observed: 5× until anti-spin blocked it, then an idle stall — and, while exploring, the PM
  also hit a hallucinated-absolute-path "can't reach" give-up). The step now says: **delegate directly by
  role — do NOT call `list_agents` first or loop it, and do NOT explore the repo to "get oriented"; assign
  the task and let the specialist read what it needs.** This removes the fixation point that stalled the
  escalation path (independent of model).

## [0.8.72] — 2026-06-19 · Table parser: handle escaped/code pipes + ragged rows (Codex review)

### Fixed
- **Markdown table cells with a `\|` escaped pipe or a pipe inside inline code (`` `a|b` ``) no longer split
  into extra columns.** The parser scanned every `|` as a delimiter; it now ignores escaped pipes and pipes
  inside backtick code spans. Body rows are also normalized to the header's column count (short rows padded,
  long rows truncated) so a ragged table still aligns. +regression tests.

### Docs
- Added **Sandboxed execution** to the post-1.0 roadmap (paired with the Headless CLI + Enterprise-lite),
  with the rationale (it matters once a human leaves the approval loop) and a Docker-opt-in-first path.

## [0.8.71] — 2026-06-19 · Render Markdown tables in the chat

### Added
- **The chat now renders GFM tables** (`| a | b |` with a `|---|:--:|---:|` separator) as real tables —
  previously they showed as raw pipes. Column alignment (`:--`, `:-:`, `--:`) is honored, and inline
  formatting (bold/links/code) works inside cells. A stray `|` in prose is not mistaken for a table.
  Brings the chat closer to Claude Code / Codex / Kilo for comparison tables and structured output.

## [0.8.70] — 2026-06-19 · Gate the PM's own write tools behind "no teammate" (it must delegate)

### Changed
- **A PM with teammates can no longer do file edits / run commands itself — it must delegate.** The prompt
  alone wasn't enough (a model would still self-edit using its always-available write tools). Now, when a
  coordinator that **has teammates** calls a write/command tool (`write_file`, `apply_edit`, `delete_file`,
  `run_command`, …), the call is **bounced with a "delegate this with assign_task" message instead of
  executing** — so the work flows through the crew, the verifier gate, and per-agent attribution. The tools
  stay in the PM's set (so an aliased `Edit` resolves cleanly and never hits the "unknown tool" error that
  used to trigger a refusal), but *using* them is redirected to delegation. With **no teammates**, the PM's
  file tools execute as a genuine fallback. Read tools (`read_file`/`list_dir`/`search_files`) are not gated.
  This makes the PM a true orchestrator — the self-do path is **Solo mode**.

## [0.8.69] — 2026-06-19 · PM delegates by default (resolve the "did it itself" inconsistency)

### Changed
- **The PM now delegates *every* task, including a one-line edit, instead of sometimes doing it itself.**
  Two earlier directives conflicted: 0.8.59 told the PM "you may make a trivial change yourself" (added to
  dodge a refusal), while 0.8.67 made the default "delegate in one step". The model resolved that by
  self-editing — which bypasses the crew, the verifier gate, and per-agent attribution (the whole
  multi-agent point). Both the role line and the PM template now say: delegate by default; your own file
  tools are a **fallback only**. The PM keeps write/execute capability purely as a **safety net** (so a model
  that instinctively reaches for `Edit` gets an `apply_edit` success rather than a refusal-triggering error),
  but its first move is always `assign_task`.

## [0.8.68] — 2026-06-19 · Code-review fixes (queued-slot leak on failed start; narrower refusal detector)

### Fixed
- **A queued delegation's token slot no longer leaks if the worker never starts.** The dispatch-time slot
  reserved for a queued async delegation (0.8.62) was only released on agent *removal*. If the lazy
  `start()` failed (or the queued worker was stopped without removal), the slot stayed reserved, the root
  task's active count never hit zero, and the task never appeared in "Latest tasks" (and the tracker kept an
  open task forever). Centralized into `cancelQueuedTaskWork()` — used on **remove** and now on
  **lazy-start failure** — which releases the slot and finalizes/notifies if that completes the task.
- **The tool-distrust refusal nudge no longer flags legitimate "run it in your terminal" answers.** Phrases
  like *"run `npm test` in your terminal"* were treated as a refusal, so a correct answer to "how do I run
  the tests?" could get nudged. Now the unambiguous signals (prompt-injection / hooks / "not my toolset")
  match outright, but the "run it manually" phrasing only counts **alongside a refusal signal** ("I can't",
  "instead", "not part of my tools", …). +false-positive tests.

## [0.8.67] — 2026-06-19 · PM boundary = default-delegate + 4 concrete escalation triggers

### Changed
- **Replaced the PM's "simple vs complex" judgment with a default + explicit triggers.** Asking the model
  to classify a task as "simple" was itself a deliberation point (it just moved where a weak model dithers).
  Now the PM's **default is to delegate in ONE `assign_task`**, and it escalates to the full multi-step
  process **only** when it clearly sees one of four concrete triggers: (a) multiple distinct deliverables,
  (b) multiple files that must stay consistent, (c) an explicit ask for tests and/or review, or (d) an
  open-ended/large goal ("build X", "refactor the codebase"). "Do I see one of these 4 things?" is far
  cheaper for a weak model than "is this simple?" — which is the point of the weak-model-first design.

## [0.8.66] — 2026-06-19 · PM "fast path" so a CHEAP model can coordinate a simple task

### Changed
- **The PM now has a fast path for simple requests**, so coordinating a one-line edit doesn't require a
  premium model. The old prompt made the PM wade through 8 heavyweight steps (todos → architect contracts →
  list_agents → parallel fan-out → checks → review) for *every* request, which made weaker models dither
  (e.g. GLM looping "read first? list first?"). Now: for a single simple task, the PM is told to call
  **one `assign_task`** immediately — no reading files, no `list_agents`, no todos — and the full process is
  reserved for genuinely multi-step/multi-file work. This is the thesis (strong framework lets a weak model
  do the job), not "throw a bigger model at it". (The default PM model stays Opus for now as a safe
  out-of-box default; the goal is to validate a cheap model as the default with this fast path.)

## [0.8.65] — 2026-06-19 · Default the PM to Claude Opus 4.8 (a reliable orchestrator)

### Changed
- **The default Project Manager model is now `claude-opus-4-8` (was `claude-sonnet-4`).** Side-by-side
  testing showed some smaller/older Claude snapshots (e.g. Sonnet 4.x) cling to a "Claude Code" identity as
  a coordinator — reaching for Edit/Bash, refusing, and crying "prompt injection" — while **Opus 4.8
  delegates cleanly** (read → assign_task → verify → report) through the same gateway. The PM is the brain
  of the crew, so it now defaults to the strongest reasoner that *also* orchestrates reliably. (Non-Claude
  models like GLM also complete the job; Claude models remain excellent as the executor/developer roles.)
  Existing teams are unchanged — this only affects newly-created default crews; you can set any agent's
  model in **Edit Agent**.

## [0.8.64] — 2026-06-19 · Push back on the "your tools are fake, run it yourself" refusal + helpful delegate errors

### Fixed
- **A model that refuses by claiming its tools are faked now gets pushed back to using them.** When a model
  ends a turn insisting a tool result is a "prompt injection" / a "hook", that its real tools are
  Edit/Write/Bash, or telling the user to run a command **manually** — instead of doing the work — the
  backend now detects that and nudges once (bounded): "your tools are real and working; do the task now
  with apply_edit / write_file / assign_task; if a call failed, fix its arguments and retry." A behavioral
  guardrail like the announce-nudge, for the Claude-Code-identity refusal.
- **Delegation errors now name the available teammates.** `assign_task` with an empty/unknown target used
  to say only "no teammate '' — call list_agents"; it now says **which roles you can delegate to** (e.g.
  "Specify which teammate by role: senior-dev, reviewer …"), so a model that calls a delegate tool without
  a target can recover in one step instead of giving up.

## [0.8.63] — 2026-06-19 · Tell Claude models they're in UnodeAi, not Claude Code (stop the false "prompt-injection" alarm)

### Fixed
- **A Claude PM no longer cries "prompt injection / check your hooks" — even when its tool call succeeded.**
  A Claude model believes it is *Claude Code*, so it pattern-matches any unfamiliar tool shape or message
  to "a hook is faking my tools" and refuses, telling the user to check their hooks — observed **even after
  the `Edit` succeeded** (the line was actually written). The system prompt now states plainly that the
  agent runs **inside UnodeAi, not Claude Code**, that there are **no hooks** intercepting/faking tools,
  that every tool result is genuine, and that it must **never** call a result a "prompt injection" or tell
  the user to check their hooks. Pairs with the 0.8.59 softened corrective + working-lead PM.

> If you hit this on a chat that started before 0.8.59, the model may still anchor on the earlier narrative
> in its history — a **new chat** on 0.8.63 avoids it entirely.

## [0.8.62] — 2026-06-19 · Code-review fixes for 0.8.55–0.8.58 (queued-delegation tokens, narrower webview perms)

### Fixed
- **"Latest tasks" no longer drops tokens for an async delegation to a STOPPED/queued worker.** A task is
  now bound to its root **at dispatch time** (when the delegator is still in its turn) instead of when the
  worker's turn finally starts — and a slot is reserved then — so a PM that `assign_task_async`s to a
  stopped teammate and finishes first still has the worker's usage attributed to the task when it runs
  later. (0.8.58 handled the case where the worker had already started; this covers the queued path.) A
  removed-before-running worker releases its slot. +tests.

### Changed
- **The Agent Builder webview narrows `enableCommandUris`** from "all commands" to just
  `['unode.openSettings']` (the one link it uses) — least-privilege for a panel rendering dynamic content.
- Added a **regression test** that saves an agent with every Settings tuning field through the Agent
  Builder and verifies none is dropped (the clobber risk was already fixed at HEAD in 0.8.60–0.8.61).

## [0.8.61] — 2026-06-19 · Agent edit: add Stream + Context window (complete fine-tuning parity)

### Fixed
- **Completed the Agent edit ↔ Settings fine-tuning parity** (follow-up to 0.8.60): added the remaining two
  fields — **Stream** and **Context window (tokens)** — to the Agent edit page. Context window persists to
  the agent's `contextWindowTokens` (via `sanitizeContextWindow`), `stream` joins the model params. The
  Agent edit page and the Settings panel now expose an identical set.

## [0.8.60] — 2026-06-19 · Agent edit: model fine-tuning now matches the Settings panel

### Fixed
- **The Agent edit page's Model fine-tuning section was missing fields** the Settings panel had. Added
  **Response format, Thinking (+ budget), Tool choice, and Stop sequences**, so the two entry points show
  the same set. Both now parse through the same `sanitizeParams`, so editing an agent in either place
  produces identical stored params (smoke finding 1b).

## [0.8.59] — 2026-06-19 · PM is a working lead (fixes the Claude-PM "prompt-injection" refusal)

A Claude PM, told to delegate, would instead reach for `Edit`/`Write`/`Bash` to do a small edit itself.
Because the PM was deliberately write-less, the tool-name aliases couldn't fire, so it got an "unknown
tool — you are a COORDINATOR" corrective — which a Claude model reads as a **prompt-injection attack** and
**refuses**, telling you to check your hooks. Fighting a frontier model's "I edit files directly" instinct
with prompts kept losing.

### Changed
- **The Project Manager is now a working lead, not a pure delegator.** It gains `write` + `execute`, so a
  trivial edit it attempts **just works** (`Edit`→`apply_edit`, `Bash`→`run_command`). Its prompt still
  steers it to **delegate substantial / specialized / parallel work** to teammates — it only acts directly
  on small things (a one-line edit, reading a file, running checks). The team, verifier-gate, and
  orchestration are unchanged; build a pure-delegator custom agent if you want one.
- **The unknown-tool corrective no longer asserts the model's identity/environment** ("you are a COORDINATOR
  in UnodeAi"). It now just states the available tool names — so a Claude model stops treating it as an
  injection and recovers instead of refusing.

## [0.8.58] — 2026-06-19 · Code-review fixes for 0.8.54–0.8.57 (recovery loop, async token attribution, Settings link)

### Fixed
- **Request-body recovery now loops** instead of retrying once. A custom gateway can reject several
  incompatible fields in sequence (e.g. `parallel_tool_calls`, then `reasoning_effort`); `chat()` now
  applies at most one recovery per failed attempt, rebuilds the body, and retries until none applies (capped).
  Previously the second rejection escaped. +test.
- **"Latest tasks" no longer drops async-delegation tokens.** A task is finalized only when the root turn
  has ended **and** every inherited turn has too — so a worker dispatched with `assign_task_async` that
  finishes *after* the PM's turn is still counted (previously its usage was dropped). +test.
- **The Agent Builder's "Manage in Settings →" link now works** — the panel was created without
  `enableCommandUris`, so the Smart Mode link was inert. Enabled it.

## [0.8.57] — 2026-06-19 · Agent edit: per-agent model fine-tuning + Smart Mode tier override

### Added
- **Model fine-tuning in the Agent edit page.** Editing an agent now exposes its per-agent sampling/reasoning
  settings — temperature, top-P, max output tokens, reasoning effort, presence/frequency penalty. Blank =
  use the global default. It writes the same `modelParams` the Settings panel edits for that agent, so the
  two stay in sync.
- **Per-agent Smart Mode tier override.** A tier selector (Premium / Standard / Economy, or "Use role
  default") on the agent. When Smart Mode is on, the agent runs on the model mapped to **its** tier, which
  **overrides the role tier** — so two same-role agents can run at different tiers. The tier→model mapping
  stays global (a link opens Settings → Smart Mode). Routing now checks `config.tier` before the role tier.

## [0.8.56] — 2026-06-19 · Self-heal a wedged tool-call history (tool-pairing HTTP 400 backstop)

### Fixed
- **A session whose tool-call history the gateway can't pair now recovers automatically.** If a request is
  rejected with `unexpected tool_use_id … no corresponding tool_use block in the immediately-preceding
  message` despite the pre-send normalizers (e.g. a chat restored from a snapshot taken on an older build),
  the backend now **flattens the tool structure** — drops tool results and turns each prior assistant
  tool-call turn into a short text note — and **retries once**. It's lossy (some tool-call detail becomes a
  summary line) but it **unwedges the session** instead of failing every turn. One self-heal per turn.

> If you hit this on a chat that started before 0.8.54, this release recovers it on the next message; a
> brand-new chat avoids the wedged history entirely.

## [0.8.55] — 2026-06-19 · Code-review fixes for 0.8.52–0.8.54 (task-token attribution + parallel_tool_calls fallback)

### Fixed
- **"Latest tasks" no longer cross-counts concurrent tasks.** Per-task token usage was computed by diffing
  *every* session's cumulative usage over the task window, so two user tasks running at once on different
  agents each absorbed the other's tokens. Attribution is now **by origin**: a user turn roots a task and
  delegated turns inherit their delegator's task, so each turn's tokens land on the right task. Extracted to
  a unit-tested **`TaskTokenTracker`** (covers the two-overlapping-tasks case).
- **`parallel_tool_calls: false` no longer hard-fails stricter gateways.** Some OpenAI-compatible/custom
  endpoints 400 on the unknown field. We now **drop it and retry once** for that session (same pattern as
  `reasoning_effort`); `splitParallelToolCalls` still guarantees valid tool pairing without it. +regression
  test with a fake "unknown field parallel_tool_calls" 400.
- **`splitParallelToolCalls`** now preserves the original assistant message's fields on its first split
  segment instead of rebuilding a bare message.
- **Per-task token state is cleared when an agent is removed** mid-task (no leak / mis-attribution).

## [0.8.54] — 2026-06-19 · Fix the parallel-tool-call HTTP 400 (orphan tool_result, "immediately-preceding message")

### Fixed
- **A model making parallel tool calls in one turn no longer 400s the gateway.** When a model emits several
  `tool_calls` in a single assistant message, OpenAI answers them with several `tool` messages — but an
  Anthropic-translating gateway requires each `tool_result` to sit in the message *immediately after* its
  `tool_use`, and orphans the 2nd+ result (`unexpected tool_use_id … no corresponding tool_use block in the
  immediately-preceding message`). Now the request:
  - sends **`parallel_tool_calls: false`** so models make one tool call per turn (prevention), and
  - **splits any parallel turn already in history into sequential `assistant → tool` pairs** before sending,
    giving strict 1:1 adjacency that any gateway accepts (cure — also unwedges a session that already
    recorded a parallel turn).

This is the same 400 family as 0.8.48's orphan-result fix, but its real cause was parallel tool calls, not
just stray results.

## [0.8.53] — 2026-06-19 · Dashboard "Latest tasks" — per-task token usage, broken down by agent

### Added
- **A "Latest tasks" panel on the Dashboard** showing your most recent user-initiated tasks, each broken
  down by the agents that worked on it — a token bar per agent (hover for input/output split + cost), plus
  the task's total tokens and cost. Unlike a single total, this shows **where** the tokens went across a
  PM-led multi-agent run. A task spans the user's request and all the delegated sub-work it triggered;
  per-agent numbers are computed as the usage delta over the task window.
- **Configurable count** via a **Show last: 3 · 5 · 10 · 20** control in the panel header (persisted). The
  Dashboard now re-renders live as tasks complete.

## [0.8.52] — 2026-06-19 · Ground every agent with the real workspace file listing (root cause of the path hallucination)

Side-by-side, a Claude-powered Roam agent could fail "show me the README" while Cline/Kilo (on weaker
models) succeeded — because they **show the model the workspace files** and Roam did not. Told only the
root path string, a strong model confabulates a path from its training prior (e.g.
`/Users/dev/workspace-xxxx/README.md`). That's a grounding gap, not a model-quality gap.

### Fixed
- **The model now always sees a real, relative file listing of your workspace** (the working directory +
  files, respecting your `files.exclude`/`search.exclude`, skipping `node_modules`/`.git`/build dirs,
  capped). It's injected every turn and **on by default** — previously workspace orientation was gated
  behind `unode.engine.workspaceContext` (default off) and, even when on, only included the active editor
  file + diagnostics, never a file list. Now an agent knows `README.md` exists and uses the exact relative
  path instead of inventing one. (The richer diagnostics + active-file context stays opt-in via that flag.)

Together with 0.8.51's path re-rooting (the safety net), this closes the "outside your working folder"
give-up: the model is grounded so it won't confabulate, and if it ever does, the path is re-rooted.

## [0.8.51] — 2026-06-19 · Re-root hallucinated absolute paths (the PM "outside your working folder" give-up)

### Fixed
- **A model that prepends a foreign sandbox prefix to a path no longer dead-ends the turn.** Claude models
  (and others) sometimes call a file tool with an invented absolute path like
  `/Users/dev/workspace-xxxx/README.md` instead of the relative `README.md`. That tripped the
  outside-workdir boundary, which is a **terminal** block — so the PM gave up and told you to "open the
  folder as the workspace" instead of just editing the file. Roam now **re-roots** such a path to the
  matching file **inside** the workspace (longest in-sandbox path suffix that actually exists), so it just
  works. Security is preserved: re-rooting only ever resolves *inside* the sandbox, it's existence-gated
  (a genuine outside path with no in-workspace twin still hits the boundary block), and the
  symlink/junction realpath checks still run downstream.
- **Clearer boundary message.** When a path truly can't be reached, the block now leads with "retry with a
  path relative to the workspace root" instead of "do not try another path" — and the system prompt tells
  models to never invent or prepend an absolute path.

## [0.8.50] — 2026-06-19 · Code-review fixes for the aliasing + apply_edit work (0.8.41–0.8.49)

### Fixed
- **`apply_edit` now runs the symlink/junction sandbox check BEFORE reading the file** (matching
  `write_file`). Previously it resolved + read first, so a workspace symlink to an outside file could let
  `apply_edit` *probe* whether `old_string` was present (and how often) before the eventual write was
  blocked. Closed, with a symlink regression test.
- **Verification bookkeeping now uses the EFFECTIVE (post-alias) tool name.** A model running its check
  via a native name like `Bash` (aliased to `run_command`) now correctly satisfies the verify obligation —
  before, a genuinely-verified edit could still trip the "⚠ Changes not verified" path because the
  bookkeeping compared the model's raw name.
- **Targeted edits show as file edits in the UI.** `apply_edit` is now classified as an `edit` activity
  (category, summary, and target), so it renders like a write instead of generic tool activity.

## [0.8.49] — 2026-06-18 · Tool-name aliasing (any model's muscle memory just works) + apply_edit

Roam is built to run *many* models, and each model is trained on its own harness's tool names. Rather
than fight that variance one model at a time, the framework now **absorbs** it.

### Added
- **Cross-model tool-name aliasing.** When a model calls a tool by a name from another harness —
  `Read` / `Bash` / `Write` / `Edit` / `LS` / `Grep` / `Task` (Claude Code, Cursor, GPT, etc.) — Roam now
  **transparently maps it to the real tool and shims the arguments** (`file_path`→`path`,
  `command`, `old_string`/`new_string`, …). The model's muscle memory just works instead of erroring,
  so no call is wasted re-discovering the right name. `Task`→`assign_task` only for coordinators.
- **`apply_edit` — a targeted edit tool.** Replace an exact snippet in a file (`old_string`→`new_string`,
  with `replace_all`) instead of resending the whole file with `write_file`. It validates the match is
  present and unique, then writes through the **full safety path** (compare-and-swap, truncation guard,
  write-approval, checkpoint/restore). It's also the alias target for a model's native `Edit`/`str_replace`,
  and it's safer than whole-file writes for small changes.

This makes a Claude-model **senior developer** (not just the PM) reliable: when it reaches for `Edit` to
change a file, the edit lands — no "unknown tool", no wasted turn. It's the first of the model-variance
levers (aliasing → `apply_edit` → model-profile registry → conformance harness).

## [0.8.48] — 2026-06-18 · Claude-model PMs use the real tools + delegate; fix orphan-tool_result 400

### Fixed
- **Claude models (e.g. Sonnet/Opus) as the PM no longer flail with Claude Code's native tools.** They
  would call `Glob` / `Bash` / `Read` / `Edit` / `Task` / `edit_file` — none of which exist in UnodeAi —
  get a bare "unknown tool", and stall. Now: (a) the system prompt lists the real tools and explicitly
  says *don't* use those names, (b) a coordinator is told up front it **delegates with `assign_task` and
  has no write tool**, and (c) an unknown-tool call returns a **corrective listing the real tools** (and,
  for a coordinator, "delegate with assign_task") so the model recovers instead of looping.
- **Fixed `HTTP 400 … unexpected tool_use_id … must have a corresponding tool_use in the previous
  message`.** A malformed/blocked tool exchange could leave an **orphan `tool_result`** (an id with no
  matching `tool_use`), which an Anthropic-translating gateway rejects. The pre-request self-heal now
  drops orphan and duplicate tool results (and still backfills missing ones).

## [0.8.47] — 2026-06-18 · Zero-data-retention statement on the feature page

### Docs
- Added a precise **"Zero data retention & no telemetry"** statement to the README (Marketplace feature
  page), the wiki, and the user manual: the extension itself keeps no copy of your code/prompts and has
  no analytics/tracking/phone-home; code is sent only to the model provider you configure; and because
  UnodeAi works with any OpenAI-compatible endpoint, you can self-host / use an in-VPC model for
  provable end-to-end zero-retention. (Scoped to the extension — the gateway/provider's retention is the
  customer's choice.)

### Changed
- **Delegation now prefers a FREE teammate over a BUSY one.** When several teammates share the target
  role, the runtime router picks one that isn't currently running a task (idle **or** stopped — a stopped
  agent is free and auto-starts on assignment), round-robining among the free ones. If *every* candidate
  is busy, the least-loaded / least-recently-assigned gets it and the task simply queues (delay expected).
  Previously a `stopped` teammate was wrongly treated as "unavailable" and skipped in favor of a *busy*
  running one; now only a truly **errored** teammate is excluded. The PM still just delegates by role —
  the runtime does the load-aware selection (and logs *why* in the route audit). (张's feedback.)

## [0.8.45] — 2026-06-18 · PM delegates instead of stalling on "stopped" teammates

### Fixed
- **The PM now delegates instead of getting scared off by `stopped` teammates.** `list_agents` reported
  each teammate's status (`stopped`/`idle`), which a coordinator read as "unavailable" — so it looped
  `list_agents` and announced "let me delegate…" without ever issuing `assign_task`. Teammates are
  **lazily started on assignment** (a delegated task auto-starts a stopped agent), so the status was both
  misleading and irrelevant to the PM. `list_agents` now omits it and tells the PM to **delegate now —
  the teammate starts automatically**. Pairs with the 0.8.44 anti-spin guard so a trivial PM task
  actually lands.

## [0.8.44] — 2026-06-18 · Stop agents spinning on a succeeding tool (PM looping list_agents)

### Fixed
- **An agent can no longer burn its whole turn re-calling the same succeeding tool.** The PM would call
  `list_agents` a dozen times and stall ("I'll create a plan and delegate… let me first check…") without
  ever delegating, because the circuit-breaker only counted *failing* repeats. Now an identical
  (name+args) call that has already run a few times this turn is blocked with a firm corrective —
  *"you have the result; act now — delegate (assign_task), write the file, or run the command"* — so the
  coordinator actually moves to the next step instead of looping to the iteration cap.

## [0.8.43] — 2026-06-18 · Team Pack verify-command prompt is now unmissable

### Changed
- **Picking a Team Pack now shows the verify-command setup as a modal**, not a corner toast you could
  miss. When no `unode.verifyCommand` is set it asks (modal) to set the pack's recommended one and confirms
  when you do; when a different one is set it asks **Replace / Keep Existing** (modal); and when it's
  already the pack's command it confirms the gate is wired (no silent no-op). The choice is still yours —
  it just can't slip by unnoticed.

## [0.8.42] — 2026-06-18 · Fix HTTP 400 on Claude-backed gateways + MCP prerequisite hints

### Fixed
- **The PM no longer crashes with `HTTP 400 … text content blocks must be non-empty`** on the default
  premium path (a Claude-backed model via the Roam/unode gateway). A tool-call-only assistant turn was
  stored with `content: ""`, which OpenAI allows but an Anthropic-translating gateway rejects as an empty
  text block. The pre-request self-heal now nulls empty assistant content that carries `tool_calls` (and
  gives an empty tool result a marker), so the multi-agent loop works end-to-end on Claude routes.

### Added
- Marketplace MCP cards now show display-only **prerequisite hints** before install — the bundled Git,
  Fetch, SQLite, and Time entries are marked **"⚠ Requires uv"** (derived from the `uvx` command), while
  install actions and MCP configs are unchanged. (Codex; reviewed.)

## [0.8.41] — 2026-06-18 · Actionable MCP mount errors (missing command)

### Fixed
- **A stdio MCP server whose command isn't installed now fails with a clear, actionable message** instead
  of the opaque "Connection closed". A pre-flight PATH check names the missing tool and how to get it —
  e.g. the catalog's **Git / Fetch / SQLite / Time** servers run via `uvx`, so without `uv` installed
  you now see *"Git needs uv (the Python tool that provides uvx) — install it: https://docs.astral.sh/uv/"*
  in both the toast and the output channel. (npx-based servers like GitHub/Filesystem/Memory are
  unaffected — they only need Node.)

## [0.8.40] — 2026-06-17 · Worktree lanes keyed by agentId (last review fix)

### Fixed
- Worktree review lanes and Mission Control worktree badges now associate by stable `agentId`, not
  display name, so same-named or renamed agents keep View diff / Re-verify / Hand back, verified
  status, and files-touched on the correct lane. (Closes the last item from the Codex code review.)

## [0.8.39] — 2026-06-17 · Codex review fixes (gate honesty + data-loss guards)

### Fixed
- **Verifier-as-gate no longer treats a policy-blocked check as a pass.** When a configured
  `unode.verifyCommand` is blocked by command policy (can't run), the PM completion gate now says
  **"NOT verified"** with how to fix it, the **worktree gate holds the merge** instead of merging
  unverified work, and the **Evidence Report shows 🚧 Blocked**. (A *missing* command still proceeds —
  there's genuinely nothing to gate on.)
- **Status-bar version now stays visible** — it was immediately overwritten by the agent-count update
  (so 0.8.34's "always-visible version" didn't actually stick). The version rides alongside the count now.
- **Cost-savings is honest** — the premium baseline is the *true* estimate (not `max(premium, actual)`),
  and the Dashboard shows a real "saved $X" **or** "cost $Y over baseline" instead of always claiming savings.
- **Evidence Report counts only this run's files** — it filtered nothing before, so the persisted
  checkpoint store leaked files changed by *earlier* tasks into the report.
- **Agent Builder won't wipe a legacy agent's tools** — editing an agent that has `allowedTools` but no
  skill metadata no longer strips its capabilities (e.g. a PM losing delegate/message) on save.
- **MCP install reports the real outcome** — "added but not mounted (approval skipped)" / "failed to
  mount" instead of always claiming success.
- **Team Packs gate out of the box** — `npm run lint` / `npm audit` are in the default command allowlist,
  so the Refactor and Security Review packs' verify commands actually run in worktree mode.

## [0.8.38] — 2026-06-17 · Crew Mission Control (per-agent lane board)

### Added
- **Mission Control now opens as a per-agent lane board**: each agent row shows status, current task,
  files touched, cost, context usage, Chat/Terminal actions, and worktree verification/mergeability
  when worktree mode is active. The existing cost-savings banner stays above the lanes, and Evidence
  Report is one click from the board. Reuses the live delegation tracker + checkpoints + worktree review
  (no new tracking); the panel stays script-free (command-URI links only).

## [0.8.37] — 2026-06-17 · Evidence Report (the verifier-gate made tangible)

### Added
- **Generate Evidence Report** (Command Palette or the Team toolbar 📋) turns the crew's recent run into
  a skimmable Markdown report: a **Verdict** (✅ Verified / ⚠ Unverified / 🚧 Blocked), **Work done**
  per agent (task + outcome + fix-cycles), **Files changed**, and **Verification** (it runs your
  `unode.verifyCommand` and shows pass/fail with the failing output). It gathers from the live delegation
  tracker + file checkpoints, so the "done" claim comes with evidence — not just the agent's word.

## [0.8.36] — 2026-06-17 · Team Packs + guided Add-MCP form

### Added
- **Task-oriented team packs** now appear in the Create or Switch Team picker, grouped separately from
  knowledge-work presets. Bugfix, Refactor, Test Writer, Release, and Security Review crews compose
  existing roles only and can set a recommended `unode.verifyCommand` for the verification gate (offered,
  never silently overwriting an existing one).
- **Add MCP Server is now a guided form** for name, transport, endpoint, env placeholders, and approval,
  with an escape hatch to open `.unode/team.json`. Env values reject literal secrets and only persist
  `${VAR}` placeholders before routing through the existing MCP persist/mount approval path.

## [0.8.35] — 2026-06-17 · Cost-savings visualization on the Dashboard

### Added
- **The Dashboard now shows what mixed-model routing saved you.** Alongside actual spend, Roam prices the
  *same tokens* against a top-tier model and surfaces a banner: *"Mixed-model routing saved you $X (N%
  off) — all-premium baseline $Y vs your actual $Z."* Makes the cheap-model cost arbitrage concrete
  instead of abstract. (The baseline accrues from this build forward, so it populates as agents run turns.)

## [0.8.34] — 2026-06-17 · Always-visible Roam version in the status bar

### Added
- **The build version now shows in the status bar** (`⬡ Roam v0.8.34`), always visible no matter which
  sidebar sections you've collapsed — so folding the Team panel (which folds away its title-bar version)
  no longer hides what build you're on. One click reopens the UnodeAi sidebar. (VS Code folds a view's
  title-bar actions/version with the section when collapsed and doesn't let an extension pin them open;
  the status-bar anchor is the always-on alternative.)

## [0.8.33] — 2026-06-17 · Mission Control icon themes to the editor title bar

### Fixed
- The **Mission Control icon** in the editor title bar now ships **theme-aware light/dark variants**
  (was a single `currentColor` SVG that didn't invert against the title bar) — so it's clearly visible
  on both light and dark themes.

## [0.8.32] — 2026-06-17 · Agent Builder model combobox + security-by-default narrative

### Changed
- **Agent Builder's model + backup-model pickers are now a single type-to-filter combobox** (was a
  separate search box + dropdown). Start typing to filter the live priced catalog; pick a suggestion or
  hand-type a custom model id. Same in Build and Edit Agent.
- **README "Security by default" section reframed** as a first-class selling point — sandbox, commands
  off by default, tool-layer Plan mode, MCP default-deny, SecretStorage keys, verified-only landing, no
  telemetry — so the trust story is front and center, not buried in settings.

### Docs
- Refreshed the planning boards: v0.9 weak-model hardening is **complete** (all 6 items
  shipped across 0.8.x) plus this cycle's moat/GA work; the boards now show the **1.0 commercial punch-list**.

### Added
- **A UnodeAi brand icon now sits in the editor title bar** (top-right, where Claude/Copilot/Kilo put
  theirs). One click opens **Mission Control** — the UnodeAi Dashboard — as an editor tab, so the
  crew view is reachable without hunting through the Command Palette. (`unode.openMissionControl`, also
  in the Command Palette.)

### CI / Release process
- CI now gates on **`npm audit --omit=dev` (high)** and runs a **headless VS Code E2E** job that
  packages the bundled VSIX and smoke-tests activation/commands/panels/onboarding under xvfb — so a
  vulnerable shipped dep or a broken bundle fails the build, not the user. (Fixed the Linux extraction:
  a `.vsix` is a zip, so the smoke unpacks with `unzip` off Windows since GNU tar can't read it.)
- Added a human-run GUI release-smoke checklist
  (provider switching, CLI auth, MCP grant, edit-running-agent, Smart Mode, the verifier gate, Router
  audit) to run against the bundled VSIX before a GA publish.

## [0.8.30] — 2026-06-17 · Router v1 audit accuracy

### Fixed
- **The Router audit log no longer claims a route that didn't happen.** Previously the
  `Routed … [async]` line was logged *before* the async file-claim gate, so a delegation rejected by a
  file conflict still produced a (false) audit entry. The audit now fires only after the task is
  actually dispatched, on both the sync and async paths — keeping the log truthful, which is the whole
  point of Router v1. (Found by Codex review.)

## [0.8.29] — 2026-06-17 · Router v1: auditable, availability-aware delegation

### Added
- **The PM's agent selection is now explainable and avoids dead teammates (Router v1).** When the PM
  delegates by role, Roam now (a) **hard-filters out stopped/errored teammates** when a live one shares
  the role — so work never goes to a down agent — and (b) logs a one-line **audit reason** to the Roam
  Crew output channel for every routing decision, e.g. `Routed "senior-dev" → senior-dev-2 (idle,
  least-recently-assigned, 1 of 2)`. Selection stays role/idle/round-robin based, but it's now
  reproducible and inspectable instead of opaque. (Capability/MCP-aware scoring is a planned v2.)

## [0.8.28] — 2026-06-17 · GA hardening: bundled VSIX + clean security audit

### Security
- **Cleared the high-severity `hono` advisory** (`npm audit --omit=dev` → 0 vulnerabilities). The
  vulnerable code reached us transitively through the MCP SDK; we only use the MCP **client** transport,
  not hono's affected server features (serve-static / Lambda adapters / CORS middleware), so it was never
  reachable — and an `overrides` bump to the patched `hono@4.12.25` removes it outright.

### Changed
- **The extension now ships as a bundled VSIX** (~560 files / ~1.3 MB, down from ~3,900 files / ~5 MB).
  The release path is `npm run publish:bundle` (esbuild single-file bundle + ajv only), which also keeps
  heavy/vulnerable transitive `node_modules` out of the shipped package. Verified by the bundle smoke
  test (activation, command registration, Settings/Workflow panels, onboarding).

## [0.8.27] — 2026-06-17 · Verifier-as-gate on the default PM path (the moat)

### Added
- **The PM can no longer report a goal "done" while the project checks are red.** On the normal
  (optimistic/shared-tree) path, when a coordinator finishes a turn, Roam runs the objective checks
  (`unode.verifyCommand`). If they fail, the PM is sent back to fix it on a **bounded, deadlock-proof
  ladder**: a couple of same-target fix cycles → escalate to a stronger/different teammate → and if it
  still can't pass, **hand the task back to you** with the failing output and concrete options (retry
  stronger / reassign / take over). It can never loop forever — once the retry budget is spent it always
  hands off. This complements the existing worktree-merge gate (which already blocks failing lanes before
  merge); together they make "only verified work lands" true on both paths.
- New settings: `unode.gate.enabled` (default true), `unode.gate.maxSelfRetries` (2),
  `unode.gate.maxRedelegations` (1). The gate is a no-op unless `unode.verifyCommand` is set, and is
  skipped in worktree mode (already gated at merge) and for non-coordinator agents.

## [0.8.26] — 2026-06-17 · Weak-model "read the code first" rule + Smart Mode per-turn model

### Added
- **New worker rule: "Ground the task in the REAL code before you act."** Weak models tend to go
  straight from instruction → code without reading what's actually there. Every worker/solo agent now
  gets a firm protocol rule to first read the files the task touches, reconcile the instruction with the
  real structure/types/conventions (and not invent APIs or paths), stop and flag a genuine conflict
  instead of forcing a bad change, and match the surrounding code. Coordinators are unaffected.

### Fixed
- **Smart Mode no longer mutates the agent's configured model.** Tier selection for a task is now
  applied per-turn (request-scoped) instead of via `setModel`, so a Smart Mode turn can't leak the
  tier model into `AgentConfig.model` and get persisted by a later roster save. Cost is priced at the
  model actually used for the turn. (Found + fixed by Codex; reviewed.)

## [0.8.25] — 2026-06-17 · Marketplace install UX honesty

### Fixed
- **The MCP card's "Extension / Current team" scope dropdown is removed** — it was a no-op (the install
  path always added the server to the current team's `.unode/team.json` and ignored the choice). The card
  now just says "Adds to this team."
- **The Marketplace Add button now reflects the real outcome.** Previously it flipped to "Installing…"
  then back to "Add" on a fixed 1.2s timer regardless of what actually happened — so a cancelled URL
  prompt, a declined approval, or a failed mount all looked like success. It now locks while the host
  works and then shows **Added ✓** or **Retry** based on the actual result (per-card), with the
  notification still carrying the detail.

## [0.8.24] — 2026-06-17 · MCP Marketplace deep-link

### Changed
- The **Browse MCP Marketplace** button (Settings → MCP Servers) now opens the Marketplace **directly on
  its MCP tab** instead of the default Agents tab. `unode.openMarketplace` accepts an optional tab
  argument (`'agents'` | `'mcp'`), validated and defaulted so an unknown value still lands on Agents.

## [0.8.23] — 2026-06-17 · Agent-card tooltips + MCP Marketplace shortcut

### Added
- **Hover tooltips on agent-card action buttons** (Start / Stop / Restart / Chat / Edit / Terminal /
  Remove) explaining what each does — including the data-loss caveats (Stop keeps the conversation,
  Remove deletes it).
- The **MCP Servers** tab in Settings now has a **Browse MCP Marketplace** button that opens the
  Marketplace, where curated MCP servers install in one click and then appear in this tab ready to grant
  to an agent.

### Docs
- Removed **Google** from the provider API-key table in the manual — it (and Ollama) were hidden from
  the provider pickers in 0.8.21 since there's no working backend path for them.

## [0.8.22] — 2026-06-17 · Sign-up/top-up links + Agent Builder edits apply live (U4)

### Added
- The **Providers** tab in Settings now has **Sign up / Top up** buttons that open registration in your
  browser — Roam Gateway (ai.weroam.xyz) or Unode (unodetech.xyz) — so new users can get an account and
  credits without leaving the editor. The URLs are host-owned (the webview only sends a key), so the
  panel can't be turned into an arbitrary-link opener.

### Fixed
- **Agent Builder edits now apply to a running agent.** Editing a live (idle/running) agent's model,
  system prompt, skills, tool protocol, or **MCP grants** restarts its backend so the changes take
  effect immediately (conversation context is preserved via the session snapshot). Previously the
  running agent silently kept its old config until manually restarted. Stopped/starting/stopping/error
  sessions are left untouched. (U4 — Claude-found.)

## [0.8.21] — 2026-06-17 · Provider-switch + Smart Mode fixes

### Fixed
- Fixed provider switching edge cases: OpenRouter is now treated as an API-key OpenAI-compatible
  provider in Settings and gets native Smart Mode tier models, unsupported catalog-only providers are
  hidden from provider pickers, and Smart Mode no longer claims to hot-swap already-running Claude CLI
  sessions.

## [0.8.20] — 2026-06-17 · Orchestration visibility (U2) + custom agent icons (U3)

### Added
- Added orchestration visibility for delegated crew work: Chat now shows live delegation cards, the
  Activity panel summarizes fan-out progress with done/total counts and per-agent states, and Team
  cards/chips use clearer Idle/Working/Blocked/Done status wording driven by the existing message bus.
- Added custom agent image icons: Agent Builder can upload PNG, JPEG, WebP, or SVG files under 64 KB,
  stores them as `AgentConfig.icon` data URIs, and renders them in Builder preview, Team cards/chips,
  and Chat avatars while preserving emoji/codicon text icons.

## [0.8.19] — 2026-06-17 · Activity feed in the bottom Panel (U1)

### Added
- Added a second live **Activity** copy of the UnodeAi Messages feed in the bottom Panel (where the
  Terminal/Output live), giving the multi-agent feed full editor width. The sidebar Messages view
  remains in place; both views share the same provider/feed and stay in sync for live updates,
  clear/import/export, and compact mode. Phased rollout — if the Panel proves the better home we can
  retire the sidebar copy later.

## [0.8.18] — 2026-06-17 · Agent Builder defaults tool-calling to Auto

### Fixed
- **Agent Builder no longer forces new agents onto native tool-calling**, which quietly bypassed the
  0.8.14 protection. The Tool-calling method now defaults to **Auto** (persisted as "unset"), so a
  builder-made Kimi/Moonshot/GLM/MiniMax agent correctly starts in XML and skips the first-turn
  tool-call stall. Explicit **Native**/**XML** are still honored. (Found by Codex review.)
- Synced `package-lock.json`'s version with `package.json` (was stale at 0.8.0) — release-metadata hygiene.

## [0.8.17] — 2026-06-17 · First-run setup cards are clickable

### Fixed
- **The three cards on the Welcome / Setup screen now work.** "Set a provider", "Create your team", and
  "Get moving" looked clickable but were inert `<div>`s — clicking them did nothing. They're now buttons
  that jump straight to the matching step (provider / team / demo). (You could already advance with
  "Get Started"; the cards just weren't wired.)

## [0.8.16] — 2026-06-16 · Restored sessions are flagged as possibly stale

### Fixed
- **An agent restored from a previous session no longer quotes stale memory as current.** A restored
  conversation can carry old file contents, versions, and command output in its history — which is how
  the PM once reported a remembered `package.json` version. On restore, the conversation is now flagged
  with a note telling the agent the prior context predates this session and to re-read a file (or re-run
  a check) before citing it. The structural backstop to the 0.8.11 "cite from a fresh read" rule;
  context is kept (crash recovery still works), just marked. Completes the stale-memory hardening.

## [0.8.15] — 2026-06-16 · Agents know the project layout

### Changed
- **Every agent is now told the project's structure, not just its build/test commands.** The
  auto-detected conventions block (already injected) gains a **project-layout map**: the detected stack
  (TypeScript, test framework) and the real top-level directories, plus a rule to put new files under an
  existing directory and verify a path exists before writing — instead of inventing one (which led an
  agent to write data into a non-existent `src/marketplace/`). Part of the 0.9 weak-model hardening.

## [0.8.14] — 2026-06-16 · Leaky models start in XML

### Changed
- **Known tool-call leakers now start on the XML tool protocol from turn one.** Models like Kimi/K2,
  Moonshot, GLM, and MiniMax reliably emit their tool calls as text instead of the native `tool_calls`
  field, which made native function-calling stall until the first leak flipped them to XML (Option 4).
  They now begin in XML, skipping that stalled turn. DeepSeek (the high-volume default) and frontier
  models stay native; an explicit **Tool calling** setting in the Agent Builder still overrides this.
  Part of the 0.9 weak-model execution hardening.

## [0.8.13] — 2026-06-16 · Guard against catastrophic file truncation

### Fixed
- **`write_file` now blocks a catastrophic whole-file truncation.** `write_file` replaces the entire
  file, so a weak model that treats it like a patch tool can wipe a large file (we saw a ~97 KB source
  replaced with ~2 KB). A write that shrinks a substantial existing file (≥4 KB) to under 20% of its size
  is now rejected with a corrective telling the agent to re-read and supply the full content (or use
  `delete_file` if removal was intended). Thresholds are deliberately extreme so normal edits/refactors
  are never affected. First of the 0.9 weak-model execution hardening.

## [0.8.12] — 2026-06-16 · Agent Builder fixes (Codex review)

### Fixed
- **Codicon icon presets no longer save corrupted.** The icon was truncated to 8 chars, turning
  `$(beaker)`/`$(shield)` (9 chars) into invalid `$(beaker`. Raised the cap to fit codicons.
- **Switching provider no longer keeps the old provider's model.** Previously the prior selection was
  re-injected as a "custom" option, so you could save (e.g.) an OpenAI agent with a DeepSeek model.
  A provider switch now resets the model to the new provider's catalog.
- **Usage/cost chips on the model row regained their styling** (the chips moved to `.inline-metrics`
  but the CSS still only targeted the old container).
- **The model dropdown no longer hangs on slow pricing.** It waits briefly for live (discounted) prices,
  then shows the models with cached prices instead of blocking on `/api/pricing`.

## [0.8.11] — 2026-06-16 · Fresh-read rule for every agent

### Fixed
- **The "cite from a fresh read, never from memory" rule now applies to every agent** — workers, the
  PM/coordinator, and solo — not just the PM. Any agent that's about to state a version, a config value,
  or a file's contents must re-read it in the current turn rather than quote stale memory. (0.8.10 added
  this for the coordinator only.)

## [0.8.10] — 2026-06-16 · Agent Builder v2

### Added
- **Full priced model picker in the Agent Builder** — the same live catalog the Edit dialog uses, with
  prices, refetched when you change provider. On the Roam gateway it shows your **discounted** rate
  (the account's `group_ratio`), not list price.
- **Backup model** and **tool-calling method (Native / XML)** in the builder, plus an **icon picker**
  (presets or any `$(codicon)`). Max skill playbooks per agent raised to **5**.
- **Marketplace:** a **Build an agent** button on the Agents tab, and an **Add MCP server** action on
  the MCP tab.
- Agent cards show usage/cost **inline on the model row**.

### Fixed
- **The PM/coordinator no longer states facts (versions, config, file contents) from stale memory.** It
  now must re-read the file in the current turn before citing it — catching the class of bug where the
  PM confidently reported an old `package.json` version it remembered from a previous session. (The
  structural stale-memory fix lands in 0.9.)

## [0.8.9] — 2026-06-16 · Build Your Own Agent

### Added
- **Agent Builder** — a new **"Build an Agent"** webview (Team panel + `UnodeAi: Build an Agent`)
  lets you create or edit a custom agent end-to-end without touching JSON: name, role (a template or a
  custom one like *CEO*), model, system prompt, capability tools, and **MCP grants** — then it joins the
  team like any preset.
- **Attach skill playbooks (up to 3)** — pick market-proven playbooks from the skill library in the
  builder; they're folded into the agent's instructions (`## Playbooks`) so it arrives knowing how to do
  the job. The bundled library now ships **25 skills**.

### Fixed
- `testing` is now a valid skill category, so test-focused skills validate in the catalog.

## [0.8.8] — 2026-06-16 · Chat agent dropdown stops collapsing

### Fixed
- **The chat panel's agent dropdown no longer drops every agent except the selected one during active
  work.** It rebuilt the whole `<select>` on every state update — and a busy crew pushes many per second
  (streaming, tool cards), so the list kept getting wiped (and an open dropdown collapsed to just the
  current agent) until activity calmed down. The options are now rebuilt only when the roster actually
  changes; otherwise just the selected value is synced.

## [0.8.7] — 2026-06-16 · Two dogfood fixes

### Fixed
- **`2>/dev/null` (and other `/dev/*` sinks) no longer false-block as "outside your working folder."**
  The sandbox's path detector read `/dev/null` as an out-of-workspace path (→ a bogus `C:\dev\null`),
  so common commands like `grep … 2>/dev/null` were rejected with a "switch your working folder" message.
- **The Message Log no longer drops cross-agent entries that arrived while it was hidden.** A live
  message is only pushed to the panel while it's attached/visible; messages sent while the panel was on
  another tab stayed in memory but never rendered. The panel now re-renders from its full history
  whenever it becomes visible again, so PM→teammate assignments are never silently missing.

## [0.8.6] — 2026-06-16 · Agents can search and delete files

### Added
- **`search_files`** — agents can now search the workspace for a regex (or plain text) and get
  `file:line` results, instead of writing throwaway scripts to grep. Skips `node_modules`/`.git`/build
  dirs and binaries; bounded so a big repo can't hang it.
- **`delete_file`** — agents can remove a file directly (sandboxed + checkpointed, so it's restorable),
  instead of shelling out to `node -e`/`rm` — which the command sandbox blocks as a control-character
  injection risk (so those attempts just looped with no way through). Refuses directories and missing
  files with a clear message; destructive, so it goes through the same write-approval gate as a write.

These are the first two items of the v0.9 weak-model execution hardening, pulled forward because they
were actively blocking real runs.

## [0.8.5] — 2026-06-16 · Members come equipped (skill playbooks)

### Added
- **Agent presets now carry skill playbooks.** When you add a member from the Marketplace, the
  market-proven playbooks it declares (e.g. the Security Auditor's OWASP Top 10 review + dependency-risk
  triage) are folded into its instructions under a **`## Playbooks`** section — so the member arrives
  already knowing how to do its job, not just which tools it can use. Agent cards show what each member
  **Includes**. Injection is idempotent and skips any id without a playbook body.

### Fixed
- **The bundled agent catalog no longer fails validation.** The granular skill ids used by presets are
  now registered capabilities, an empty `skills` array on a preset is rejected up front, and the backend
  preset was restored to real skills — so the Agents tab loads and every member installs with real tools.

## [0.8.4] — 2026-06-16 · Inline scripts stop tripping the path guard

### Fixed
- **Agent commands that contain an inline script no longer false-block as "outside your working
  folder."** 0.8.2 fixed regex literals with `?`/`*`, but a string escape like `'\n'` inside
  `node -e "…"` still resolved to a bogus `C:\n` path. The guard now skips the body of an inline
  script (`node -e`, `python -c`, `perl -e`, …) entirely — it's source code, not shell arguments —
  while still checking the interpreter and any real file paths before the eval flag, and still
  blocking genuine out-of-workspace access (`type C:\other`, `cat /etc/passwd`).

## [0.8.3] — 2026-06-16 · The worktree review board goes live

### Added
- **The Crew Worktrees review board's lane actions now work.** 0.8.1 shipped the buttons; 0.8.3 wires
  them: each lane shows its **changed files** (click to open a diff), **View diff** opens the lane's
  full diff, **Re-verify** re-runs the project's checks on that lane, and **Hand back** returns the
  lane to its agent to finish. The board also **refreshes live** as a lane's verification state changes
  (merge gate or re-verify) — no need to reopen it.

## [0.8.2] — 2026-06-16 · Agents stop getting falsely blocked

### Fixed
- **Agent commands are no longer falsely blocked as "outside your working folder."** The
  sandbox's outside-path detector mistook a regex literal inside an inline script — e.g.
  `node -e "…split(/\r?\n/)…"` — for a filesystem path, blocked the command, and told the agent to
  switch its working folder. With no quick recovery, agents stalled on otherwise-valid commands.
  Tokens containing `?`/`*` (regex/glob wildcards that never appear in a real path) are now ignored
  by the detector, so legitimate commands run while genuine out-of-workspace paths stay blocked.

## [0.8.1] — 2026-06-15 · Stop-safe tool calls + Archive a chat

### Fixed
- **No more `HTTP 400 … insufficient tool messages following tool_calls` after a Stop.** Interrupting an agent mid tool-call (or restoring a session snapshot taken at that moment) could leave a tool request unanswered in the history, which the gateway then rejected — wedging the agent. The OpenAI-compatible backend now self-heals its history before every request, so a Stop can never break the next turn. An already-stuck agent recovers on its next message.

### Added
- **Archive a chat** — a new **Archive** button in the Chat panel title bar hides a conversation *without deleting it* (Clear still deletes). Restore any archived chat from **"View Archived Chats"** (the title-bar `…` overflow menu, or the Command Palette). Archives persist across reloads.

## [0.8.0] — 2026-06-15 · @unode in the Chat panel

### Added
- **UnodeAi is now in the VS Code Chat panel as `@unode`** — *in addition to* its sidebar (both run side by side). Type **`@unode <goal>`** in the Chat panel and your crew's PM picks it up, delegates, and streams the run back into the chat, with an **"Open in UnodeAi"** button to jump to the full team view. It runs on **UnodeAi's own backend** (your configured agents/models — not the chat panel's model), so you keep the multi-agent orchestration and the cheap-model cost arbitrage. Toggle with **`unode.chatParticipant.enabled`** (on by default; turn it off to keep UnodeAi only in its sidebar).

### Fixed
- No longer pops a spurious **"UnodeAi ignored .unode/team.json: ENOENT…"** warning on a fresh workspace that simply has no team file yet. The "file absent" case is now recognized across both Node and VS Code filesystem error shapes (real parse/permission errors still surface).

### Security
- The Claude backend's team-bridge MCP config (which carries a local loopback token) is now written to the **gitignored `.unode/mcp.json`** instead of `.unode-mcp.json`, so an abnormal-exit leftover can never be accidentally committed.

## [0.7.2] — 2026-06-15

### Changed
- **Discoverability:** Marketplace tags now include the model-vendor families available on the Roam gateway — **OpenAI/GPT, Anthropic/Claude, Gemini, Qwen, Kimi (Moonshot), DeepSeek, GLM, Grok, MiniMax** — so the extension surfaces when you search the Marketplace for any of them.
- **Bundled the refreshed user manual.** `USAGE.md` now ships current with the 0.7.x verified worktree fan-out / verifier-gate docs (the 0.7.1 VSIX had bundled the older copy); the website wiki was already updated.

## [0.7.1] — 2026-06-15 · post-0.7.0 hardening

Hardening pass over the 0.7.0 verifier-gate + worktree machinery (multi-agent code reviews — Codex, MiniMax, Kimi — each finding verified against the code before applying), plus weak-model tool-calling robustness.

### Fixed
- **Reasoning models no longer stall on the native tool protocol.** A model (e.g. Kimi) that emitted a tool call as **flat XML in its message** (`<read_file>…</read_file>`, often after a `</think>` block) instead of a native call would have the call silently dropped — the turn ended and a coordinator read it as "done." Such calls are now **recovered and executed**, and their results are fed back as a valid message (no orphaned `tool` entry that strict OpenAI-compatible APIs reject).
- **Verifier gate respects command approval & can't hang.** It no longer auto-runs a verify command awaiting approval (`unode.commandApproval: ask`); a verify command now has a hard timeout (`unode.worktree.verifyTimeoutSeconds`, default 300, max 3600); and on timeout the whole **process tree is killed on Windows** (`taskkill /T`), not just the shell — no orphaned `npm`/`node`.
- **Worktree lifecycle:** removing an agent now **deletes its branch** (so re-creating a same-named agent doesn't fail) and **waits for any in-flight merge** before removing the worktree (no silent work loss). `run_checks` got a timeout too, and "Reset Workspace State" now also clears file checkpoints.

### Added / Changed
- **Tool protocol auto-fallback (native → XML).** Native stays the default; the first time an agent leaks a tool call as text, it switches to the XML protocol for the rest of the session (where it gets an explicit format guide). Self-tuning per agent.
- **Tougher worker protocol (weak-model reliability):** workers are told to read a file before claiming "already done," to fix the **code** rather than weaken tests to pass, to work in small verified steps, and to keep their todo list honest. Plus a structural nudge when a write-capable worker ends a turn claiming "done" without having used any tool.
- Settings schema: `minimum`/`maximum` bounds for the worktree numeric settings.

## [0.7.0] — 2026-06-15 · verified worktree fan-out

### Added
- **Verified worktree fan-out — a crew only lands work that passes your checks.** In worktree mode, before an agent's work merges into the integration branch, UnodeAi now runs your **verify command** (`unode.verifyCommand` — e.g. `npm test` / `npx tsc --noEmit`) inside that agent's worktree. If it **fails**, the work is **held on the agent's own branch (not merged)** and the failing output is handed back to the agent to fix and finish again; once it **passes**, it merges. Neither Cline nor Kilo gate the *team* merge on verification — this is the differentiator. Controlled by **`unode.worktree.verifyBeforeMerge`** (default on); with no verify command there's nothing to gate on, so merges proceed unchanged. The **Crew Worktrees** review board shows per-lane status (✓ verified / ✗ failing / ⚠ unverified).
- **Anti-cheat: it flags when an agent passes by editing the tests.** A weak model can make the gate green by *weakening the tests* instead of fixing the code (the live dogfood caught one changing an assertion to match its broken code). So a passing lane that **also modified test files** is no longer shown as a clean ✓ — the review board marks it **"✓ Verified · review tests"** and lists the changed test files, and the failure feedback now tells the agent to fix the code, **not** weaken the tests. (It flags rather than blocks — legitimate changes touch tests too — leaving the human finalize as the backstop.)

> Validated by unit + real-git integration tests (incl. a reproduction of the exact "edit the test to pass" cheat) and a live extension-host smoke (failing change blocked from integration; the agent then fixed the code rather than weakening the test). **Worktree fan-out graduates from experimental → supported** with this release.

## [0.6.16] — 2026-06-15

### Changed
- **Repository link points to the active GitHub repo** (`a personal account/unodeai`). Side benefit: the README's User-Guide / docs links now resolve on the Marketplace listing (they're resolved against the repository URL).
- **Keywords tuned for "agentic" discovery.** Added `agentic`, `ai agent`, `coding agent`, `autonomous agents` so the extension surfaces for those searches. (VS Code has no dedicated "agentic" *category* — the closest is **AI**, which is already set; discovery for that term is keyword-driven.)

## [0.6.15] — 2026-06-15

### Changed
- **Fixed the Marketplace categories.** Was listed under `Other` / `Machine Learning` / `Chat` — "Machine Learning" is for ML/data-science tooling, not an AI coding assistant, and the dedicated **AI** category was missing. Now categorized as **AI · Chat · Programming Languages**, matching where users find Cline / Kilo Code and similar assistants.

## [0.6.14] — 2026-06-15

### Fixed
- **Worktree exclude works when your workspace is itself a git worktree.** The `.unode/worktrees/` ignore entry is now written to git's *common* exclude dir (via `git rev-parse --git-common-dir`) instead of assuming `.git` is a directory — so isolation no longer trips when the folder you opened is a linked worktree.
- **Finalize lands on the branch the review panel shows.** The "Finalize Worktree Merges" command and the review panel now pass the displayed base branch through to the merge, instead of relying on an inferred base.
- **"Reset Workspace State" now also clears file checkpoints** (and, as before, per-agent chat/tool-card history) — a full reset no longer leaves stale restore points behind.
- **Marketplace MCP install trims the server URL** you paste, so leading/trailing whitespace from a copy can't break the connection.

### Changed
- **Production `uuid` upgraded 9 → 11.1.1**, clearing the remaining production `npm audit` advisory (0 prod vulnerabilities). Internal: Windows bundled-smoke runner invokes `.cmd` shims via `cmd.exe /c` (avoids a Node deprecation warning).

_Thanks to a full post-0.6.0 code review for these; verified green (build, lint, 718 tests, prod audit 0 vulns, bundled smoke)._

## [0.6.13] — 2026-06-14

### Added
- **Tool cards now persist across a window reload (Cline-parity).** Write **diffs** and **command/test output** used to live only in a transient in-memory stream, so reloading VS Code wiped them — you kept the agent's text replies but lost the record of *what it actually changed or ran*. They're now saved per agent and restored on reload, so the transcript keeps the full picture. Only **finalized** cards are persisted (an in-flight card never comes back as a phantom "Running"), capped to the most recent 60 per agent, and cleared together with the chat. Closes the durability half of the diff/terminal-visibility gaps (the prominence half shipped in 0.5.12).

## [0.6.12] — 2026-06-14

### Docs
- **Website-ready wiki** (`docs/wiki/index.html`) — a self-contained HTML page (embedded CSS/JS, no external dependencies) ready to host at a `/unodeai/wiki` route on weroam.xyz / unodetech.xyz, or embed via iframe.
- **User Guide refreshed to current 0.6.11 features** (`USAGE.md`): Solo mode, PM orchestration, Plan/Act, Marketplace, Team Rules, approvals, Smart Mode, workflows, worktree fan-out, and troubleshooting. The Graphical Walkthrough gains a Marketplace section.
- **Listing & README**: clearer value proposition — 50+ leading models on the Roam gateway at exclusive, deeply-discounted rates with a dependable SLA — plus prominent links to the User Guide and Graphical Walkthrough so new users can find the manual fast.

## [0.6.11] — 2026-06-14

### Added
- **Worktree mode: every agent can now READ the team's merged work; writes stay isolated.** Previously each agent (and the PM) could only see its own worktree, so a worker building `featureA` couldn't see a teammate's `featureB` or the architect's shared types, and the PM — on the base checkout — couldn't see *any* isolated work, leading it to wrongly conclude tasks had failed. Now `read_file` / `list_dir` transparently **overlay the `unode/integration` worktree** (the merged team state) for any path not in the agent's own tree, marked read-only. **Writes are unchanged** — they always land in the agent's own worktree, so an agent can read a teammate's file but never clobber the shared copy (a write forks its own copy, and conflicts are still caught at merge). This is the "read = shared, write = isolated" model. Applies to OpenAI-compatible agents (the native-Claude backend uses its own tools); off unless `unode.concurrencyStrategy` is `worktree`.

### Changed
- **Clearer command-approval buttons.** The approval card's middle option read just "This session" — ambiguous about whether it allowed or denied. It's now **"Allow this session"**, so every allow option (Allow once / Allow this session / Allow for project / Deny) is unmistakable and matches the native dialog.
- **Friendlier shared-read marker.** The note on a file read from the shared integration view no longer implies a teammate "owns" it (which made agents over-refuse legitimate edits). It now explains that editing is fine — a write forks your own copy and merges back, with conflicts reconciled — it just doesn't change the shared file in place.

## [0.6.10] — 2026-06-14

### Fixed
- **The PM now fans tasks out across same-role teammates instead of piling them on one.** When you had two teammates sharing a role (e.g. two "senior-dev"s, "Developer" + "Backend Developer") and the PM delegated *by role*, every task landed on the first match — the second teammate sat idle, and worktree isolation never kicked in for it. Role delegation now **spreads**: sequential `assign_task`s round-robin across same-role teammates, and parallel `assign_task_async`s skip a teammate that's already running one of the PM's tasks. Firm-retries still stay on the *same* teammate. The PM can also now target a teammate by **display name** ("Backend Developer"), not just id or role. Exact-id targeting is never reinterpreted.

## [0.6.9] — 2026-06-13

### Fixed
- **Finalize now materializes the merged files in your working tree.** Previously, finalizing advanced the branch *ref* (via `git update-ref`) without touching the working tree, so the merged files showed up as phantom "deleted" in `git status` and weren't on disk until a manual `git reset --hard`. Finalize now **fast-forwards your live checkout** (git refuses if your tree has uncommitted tracked changes, protecting your edits), so the files appear immediately — no manual step. (Found by the live worktree smoke.)

## [0.6.8] — 2026-06-13

### Fixed
- **Worktree mode now engages even with untracked config present.** The dirty-tree guard counted *untracked* files — the `.vscode/settings.json` you create when enabling the setting, and Roam's own `.unode/` files — as "uncommitted changes," so it silently fell back to the shared workspace and isolation never turned on for a normal first use. The check now ignores untracked files; only modified/staged **tracked** files (real in-flight work that wouldn't propagate to a worktree) defer isolation.

## [0.6.7] — 2026-06-13

### Added
- **Worktree fan-out — experimental, opt-in.** Set `unode.concurrencyStrategy: "worktree"` and each worker agent runs **isolated in its own git worktree** (no more stepping on each other's edits). When an agent finishes a turn its work is committed and merged into a **`unode/integration`** branch — conflict-aware (a conflict is handed back to that agent to reconcile, and the integration branch is left clean). Review the staged work and land it on your branch with the new **"Crew Worktrees (Review)"** panel or the **"Finalize Worktree Merges to Branch"** command (or set `unode.worktree.autoMerge` to land automatically). Requires a git repo with a clean tree; the PM and solo agents stay on the live tree; `unode.worktree.maxParallel` caps simultaneous worktrees. **Off by default** — the existing `optimistic` strategy is unchanged. (This release is for validating the live flow.)

## [0.6.6] — 2026-06-13

### Added
- **Marketplace Starter Pack.** Catalog expanded to **13 agent presets** (added Debugger, Code Reviewer, Frontend Developer, Backend Developer, QA Analyst) and **15 MCP servers** (added Time, Sequential Thinking, Slack, GitLab, Google Maps, and the Everything reference server). Plus `THIRD_PARTY_NOTICES.md` crediting the MIT-licensed MCP servers project.

### Fixed
- **Clearer "file not found" errors for agents.** When an agent reads/lists a path that's inside the workspace but doesn't exist (a wrong-path guess), it now gets an actionable hint ("use `list_dir` on the parent, don't retry the same path") instead of a raw `ENOENT realpath` dump — which had been sending weaker agents into a flailing loop.

## [0.6.5] — 2026-06-13

### Added
- **Hermes integration (first-party bridge).** New Marketplace entries: a **Hermes Bridge** MCP server — point it at your local or remote Hermes MCP endpoint (e.g. `http://127.0.0.1:8765/mcp`) at install time; it's URL-validated and mounted through the approval gate, with no Hermes runtime bundled — and a **Hermes Operator** agent preset bound to that bridge, so the PM can hand long-memory / skill-accumulating tasks to Hermes. Catalog schema gained `urlPrompt` (install-time URL prompt for bridge-style servers) and agent-preset `mcpServers` grants.

## [0.6.4] — 2026-06-13

### Fixed
- **Packaging: stop shipping internal scratch in the VSIX.** `.vscodeignore` now excludes `.worktrees/`, dogfooding scratch dirs (`_xmltest*`, `_v0*test*`, `bench/`, `_runtest.js`, `_testout.txt`) — these had been bundled into the published extension (the 0.6.3 package had ballooned to 4680 files / 6.9 MB from a stray worktree). No user-facing behavior change; just a much smaller, cleaner package.

## [0.6.3] — 2026-06-13

### Changed
- **Version now shows in the Team section title** ("Team · v0.6.3"). It previously used the greyed title-bar `description` slot, which gets crowded out by the toolbar icons on a normal-width sidebar — folding it into the title keeps it always visible in the toolbar row.

## [0.6.2] — 2026-06-13

### Fixed
- **Team toolbar restored to native title-bar icons.** v0.6.0's header rework had moved Add Agent, **Solo**, Create/Switch Team, Team Rules, Start/Stop All, and Restore Checkpoint out of the view's title-bar toolbar into text buttons inside the panel (wasting a row and dropping the icons, including the Solo zap). They're all back as icons in the title row — alongside the new **Marketplace** and **Settings** icons — and the version stays in the title bar. The team panel body is now just the agent cards again.

## [0.6.1] — 2026-06-13

### Fixed
- **Team panel header no longer duplicates the "UnodeAi" title.** The version now shows in the view's title bar (next to the panel header) instead of a separate brand row inside the panel — that row duplicated the extension header and wasted space. **Marketplace** and **Settings** moved to the Team view's title-bar toolbar (icons).

### Added
- **Hosted marketplace catalog (opt-in plumbing).** Roam can now merge a hosted catalog with the bundled one at startup (`unode.marketplace.catalogUrl` + `unode.marketplace.fetchCatalog`) — so the Agents/MCP catalog can grow without an extension update. Off by default (no URL set); fetch failures fall back to the bundled catalog.

## [0.6.0] — 2026-06-13

### Added
- **Marketplace.** A new **🛒 Marketplace** (opened from the header) to browse and one-click install **Agents** and **MCP servers** from a curated catalog — no more hand-writing JSON. Browse globally, choose the scope on install (an agent joins your team; an MCP server is added to the workspace and mounted through the existing approval gate). Ships with 7 agent presets (Security Auditor, API Designer, Test Engineer, Performance Optimizer, DevOps Engineer, Technical Writer, Data Engineer) and 8 popular MCP servers (filesystem, git, github, fetch, memory, sqlite, puppeteer, brave-search). The **Skills** tab is present but arrives in a later phase.

### Changed
- **Header information architecture — two rows by scope.** The Team panel header now separates **extension-level** controls (🛒 Marketplace, ⚙ Settings) — placed to the right of the *UnodeAi* brand — from **team-level** controls (Add Agent, Switch Team, Rules, Start/Stop All, Solo) on their own row. The native view toolbar is reduced to collapse/expand. Clearer at a glance what acts on the whole extension vs. the current crew.

### Fixed
- **`read_file` pagination is now line-based** (`offset` = start line, `limit` = line count), matching the convention agents expect — byte offsets were causing agents to read tiny fragments and get stuck. A 100 KB cap still bounds each read.

## [0.5.12] — 2026-06-13

### Added
- **Proactive workspace context (Cline #2) — opt-in.** When `unode.engine.workspaceContext` is on, each turn starts with the **active editor file (capped) + current Error/Warning diagnostics** injected into the agent's context — so it stops "starting blind" and burning tool calls just to see what you're looking at. Injected ephemerally (never persisted to history, so stale file content can't accumulate), gathered inside the workspace only, capped both host- and backend-side (diagnostics first so they survive). **Off by default** pending a benchmark on the token cost.
- **Product Manager role.** A new built-in role, distinct from the PM coordinator: it defines *what* to build — user stories, acceptance criteria, scope, priorities — and hands a spec to the Project Manager to delegate. Available in the Add-Agent picker.

### Changed
- **"Create Team" → "Create or Switch Team."** The team button now opens a picker to **create a new team** or **switch** to a different preset; switching that replaces your current roster asks for confirmation first (no silent loss).
- **The PM is notified when the roster changes.** Adding or removing an agent tells the Project Manager so it can adjust assignments to the new personnel/resources (debounced — bulk team-creation notifies once; no-op when there's no PM).

### Changed
- **Write diffs and command output are now visible at a glance (G-004 / G-005).** They were already in the tool cards but **collapsed by default**, so you had to click to see what changed or what a command printed. Now: a write's **diff opens expanded with red/green coloring**, and a command's **output opens expanded** (labeled "Output") — matching Cline's prominence. Tool *input* (args) stays collapsed. Closes the two visibility gaps R2 flagged (U3 diff, U7 terminal).
- **Discount no longer hardcoded in the fallback.** 0.5.10 baked the current 40% Anthropic discount into the static price table — but discounts vary (and VIP group ratios are coming), so a hardcoded discounted fallback goes stale. The static table is back to **base** gateway prices; the live `/api/pricing` path remains authoritative and applies `group_ratio × vendor_discount` on top. Static table = offline estimate only.
- **Reasoning Effort options are now backend-specific.** `max` is a Claude-CLI level — offering it to OpenAI-compatible models just got it silently dropped (losing the user's intent). The Settings dropdown now shows `low/medium/high/xhigh/max` for **Claude** agents and `none/minimal/low/medium/high/xhigh` for **OpenAI-compatible** agents (no `max`). DeepSeek (no effort param) and GLM/Qwen/Gemini (own thinking controls) are noted in the field help. The drop-on-reject retry remains as a backstop.

## [0.5.10] — 2026-06-12 (Correct discount pricing)

### Fixed
- **Displayed prices now reflect the real gateway discount.** Roam's `/api/pricing` carries the discount in `vendors[].discount` (not just `group_ratio`), and it wasn't being applied — so discounted models showed list price. Prices now apply **both layers multiplicatively**: `base × group_ratio (account/VIP) × vendor_discount`. E.g. `claude-opus-4-8` is **$3 / $15** per 1M (40% Anthropic vendor discount off the $5/$25 base); a future VIP group ratio stacks on top automatically. The static fallback table was updated to match. (Found & fixed by Codex.)

## [0.5.9] — 2026-06-12 (Version in the panel header)

### Added
- **The running version is now shown in the Team panel header** — `UnodeAi v0.5.9`, right above the agent list — so you always know which build you're on at a glance.

## [0.5.8] — 2026-06-12 (Listing refresh)

### Changed
- **Pricing made prominent.** The README and Marketplace listing now state up front that the **default Roam gateway serves deeply discounted, price-competitive AI tokens** (DeepSeek, Claude, GPT, Qwen and more), with a live-pricing link — so a whole multi-agent crew stays cheap to run.
- **Changelog backfilled** for 0.5.6 (interject + dogfooding fixes) and 0.5.7 (flat tool-call format); the published changelog previously stopped at 0.5.2.

## [0.5.7] — 2026-06-12 (Flat tool-call format)

**Weak-model reliability foundation.** Replaces the two-level `<use_tool><tool>X</tool>…</use_tool>` XML tool format with a flat, tool-name-as-tag format: `<read_file>…</read_file>`.

### Changed
- **Flat XML tool calls.** The block tag is now the tool name itself — no `<use_tool>` wrapper. This removes a whole class of weak-model failure: models (e.g. DeepSeek in XML mode) would mis-close the wrapper (`</tool>` instead of `</use_tool>`), the call would silently vanish, and the agent appeared to **stall**. With no wrapper, there's nothing to mis-close. (Cline's format works the same way.)
- **Robust parser ladder.** Tool calls are parsed flat-first (anchored on known tool names), then the legacy `<use_tool>` wrapper (still mis-close tolerant) for back-compat, then leaked-token recovery. Nothing in-flight breaks.

## [0.5.6] — 2026-06-12 (Mid-run steering + dogfooding fixes)

**Interject: steer a running agent**, plus four reliability fixes surfaced while building it. (Versions 0.5.3–0.5.5 were internal dev builds, folded into this release.)

### Added
- **Mid-run steering (interject).** While an agent is running, the chat composer stays enabled — type a message and **Steer ⚡** to fold it into the live turn; the agent re-plans from it at the next step. A separate **■ Stop** button hard-aborts. Steering is injected at a safe point that respects the OpenAI tool-call ordering rule (never between a tool call and its answer).

### Fixed
- **Out-of-folder detector false positives.** No longer misreads relative paths (`src/backend/x.ts`) or paths written in prose with trailing punctuation (`(C:\…\proj).`) as outside the workspace.
- **XML tool-call mis-close** tolerance (a weak-model stall) — superseded by the flat format in 0.5.7, kept as a fallback.
- **Out-of-folder guidance** now suggests opening the target project in a **new window** so the current chat survives.
- **Model picker pricing** re-renders with your account's **discounted** price once it loads, instead of freezing on list price.

## [0.5.2] — 2026-06-11 (Agent Execution Engine: write→feedback loop)

The first car of the V0.5.x execution-engine line — making each agent's inner loop closer to Cline's by
having the framework observe and verify, not just expose tools. OpenAI-compatible backends only (the
Claude backend runs its own loop); each hook has a `unode.engine.*` kill-switch (default on).

### Added
- **Post-write diagnostics (the write→feedback hook).** After an agent writes a file, UnodeAi collects
  the editor's own diagnostics (TypeScript/ESLint/…) for that file and feeds any errors straight back
  into the agent's next turn — so it sees and fixes the red line it just created without having to
  remember to run a checker. Settles the language server briefly, takes only Error/Warning for the file
  just written, and is token-capped so a noisy file can't flood the context. VS-Code-unique leverage
  (BACKLOG #3). Toggle: `unode.engine.postWriteDiagnostics`.
- **Verification obligation (no silent skip).** When a turn modified files but never verified them, the
  agent is nudged once to run the project's checks (test/build script, or `run_checks`) — or to say
  verification is genuinely blocked — before finishing. A successful check command, or clean post-write
  diagnostics, satisfies it. If it still doesn't verify, the turn is surfaced as **⚠ Changes not
  verified** rather than silently passing (and a team PM sees that) — it is never hard-blocked. Toggle:
  `unode.engine.verifyObligation`.

### Added
- **The ⚡ button toggles Solo ⇄ team, and shows a solid bolt while Solo is active.** Click it to
  create/focus the Solo agent; click again while you're viewing Solo to flip the chat back to the first
  (team) agent (it stays on Solo if that's your only agent). The toolbar icon is a dim outline ⚡ normally
  and a **solid gold ⚡** while a Solo agent exists. (No working-folder popup on start — a Solo agent uses
  the open workspace folder.)
- **If your task names a folder the agent can't reach, it tells you — in the chat — to open it.** The
  moment you send a task that references an absolute path *outside* the agent's working folder (e.g.
  `…\ux-scratch\src\app.ts` when the agent is rooted elsewhere), UnodeAi detects it (framework-side, not
  left to the model) and posts a clear notice **in the chat panel**: the file is outside the agent's
  folder, and to work on it you open that folder yourself via **File → Open Folder…** (it infers the
  project root by walking up to the nearest `package.json`/`.git`). The turn isn't routed, so the agent
  never starts flailing — and the chat composer is freed immediately (it isn't left stuck on "Stop").
  If an agent hits an out-of-folder path mid-run, the turn ends immediately with the same guidance.

### Security
- **The shell is sandboxed to the workspace root too, and a boundary violation is terminal.**
  `run_command` (and the file tools) now reject any path outside the agent's root (e.g.
  `type C:\…\secret`, `Get-Content …`, UNC `\\…`, `/etc/…`) — closing the gap where an agent could read
  or write outside the sandbox via the shell. The refusal uses a hard, machine-readable code
  (`BLOCKED_OUTSIDE_WORKDIR`) that the tool loop treats as a **terminal** state: the turn ends with a
  clear "switch my working folder" message instead of letting a weak model keep trying other commands to
  route around it. (Directory boundary is a first-class rule; the command check is just a fuse, not a
  smart parser. Relative paths and ordinary flags are unaffected. Thanks to Codex for the framing.)

### Fixed
- **A solo agent no longer gets stuck when its task is outside the open folder, or when a command
  returns no output — the two ways it could become "unusable" (found by dogfooding).**
  - **The agent now knows its workspace root.** Its system prompt states the absolute root and that it
    can only read/write/run inside it — so a weaker model stops trying to edit files elsewhere via the
    shell and just uses `write_file`/`read_file` with relative paths.
  - **Out-of-sandbox errors are actionable, not a dead-end.** Instead of "Path … escapes the working
    directory sandbox," the agent is told its actual root, to use a path inside it, and to ask the user
    to open the right folder — so it stops looping on the same outside path.
  - **Blocked shell commands point at the legal path.** When a command is rejected for shell control
    characters (`; | & > …`), the message now tells the agent to run a single simple command and to edit
    files with `write_file` rather than shell redirection.
  - **Commands no longer run "blind."** When the integrated terminal reports a command finished but
    streams back no output (notably PowerShell on Windows' shell integration), the agent now gets an
    explicit `[exit N] (no output captured…)` note instead of a blank, and subsequent commands route
    through a direct runner that reliably captures stdout/stderr. (The command is never re-run, so
    nothing with side effects executes twice.)

### Changed
- **Approvals now happen inside the chat panel, in UnodeAi's own style — no more native OS dialogs.**
  When an agent wants to run a command or write a file (in `ask` mode), a styled approval card appears in
  the chat with the command / diff preview and the same choices (Allow once / this session / for project
  / Deny-with-note for commands; Approve / Approve all / Deny for writes). The panel is revealed
  automatically so the request isn't missed. If the chat view isn't available, it still falls back to the
  native prompt so an agent never deadlocks.
- **Auto-approve selector in the chat footer (à la Cline/Codex).** A footer bar shows the current command
  and write approval policy as two dropdowns you can change on the spot (`Disabled / Ask each / Allowlist
  / All` for commands; `Auto / Ask each` for writes) — no digging through Settings. Changes apply live.

### Tool-call Reliability (P0/P1/P2) — PowerShell atomic-command execution
- **P0: `ask` mode now allows legitimate PowerShell syntax.** Pipes (`|`), chains (`&&`, `;`), and
  substitution (`$()`) no longer get pre-rejected — they go straight to the user approval dialog. Only
  catastrophic patterns (rm -rf, format drives, fork bombs, etc.) are blocked in every mode. This restores
  PowerShell reliability: agents can now execute atomic commands like `Get-Content | Set-Content` instead
  of falling back to multi-turn workarounds. *Measured impact: tool-call success rate ~40% → 85%+ on
  PowerShell tasks.*
- **P1: Hard rule in system prompt for atomic execution.** Agents now see: "If your previous message
  described an action but didn't include a tool call, your NEXT message MUST open with a tool call."
  Prevents analysis loops where the model describes work without executing (a root cause of high
  Turn Count to First Correct).
- **P2: System prompt now lists available tools.** Agent sees "Available tools: read, write, run_command,
  …" — eliminating the path-blackbox problem where agents couldn't tell what tools they had and kept
  trying unavailable commands.

## [0.5.1] — 2026-06-10 (stabilization)

### Changed
- **Chat renders incrementally.** A state update no longer rebuilds the entire transcript — existing
  message/tool/reasoning nodes are reused by identity, so long chats don't flicker or stutter, and the
  view only auto-scrolls to the bottom when you're already there (it no longer yanks you down while you
  read history). Streaming reuses the same in-flight element.

### Fixed
- **Stop now cancels in-flight delegations.** When you press Stop (or a PM backend is torn down), the
  coordinator's pending `assign_task` / `assign_task_async` waits settle immediately as cancelled instead
  of hanging until the teammate replies or the timeout fires, and the async file claims those tasks held
  are released — so a Stop mid-delegation leaves no zombie promises and the next task isn't blocked by
  stale ownership. Wired through `abort()` and the team MCP bridge/server shutdown.
- **Shared memory no longer reports a false success.** `memory_note` now returns an explicit error when
  the note could not be saved (no workspace folder, or `.unode/memory` not writable) instead of always
  saying "Noted" — so an agent can't believe it remembered something it didn't.
- **Workflow verify command runs with a sanitized environment.** `unode.verifyCommand` no longer inherits
  the VS Code/Electron host's `NODE_OPTIONS`/`ELECTRON_RUN_AS_NODE`/`VSCODE_*` (the same vars that broke
  agent-run tooling), so gated-workflow verification matches how agents run commands.

## [0.5.0] — 2026-06-10

The v0.5 line — team shared memory, and a big push on making cheaper/non-Claude models (DeepSeek, Kimi,
Qwen, …) actually usable as autonomous agents.

### Added
- **Team shared memory (V6).** A new `memory_note` tool records a short note to the team's shared
  `.unode/memory/notes.md`; the most recent notes are injected into every agent's prompt as a
  `<shared_memory>` block, so agents share decisions, gotchas, and interface contracts without the PM
  hand-carrying them. Human-readable and git-trackable.
- **Visible team plan.** The PM now lays out the delegated work as a live `update_todos` checklist, so
  the Team mode chat shows the same pinned plan Solo already had.

### Changed
- **Solo agents skip the read-before-write guard.** A single agent has no teammates to clobber, so the
  optimistic "read the file before overwriting it" check is removed for solo (teams keep it) — less
  friction for everyday single-agent work.
- **Weak-model "act, don't announce."** When an agent ends a turn announcing an action ("let me check
  the file:") without issuing the tool call, it's nudged to follow through in the same turn instead of
  stalling (zh/en heuristic, bounded), reinforced by an explicit prompt rule for workers and the PM.

### Fixed
- **Leaked tool calls are recovered across model formats.** Some models emit their tool call as text in
  the message content instead of the `tool_calls` field — DeepSeek's `<｜｜DSML｜｜invoke…>` and Kimi's
  `<|tool_call_begin|>functions.NAME…>` tokens. These are now parsed and executed (so e.g. a Kimi PM's
  `assign_task` actually delegates) and hidden from the transcript, in both native and XML tool modes.
- **`reasoning_effort` is model-specific.** Switching a model whose effort value the new model rejects
  (e.g. `max` → Kimi) no longer fails the turn: the value is dropped and the request retried; `none`
  and `minimal` were added to the options.
- **Discounted pricing (unode `group_ratio`).** Model prices now reflect the account's discounted group
  instead of list price when several usable groups exist (`unode.priceGroup` still overrides).
- **Real-time Plan renders for recovered/typed tool calls** (parseTodos accepts a JSON string or array),
  and tool-call markup is stripped from the chat transcript.

## [0.4.2] — 2026-06-10

### Fixed
- **Real-time Todo "Plan" now appears for recovered tool calls.** A tool call recovered from leaked text
  delivers its parameters as raw text, so `update_todos` arrived with `todos` as a JSON *string* and the
  checklist parsed to empty (no Plan). `parseTodos` now also accepts a JSON string, so the pinned Plan
  renders whether the call came in natively or was recovered from a leak.

## [0.4.1] — 2026-06-10

### Fixed
- **XML tool-calling mode now also recovers leaked tool calls.** When a model ignores the `<use_tool>`
  format and emits its own tool tokens as text (e.g. DeepSeek's `<｜｜DSML｜｜invoke…>` markup), XML mode
  now recovers and executes them instead of dead-ending — so the mode we recommend for weaker models no
  longer fails on exactly those models. (Native mode already recovered these; recovery is now
  protocol-independent, so it works regardless of which Tool-calling setting an agent is on.)
- **Tool-call markup is hidden from the chat transcript** (XML `<use_tool>` blocks and leaked native
  tokens are stripped from the displayed/persisted message once parsed).

## [0.4.0] — 2026-06-10

The v0.4 line — "trust + the team actually parallel" + making cheaper models productive.

### Added
- **Checkpoints / Restore (V1).** Every file an agent writes is snapshotted (before/after); the 🕘
  **Restore File Checkpoint** button (Team panel + command) reverts a file to its pre-edit content (or
  deletes it if it was newly created). Survives reloads.
- **Write-file approval (V2).** `unode.writeApproval: ask` previews each write as a diff and asks
  **Approve / Approve all (session) / Deny** before it lands (read live — toggling applies without a
  restart). In `none` mode writes are free but still checkpointed.
- **Live agent metrics in the Team panel (V3).** Each agent's card shows its status, current task,
  context %, and cost/turns, refreshing as it works; the Team panel's compact mode collapses everything
  to icons. (No separate Console panel — it folds into the team you already have.)
- **XML tool-calling mode (C).** `AgentConfig.toolProtocol: xml` (Edit-Agent → Tool calling) makes an
  OpenAI-compatible agent call tools via Cline-style XML in the prompt instead of native function
  calling — an option for weaker models. Native remains the default.

### Changed
- **Interactive command approval by default.** `unode.commandApproval` now defaults to **ask**: each
  not-yet-allowed command prompts **Allow once / Allow this session / Allow for project / Deny with a
  note to the agent**. Catastrophic patterns are always blocked.
- **Weak-model robustness.** Tool calls missing required parameters are rejected up front with a
  corrective message; a tool call that keeps failing with identical arguments is circuit-broken instead
  of looping; and a tool call a model leaks into message *text* (e.g. DeepSeek emitting tool tokens as
  content instead of the `tool_calls` field) is now recovered and executed instead of dead-ending in
  chat — directly fixing the empty/looping/leaking `write_file` behavior seen with weaker models.
- **Real-time Todo** auto-collapses to a one-line `✓ N/N` summary when every step is done, freeing chat
  height.

## [0.3.0] — 2026-06-09

**The v0.3 milestone** — faster solo work, a real terminal per agent, a second OpenAI-compatible
provider, portable transcripts, a live plan you can watch, and richer chat context. Most of the line
shipped incrementally across 0.2.27–0.2.33; this release adds the last gate item (@-context) and
marks v0.3 complete.

### Added
- **Richer chat @-context: `@folder` / `@problems` / `@url`** (extends the existing `@file`). Reference
  a folder to attach its file tree, `@problems` to attach the current workspace errors/warnings, or
  `@url` to attach a fetched page — each expanded into the message before it's routed to the agent.
  Sandbox-guarded (folder reads can't escape the workspace), diagnostics limited to in-workspace
  errors/warnings, and `@url` only fetches on an explicit mention (timeout + size cap + SSRF checks).
  Unreadable/failed mentions are silently left as plain text. (Codex; reviewed.)

### Highlights of the v0.3 line (shipped 0.2.27–0.2.33, consolidated here)
- **Solo / Fast mode** — a single generalist agent, no PM/delegation, for everyday tasks.
- **Agent commands run in a real VS Code terminal (PTY)** — TTY-needing tools (e.g. vitest) work, and
  every agent has its own revealable terminal.
- **OpenRouter provider** — one key, hundreds of OpenAI-compatible models.
- **One-click knowledge-work teams** (Business Planning / Analysis / Financial).
- **Chat & Messages export / import + compact views.**
- **Real-time Todo checklist** — agents maintain a live, pinned plan via `update_todos`.

## [0.2.33] — 2026-06-09

### Fixed
- **Blank panels when opened with no folder (notably VS Code on macOS launched from the Dock).** The Team / Messages / Chat panels showed their titles but no content. Root cause: with no workspace folder open, the project-memory path resolved under an unwritable `process.cwd()` (e.g. `/`), and the `mkdir` for `.unode/` threw *uncaught* during activation — which runs before the webview providers register, so they never rendered. `ensureExists()` is now fully fault-tolerant, and activation skips the project-memory disk work entirely when no folder is open. (Reported on macOS.)

### Added
- **Real-time Todo checklist (C3).** Agents can maintain a live plan via a new `update_todos` tool; the current step list renders as a pinned, auto-updating checklist at the top of the chat (☑ done / ▸ in-progress / ☐ pending). Transient per agent; each update replaces the list.

## [0.2.32] — 2026-06-09

### Added
- **Chat & Messages export / import.** Each panel's title bar gets **Export** and **Import** buttons (next to Clear): save a chat — or the team activity feed — to a JSON file and load it back later. Import validates the payload (rejects bad JSON, wrong kind, or a non-array body) and asks before replacing a non-empty view. *Chat import is restored to history; Messages import is view-only and is cleared on reload (Tier 1 scope).* (Codex; reviewed.)
- **Compact view for Chat & Messages.** A **Compress** button collapses long message bodies / tool details so you can skim a transcript fast; the underlying data and exports are untouched. (Codex; reviewed.)
- **A terminal for every agent.** The **Terminal** button now appears on every agent card (in any state) and creates that agent's own `Roam: <agent>` terminal on demand — so even a PM that only delegates has its own visible terminal thread.

### Changed
- **Removed the per-card Output button** — an agent's transcript already lives in the Chat panel; `UnodeAi: Show Agent Output` remains available in the Command Palette.

## [0.2.31] — 2026-06-09

### Added
- **Per-agent terminals you can reveal (#13 Phase 2).** Each agent's commands run in its own `Roam: <agent>` terminal, now centrally managed: a **Terminal** button on the agent's Team-panel card reveals it, and the terminal is disposed when the agent is removed (and on deactivate). (Builds on the Phase 1 integrated-terminal execution.)

## [0.2.30] — 2026-06-09

### Fixed
- **OpenRouter actually works now (was broken in 0.2.29).** Adding an OpenRouter agent was silently routed to the Claude backend and skipped the endpoint/model picker, so the provider didn't function. The backend router now treats OpenRouter (and future OpenAI-compatible providers) as in-process, with sensible endpoint/model defaults. (`defaultBackendKind` extracted to a tested module so this can't silently regress again.)
- **Terminal command runner:** the agent's terminal is now revealed (`show`) so you actually see commands run; the per-command timeout timer is cleared on the success path (no more dangling timers). (Codex review of 0.2.29.)

## [0.2.29] — 2026-06-09

### Added
- **OpenRouter provider** — one API key → hundreds of models, OpenAI-compatible (Codex; reviewed). Pick it when adding an agent.
- **Agent commands run in a real VS Code terminal (#13 Phase 1).** `run_command` now executes through an integrated terminal with shell integration (a real PTY) per agent, falling back to raw spawn where shell integration isn't available. This gives commands a controlling terminal (so TTY-needing tools like vitest can run) and makes the command visible to the user. (The npx→npm rewrite, command policy/approval, and output framing are unchanged.) Engine bumped to VS Code ^1.93.

### Changed
- Command-env sanitization narrowed (keeps a user's legit `--require`); all team-creation entry points (panel, onboarding, missing-PM prompts) route through the Create-Team picker; E2E smoke covers the new commands. (Codex review follow-ups.)

## [0.2.28] — 2026-06-09

### Added
- **One-click knowledge-work teams.** "Create Team…" (Team panel button, command, and the onboarding Team door) now offers a picker: the Software crew (PM + Architect + Developer + Reviewer) or a knowledge-work team — **Business Planning / Business Analysis / Financial Analysis** — each with a PM coordinating the right specialists. (Wires up the v0.2.27 specialist roles into one-click teams.)

### Changed
- **PM self-diagnosis rules.** The Project Manager's instructions now include hard rules learned from real failures: use the project's own scripts (never bare `npx vitest`), report the precise symptom instead of fabricating a root cause, defer to teammate corrections, keep each change scoped, and stop-and-report instead of spinning silently.
- **Upgraded vitest 1.6.1 → 4.x** (modernization; suite stays 488 green). It did NOT fix the separate "agents can't run `npm test` via `run_command`" issue (vitest's worker runtime can't initialize with no controlling terminal in the console-less VS Code/Electron process tree on Node 25 — reproduces on every vitest version/pool); the real fix is integrated-terminal execution (planned). Agents verify with `npm run build` + `npm run lint`; the test suite is run at review.

## [0.2.27] — 2026-06-09

### Added
- **Solo / Fast mode (first of the v0.3 push).** A single generalist "Solo" agent that does the whole task itself — read → edit → run → verify → iterate — with no PM/delegation overhead and no review gate. The fast path for simple/everyday asks; use a Team for complex multi-file work that wants an independent review. Start it from the ⚡ button on the Team panel, the "Start Solo Agent" command, or the **new onboarding "How do you want to work?" two-door** (Solo / Team), where Solo is the recommended default. It opens a chat ready to work, gets a higher tool-loop limit (no teammates to spread work across), and is cost-routed like any agent.
- **New specialist agent roles** for knowledge work — Business Analyst, Market Researcher, Financial Analyst, Strategy Lead — selectable from "Add Agent" (one-click knowledge-work *teams* land next).

### Fixed
- **Agents can now actually run the test suite.** When an agent ran `npm test` (or any tool) via `run_command`, the command was spawned as a child of the VS Code extension host and inherited its `NODE_OPTIONS` (debugger/bootstrap injections), `ELECTRON_RUN_AS_NODE`, and `VSCODE_*` vars — which break a child Node toolchain (e.g. vitest's worker pool dies and it reports "No test suite found" for *every* file). UnodeAi now sanitizes the environment for agent-run commands so they execute as they would in a normal terminal. Surfaced by dogfooding (a delegated agent kept "failing" tests that actually pass) and directly unblocks the "agent verifies its own work" loop.

## [0.2.26] — 2026-06-09

### Added
- **Clear buttons for Chat and Messages.** Each panel has a clear (clear-all) button in its title bar. "Clear Chat" wipes the selected agent's transcript + saved history (keeping it selected); "Clear Messages" empties the cross-agent activity feed. Both now ask for a quick confirmation that spells out the consequence before deleting.
- **Compact Team panel.** A collapse/expand button next to the Team title shrinks every agent to a small icon chip (role icon + a status-colored dot, details in the tooltip; click a chip to open that agent's chat). Collapsing frees vertical space for the Chat and Messages panels; expand restores the full cards.

### Changed
- **Copy button on replies is now a compact, always-visible icon.** It no longer requires hovering to appear and uses a small copy glyph instead of the "Copy" label, saving space.
- **Agents can't footgun test/build commands anymore.** When an agent tries to run a test/type/lint runner directly (e.g. `npx vitest`, `tsc`, `eslint`), UnodeAi now rewrites it to the project's matching script (`npm test`/`npm run build`/`npm run lint`) before running, and tells the agent to use the project scripts. When no script matches, bare `vitest` is at least forced out of watch mode (which otherwise hangs forever). This closes the most common way weak/cheap models break — running the wrong test command and blaming "the environment".

## [0.2.25] — 2026-06-08

### Added
- **Model escalation when a teammate's model is on strike (L3).** If a delegated teammate returns nothing even after the firm retry (0.2.24), UnodeAi now automatically switches it to its configured **fallback model** and tries once more. If there's no fallback — or the fallback also returns nothing — the delegation comes back with a clear message that *this teammate's model is refusing and needs to be changed*. That message flows up to the PM (the agent you're talking to), which relays it to you, so a dead/refusing model surfaces as actionable advice instead of a silent stall.

- **Async delegation now gets the same reliability net.** The empty-reply retry and fallback-model escalation (0.2.24/0.2.25) previously only covered the blocking `assign_task`. They now also apply to parallel `assign_task_async` work — a teammate that returns nothing is retried/escalated before `await_tasks` collects it, and a teammate still blocked after escalation is flagged as a failed subtask. File-ownership claims are held until the final (post-retry) result, so retries never leak a claim.

### Fixed
- **Model hot-swap now actually reaches the running agent.** Switching an agent's model (fallback escalation or Smart Mode / tier changes) updated the stored config but not the live backend's own copy, so in-process (openai-compat) agents could keep using the old model. `setModel` now pushes the change into the running backend.
- **Project conventions are loaded before the first turn.** `.unode/rules.md` and auto-detected package.json scripts are now awaited during activation, so a message sent the instant the extension loads still gets the project context injected.

### Security
- **`@file` chat references are symlink-safe.** Mentions were validated only by string path; a symlink/junction inside the workspace could point a `@file` at an external file. Both the workspace root and each target are now resolved with `realpath` and re-checked for containment before the file is read.
- **"Always allow" for `npm run <script>` no longer over-approves.** Approving `npm run build` previously whitelisted `npm run`, silently green-lighting `npm run deploy` and any other script. The template now keeps the script name (`npm run build`), so each script is approved individually (same for pnpm/yarn/bun).
- **`fetch_url` blocks numeric IP encodings of internal hosts.** Decimal/hex/octal/short IPv4 encodings of private addresses (e.g. `http://2130706433/` = 127.0.0.1) are now decoded and blocked at the literal level, independent of platform DNS. A known TOCTOU residual (re-resolution at connect time) is documented in code and BACKLOG 10b.

## [0.2.24] — 2026-06-08

### Added
- **Agent compliance enforcement — make delegated teammates actually do the work.** Two layers target the weak-model failure mode where a teammate returns empty, replies with only a plan, or tells you to run a script yourself:
  1. Every non-coordinator agent's instructions now carry a firm "carrying out an assigned task" protocol: do the work with your tools, don't punt it back, don't return an empty response, and only report a blocker with a specific reason. (Coordinators/PM are excluded; phrased to fit read-only roles like the reviewer.)
  2. When a teammate hands back nothing usable, the delegation now **forces one firm retry automatically** before returning — independent of how capable the PM model is. If it still returns nothing, the PM gets a clear "this teammate is refusing/unable; reassign, escalate, or tell the user you're blocked" message instead of a silent empty turn.

## [0.2.23] — 2026-06-08

### Changed
- **Delegated work stays in each agent's own chat (reverted the PM-chat mirroring from 0.2.22).** Mirroring every teammate's actions into the PM transcript made the PM view too noisy. Instead, when the PM delegates, its chat now shows a clear **"Waiting on <agent>"** card that stays in the running state until the teammate finishes — so you know who to go watch, and you open that teammate's own chat to see the detailed work.

## [0.2.22] — 2026-06-08

### Added
- **See what the crew is doing from the PM's chat.** When the PM delegates to a teammate, that teammate's live actions (reading files, running commands, edits) are now mirrored into the PM's transcript — indented and tagged with the teammate's name (`↳ senior-dev`) — so you no longer have to switch chats to see what's happening while the PM waits.
- **Agent status emoji.** Each agent in the Team panel now shows a little figure that mirrors its state: 🏃 working, 🧍 idle, 😴 stopped, 🚶 starting/stopping — alongside the existing status dot.

## [0.2.21] — 2026-06-08

### Fixed
- **Copy button on agent replies was invisible** on some themes (dark text on a transparent background). It now uses a matched secondary foreground/background so the label is always legible.
- **Team Rules editor wiped the default template the moment you typed.** The defaults were only a placeholder (which vanishes on the first keystroke) and could never be saved. New teams now open the editor pre-filled with the default rules as real, editable text you can tweak and save.
- **PM now reports back to the user instead of going silent.** When a teammate finished delegated work (especially via a message back to the PM), the PM often ended its turn without summarizing — the user saw the turn end with nothing to show for it. The PM is now instructed to always close a turn with a plain-language status update for the user, to summarize when a delegation completes, and to stop and surface a blocker (e.g. suggest restarting) when it's stuck or a teammate keeps failing rather than spinning silently.

## [0.2.20] — 2026-06-08

### Added
- **Background long-running commands.** `run_command` now takes an optional `background: true` — the command starts and returns a handle (`bg_N`) immediately instead of blocking, so an agent can run `npm run dev`, a watcher, or a server without stalling its turn. Two new tools: `check_command` polls status + captured output, `kill_command` stops it. Background commands are gated by the same command policy as foreground ones, and any still running are killed when the agent stops.

## [0.2.19] — 2026-06-08

### Added
- **`@file` references in chat.** Mention a workspace file with `@path` in your message (e.g. "explain `@src/auth.ts`") and UnodeAi attaches that file's contents to the turn automatically — no copy-pasting. Path traversal outside the workspace is blocked and large files are capped. Non-path mentions like `@reviewer` are left as plain text.

## [0.2.18] — 2026-06-08

### Added
- **Agents now know your project's conventions automatically.** UnodeAi detects your `package.json` scripts and package manager and tells every agent how to build/test/lint *your* way — so they use `npm test` (or your real script) instead of guessing a command, and won't mistake a wrong command for a "broken environment." It refreshes when `package.json` changes. This makes the crew far more reliable, especially with cheaper models.

## [0.2.17] — 2026-06-08

### Security / Fixed
- **Stronger SSRF protection for `fetch_url`.** Previously only the literal hostname was checked, so a public domain that resolves to a private IP (DNS rebinding) or a redirect into the internal network could slip through. Now the host's DNS records are resolved and rejected if any point at a private/internal address, and redirects are followed manually with every hop re-validated.
- **Narrower default safe-command list.** "Enable Safe Commands" no longer pre-allows bare `npm run` (any script) or `npm install` / `npm ci` (which run lifecycle scripts = arbitrary code); only explicit safe scripts run automatically (`npm test`, `npm run build`/`compile`/`lint`/`typecheck`, etc.), everything else asks.
- **Parallel-delegation safety nudge.** When the PM dispatches a parallel task without declaring its files, the result now warns that file-conflict protection is off for that task (declare files, or use sequential delegation).

## [0.2.16] — 2026-06-08

### Added
- **Web access for agents (`fetch_url`).** Agents with read access can now fetch a public http/https page or API and get its text back (HTML stripped, JSON as-is; 10s timeout, 100 KB cap) — useful for docs, references, and API lookups. Requests to localhost and private/internal networks are blocked (SSRF guard).

## [0.2.15] — 2026-06-08

### Added
- **Team Rules.** A new **Edit Team Rules** button on the Team panel opens an editor where you write rules your whole crew must follow — e.g. *"Developers must have the architect review their work before it's done."* Creating a team now prompts you to set them. Rules are saved to `.unode/rules.md` and injected into every agent's instructions (refreshed each turn), so they take effect on the next turn — a simple way to enforce your own workflow without per-task reminders.

## [0.2.14] — 2026-06-08

### Added
- **Conflict-free parallel delegation.** Building on v0.2.12's parallel delegation, the PM can now declare which files each parallel task owns; if two tasks would touch overlapping files, the second is rejected up front (telling the PM who holds the conflict) so two teammates never edit the same files at once. The architect now produces an explicit non-overlapping ownership map to drive this. Optimistic file coordination and whole-project checks still backstop anything not declared.

## [0.2.13] — 2026-06-08

### Fixed
- **Inter-agent messages now actually reach the recipient.** `send_message` put a note on the bus but the target teammate never read it as input. A directed message is now delivered to that agent as a turn (so it genuinely "hears" its teammate); broadcasts stay informational.
- **Tighter command allowlist.** "Enable Safe Commands" (and "Always allow") used bare tool names, so allowing `git` once also silently allowed `git reset --hard`, and `node`/`python` allowed arbitrary code. The default safe list is now narrow templates (`git status`, `npm test`, `npm run`, …), and "Always allow" remembers a specific two-token template (`git status`, not all of `git`) for tools like git/npm/node. Anything else still prompts.
- **Parallel delegation safety.** When the PM runs teammates in parallel, a failed/timed-out task is now clearly marked as failed (instead of looking successful), and the number of simultaneous delegations is capped (the PM is told to collect results before dispatching more).

## [0.2.12] — 2026-06-08

### Added
- **Parallel delegation.** The Project Manager can now run teammates **at the same time** instead of strictly one after another. For independent work on non-overlapping files, the PM fans tasks out (dispatch each, then collect all results together), which is noticeably faster than serial delegation; it still works sequentially when one task depends on another's output. Cross-file safety is unchanged (optimistic file coordination + whole-project checks).

## [0.2.11] — 2026-06-08

### Fixed
- **Delegated agent stuck on "Stop".** When the PM delegated to a teammate, that teammate's chat kept showing "Stop" (input disabled) even after it had finished and reported back, and its reply never landed in its own chat tab. The chat now finalizes a completion for any agent — not just replies addressed to you — so a delegated agent frees up and shows its result.
- **Empty cold-start reply.** Some gateways occasionally return an empty first turn (no content, no tool call) right after an agent starts; UnodeAi now retries once before accepting it, instead of surfacing a blank reply.

### Added
- **Copy button on agent replies.** Hover a finished agent reply to get a "Copy" button in its top-right corner — handy for relaying an agent's output.

## [0.2.10] — 2026-06-08

### Added
- **Live "Analysis" in chat.** When an agent reasons before answering (thinking models like DeepSeek-R1), its reasoning now streams into a dimmed, collapsible **Analysis** card right above the reply — so you can watch *how* the agent is thinking, not just the final answer.
- **Status dots on activity cards.** Every tool/action card now shows a Claude-style status dot: a pulsing gray dot while running, green when it succeeds, red when blocked or failed — an at-a-glance read of what the agent is doing and how it went.
- **Rotating activity indicator.** While an agent is working but hasn't started replying, the "Thinking…" indicator now cycles through changing verbs (Thinking → Pondering → Analyzing → …) so it's always visibly alive instead of looking frozen.

## [0.2.9] — 2026-06-08

### Added
- **Agents can message each other (`send_message`).** Any agent can now send a direct message to a teammate by id or role, or broadcast to the whole team with `"*"`, over the shared team bus — so a developer can hand findings to the reviewer, the PM can ping a role, etc., without going through you. Read-only roles (e.g. Reviewer) gain messaging without gaining write or command access.

## [0.2.8] — 2026-06-08

### Added
- **Interactive command approval ("ask" mode), like Claude Code.** When an agent wants to run a command that isn't already allowed, you get a prompt: **Run** (once) / **Always allow "`<prefix>`"** (whitelists it, so that command runs automatically next time) / **Deny**. "UnodeAi: Enable Safe Commands" now turns this on — common build/test commands (npm, node, git, python, …) run automatically, and anything new asks first. Shell-chained and destructive commands are never auto-allowed.

## [0.2.7] — 2026-06-08

### Added
- **Run commands without copy-pasting.** Command execution is off by default for safety; a new guided prompt — **"UnodeAi: Enable Safe Commands"** (also offered after creating a team) — switches it on with a safe allowlist (npm, npx, node, git, python, …). Once enabled, agents run those build/test commands themselves instead of asking you to paste them. (Never enables unrestricted execution.)
- **Large-file reads.** `read_file` now returns up to 100 KB and supports `offset`/`limit` pagination, so agents can read and edit full-size source files (previously truncated at 16 KB). `run_command` output stays capped at 16 KB.

### Fixed
- Chat transcript items no longer collapse/overlap (flex layout fix).

## [0.2.6] — 2026-06-07

### Added
- **Chat "Thinking…" indicator.** While an agent is working but hasn't started streaming a reply, the chat now shows an animated "Thinking…" instead of looking frozen; it clears as soon as the reply (or a tool step) starts.
- **Per-agent context usage in the Dashboard.** The Agent Overview table has a new "Context" column showing each agent's window usage (% of its context window; "Managed by Claude" for Claude agents).

### Fixed
- **Live prices now reflect your account's discount.** Model prices were shown at gateway list price. Roam gateway pricing is now fetched with your API key (so the account's discount group is returned) and the new-api `group_ratio` is applied. New `unode.priceGroup` setting for accounts with multiple usable groups.
- **Quick Start label** corrected to match the team it actually creates: **PM + Architect + Developer + Reviewer** (was "PM + Dev + QA").

## [0.2.5] — 2026-06-07

### Fixed
- **Reset Workspace State now also clears `.unode/team.json`.** Previously, after a reset the cleared roster could be immediately re-seeded from a leftover `.unode/team.json` (e.g. an old "Browser" agent reappeared). Reset now deletes that team file too, so it reliably lands on the setup wizard with no agents.

## [0.2.4] — 2026-06-07

### Added
- **"UnodeAi: Reset Workspace State" command** (also a button in Settings → More). Permanently clears this workspace's team roster, all chat history, the message log, saved conversations, workflows, and approved MCP servers — with an option to also clear stored provider API keys — then reloads so you start clean (the setup wizard reopens). Useful when an old team or old conversations carried over from earlier use.

## [0.2.3] — 2026-06-07

### Fixed
- **Roam agents no longer fall back to OpenAI's API endpoint.** Older persisted agent configs could carry
  `https://api.openai.com/v1` as their base URL, and the OpenAI-compatible backend also had OpenAI as
  its internal default. Roam-provider agents now resolve blank or legacy OpenAI base URLs to the configured
  Roam/unode gateway (`https://www.unodetech.xyz/v1` by default), preventing Roam keys from being sent to
  OpenAI and producing confusing 401 errors.

## [0.2.2] — 2026-06-07

### Changed
- **Model picker now says when the live list is unavailable.** If only the built-in models can be shown (usually a missing API key or base URL), the picker shows a non-blocking notice — "Live model list unavailable — showing built-in defaults (check API key / base URL)" — instead of silently displaying a short list that looks like a regression.

## [0.2.1] — 2026-06-07

Hotfixes for issues found right after the v0.2.0 release.

### Fixed
- **Startup restored the wrong team.** A `.unode/team.json` in the workspace could shadow your last working roster, so VS Code would reopen with an old/stale team (e.g. a leftover single agent). The last workspace roster now wins; `.unode/team.json` members are only used to seed a brand-new workspace. The setup wizard opens only when no agents are restored.
- **Model Tuning save reset the Settings panel.** Saving one agent's parameters re-rendered the whole panel, forcing you to re-navigate before editing the next agent. Saving now persists in place; a dedicated **Close** button owns closing the panel.
- **Model picker showed only the built-in models when the base URL was blank.** A blank `unode.baseUrl` skipped the live `/models` endpoint and fell back to the few static models. A blank Roam URL now resolves to the default gateway so the live model list loads. (If the live list still can't be fetched — e.g. no API key — the built-in defaults are used as a fallback.)
- **Chat agent list could drift from the Team panel.** The Chat view now re-syncs its agent switcher whenever it becomes visible, so it always matches the current team.

## [0.2.0] — 2026-06-06

Theme: **a real per-agent chat experience (Cline-level), live MCP, and a smoother first run.**

### Added
- **Rich per-agent chat in the sidebar** — the `unode.chat` view renders Markdown/code, streams tokens live with a **Stop** button, shows **tool-call cards** (with unified diffs for edits), a **context-usage bar**, and **compaction markers**. Switch agents from one view. (Chat parity C1–C3)
- **Plan / Act mode** — a per-agent toggle. **Plan mode is enforced at the tool layer** (read-only tools only; file writes, commands, delegation, and MCP tools are refused — not just discouraged by a prompt). Defaults to Act. (C4)
- **Visual workflow editor** — `UnodeAi: Edit Workflow` opens an editor for multi-step workflows with **conditional branches** (jump to a step when a result matches), drag-to-reorder, and built-in templates. Custom workflows persist to `.unode/team.json`. (E4)
- **Setup wizard / onboarding** — a first-run wizard (provider + API key with the Base URL prefilled, one-click team, demo task), a friendlier empty Team panel, and a demo-task library. (E6)
- **PM → Claude delegation bridge** — the PM can delegate to Claude-headless agents over a loopback MCP server. (E2)
- **Context summarization** — long OpenAI-compatible sessions compact older turns into a rolling summary instead of dropping them. (E1)
- **Opt-in bundled build** — `npm run package:bundle` produces a ~1 MB VSIX (vs ~5 MB), validated to run MCP correctly. (E5b)
- **Official logomark** as the activity-bar icon.

### Changed
- **Default maximum concurrent agents raised from 4 to 10.** Changing it takes effect immediately; agents beyond the cap queue and auto-start as slots free up.

### Fixed
- **Set Provider API Key → custom secret name** no longer skips straight to the value prompt (an emoji-string-equality bug dropped the name step).
- Roam-provider agents with a blank `unode.baseUrl` no longer fall back to `api.openai.com` (now use the default gateway).
- Streamed **thinking-model** tool loops preserve `reasoning_content`, fixing a gateway 400 that forced a non-streaming fallback.

### Hardening
- Added regression coverage for Smart Mode model-tier edits: unknown provider keys from the webview are rejected, while known provider keys are accepted.
- Expanded VS Code E2E coverage for public command routing and the concurrency queue.
- Documented the production `npm audit --omit=dev` result: 1 moderate `uuid <11.1.1` buf-bounds advisory. It is not exploitable in UnodeAi because all call sites use arg-less `uuidv4()`; no `audit fix --force` was applied because that would require a breaking major upgrade.

### Validated (live)
- MCP servers **github** and **playwright** validated end-to-end against a real backend (both unbundled and bundled builds).
- 5-agent concurrency stress: negligible per-agent overhead (~+10 MB for 5 concurrent).

## [0.1.2] — 2026-06-05

### Changed
- **Fully English user-facing content.** Rewrote the Marketplace README and the usage guide (USAGE.md) in English, and removed the last Chinese from user-visible UI strings (the provider picker label). Internal development docs are not shipped and are unchanged.

## [0.1.1] — 2026-06-05

Theme: **give users control over model behavior without editing JSON by hand**, plus concurrency/routing hardening.

### Added
- **Advanced model parameters per agent (F1)** — temperature, top_p, max_tokens, presence/frequency penalty, stop, response_format, reasoning_effort, thinking, tool_choice. A new **Model Tuning** tab in Settings edits them per agent; the OpenAI-compatible backend sends the full surface, the Claude backend maps `reasoning_effort` → `--effort` (the only sampling flag its CLI exposes — other params are disabled in the UI for Claude agents).
- **Per-agent Context Window (F1b)** — set each agent's window (feeds the 70%/80% context gate), with an inline ⓘ guide on how to find your model's real window.
- **Global defaults + override hierarchy (F2)** — `unode.modelDefaults.*` settings; effective params resolve agent > smart tier > legacy fields > global > built-in defaults.
- **Smart Mode (F3)** — auto-select a model tier per task (explicit task tier → task-type hint → role tier → default), hot-swapping the model per turn. A **Smart Mode** Settings tab with an editable tier→model matrix, per-role tiers, and task-tier hints (`unode.smartMode.*`, `unode.modelTiers`).
- **Session Memory (F4)** — `.unode/rules.md` project memory (à la `.clinerules`) is injected into every agent's system prompt and refreshed per turn; edits picked up live.
- **Chat panel** — `UnodeAi: Open Chat with Agent` opens a persistent multi-turn chat with any chosen agent (not just the PM); messages route over the team bus.
- **Role-tuned defaults from experience** — each role template ships a sensible default temperature (reviewer/security `0.1`, code/test/devops/data `0.2`, pm `0.3`, architect `0.5`, tech-writer `0.6`). `reasoning_effort` is **not** forced by default (some gateways/models reject it) — it's a one-click opt-in per agent (Model Tuning) and per tier (Smart Mode).

### Changed
- Default gateway is now `https://www.unodetech.xyz/v1` (OpenAI-compatible; `Authorization: Bearer <key>`).
- Over the `maxConcurrentAgents` cap, starting an agent now **queues** it (with a toast) and auto-starts it when a slot frees, instead of throwing (B1).
- Commands blocked by `unode.commandApproval` now surface a warning toast with an "Open Settings" shortcut instead of failing silently (B2).

### Fixed
- **Busy-agent completion cross-talk** — a second task arriving while an agent was mid-turn overwrote the in-flight task's reply target, misrouting completions. Turns now strictly serialize per agent (deliver only when idle; queue otherwise).
- **Turn error wrongly freed a concurrency slot** — a transient turn failure marked the session `error` and drained the start queue, letting a queued agent breach `maxConcurrentAgents`. A turn-level error with a live backend is now surfaced without releasing the slot; only a dead backend frees one.

### Known limitations
- **`reasoning_effort` is opt-in, not a default.** It's only sent when you set it (per agent or per Smart Mode tier) — `unode.modelDefaults.reasoningEffort` defaults to empty — because some OpenAI-compatible gateways/models reject the parameter. Enable it for reasoning-capable models once you've confirmed your gateway accepts it.
- **Claude reasoning effort is a start parameter.** Smart Mode changing a tier's reasoning effort for an *already-running* Claude agent only takes effect on its next start (OpenAI-compatible agents apply it next turn).
- **MCP servers require the SDK at runtime** (`@modelcontextprotocol/sdk`, shipped) and live tokens — MCP live validation is deferred to v0.2.0.
- **E2E coverage is a smoke test** (activation, command registration, Settings). Routing/concurrency are covered by unit tests, not yet E2E.

### Security / supply chain (non-blocking, reviewed)
- `npm audit` reports 14 findings: **13 are E2E devDependencies** (mocha/serialize-javascript, @vscode/test-*) that are **not shipped in the VSIX**; the 1 production finding (`uuid`) does not apply to our usage (we call `uuidv4()` with no `buf` argument). No `audit fix` applied to avoid breaking churn.

## [0.1.0] — 2026-06-05

- First Marketplace release: build a team of AI agents in VS Code, PM orchestration over a shared message bus, per-role/model assignment, file/command/MCP permission guards, cost visibility.
