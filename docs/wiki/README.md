# UnodeAi Wiki · AI teams for office work and coding

Version covered: UnodeAi 1.0.11

Use UnodeAi to analyze Excel and CSV files, draft and review Word documents, prepare PDF reports, and build PowerPoint decks with editable charts. Choose one agent for a small task or have a project manager coordinate a team for finance, marketing, sales, procurement, contracts and compliance, or business operations. For coding, agents can fix bugs, build features and run your project’s tests, with a second agent reviewing the diff.

[Install UnodeAi for VS Code](https://marketplace.visualstudio.com/items?itemName=unode.unodeai) · [Open VSX](https://open-vsx.org/extension/unode/unodeai) · [User manual](../../USAGE.md)

- [Install and run your first task](#quick-start)
- [Turn Excel data into a PowerPoint chart](#turn-excel-data-into-a-powerpoint-chart)
- [Choose an AI team for office work](#choose-an-ai-team-for-office-work)
- [Setup questions](#setup-questions) · [Providers](#providers) · [Contact and support](#contact-and-support)
- [Software workflow with Claude Code and Codex](#use-claude-code-and-codex-together-in-vs-code)

## Quick start

1. The VS Code Marketplace copy is for VS Code. In **Extensions**, install `unode.unodeai` from publisher `unode`. For Cursor or Devin Desktop, install from [Open VSX](https://open-vsx.org/extension/unode/unodeai) or use a VSIX from [our GitHub releases](https://github.com/UnodeTechxyz/unodeai/releases).
2. Run **UnodeAi: Get Started** from the Command Palette to open the Workbench.
3. **Task.** Pick a suggestion or enter **Your own task** and choose **Continue**. You can also use **Continue** to keep a selected suggestion. **Restore my task** brings back your text if you chose a suggestion after typing. Choose **Connect your AI first** to set up a connection before selecting a task.
4. **Connect.** If setup is needed, choose an existing connection, use **Claude Code** or **Codex**, or choose **Unode**, **Roam** or **OpenRouter** under **I have a key**. To sign up, choose **Unode** or **Roam** under **New here? Sign up**, then choose **Paste Unode key** or **Paste Roam key** when you return. **Add my own provider** under **I have a key** lists OpenAI and saved OpenAI-compatible gateways. Choose a service to use it or set up its key. Choose **Add custom gateway…** at the end of the list to create a gateway. **More setup options** opens the Setup Guide.
5. **Start.** Review each role’s connection and model. The Project Manager is your main contact with **Start with a team**. **Start with one agent** uses the connection and model on Solo’s row. Use **Edit** and **Apply** to change any role, **Change** to choose the default connection, or **Change task** to edit the task.
   **Use my other connections too** fills unset crew roles with ready connections. To undo a row, choose **Edit**, **Use default**, then **Apply**.
6. Open the files the agent produced and compare them with the source material. Read **Request summary** for Solo or **Job outcome** for a finished team task to see the recorded changes, checks, and review findings.

In 1.0.5, the Marketplace listing and README lead with office work and put the Excel-to-PowerPoint walkthrough, coding example, and setup links near the top.

Choose **Explain this project** for a local overview of the selected folder, with or without an AI connection or
workspace trust. Folders opened from a remote host or a network address have no overview. With a ready connection it appears on **Start**. After reload, choose **Show project overview** to read it again.

You can connect before opening a project folder. To start a task, open a folder. Use **Copy task** before **Open Folder** because the window reloads. In an untrusted folder, **Manage Workspace Trust** opens VS Code’s trust controls. Chat can run in Restricted Mode with limited tools.

By default, the Workbench shows the UnodeAi sidebar if it’s hidden once per folder in your editor profile, whether you open the folder directly or through a saved workspace. While setup is open in the Workbench, sidebar **Chat** offers **Show Workbench**. Hide or close the Workbench to continue setup in Chat with the same draft. When you start a task from first-task setup, you can see **Your team is ready.** or **Solo is ready.**, with **Show sidebar**, **Open Settings**, and **Got it**. **Got it** dismisses the message for this editor profile.

Clicking the UnodeAi icon can open a closed Workbench. Turn off `unode.workbench.autoOpen` to keep the sidebar as your default.

When both Chat views are hidden, the team can keep working. Show Chat again in the sidebar or Workbench to catch up.

If you message a working agent, Chat shows whether the message can go into the current turn or will be queued. A message with pictures or files always waits until the current turn ends and is then sent with its files. When an agent is ready for new work, your queued messages go ahead of waiting messages from teammates. The Project Manager can take several waiting messages for the same request in one turn if they fit. Queued messages can survive a restart of the agent and are sent in order. If delivery stops, Chat can return your wording, attachment names and the reason. If you press **Stop** or reload the window while a message waits, send it again.

## Returning to your team

An eligible Claude Code background result can continue its original request with the same mode and limits, subject to current permissions. Use **Stop** to end continuation. Keep the editor open and the computer awake for local work.

Open the Project Manager’s **Chat** for **While you were away**. It can show what finished, what is still open and what needs you. It also shows when UnodeAi stopped the Project Manager and resumed the request. When the summary lists a request on its own, it can use the opening line of your queued message as its title. Ordinary approvals expire after 15 minutes. An expired approval in the summary says **Not answered in time**. If offered, **Ask the PM to ask again** requests a fresh decision. Open saved summaries from **Activity**.

[How background work continues](../../USAGE.md#when-a-claude-agents-background-work-finishes-later)

## Turn Excel data into a PowerPoint chart

1. Put a workbook such as `sales.xlsx` in your project folder. Include columns named `Region` and `Sales`.
2. Ask **Solo** “Group `sales.xlsx` by Region, sum Sales, and save `regional-sales.pptx` with an editable bar chart using those totals.”
3. Open `regional-sales.pptx` and compare the chart values with the workbook totals. If the source cells contain formulas, use a workbook with current saved results or request [formula recalculation](../../USAGE.md#office-documents-spreadsheets-and-presentations) first.

The built-in tools create a `.pptx` without an Office installation. Opening the deck for review or editing requires an app that supports PowerPoint files.

[Office demo](../../README.md#turn-excel-data-into-slides) · [Supported Office formats and limits](../../USAGE.md#office-documents-spreadsheets-and-presentations)

## Choose an AI team for office work

Run **UnodeAi: Create, Save or Open Team…** from the Command Palette, select a preset under **Knowledge Work**, and send the Project Manager a goal with the inputs and output you want.

| Team preset | Example task |
| --- | --- |
| Financial Analysis | Compare two budget scenarios and write a Word brief that lists the assumptions and totals. |
| Marketing | Use a research brief and customer notes to build a campaign plan. |
| Sales | Summarize account notes and prepare a meeting brief with open questions. |
| Contract & Compliance | Summarize a supplier agreement and draft tracked changes for the person who will review it. |
| Hardware Procurement | Compare supplier quotes and build a workbook with price, delivery, and warranty terms. |
| Business Operations | Turn a weekly metrics workbook into a PDF update with open decisions. |

For independent review, use **Starter Team** or run **UnodeAi: Add Agent** and choose **Reviewer** for your team.

Use **UnodeAi: Edit Team Rules** to see **Built-in protections**, change **Review by a different model**,
or write and save **This project's rules**. See the [team rules guide](../../USAGE.md#9-team-rules-and-memory).

[Create and manage teams](../../USAGE.md#3-create-save-or-open-team) · [Review what was recorded](#how-the-team-reports-results-and-boundaries)

## Setup questions

### How do I connect a model for office work?

Choose a connection in the Workbench before picking a task. You can use a provider key or the sign-in for an installed Claude Code or Codex program. Usage depends on the provider or subscription, and a team task can make several requests. See [providers](#providers) and [models and pricing](https://www.unodetech.xyz/pricing?lang=en).

### Which editors and operating systems have been tested?

Previous releases were tested in VS Code, Cursor, and Devin Desktop. Platform testing covered Windows, macOS, and Ubuntu under WSL2. Native Linux desktop and Dev Containers are unverified. See [compatibility and limits](../../README.md#compatibility-and-limits).

### Where do model requests go?

Requests go to the provider configured for the selected agent. UnodeAi sends no telemetry. The [privacy policy](../../PRIVACY.md) and [security model](../../SECURITY.md) explain which data is sent and how permissions vary by connection.

### How do I recommend UnodeAi to my project in VS Code?

Add `unode.unodeai` to the `recommendations` array in your project's `.vscode/extensions.json`. Contributors can then find it under **Recommended** in Extensions. See [VS Code workspace recommendations](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace#_workspace-recommended-extensions).

## Providers

Open **UnodeAi: Open Settings** and select **Providers**. **Setup guide** at the top opens the guide.

**Model services (API key).** Cards show **Key: set**, **Key: from your environment** or **Key: not set**, with **set** in green when a key is saved. The default service adds **· ★ Default for new agents**. The **Prices** link appears where the service publishes prices. If no key is saved, choose **Paste key…** or **Get key** where available. When a key is saved, the card offers **Replace key…**, **Remove key** and **Test** where available. Confirm removal in the dialog.

**Key checks.** **Test** requests the service’s model list after consent. Saving a key on the card also runs a test. Use **Report a problem** under the card if it fails. **Details** shows the endpoint and key masks under **Active now:** and **Next message:** where available. A turn keeps its key until it ends. The next turn uses a replacement key for built-in API connections and can use gateway key edits made in this window. Restart the agent if Chat asks after an edit in another window.

**Provider refusals in Chat.** **Replace key** or **Open provider settings** opens the affected service card. To save a new key, choose **Replace key…** if the card has a saved key, or **Paste key…** if it doesn’t. For Unode, **Add funds** opens the top-up page for low account funds. **Open key page** opens key management when a key runs low on quota.

**Custom gateways.** Choose **Add custom gateway** in **Settings > Providers**. Enter a name, direct HTTPS endpoint and key. Saving there sends nothing. Choose **Paste key…** to restore a missing key. Gateway key edits made in this window can apply on the next turn. If you change the endpoint with **Edit…**, restart affected agents. Before you can remove the gateway, move any agents, new-agent default or Smart Mode tiers that still use it.

**Conversation summaries.** If a provider rejects a summary request, Chat shows the HTTP status and a short reason. It leaves out the provider’s reply, which could repeat a key.

**Command-line tools.** On the **Claude CLI** or **Codex CLI** card, **Check** records the selected program's installed version. **Choose program…** opens the program picker. **Sign in…** fills in the login command. The card says **Type Enter in the terminal to sign in.** **Update…** appears when an update is available. Open **Details** for version observations and **Install help…** or **How to update…** where offered.

**Update notices.** When an agent starts in a trusted project, UnodeAi can look up the latest version of its Claude Code or Codex program at most once every 24 hours. If your own CLI needs permission, VS Code asks **Check once a day for new Claude Code and Codex versions?** Choose **Check for updates** or **No thanks**. Each program can show one update notice every seven days. A dismissed question can return after seven days. Choose **Update** or **Skip this version** in the notice. Clear **Tell me about updates** on either CLI card to turn off both lookups and notices.

**Managed Codex (Windows x64).** For existing managed installations, **Codex program:** can offer **My installed Codex** and **Managed copy (UnodeAi downloads and checks it)**. Choose **Update now** or **Update** in a VS Code notice to install a newer version. With **My installed Codex** selected, look in **Details** for managed controls and **Reset managed copy…**, when available.

**Defaults.** **New agents use** sets the connection for new agents. If **New agents use** is unset, UnodeAi tries the Project Manager’s connection if available, or the first agent’s if there is no Project Manager. It then looks for a key for Unode, Roam, OpenRouter or another registered service, in that order. Next it looks for Claude Code, then Codex. If it finds no connection, it offers setup. The form also sets **Image generation**, **Transcription**, **Reply suggestions** and **Voice input**. A successful change shows **Saved.** After a successful Unode **Test**, **Use Unode where nothing is chosen** can fill unset choices for new agents, images and transcription.

**Spend.** New and replacement keys start at coefficient **1 (list price)**. Use **Settings > Spend > Price coefficients > Edit…** to change the coefficient for a connection. Use **Update Unode reference prices**, **Update Roam reference prices** or **Automatic price refresh** on the **Spend** tab.

<a id="chat-dictation-and-connection-keys-in-09116"></a>

## Chat, dictation and connection keys

- Chat keeps following new messages while you type, even if your draft grows or an approval card opens. Scroll up in sidebar Chat or the Workbench to read older messages while new ones arrive. Choose **Back to latest** above the message box to return to the newest message and follow new messages again.
- In a delegated task, **Copy task row** includes the displayed **Context supplied** list when available. It lists each source’s kind, name, location and size in bytes. Under **Show details**, **Copy file list** copies the paths marked **Delivered**, one per line, in the order shown.
- Live dictation batches audio while checking the selected connection. Slow credential checks on a busy computer can delay audio briefly. **Stop** releases the microphone and then waits for the final transcript.
- Built-in API agents use the current key on their next message. Gateway key edits made in this window can apply on the next turn. Restart the agent if Chat asks after an edit in another window. To restore a missing gateway key, open **Settings > Providers** and choose **Paste key…** on its card.

## Contact and support

For questions or private help, email [support@unodetech.xyz](mailto:support@unodetech.xyz). Report bugs and suggest ideas in [GitHub Issues](https://github.com/UnodeTechxyz/unodeai/issues). Issues are public, so keep API keys, private files and account data out of them. [Report security issues privately](https://github.com/UnodeTechxyz/unodeai/security/advisories/new) or email support.

Open **UnodeAi: Report a Problem** from the Command Palette or choose **Report a problem** in **Settings > More**. **Copy report** copies the subject and visible report fields, including the versions and system details shown in the draft and anything you enter. Failed connection tests and some live provider errors in Chat can also offer a draft with details about that failure. Review the draft before sharing. Nothing is sent automatically.

## Conversation continuity in 0.9.114

Claude CLI resumes its exact confirmed conversation on restart and same-connection model changes.
Older Claude chats without a confirmed identity start fresh but stay visible. A change to the conversation
destination can prompt you to send earlier context. Changing only the model on the same destination skips the
question. If there is no earlier content to send and nothing was left out, UnodeAi starts fresh without asking.
The question names the provider, shows the API address where applicable and tells you if earlier content was
left out or shortened. **Show conversation** opens the exact text in a read-only tab beside the editor. The
picker stays open while you read. Choose **Send earlier conversation** to include the text with your next
message or **Start fresh**. A possible prior send requires renewed review.
Sidebar and Workbench share an ordered transcript; missed updates recover with current controls.

Returning to the UnodeAi sidebar opens a closed Workbench unless `unode.workbench.autoOpen` is off. An open tab stays
where it is, and a sidebar restored at window start does not trigger this opening.
For a window without saved sidebar visibility, the first reveal within one second of activation can leave the Workbench
closed. **Open Workbench** is available immediately.
Restored API observations are historical, and current host receipts take precedence.

## Models and provider settings in 0.9.114

Claude CLI's picker adds Opus, Sonnet and Haiku 5.5 and Fable 5.2, preserving aliases and older pins.
New-team Claude CLI tiers use Claude 5.5; Roam economy now uses Haiku 5.5. Premium Roam, Unode and
OpenRouter use Opus 5.5. Explicit choices and other provider defaults stay unchanged. Team cards omit
inherited media lines. Providers shows masked **Active now:** and **Next message:** credentials (no reveal or copy)
and separately shows selected CLI, checked, installed, running, latest official and latest supported
versions. Check and update instructions follow the selected installation; opening Settings starts no CLI.

Use a direct API endpoint rather than an HTTP redirect. Both Chat Completions and Responses refuse
redirects in streaming and buffered requests. New and replacement keys start at list price. Change the coefficient in **Settings > Spend > Price coefficients**.

Roam rates now use supported model billing expressions, with base-tier estimates only. Unsupported
expressions are unpriced unless you set your own rate; cache-write and audio terms are not counted.
Earlier spend records are unchanged.

## File tools in 0.9.114

Single-file tools accept path or file_path for the same file. Conflicting values or non-text values
are refused before the usual access checks. On remote file summaries, unavailable local-app actions
are described as unavailable, not as a failed attempt.

## Media model selection in 0.9.112

Choose a configured OpenAI-compatible connection and enter the exact model ID in **Agent Builder > Media models**
or under **Settings > Providers > Defaults**, in **Image generation** or **Transcription**. The standard request
uses `/images/generations` or `/audio/transcriptions` under the selected connection's base. For custom request
details, choose **Edit…** on the gateway card and continue to the media capabilities picker.

For chat audio on Unode, pick **gemini-4-neon** under **Chat models that accept audio**. On an OpenAI-compatible
chat audio route, `TRANSCRIPT:` introduces transcript text and `NO_AUDIO:` reports that the model received no
audio. Unlabelled replies on that route and transcripts without letters or digits fail without saving a transcript.
Transcription failures show the provider's reason when available. In testing, Unode's transcription endpoint
returned HTTP 500 for WebM.

## Workflows and team controls in 0.9.112

**Run Workflow** lists built-in and saved workflows and keeps **Interrupted and paused runs** across reloads.
Open a record to see where it stopped. **Continue** runs an eligible manual step using the original workflow
definition. **Remove record** clears a record, and **Run record cleanup** can keep the most recent 100
paused or interrupted records that cannot resume.

In the PM's sidebar Chat or Workbench, **Cancel** stops one assignment. **Close follow-up** keeps any result and
ends the PM's follow-up. A **Queued** agent shows the running limit and any starts ahead, with **Stop** actions for
idle agents and **Open setting**. After **Import Chat**, **Add to draft** appends the latest imported messages to
the same agent's draft in the Chat or Workbench where you started the import.

Unode `gpt-6.1-sol` uses Responses across reasoning efforts, with tool calls verified at Low, Medium, High, X-High
and Max. The agent can call more tools after a tool result.

## Images, exact saving and media in 0.9.111

**Reading images.** `read_image` reads an image file under the agent's read access, or an image the agent was given, and
sends it to the agent's model under the media-upload decision. In 0.9.112, the model list's vision marks became hints.
The chat says when an image is left out.

**Saving by reference.** Fetched pages, search results, transcripts, PDF page ranges and attachments carry a result
reference; `write_file` with `content_ref` writes exactly what the host kept.

**Media capabilities.** In **Settings > Providers**, choose **Edit…** on the custom gateway card and continue to
the media capabilities picker. You can record which formats a transcription connection has accepted by sending a
short sample of your own.

**Codex native images.** Off by default; a switch in Agent Builder. UnodeAi does not approve each image request and has
not verified any Codex version for it.

## Office in 0.9.108

**Word tracked changes and comments.** `inspect_office` lists each tracked change (`R1` …, `P1-R1` … in a header or
footer) with kind, author, date and text, and each comment (`M1` …) with author, text, anchored text, replies and
whether the thread is resolved (empty when the file keeps no thread information). Paragraph text can be read with all
changes accepted (`current`, the default), all rejected (`original`) or marked inline (`markup`). Body, headers and
footers are read; footnotes and endnotes are not, and a formatting change is reported by place and author only.
`read_file` ends with one line counting changes, authors and comments.

Agents' edits to an existing Word file are tracked changes by default: replaced text, new paragraphs, new tables and
single-paragraph control or bookmark text, with an author and a UTC date. The document's own Track Changes switch is
not changed. **Unode › Office: Track Changes Default** (`unode.office.trackChangesDefault`, on) and **Unode › Office:
Author Name** (`unode.office.authorName`, empty) are read from User settings only. The author is shown as
`name (via team member)`; with no name set, the Word user name UnodeAi found while detecting installed applications on
Windows, otherwise `team member (UnodeAi)`. An edit that cannot be tracked (an image, the theme, text across
paragraphs) is refused with `edit-not-trackable` and the agent is told to ask you before a direct edit. An edit that
touches a change it did not make in the same request is refused until that change is accepted or rejected. Agents can
accept or reject insertions and deletions inside one paragraph or covering whole paragraphs or table rows; moves,
nested and formatting changes are left to Word. Agents can add a comment to a phrase in the body or in a header or
footer, reply, and mark a thread resolved (the whole thread, as Word does); they cannot delete comments.

**Excel writing.** `edit_workbook` changes an existing .xlsx inspected with `read_workbook` (values, dates, formulas,
number formats, appended rows); `write_workbook` creates one. Both need Write, use the normal write approval and work
with Commands Off. A relationship such as "A = B + C + D" is written as a formula. Formulas are saved without results
and are not calculated; the receipt says *Recalculated: no* and lists formula cells apart from value cells. Macro and
signed workbooks are refused; protected sheets, table header and totals rows, part of a shared or array formula, pivot
areas, cells linking another workbook and covered merged cells are refused only there. Rows, columns and sheets are
never inserted, deleted or renamed. Formulas that read the web, run local code or link other workbooks are written as
asked, with a note in the receipt.

**Recalculation, on request.** `recalculate_workbook` runs Excel (Windows) or LibreOffice on a private copy, under the
ordinary Commands approval, and reports per cell only values the application produced. Excel runs in its own new
hidden instance with macros and link updates off and quits only that instance; LibreOffice uses a private profile and a
five-minute limit. Workbooks whose formulas use `CALL`, `REGISTER.ID`, `RTD` or DDE (anywhere, a macro sheet included) or
that refresh local-file or database connections on open are not recalculated, and the result says why; local-file
and database connections are never refreshed. Excel 4 macro sheets alone do not stop a recalculation: they are left
out of the private copy the application opens, so no macro code runs, and any cell that depends on one (directly,
through names, or through `INDIRECT`, `OFFSET` or `EVALUATE` while a macro sheet is left out) is reported not
recalculated and never written back. `#NAME?` and `#BLOCKED!` results are reported not recalculated and never saved.
Web-reading formulas follow Web access: Allow runs, Ask asks, Off does not run; it is read again right before the
application starts, and turning it Off after the run does not discard the values or block saving them locally. Links
to other workbooks are not refreshed. On request the results are written back as the cells' saved values through
the usual write approval.

**PDF.** `export_pdf` saves a PDF of an inspected DOCX or PPTX made by installed Word, PowerPoint or LibreOffice on
Windows, macOS or Linux (LibreOffice only on macOS and Linux), from a filtered copy, after the command and write
approvals. It never saves over its own source. A failed
export is not retried with another application; the result names alternatives, and a LibreOffice export that reaches
the five-minute limit names the next step for that kind of file. `edit_pdf` needs no Commands and no installed application: merge, extract, delete, rotate, reorder and
replace pages, watermark, page numbers, form filling (optionally flattened), text, images, sticky notes and
highlights, always into a new file. Encrypted, digitally signed and XFA PDFs are refused; merging or extracting a PDF
with form fields needs your agreement to flatten them; copy operations drop bookmarks and say so. Added text uses an
suitable installed system font for its language on Windows, macOS or Linux. Traditional Chinese text in PDF editing uses the Simplified Chinese Han classifier.
`view_pdf_pages` renders up to 10 pages to images on Windows, with Commands,
for a connection that accepts images. A skipped preview shows **Not run** and its reason. Codex on Windows skips this preview when its session network is off.

**Changing the text of a PDF.** PDF body text is not edited directly. Route 1: the agent edits the source DOCX or
PPTX and exports it again with `export_pdf`, naming the earlier PDF in `regenerates_pdf`; the receipt reports whether
UnodeAi's records confirm the source (`source_lineage`), and this check never blocks the export. Route 2:
`convert_pdf_to_docx` has installed Word on Windows convert a PDF with a text layer to an editable .docx, which is
edited and exported again (PDF to Word to PDF). Route 2 runs only when you have turned off Word's PDF-conversion
notice yourself; UnodeAi only reads that Word setting and never changes it. Otherwise Word is not started and the
agent explains how: open a PDF in Word once and tick "Don't show this message again". Files converted from a PDF that
carries signatures UnodeAi placed, and files made from them, are not turned into page images (`derived-from-signed`).

**Open, Reveal and Export PDF.** Each file in a Request summary and each file link in a reply offers Open (Office and
PDF files with their default app), Reveal (Reveal in File Explorer, Reveal in Finder or Open Containing Folder) and,
for a DOCX or PPTX on Windows, macOS or Linux, Export PDF. Export PDF saves a PDF with the same name next to the file.
It is your own action with its own command and write approvals, under the agent's current permissions; it works while the agent is
busy and does not run in Plan mode.

**Windows in 1.0.5.** Office and PDF previews, PDF export, PDF-to-Word conversion, and Excel formula recalculation can start faster on PCs with many PowerShell modules installed for all users.

**Visible signature.** Save a transparent PNG (up to 2 MB) in **Settings > More > My signature**. It stays on this
computer and the saved image is not sent to a model (a signed PDF is a file like any other, which an agent's own file
reading or a command can read). Each placement on a PDF shows its own card (page, position, first words of the
page) and needs **Allow once**; a denied placement is skipped. Signatures UnodeAi placed are covered by white boxes in
`view_pdf_pages` images. It is not a digital (certificate) signature.

**Charts.** `edit_office` can set or delete a PowerPoint chart's title; a shared chart gets its own copy for that
frame. `inspect_office` reports chart type and title.

**Built-in report charts (0.9.114).** `write_document` adds bar or line charts to Word (editable chart and embedded
workbook) or PDF (vector marks), optionally with an exact-value table. Selected workbook data requires Read and must
be complete and resolved. Verified source applies only to that selection; it does not verify the entire source,
viewer layout or independent PDF output.

**Table and chart formatting.** Word and PDF tables can keep wide numbers and units on one line by reducing text from 10.5 pt to 8 pt as needed. If the numbers still do not fit, they wrap. The layout protects each column up to its equal share or the width its contents need, whichever is smaller, as page space allows. UnodeAi instructs its agents to place a currency sign before the number, omit trailing currency words, and keep scale units where needed, as in $1.2亿. PDF supports ￥ when the selected font has that glyph. UnodeAi instructs its agents to write chart titles, axis labels, and captions in the document’s language. Generated chart captions and table labels use Simplified Chinese for Simplified Chinese documents and English otherwise. Large whole-number axis labels and ordinary decimal values in chart data tables use comma grouping.

**Stop and native rendering.** Stop ends a render at once and its later output is not used. UnodeAi never force-ends
Word or PowerPoint: its helper closes its own copy at its next check and quits only the hidden instance it started,
after a fresh check finds no other document; otherwise it leaves the application running and says why. LibreOffice
renders now have a five-minute limit, and UnodeAi ends only the conversion processes it started with its private
profile. Temporary files are removed only after those processes are gone. Known limits: if VS Code closes, reloads
or crashes during native rendering, a Word or PowerPoint instance UnodeAi started can stay running in the background,
and the next start cleans its temporary files only after it has exited (the Stop button does not leave this behind);
after Stop the helper keeps closing in the background with no guaranteed time.

**Costs.** A stopped turn reads *Partial usage ~$x* or *Usage recorded, cost unknown*; a stopped subscription turn reads *Partial usage · Subscription (at API rates) ~$x* or *Partial subscription (price per turn unknown)*. A subscription turn reads *Subscription (at API rates) ~$x* or *Subscription (price per turn unknown)*. If some turns have no usage report, the label adds *1 turn unreported* or *N turns unreported*.

**Documents & images** on Windows offers **Prefer LibreOffice (Word/PowerPoint when LibreOffice is not available)**;
other platforms show only Automatic and Prefer LibreOffice.

Native Word, PowerPoint and Excel automation, PDF-to-DOCX conversion and PDF/Office page images remain Windows-only.
PDF export with LibreOffice and PDF font discovery now also work on macOS and Linux. Optional Word and PowerPoint
helpers need Python 3.10 or newer (the macOS Command Line Tools python3 is 3.9); built-in Export PDF does not.
macOS was checked with host tests; Linux host checks used WSL2 Ubuntu. Native Linux desktop and
Dev Containers are not verified; Linux LibreOffice export was fixture-tested.

## Previously in 0.9.107: Team panel order

Drag a member's name/body up or down; buttons retain their actions. A click still opens the member and Escape cancels
a drag. With a keyboard, focus the member's name/body and press **Alt+Up** or **Alt+Down**; the position is
announced. Normal and compact mode share a workspace-local order that survives reload. New members are appended and
removed ids are pruned. Reordering a running or stopped member does not change the coordinator, delegation, Start All,
saved teams or active work. Exact-commit audit and native field acceptance are tracked with the 0.9.107 implementation.

Permission controls are reachable through **UnodeAi Settings → Team → Permissions**. Each named button opens its existing VS Code User setting, without changing it. These choices apply to all profiles.

Adding one member offers **Edit X's instructions** on the existing result. Agent Builder shows its own result and
action inside the panel. The action opens the right member and focuses **Instructions**; ignoring it keeps the role
defaults. **Save** stays in the Agent Builder's top bar while you scroll. **Team Rules** are shared with everyone; one member's own rules
go in that member's **Instructions**. A whole-team creation, restore or load adds no such prompt or action.

## Previously in 0.9.107: Office and connections

The implementation candidate reads XLSX/CSV, distinguishes saved formula results from recalculation, and computes
source-bound data in the host for Word tables and editable PowerPoint tables/charts. Built-in generation works with
Commands Off; advanced JavaScript and native rendering still require the existing Commands permission. Supported
Word/PPTX edits preserve untouched package parts. Structure/data checks, native rendering, model image transport and
independent visual review are separate facts, never interchangeable badges.

**HTTP field observations (0.9.107, Unode, 2026-11-21):** installed `b3ac3dd5` retests, one original request per model,
completed Word/PPT generation and native rendering with both `gpt-4.1-mini` and `gpt-4.1`: one Word title, a correct
four-row totals table, and three PPT slides with an editable North 15 / South 20 chart. These are bounded observations,
not compatibility promises. Omitted `document.title` uses a leading level-1 heading when present; an explicit title
is displayed automatically and need not be repeated. Models may misjudge row counts and formula caches: 4.1 again
missed the 999-versus-35 inconsistency, and its preceding output added a row. Review important checks manually or use
Claude CLI/Codex CLI. Native capture is separate from model viewing: mini made no image-view call; 4.1's four page
deliveries were omitted with zero submitted because this connection/model declares no supported image input.

Settings > More > **Documents & images** shows detected application candidates, renderer preferences and a refresh
action. Choosing a preference starts no application and grants no access. Rendering uses owned passive copies;
Stop does not globally kill Word/PowerPoint or close user documents. LibreOffice has a private profile, which is not
an OS/network sandbox. Missing applications or vision leave ordinary generation/content checks available.

**Known limit (0.9.107; changed in 0.9.108, see above).** Stop during a Word or PowerPoint render ends only UnodeAi's
PowerShell helper and its five-minute deadline. A hidden private Word or PowerPoint instance that UnodeAi started can
keep running with its render copy open, and the render's temporary folder is kept, until that process ends. The
render result does not show which process it started, and a windowless `WINWORD.EXE` or `POWERPNT.EXE` is not
necessarily that instance; end one in Task Manager only if you can tell it is the one started for this render
(signing out or restarting also ends it). LibreOffice renders have no time limit: they run until they finish or you
press Stop; Stop ends UnodeAi's render operation, but a hung LibreOffice conversion keeps running.

On a Codex CLI member, `render_office` follows the **Commands** setting, not the Codex permission profile. It runs
UnodeAi's fixed render script on a filtered copy, on this computer and outside the Codex sandbox, without a card under
the default Automatic (also on **Ask for approval**), and is not run while that Codex session's network is Off.

Image generation uses a separately selected supported connection in **Settings > Providers > Defaults > Image generation**, starts Off
and adds no per-image approval or automatic paid retry. Saving keeps original verified bytes. Private history keeps
allowlisted operation/artifact metadata, not pixels, prompts, credentials or restored authority; an image record also
keeps the provider's original usage object privately. Images received by
a model are not automatically a successful independent visual review.

Per-role connection/model choices are staged and validated before team creation. Security, Setup Guide and Chat's
selected Autonomy explanation share current read-only policy facts; existing live owners still decide execution.
Typed Office saves can return optional source-labeled language/layout advice, without rewriting or blocking a save.
Native application/model field qualification and release verification remain separate from these implementation notes.

## Previously in 0.9.106

**Reviews close the loop.** A reviewer's findings are numbered (F1, F2 …) and kept, without secret-looking text. The
project manager decides each one: fix it, ask for a fix, not adopt it with a reason, defer it, dispute it, or ask you.
A review is accepted only after each of its findings is decided, and a review that finds no defect has no findings.
A finding closes only when an independent reviewer cites a changed version of the same file and reports the finding
resolved. The Job outcome's Review section also shows when a reviewer reports it resolved and the file is unchanged.
Files nobody reviewed are listed as not independently reviewed. A rework sent back after its run ended now comes back
to the project manager.

**Start in the Workbench.** By default, the Workbench opens once on a fresh installation with no team, without taking focus.
**UnodeAi: Get Started** and the empty Team panel’s **Start your first task** open the Workbench. For the current
onboarding steps, see [Quick start](#quick-start). A workspace with a team opens with that team. In a workspace
without agents, **Load your team: &lt;name&gt;** can bring back a saved team.

**A setup guide.** **UnodeAi: Setup Guide** goes through the basic setup in six steps: connections, team, permissions
and safety, folders, skills and MCP, and continuing in the Workbench. Open it from the Command Palette, **Team Actions…
→ Setup guide…**, **Settings → Providers → Setup guide**, or **More setup options** on the first-task screen. Each step shows what
is set now and opens the place where it is changed. It never sends a task and never loosens a permission. **Check readiness** checks the selected connection. For an API connection, it looks for a saved key or a key from your environment without contacting the provider.
**Test** loads the model list with a saved key and permission to contact the provider. A sign-in command is typed into a terminal. If the chosen Codex CLI could not start, the
guide shows the reason and says “Fix the problem it names, or choose another Codex CLI in Settings →
Providers → Codex CLI → Choose program…” Use **Check readiness** or reselect the same program in
**Choose program…** after fixing the problem. A successful task start also clears the earlier warning for that
program. If the CLI fails at task start, the chat shows why.

**Six new skills.** frontend-design, internal-comms, security-threat-model, webapp-testing, gh-fix-ci and mcp-builder,
adapted from Apache-2.0 skills by Anthropic and OpenAI, as instructions and reference text only. Skill folders also
refuse `.py`, `.rb`, `.pl`, `.php`, `.bash`, `.zsh`, `.vbs`, `.wsf`, `.psm1`, `.jar` and other script files.

**Installs outside your project.** A global npm/pnpm/yarn install, `playwright install`,
`winget`/`choco`/`scoop install`, `pip install` outside the project, or `npx` of a package the project does not declare
can need a command decision. See [Approve for me](../../USAGE.md#choose-the-ai-that-checks-commands).

**Fewer icons and commands.** Settings are in **UnodeAi** and **UnodeAi › Advanced**; the Command Palette lists 28
commands instead of 76, and each title bar has at most four icons. Every command keeps its id and stays reachable.

**A blocked check is told once.** A PM check that commands Off blocked is explained in its request, without an extra
notification.

## New in 0.9.105

**Codex's Computer Use asks you.** When a Codex agent uses Codex's own Computer Use, Codex's question about an app
comes to you as a card, such as *Computer Use: Notepad*, with only the choices Codex offers (Allow once, Allow for
this conversation, Always allow, Deny). Codex keeps a lasting answer in its own settings; UnodeAi stores none. Each
action then shows as a Codex-native tool row, which UnodeAi does not approve or check. While Codex operates an app,
pressing **Stop** may take more than one try.

**Images from MCP tools reach the model.** A picture a managed MCP tool returns reaches Claude CLI and Codex CLI agents
with that tool result (PNG, JPEG, GIF or WebP; at most 4 per result, 5 MB each, 10 MB together). An OpenAI-compatible
agent gets each image as a temporary asset and looks at it with `send_image_asset_to_model`. UnodeAi's chat, snapshots,
logs and exports keep only the text; an OpenAI-compatible agent's images are temporary files, and SECURITY.md gives
their lifetime.

**Agents are told what UnodeAi does.** The PM is told to mark a task done when it records it accepted, to run checks
when the team has one, and never to report a check that did not run as passed. Every teammate that can run commands is
told to wait for them on an assigned task. The security, privacy and GRC roles get the reviewer guidance.

**Marketplace and skills.** A Marketplace role uses your default connection and that connection's model for the role.
Skills follow current standards and the project's own rules, and the secrets skill forbids repeating a value.

**Chat.** A stopped turn reads *Stopped `<time>`*; a long chat no longer copies every request summary on each redraw;
**Check / choose CLI** lists checked programs newest first.

## New in 0.9.104

**A Codex teammate's own question reaches its coordinator.** When a Codex CLI teammate asks with Codex's own question
tool during a delegated task, UnodeAi sends the question to the task's coordinator as that teammate's question on the
task, under the same checks and request limits as `send_message`. The answer comes back into the same task, and Codex
keeps working meanwhile. A Codex agent you talk to directly shows its question in the chat. Solo is never told to ask a
coordinator.

**The Agent Builder keeps every playbook.** A save keeps every playbook the form was offered: the catalog's, every role
template's and the agent's own. An agent that lost playbooks in an earlier save gets them back when you select them
again under **Skill Playbooks**. The Marketplace catalog lists 13 more playbooks, including the **Legal** and **Marketing**
categories.

**Times follow Windows.** Chat follows Windows' clock also on an editor whose time-zone data is older than Windows'.
It reads Windows' clock again when its window regains focus (at most once a minute) and every ten minutes, so after a
daylight-saving change its times follow Windows without a reload; open details stay open, and the message log follows
too. Known limit: while Chat follows Windows instead of the editor's clock, every time uses Windows' offset of today,
so a time from before a daylight-saving or rule change can show an hour off.

**Your place in the chat.** After **Continue**, keyboard focus stays on the card, also when focus had left the button
before the answer came; a card button that goes away leaves focus on what takes its place, or on the card. When the
message you are reading is drawn again, the chat holds your place by the message after it. Every running delegation
keeps its card; only finished runs count toward the 12 cards Chat keeps. After **Import Chat** of an older export,
earlier results show at once.

**Exact XML tool arguments.** With an OpenAI-compatible model that uses the XML tool format, an argument inside
`<![CDATA[ … ]]>` reaches the tool exactly as written; entities are not decoded.

## New in 0.9.103

**Teammates can ask the PM while they work.** On OpenAI-compatible, Claude CLI and Codex CLI teammates, a teammate
can send the PM a note, a question or a blocker about its task. The PM's chat shows it under the task, and the PM
wakes once to read it. The PM answers a question with `reply_to_task`, and the answer goes into the same task: into
the teammate's running turn when it can take it, otherwise the task continues with the answer. The request stays
**In progress** meanwhile, and the PM strip names an open question with **Ask the PM**. A question asked in a rework
turn reaches the PM, but its answer does not come back into that turn. A Codex teammate whose conversation started
before 0.9.103 cannot ask in it; the chat says so once and names **New Model Conversation (keep chat)** in the Chat
menu.

**Messages to a working Claude agent.** The Send button shows **⚡** when a message can go into the current turn.
It shows **↓** until UnodeAi has seen the CLI take a message during a turn.

**No wait timer on delegated work.** A task the PM hands out is never timed out. The PM ends its turn with a progress
report, and the result wakes it when it comes. A task waiting for a busy teammate reads `queued`. A Claude Code teammate can reply while a background command runs. If the assignment is still open, an eligible late result can return to it in the same request. A required output a command made is reported as
observed on disk, looked at only where the teammate may write it and never on another computer.

**A silent teammate is named.** The PM strip says *No activity: Dev (3 min, running a tool)* for a running teammate
that has shown nothing for two minutes, with **Ask the PM**, which fills the message box and sends nothing. In the
Workbench only the strip's buttons catch clicks.

**Stops and failed work.** When a teammate’s task fails or ends without a reply, the Project Manager hears which task ended. If the teammate’s process exits, queued tasks come back as not started. **Stop** cancels the request. For an unmatched Claude Code background result, **Continue** may be offered to start a new request.

**One card per request.** Each request shows its latest report, *Latest of N reports*, with **Earlier reports** in
its details and at most one main button. A card whose reply left the 50 messages a chat keeps is under **Earlier
results** at the top of the chat. Long chats keep their order and their **Attached context** lines across reloads.
Once a chat has dropped its oldest messages, a notice at the top says **Older messages are hidden here.** It points
you to **UnodeAi: Export Messages**. The chat starts at its oldest kept message: finished
work from before it is no longer shown there (hiding deletes nothing), while work still running stays in view.
Chat keeps the delegation card of every run whose task is still running, however many newer runs there are, and the
cards of the newest 12 finished runs of all coordinators; an older finished run's card leaves the chat.
Export Messages keeps the newest 300 items of the team's message log.
**Grant access** and **Continue** keep your place and keyboard focus, and focus returns to the chat when the
**Grant access** picker closes.

**Clock report.** When Chat loads, the **UnodeAi** output panel gets one `clock:` line comparing the offsets of
Windows, the extension and the Chat view, and saying whether times on screen match Windows. Since 0.9.104 Chat follows
Windows' clock on an editor with older time-zone data and after a daylight-saving change (see above).

## New in 0.9.100

**One approval.** Recognized outward actions show their destination and proposed content when known, or disclose
why these could not be determined, in one single-use decision. The card names command, folder and shell and includes
ordinary review or a dangerous-delete warning. A person's optional decline note reaches the agent, quoted as the
user's words; expiry/withdrawal explanations are separate. Host foreground outward actions
use the declared direct executor; Claude uses the host command bridge. A mediated security-setting edit uses
one exact decision instead of ordinary write review; normal settings edits add no question. Restore includes
the protected proposal in its existing confirmation. Stop, revoked authority or changed content cannot reuse
an old known-effects approval, and unrelated work continues. Recognition and exact preparation are finite; an
unresolved recognized action still asks once. Native Codex, scripts,
aliases, interpreter wrappers and shell writes to settings have explicit gaps. See the [command/file lists and
preparation limits](../../SECURITY.md#closed-outward-command-list-and-preparation-limits).

**One Autonomy menu.** The chat input's menu changes the selected agent: **Approve for me**, **Ask for approval**
or **Full access**. Hover over or focus a choice for its description. When limits apply, the selected choice
shows **Limited by:** and an info icon. Hover over the icon or focus the selected choice for details. Open
**Security** for the full policy. Plan prevents changes while permitting reads already authorized by Full access.

Full access lets host file tools and Claude's mediated writes reach outside the project as the OS account permits.
Its enable confirmation warns about personal/credential files and provider transmission. A default enable names
current inheritors, includes ambiguous legacy Codex defaults and states future trusted-project inheritance.
Enabling starts no work or program. Commands already lack an OS filesystem sandbox. Native Codex uses its own
sandbox. Under **Ask for approval**, you review eligible requests to cross it. Full access bypasses host command,
delete, outward and checkpoint checks. A running turn keeps its starting policy. The pending summary explains Stop and
the next request. Outside-file restores use the recorded physical target and current authority, never an expired
approval. File contents stay unchanged; diagnostic/notice/ledger redaction remains.

**Live file access grants.** A refused outside path can offer **Grant access**. Choose an exact file or folder,
**Read** or **Read + Write**, and **For this request** or **For this session**. For a read request, **Read** comes first and is selected by default. Host tools and Claude's host hook
use the grant on the next matching call, without restart, cwd change or replay. Request grants end with the logical request; session grants are crew-wide across requests, Claude compaction and CLI restarts until the extension host ends or access is revoked. Every call still checks current scope and permissions. The notice still works after the
agent's turn ends; once the request is over it offers **For this session**, and the path's chat item offers **Continue**, which sends the original request again once, to the same agent, when no task of it waits for that access. A path outside the workspace that your message names is offered for Grant access as the request starts, before any work; a network share path is offered only when the agent tries it, and a file tool, Claude's or Codex's own Write and Edit, and a task's folder scope refuse it without contacting that server until a grant or Full access covers it. A refused outside write blocks only the steps that need it: the agent continues the rest, keeps a Word or PDF draft, and saves it once after **Read + Write** is granted. Each path of a request has one notice and one chat item with its own **Grant access**; both name the file or folder first and do the same thing, and the item is the request's, shown alike in the PM's and a teammate's chat. Since 0.9.101 a task whose only obstacle is a file not granted yet waits instead of being refused: the grant that lets it start wakes the PM once, in that request, and a grant that leaves it waiting starts nothing. The task waits until everything it declares is granted (**Read** for its inputs, **Read + Write** for its outputs) and then runs once with all of it. A file it needs inside a folder you named is shown on that folder's item; the waiting status lists only what is still missing and updates as you grant, and a Read chosen for a folder the task writes in is kept while its item still asks for Read + Write. An output found missing only after the work started keeps the teammate's tools: it prepares the Word or PDF draft, only the save waits, and after the grant the same teammate saves the kept draft once, if its source file is unchanged. A message sent meanwhile is its own request; Stop, dropping the task or changing the PM's model or connection ends the wait as Partial, and a reload ends it naming what it waited for. A Word or PDF save outside the workspace is offered access like any other write; it needs **Read + Write** on the output folder. If the notice does not pop up, for example under Do Not Disturb, it is under the bell in the status bar. A turn
that can take a message reads the news in that turn. On a route that cannot, UnodeAi continues the same request in one
more paid turn when the turn ends, unless your next message, an error or another request's result comes first. The chat
says what became of each grant. A delegated teammate is not continued. To revoke it, run **UnodeAi:
Security** from the Command Palette, then choose **revoke** under **File access grants**. Explicit Folder Access,
Plan, tool restrictions and Ask remain binding. A file grant is no native Codex sandbox change or shell grant.
Returned file contents, listings, searches and Git reads preserve credential-shaped source text. What an agent
reads goes to its configured provider, including personal and credential files you grant. Existing diagnostic,
notice and ledger redaction remains in place.

Collapsed tool cards distinguish **No result**, **Cancelled** and **Error**. The expanded explanation remains
available; no retry or decision is added. During one extension-host lifetime, duplicate delivery of a chat click
does not submit it again. A new click still sends normally, including when its text is unchanged.

## New in 0.9.99

**Fewer limits, fewer questions.** When something is slow, large or new, work goes on and UnodeAi says what happened
in a plain sentence, instead of stopping or opening another card. A long contract or report becomes one Word or PDF
file. A long tool or web result is kept whole for the agent to read on. Attachments have no fixed size limit; a
warning says when the files of one message together are more than the window can safely hold. `fetch_url`, `@url`
mentions, MCP tool calls and Codex requests have no time limit, and **Stop** ends them; a slow `@url` read offers
**Send without it** or **Keep waiting**. OpenAI-compatible agents have no step limit, and every 100 steps the chat says
the agent is still working.

**Your own setup is the consent.** A model connection or Codex program you set up is used after one notice, and
**UnodeAi: Security** revokes it. An MCP server you add yourself mounts without another question. Web access is on by
default, and each search or fetch shows as a tool card. A saved project team opens with its recorded permissions,
except **Full access** for a Codex member. **Always allow this tool** on a Claude agent survives a restart. An unsaved editor buffer, a large file or a restore
point that cannot be kept no longer stops a change; **Restore anyway** restores over newer work. Chat works with no
folder open.

**What stays.** Two automatic rework rounds per task, now with a one-click **Continue rework**; **Stop**; the explicit
Off, Ask and Plan settings; the command approval rules described below; and the approval card before a Claude agent's own
external-effect tools. A recognized push or publish that reaches UnodeAi can go to the checking AI or show you a card.
Several built-in roles are also instructed to ask you first.

**Faster, clearer PM turns.** On OpenAI-compatible agents, older file reads go to the model as short references, and a
due compaction is prepared in the background instead of holding up the turn. The compact button is a ring that fills
toward automatic compaction. A strip above the message box says what the PM's team is doing now: what runs, what
finished and whether the PM has reported on it, with **Continue** when nothing else will, and a dated reminder with
**Ask the PM** for each task that still needs a decision (0.9.102; before, a PM status sat under every coordinator
reply). A returned result left without a decision gets one automatic review turn. The
live line names the file a tool call is writing and how much has arrived.

**Stop means not sent.** A message still waiting for its `@url` or its files is ended by every **Stop**, by clearing
the conversation and by removing the agent. Nothing is sent, even if the page or the files arrive later, and the chat
says so. Only your next **Send** sends it again.

**Accountable AI teams, under your direction.**

**From vibe coding to vibe engineering.** Vibe coding: you ask, the AI says “done”, and you hope. Vibe engineering: every agent has a role, enforced limits, and a record you can check.

UnodeAi organizes AI agents into a team for engineering, design, marketing, sales, compliance, finance, operations and more. A project manager agent coordinates the work. Clear, substantial work is dispatched to a teammate by default. When the PM already has the conclusions and numbers, it is told to do the work itself when it can, rather than delegate their re-derivation. When it delegates, it passes established conclusions and the remaining action in `contract.coordinator_brief`, with user-named sources in structured inputs. When review is needed, it builds first, then delegates a separate read-only review of the completed work; independent review is mandatory for the larger-work path. Fresh source checks, user-requested delegation, required independent review and existing permissions still apply. You can follow every task, approve or refuse what an agent asks to do, stop it, and export the record from request to result.

An agent saying “done” is never evidence. UnodeAi keeps what an agent claims apart from what UnodeAi saw happen. It records whether an objective check ran and passed. Where judgment is needed, a person can record the verdict. You can put different models and providers on one team and have one review another's work, under roles and permissions you set.

Delegate with confidence: your direction, a record you can audit, and no result called verified until it has passed a check.

UnodeAi runs in VS Code, Cursor and Devin with your own providers and keys. It sends no telemetry and makes no network call at activation. A SHA-256 is published for the exact bytes you install.

## Skills adapted from other publishers

Six bundled skills are adapted from Apache-2.0 skills that Anthropic and OpenAI publish: **frontend-design**,
**internal-comms**, **security-threat-model**, **webapp-testing**, **gh-fix-ci** and **mcp-builder**. New agents of the
matching roles start with them (for example webapp-testing for the QA Engineer and the Frontend Engineer); agents you
already saved keep their own playbooks, and you can add a skill under **Skill Playbooks** in the Agent Builder. They
grant no tool.

These six adapted skills ship as instructions and reference text. Their original scripts were converted to reference
text that an agent can write into the workspace and run with normal **Run commands** permission. Other bundled
Playbooks, including Word and PowerPoint, can contain inventoried source scripts and licensed resources; loading
them does not execute scripts or grant tools. Remote catalogs cannot register executable handlers. webapp-testing uses the
granted Playwright integration first. The skills install what a task needs inside the project and ask once before a
machine-wide install or a large download; that ask comes from the skill's instructions and your command approval
setting, not from a UnodeAi check. gh-fix-ci pushes and opens pull requests through the usual outward-action
confirmation; `gh run rerun`, `gh workflow run`, `gh pr edit` and changing `gh api` calls are not recognised as
outward actions, so it runs them only when your task asks for them. mcp-builder runs evaluations with the agent's own
model and tools, without a separate runner or API key. Each skill folder holds the upstream license and a
`skills/<category>/<skill>/SOURCE.md` listing the upstream commit and the changes. See the manual for the role list.

Executable Skills can use a physically verified extension folder behind a linked parent; links inside the runner
path still fail the identity check. Windows environment overlays now treat Path and PATH as the same variable,
preserving the later value under the existing inheritance rules (0.9.114).

## Governed Integrations

[Developer guide: a local MCP tool](../../USAGE.md#developer-guide-a-local-mcp-tool).

Follow the local Node.js example in the user manual: **Add MCP server**, **Test**, **Grant to…** and call the tool
from the member. The example needs no key or network; normal model usage can incur charges. Local stdio credentials
use SecretStorage placeholders, while the managed HTTP/SSE Add form accepts a URL, not OAuth or custom headers.

The Marketplace's **Integrations** tab uses MCP as its protocol, but it does not treat the breadth of its catalog
as a sign of trust. Every active bundled entry names an authoritative source, a maintenance state, an exact install
identity and a recent verification date. The card and the mount gate share one approval answer for local processes,
network endpoints and credentials. The host derives that answer. `listed`, `configured`, `approved`, `mounted`,
`exercised`, and `succeeded` are separate facts. **Check setup** reports them, but it changes nothing and grants
nothing. By default, the check's result is shown in a modal dialog whose only button is the editor's **OK**. Other
notices that directly answer a command or click are shown the same way. Settings → More can turn those same results
into quiet corner notifications. This is a user-only setting. It never affects approvals, consent, or dialogs with
action buttons. Background notices remain toasts.

An MCP protocol error is shown as an integration failure, even when the server returned text. In that case,
UnodeAi does not reconnect a server that is still responding. When a stdio connection fails, the error includes
the end of the server's stderr output as size-limited plain text. Only values resolved from SecretStorage placeholders are
redacted, so ordinary diagnostics such as `DEBUG=1` stay readable.

Only the reply that ends a turn is styled as the turn's conclusion. Its footer shows each of these once:

- why UnodeAi started the turn when it did (for example `Triggered by Frontend Engineer's rework reply`)
- a coordinator's `Delegations this turn`
- `Finished <local time> · Turn time: …`, or `Stopped <local time> · Turn time: …` for a turn you stopped

For a turn from an earlier day, the footer also includes the local date. Time spent waiting for approval is still
shown separately and is left out of the duration. This includes time in the consent dialogs that pause an agent's
work. It also includes time that a request spent queued while you decided.

A second footer line, `Observed: waiting for provider … · reasoning … · responding … · tools … · host …`, shows
where the turn time went, as the extension observed it. The parts add up to the turn time. A turn recorded before
0.9.92 has no such line. The live line of a running turn uses the same observations. It reads
`Waiting for <provider>` while nothing has come back yet, and `Reasoning` only when the provider has sent
reasoning. Its `turn` clock pauses while you have a decision open.

When a coordinator publishes file content from a content receipt, the content appears in an **Exact content**
block. The extension marks it as exact only when it knows that the model received it. On OpenAI-compatible routes,
the extension does the sending itself. Claude CLI must report that exactly this text reached the model. Codex CLI
does not report what its model saw. On that route, only the first and last lines of the read are confirmed, not
the middle.

Each approval is decided once: by a click, by the end of its 15-minute window, or by Stop. A later answer grants
nothing and saves nothing. Approval cards and consent dialogs play one short chime when they appear. The chime
plays only after you have typed or clicked in a visible chat view since that view opened. `unode.attentionSound`
(user settings only) turns it off.

**Job outcome (0.9.93).** When a coordinator's job closes, Chat shows one **Job outcome · Host-observed** card after the coordinator's final reply, in the sidebar and in the Workbench. The card shows how the job closed, what the declared checks showed, how many files changed, what the job cost and how long it took. Open it to see eight sections. Every figure is something UnodeAi recorded while the job ran. Nothing is taken from what an agent wrote, and `Verified` appears only when a declared check was seen to pass. When something was not recorded, the card says so: a missing price shows as `cost unavailable`, never `$0`. A job with a stopped or interrupted task is `Partial`. Since 0.9.100 so is a job with any other unfinished task, such as one waiting for your decision, rejected, sent back or without a result: it never reads `Complete` beside `1 task unfinished`. If you stop the last running task of a job while its coordinator is idle, the job ends there, and its card appears at once. **Continue unfinished work** drafts a new request and shows it to you first. Nothing resumes by itself. The card is never sent to a model. Its times are local and include the time zone. The evidence report, the run evidence pack and the worker progress report state that their times are UTC.

The task card says **Result returned** when the member finished the required work and the only reason the task is still unfinished is that the coordinator asked for changes, rejected the result, deferred the decision or handed it to you.

**Request summary (0.9.94).** Every turn that hands control back to you gets one **Request summary · Observed by UnodeAi** card, in the sidebar and in the Workbench. The card appears after the item that ended the turn. It shows how the turn ended, what UnodeAi saw it do, what changed, whether UnodeAi ran the verification command, what the turn cost and how long it took. Open it to see nine sections. The first word comes from what UnodeAi observed, never from the reply. `Answered` means that a reply was delivered, not that it is right. `Verified` appears only when UnodeAi itself ran the configured verification command in that turn and the command exited 0. Where UnodeAi cannot see, the card says so (`more possible`, `not observed on this route`, `coverage limited`). A missing price shows tokens only, never `$0`. A turn shows one card. The turn that closes a team job shows that job's Job outcome instead. A turn that ends with no final reply keeps the reasoning it showed, labelled **Work shown; no conclusion recorded**, and its card reads `No conclusion recorded`. If you stop a coordinator in a job before it has replied, the job ends there once nothing in it is still running.

**Request limits (0.9.94).** Two optional User Settings, `unode.requestLimits.providerTurns` and `unode.requestLimits.tokens`, set limits for a single request, teammates included. The first limits the request's model requests. The second limits its raw tokens (input plus output, not a cost). Reaching a limit cuts nothing off. UnodeAi holds the next step it controls, and one card in Chat asks **Stop request** or **Continue request**. Continue gives one more allowance of the same size. If there is no answer within 15 minutes, the request stops and the card is settled. A model request is counted at the moment it is allowed to leave, so two teammates cannot both take the last one. On the Claude CLI and Codex routes, UnodeAi can neither count nor hold the model requests that the CLI makes inside a turn. Instead, it counts each turn it starts as one host-counted turn. On those routes, the limit therefore takes effect at the next tool call that UnodeAi mediates, or at the start of the next turn. In that case, the card also says that the totals may be a lower bound.

**One meaning, from the permission to the card (0.9.95).** A scope entry may name one existing file, and it then grants exactly that file. Before, such an entry was accepted, but every write was refused. If a request never got an answer, because the window closed or the provider failed, it is not sent again after a restart. Instead, you see a line such as `Your earlier request was interrupted and was not resumed. Send it again if you still want it.` Only your new request runs. A coordinator can mark a review of one workspace file. UnodeAi then lets the review close only if the file has not changed since dispatch. A delegation card counts each task once. A superseded or retried attempt shows as `in history`. An attempt whose file changes were all refused is blocked, not complete. After a coordinator's turn, the line that UnodeAi adds says which decisions are owed. It leaves checks and completion to the Job outcome, which now says `Task checks passed` for the checks a task declared. The Request summary now says `Finished — not checked by UnodeAi` where it used to say `Completed — not verified`.

**Progress during silence.** PM and worker turns on all routes continue through silence. The transcript shows the current activity; after 20 seconds without an observed event it shows how long it has been quiet and a host-written summary of recorded operations, files, dispatches and pending work. A running tool, compaction or approval retains its specific status. The summary updates in place without requesting a model summary, freezing later records or replaying work. Use **Stop** to end the task. Old deadline cards remain readable, but silence no longer creates one. The team candidate list, Claude first-request team tools and **Generate Evidence Report** remain unchanged.

If Codex is reconnecting after a connection break, Chat shows **Reconnecting** and the task continues. If Chat shows **Waiting for Codex to stop** after a failure, your next message waits. If the wait continues, choose **Stop**, then send a message to start the member again.

If UnodeAi stops a Claude Code Project Manager because it cannot confirm a command ran, the Project Manager can check the effect and continue the same request once, with the same permissions. If it happens again or you choose **Stop**, it waits for you. Teammates can finish work already assigned. The Project Manager waits for you if it cannot resume the same conversation.

Claude's old idle observation no longer stops its turn. Default OpenAI header, buffered-body and streaming
waits also have no UnodeAi time ceiling; only a deliberate embedding time limit retains one. Stop still cancels
a pending read, and real provider/connection errors still report normally. Retry attempts remain bounded.

**Tool results as they happened (0.9.91).** Every tool card records what UnodeAi or the runtime reported for that
call: succeeded, refused or failed. A refusal comes with its reason, such as your declined approval, Workspace
Trust, folder scope or policy. Nothing is guessed from the wording of the output. This holds on OpenAI-compatible
routes, Claude CLI and Codex CLI alike. Each result appears on its own card, even when one tool runs several times
at once. A coordinator is told how a delegated task really ended: failed, cancelled, refused by team policy, or of
unknown outcome after a timeout. Each Claude CLI agent keeps its own tool-gate files, so agents that share a folder
never use each other's.

**Smart compaction (0.9.90).** Each agent compacts its earlier conversation just before a request would grow past
the agent's trigger. The trigger is the smaller of a share of the context window and a practical ceiling. In the
Agent Builder, you choose **Smart** (a work profile supplies the numbers), **Custom** (your own numbers), or
**Off** (never compact automatically). OpenAI-compatible routes keep the newest turns and every record of work word
for word. Claude CLI and Codex CLI compact with their own mechanism. Compaction never blocks the task, and each
compaction leaves a receipt. **⤓** compacts on request. A model reply with no text and no tool call is retried once
when that is safe. Otherwise it is reported as an **empty reply**, with its input size. It never counts as
completed work.

**Spend reminders (0.9.89).** Every request records the tokens it used and the best-sourced cost that UnodeAi can
honestly show. The cost carries one of these labels:

- billed
- an account estimate for your key's stated coefficient or group
- the gateway's published price (shown only)
- a dated Unode or Roam reference (captured 2026-12-22, marked stale after 30 days, and updated from the provider
  card without sending any key)

Dashboard Spend cards fit at narrow widths. Amounts marked **~** are estimates, and the **Request summary** can show an
estimated amount in its headline.

You can set optional targets per request, per project day or month, and per agent (Settings → Spend, User Settings
only). At 80% of a target, you get a quiet note. At 100%, 150%, 200% and every further whole multiple, you get
**Over target — work is continuing**, with a chime and a dialog. If the usage arrives after the work ended, the same
alert reads **Over target** instead and notes that nothing is running. The dialog offers **Stop this request**,
**View spend**, **Change target** and **Reset counter**. Nothing ever stops work on its own. A project's
`.unode/budget.json` can only propose lower targets. A proposal has no effect until you accept that exact version.

An agent can now wait on a long background command. A poll counts as new only when UnodeAi saw the command make
progress. An interrupted task adds one line to its coordinator's chat. Agents are told which extra local folder
they may ask to read. Whether they may read it is still decided when they ask.

If the extension does not acknowledge a send within about 10 seconds, you get your draft back with a notice.
Nothing is resent. Since 0.9.96, a confirmed send clears only what was sent: text you changed after Send stays. There is one delegation card per request. It sits where the request started, in every chat and
after a reload. If you stopped a task in a run, or if the run's interrupted work was replaced or abandoned, the
run closes once as partial after the coordinator moves on. Its card says so at once. The run is never recorded as complete.

**Since 0.9.96, a Workbench that lost its connection is offered for reopening.** After an extension host restart
(**Developer: Restart Extension Host**, **Restart Extensions** after an update, or **Don't Trust**), VS Code keeps
the Workbench tab but never connects it to the new host. Once such a tab has been in view for two seconds without
connecting, UnodeAi asks. **Reopen Workbench** opens a new Workbench in the same editor group, closes the old tab
and restores the unsent text from a saved copy. Text typed in the last seconds before the restart, or after it, is
not in that copy, and the composer says it restored the last saved copy. **Keep Old Tab** changes nothing, so you
can copy text from it first. Nothing is sent either way. The saved copy is text only, kept in this workspace's
UnodeAi state on this computer and never synced. It holds up to 20 drafts and 2,000,000 characters, and none for a
draft over 1,000,000 characters. Sending a draft, deleting its text, removing its agent, closing the Workbench
and Reset Workspace State remove it. The sidebar Chat reconnects by itself, and Reload Window restores the
Workbench in place, as before, with the agent you last chose selected if it is still in the team. After a reload,
no chat page drops a draft while the team is still loading, or when it does not load. A removed agent's draft
never returns under a new agent with the same name. When the extension host restarts or the window reloads,
UnodeAi ends each agent terminal's shell with any command still running in it. VS Code may then report that the
shell, for example `powershell.exe`, terminated with exit code 1. Your own terminals are not closed.

## Project files cannot grant execution authority

Update to 0.9.81 before you run agents from an untrusted repository. In earlier releases, `.unode/team.json` could
supply an agent's process environment and the legacy automatic-approval flag. On Windows, a Claude or Git command
started by the host could also resolve to a planted program in the working folder. VS Code and Devin required trust
first. Cursor does not provide that trust step.

Team files keep agent identity, prompts, route and model choices. A saved project team also loads its recorded
permissions within host limits, except **Full access** for a Codex member. UnodeAi ignores the following, shows one notice about them, and does not write them back:

- the process environment
- automatic approval
- backend, base-URL, restart and cwd choices
- executable Skills and Playbooks, except when you open a saved project team
- MCP process and grant configuration

Reapply trusted capabilities and integrations through **Build an Agent**. Use the chat input's **Autonomy** menu
for the selected agent. Its descriptions explain independent restrictions and native Codex policy.
UnodeAi does not support setting a provider process environment from a project file.

**Create, Save or Open Team is the single saved-team home.** **Save current team...**, with a green icon, is always
first, then **Restore a previous team...** when a snapshot exists. Below them, **Load system defaults** lists the
built-in teams and **Load saved teams** lists named project and personal saves. Saving opens **Save to This project**, **Save to All
projects**, and **Cancel**. The resulting notice names the same scope and location. Only named saves have a
trash button. Its confirmation says which of these will happen. **This project** will delete the shared
`.unode/teams/<name>.json` file. If you share the project through Git, others lose the save once they receive the
deletion. **All projects** will delete only that entry from your personal library.
The running team is unaffected. System defaults never have a delete button. Automatic snapshots can still be
deleted, but only in **Restore a previous team...**.

When you open a saved project team, UnodeAi loads the permissions recorded in the file, including if it was copied or edited. There is no separate permission review. Recorded choices such as **Run commands** Off, **Public search** Off, and media models are used within the limits of the role and connection. You may still see a notice that the team opened or that a setting was ignored. A choice you make for a member under **Autonomy** in Chat is not saved with a project team or an automatic snapshot. When you open one, the member follows your own **Autonomy** default. That is **Approve for me**, unless you chose **Ask for approval** or confirmed **Full access** as your default. If an older version saved **Ask for approval** with a Codex member, the member keeps it. A saved **Full access** choice is not loaded. To use **Full access** for one member, choose it under **Autonomy** in Chat and confirm it. Teams in your personal library keep each member’s **Autonomy** choice. While VS Code keeps the folder restricted, members can chat and use permitted read tools. VS Code’s workspace trust still limits commands and writes. You do not have to reopen the team after trusting the folder. A member started in Restricted Mode may need to be stopped and restarted to use the trusted folder.

**Restore a previous team…** opens the automatic snapshot taken before a roster replacement.

Programs that UnodeAi starts resolve to absolute host paths outside workspaces and worktrees. This includes
approved stdio MCP programs used by either backend route. Literal commands that you approve keep their normal
project-relative behavior.

On the first 0.9.81 activation, only `env` and `autoApprove` are removed from saved agents whose source is unknown.
Existing Skills, Playbooks, MCP grants, routes, backend choices and other user configuration stay intact. A legacy
project integration is imported only if its exact launch configuration was already approved in this workspace. The
notice names the integrations it imported and the unapproved project entries it ignored. MCP state moves to
`unode.approvedMcpServers` / `unode.hostMcpServers.v1`. If you downgrade to 0.9.80, you must approve integrations
again.

In 0.9.82, all project-sensitive editor workspace state is bound to the canonical root of the first workspace
folder. Rosters, transcripts, checkpoints, runs, policy, integration evidence, and MCP approvals and configuration
cannot carry into another project when an editor reuses its storage bucket. A change of root also clears live
selection and presentation state. Existing VS Code and Cursor state is imported only for the same proven root. Old
Devin history is deliberately not imported. Reset Workspace State affects only the current root. To clear run history already moved to 1.0.11, open UnodeAi’s **Settings → More** in 1.0.11 and choose **Reset workspace state…**.

If you decline model-network consent on an OpenAI-compatible route, that request now ends after one dialog, before
any network request. The decline skips transport retry, request-body recovery, and streaming fallback.

**Since 0.9.96, each command runs in one identified shell.** On an OpenAI-compatible or custom-gateway agent, a
foreground `run_command` runs in that agent's own terminal, under your default terminal profile. The approval
card names the shell, from your terminal settings or from what the terminal proved last. Nothing is started for a
command before you approve it. After the approval, UnodeAi opens the terminal if needed and proves its shell, its
starting folder, and that it can read the output, before every command. If the shell is not the one on the card,
the command is not run, and the agent's retry is checked for the shell the terminal proved. If the terminal
cannot be used, the agent's next command runs in a named fallback: `cmd.exe` on Windows, `/bin/sh` on macOS and
Linux. Its approval card names the fallback, and UnodeAi never switches shells after an approval. A profile that
failed is remembered for that agent until you change a terminal profile setting or restart the agent.

On macOS and Linux the physical starting folder name stays exact, and the output log distinguishes the actual
extension host and shells from the window connection. The starting folder is checked, but the shell is not a sandbox.
A changed folder gets a new terminal; UnodeAi never types `cd`. Syntax that cannot run in the shell is refused before any approval prompt: a PowerShell cmdlet in
`cmd.exe` or a POSIX shell, and `&&` or `||` in Windows PowerShell 5.1. The refusal names the shell and gives an
equivalent. It is not reported as missing consent. A command that prints nothing is a normal result. The agent
receives at most 16,000 characters of output, from its start and its end.

One agent's foreground commands run one at a time. Different agents run in parallel. A foreground waiting budget
(default 120 seconds, requested up to 10 minutes) is not a process deadline: the same command moves to the background
without being killed or replayed. check_command sees later output/exit; kill_command or session teardown stops it.
Another foreground command can use a fresh terminal. Explicit verification-check deadlines stay unchanged.

An unconfirmed agent Stop or crash no longer locks later starts: UnodeAi requests old-process cleanup and continues,
without calling that old stop verified. Configured crash restart works. Updated external CLI files are re-pinned;
external programs are checked in the background and a problem gets a notice. Explicit Off stays Off.

For a longer job, the agent starts it in the background. It then waits for the job in one step, up to 5 minutes per
wait, instead of checking repeatedly. **Stop** ends a wait at once. Background commands use the direct shell and
can run at the same time. `kill_command` reports a command as killed only after UnodeAi saw its process tree end
and its output close.
No background command starts while its agent runs no further commands, even one approved before. A background
stop that cannot be confirmed when a session ends is shown in a warning. When the window closes or reloads, UnodeAi
stops every command it started at once and waits for those stops while VS Code lets it; no command starts after
that, even one approved before. It does not watch the stops finish, and the output channel names each background
command stopped this way. On Windows, UnodeAi can use the copy of Windows PowerShell in the system folder to check a
stop, even when PATH doesn't include it.

Command approvals now belong to one shell grammar: `cmd.exe`, PowerShell, or POSIX shell. **Enable safe commands**
adds the reviewed list for all three. After an upgrade, a command approved for the project before 0.9.96 may ask
once more, and a safe list enabled before 0.9.96 must be enabled again. `unode.allowedCommands` still applies in
every shell that can run each entry.

Terminals that UnodeAi creates stay marked across extension-host restarts. Activation, workspace-root invalidation,
and deactivation close those terminals and their process trees. Unmarked user terminals are never touched.

**An untrusted folder announces its read-only scope once per activation.** Agents can chat, plan, read and search.
Shell commands, file writes, edits and deletes, MCP servers and the verify command stay off. Choose **Manage Workspace Trust** in the notice to open VS Code’s trust controls. Trusted and folderless windows do not show the dialog. The dialog's
detailed scope text is the same manifest text that the editor reads for limited untrusted-workspace support.

After you trust the folder, an agent that can switch uses the trusted folder from its next request. A Project Manager with work in progress waits for its team to finish. If an agent needs a restart, Chat tells you to stop and restart it.

In a local desktop window, UnodeAi can move a temporary folder that an OpenAI-compatible agent’s own command made during the current request to the system trash without asking. The folder and its contents must still match what UnodeAi recorded. Write review set to **Ask**, a named input or output in the folder, or a folder UnodeAi cannot verify still brings up the usual confirmation.

**Role Templates** is the same 54-role catalog that *Create a team* uses. **Your Agents** also includes agents
built by hand. It shows each agent's recorded origin, or *origin not recorded*. Role integration suggestions are
for display only. Adding an Agent or team never installs, approves, mounts, or grants an integration.

When a roster already exists, choosing a preset offers **Keep current team**, **Add to current team**, or
**Replace current team**. Add keeps the current roster and appends the preset. Replace takes the normal pre-switch
snapshot first.

## Use Claude Code and Codex together in VS Code

1. Install and sign in to both CLIs. In **UnodeAi: Open Settings** → **Providers** → **Command-line tools**, use **Check** on each CLI card. Use **Choose program…** or **Sign in…** if needed.
2. Run **UnodeAi: Create, Save or Open Team…** from the Command Palette and choose **Starter Team**. In **Team connections & models**, assign the **Generalist** to **Codex CLI** and the **Reviewer** to **Claude CLI**. Choose **Create team**.
3. Send the **Project Manager** a task like “Have Codex reproduce and fix the failing test. Ask Claude to review the diff for regressions and report any findings.” To have UnodeAi run your test command and record the result, set it in **UnodeAi Settings** → **Team** → **Completion checks**.
4. In **Job outcome**, open **Changes** and **Checks** to see what was recorded. When **Review** appears, check which findings remain open before you merge.

[Code review demo](../../README.md#fix-a-failing-test) · [Codex CLI permissions](#openai-codex-cli)

## OpenAI Codex CLI

OpenAI Codex CLI runs the user's logged-in Codex CLI through App Server. First, UnodeAi runs bounded local checks
of the version and login status. Then a consent dialog appears, before App Server or a model request starts. It
names OpenAI and the model provider configured in Codex. UnodeAi does not control the CLI's network destinations.

In Act mode, each Codex agent offers **Approve for me** (default), **Ask for approval**, and
**Full access**, which removes the sandbox. The **Security** panel calls this profile **Full access (unsafe)**.
Choose **Enable full access** to confirm it. Ask uses workspace-write, on-request, user review, and network
off. Routine commands and workspace edits then run without a card. With **Approve for me** and **Commands** set to **Automatic**, Codex uses the same command check as Claude. Everyday commands can run without an AI check or a question. This includes ordinary deletes in a project folder, reads and writes outside the project, and network use. Commands accepted this way run outside the Codex sandbox with your account’s rights. See **Choose the AI that checks commands** in the user manual for details.

When an **Ask for approval** request needs a decision, UnodeAi can first ask Codex to try an eligible project check or verified delete inside its sandbox. An earlier approval that still applies can answer a request. Requests that still need your decision show the command on a card. The card can offer Read + Write to your team for one folder for this session, or network
for this agent for this session. Session network access is kept in memory and can be removed in **Security**.
Codex can read outside the workspace. Turning sandbox network off limits where a sandboxed command can send data.
When Codex's own Computer Use is installed and on in your Codex settings, a Codex agent can operate apps on this
computer. The first time it wants an app, you get
a **Computer Use: `<app>`** card with Codex's own question and only the choices Codex offers (Allow once, Allow for this
conversation, Always allow, Deny). Codex keeps a lasting answer in its own settings; UnodeAi stores none. Before it
asks, Codex can already list the running apps and their window titles. Each allowed action shows as a Codex-native
tool row: Codex runs it, and UnodeAi does not approve or check each action. While Codex operates an app, it moves
the mouse and brings that app to the front for each step, so pressing Stop in UnodeAi may take more than one try. Full access removes the sandbox, enables
network access, shows no approval prompts, and creates no UnodeAi checkpoints. It needs confirmation every time it
is turned on, and it keeps showing a visible warning. Plan mode and host ceilings use read-only. In Plan mode a Codex
agent reads files with UnodeAi's `read_file`, because Codex reads files only by running commands. A Plan/Act switch
or a Folder Access change restarts a running agent's App Server once, because Codex 0.163.0 applies a changed
sandbox only in a new process. Network off covers other machines, not this computer: measured with 0.163.0 on
Windows, a sandboxed command can reach a service on `127.0.0.1`, and the internet through a local proxy. The chat input's
**Autonomy** menu shows the saved native choice and explains what Codex runs with. Routine Codex edits are not UnodeAi checkpoints. Unknown
requests, timeouts, a closed approval surface, insufficient Folder Access, or an untrusted workspace fail closed.

**Codex command approvals (1.0.4).** The Codex approval card shows what the command does above the raw command,
or says UnodeAi couldn't verify it. Under **Approve for me**, the card can offer **Allow for this conversation**
and **Always allow commands like this** when UnodeAi verifies a supported command that reads file information,
writes one file or deletes one file in the agent's approved folders. Other commands need a fresh decision if they
reach a card. In **Security**, find **Codex command approvals** to remove saved rules. Matching commands may run
outside the Codex sandbox.
**Allow reading from this site for this conversation** declines the command and lets that Codex agent ask UnodeAi to
fetch public HTTPS pages without a query or fragment on the approved hostname during this conversation. Web access
settings, Workspace Trust and the agent's read permission still apply.

Under **Approve for me**, a second AI checks eligible actions that still need a decision after UnodeAi applies your
permissions and existing approvals. It can allow the action once, send it back to the agent with advice, or ask you. UnodeAi can retry once if the check fails to start, loses its connection, stops with an error, or returns an unreadable answer. It skips the retry if time runs out, the request stops or changes, or the check cannot start because a requirement is missing, such as consent or enough room for the request. If the check is off, unavailable or fails, an action that still needs approval goes to the ordinary approval card. It can explain why you need to decide. **Automatic** tries a tested Claude Code model first if you have already granted Claude Code access. It then tries DeepSeek V4.1 Flash if you have already allowed it on that API connection, then a tested Codex model. If you use only an API key, UnodeAi can use Flash when the connection offers it and you choose **Allow AI checks**.
The check uses your Claude or ChatGPT plan, or your API key if you allow it.
To pick another model or turn the check off, use **Choose reviewer** in **Security**. See
[Choose the AI that checks commands](../../USAGE.md#choose-the-ai-that-checks-commands) for what is sent and who is billed.

With **Approve for me** and **Commands** set to **Automatic**, a recognized delete of the filesystem root, a whole drive, or `.git` can open an approval window immediately. For other local deletes that need review, deleting a folder outside the parent of every project folder can open the window immediately. This includes the system temporary folder itself. When review is needed, files named one by one, missing paths, and items inside the system temporary folder go to the checking AI. A delete that needs review and directly names a target on another computer can open the window right away in Bash or PowerShell, even for a single file. An ordinary file delete can still run without asking when no approval is needed.

For other commands that need review, the checking AI can allow the command, send it back to the member with advice, or ask you to decide. An approval card can also appear if AI checking is off or unavailable, you decline AI checks, the check fails, you choose **Commands → Ask**, or your organization’s policy requires it. As in 1.0.9, some commands can delete uncommitted files without a question when no other approval applies. A script written and run in the same command does not trigger an AI check just because of the script’s text.

For a command that is checked, the AI can see your own task messages from this conversation, including follow-ups and corrections. The checking AI can receive screened text from a readable project script the command starts, within the same 16 KB total for file text. When UnodeAi can identify the exact files or folders, it can also send their paths, file counts, and file times. If the checked command contains a password or another secret UnodeAi recognizes, the AI receives it with the value hidden. Before sending a command, file text or task messages, UnodeAi masks recognized secret values, including values under longer names that identify passwords, tokens, or keys. Screening can miss secrets, including parts of a password split across lines.

If a delete needs your approval, the card can offer **Allow once**, **Allow for this folder**, and **Deny**. **Allow for this folder** covers eligible deletes of files directly in that folder by the same member until the task ends. A Codex command that still needs review and combines a covered delete with another action can go to the AI with the earlier approval shown. A recognized delete of a project folder with uncommitted work can go to the AI. It can receive the file count, names, and whether the files were created before the task.

In a trusted project, a task with write access can use its own temporary folder. Members can clear their own task folders within their current permissions, and this can run without asking you. In eligible cases, UnodeAi skips the AI check as well. UnodeAi leaves task files on disk until a member or you remove them. If files remain when a task finishes, its result card can show **Temporary folder still has files** with a **Show** button. Open **Temporary folders** in UnodeAi Settings to see what remains. The list also shows the folder of every running task, wherever it stands in the list, marked **Running**. The list cannot move a running task’s folder to the Recycle Bin.

Install Codex and log in yourself first. Then choose the native executable under
**Settings > Providers > Codex CLI > Choose program…**. It lists the installed programs without starting
them, checks only the one you pick, and saves it only when you choose **Use this CLI**. `unode.codexCliPath` remains
the equivalent User setting. If none was ever chosen, starting a Codex agent opens the same list without looking up
the latest release. With nothing chosen, nothing is started. The chat gives numbered steps to **Choose program…** on the **Providers** tab,
and a notice offers **Open Settings: Providers**, which changes no setting. The agent is not marked Blocked, so the
next request to it, the PM's included, asks again. If the PM gave it a task, that dispatch ends as refused, with its
reason, which the PM's next turn sees. The task owes no decision, so later replies no longer end with "1 delegation
result still needs a decision". When a result does still need one, that line names the teammate and the task.

**Since 0.9.96, both CLI cards show the program UnodeAi starts.** The Claude CLI and Codex CLI cards name the
program, where it comes from, and the version UnodeAi last measured and when; opening Settings starts nothing.
**Choose program…** works the same way for Claude, whose program is now set by `unode.claudeCliPath`; empty keeps
the PATH lookup of `claude.cmd` or `claude` used before. A native `claude.exe` starts without `cmd.exe`, and so does
the program inside the npm package that npm's `claude.cmd` names.
**Update…** or **How to update…** gives instructions for that installation. Where offered,
**Update in terminal** types the command and waits for Enter. Use **Check** afterwards.
The latest published version can be looked up on npm after metadata consent for `registry.npmjs.org`.
If a model needs a newer CLI, the chat names the program it started. Update it, restart the member and send your message again. Codex model lists are kept per program and
version, and a Codex thread is not resumed in another program. UnodeAi never reads or copies
`auth.json`, `config.toml` or `CODEX_HOME`. It never injects an OpenAI API key, and it never installs or updates your
external Codex installation. Codex CLI requires version 0.155.0 or newer and must pass live protocol and
policy checks.

**External Claude and Codex** follow the program you selected. Background checks report its version and any
problem they find. A deny-listed program requires a choice tied to its exact files and deny-list entry. A
running member keeps its program until restarted.

Existing managed Codex installations on Windows x64 use your Codex login and settings. You start updates
from [Providers](#providers) or the VS Code notice. If a managed version fails to start, UnodeAi checks that
version again. For a new session, it can fall back to an eligible version it has already checked and used.

In a new editor, **Load models from Codex** verifies the executable and the login, and asks for consent. It then
runs an App Server that only lists models. That server runs from extension storage, not from the workspace.
Finally, it stops that server and caches the models that the account can see, for that exact CLI version.

With cached account models, the same button says **Refresh models from Codex** and stays available. Only a click
requests the account list, through the same executable/login checks and consent; opening the picker does not.
Refreshing does not update the CLI or grant access to a model it does not return. The line under the model field
then says how many models that Codex version returned, or why none were loaded, until the next load. Local version
checks wait for the CLI's output to close; failures show the executable, exit status/signal and output. Codex command approval
cards append UnodeAi's shell identity after the command and offer only single-use approval. Model-written
justifications are not used for that identity or the Team waiting summary.

The Codex grant is separate from ordinary OpenAI API consent. It is bound to the canonical executable path. If you
change binaries, UnodeAi asks again. Codex loads the user's native features after consent. An MCP tool call that
Codex routes for approval gets a single-use card. But a call that Codex makes from inside its own `exec` code tool
is not routed for approval at all. Folder Access controls effects, but it is not presented as a limit on reading.
Codex may read files that the user's account can access, and send selected content to its configured provider.

Codex keeps its native base instructions. It receives the UnodeAi role as an additional developer instruction.
Selected Playbooks are published as generated discovery entries in a private Skill root for each agent. Their
instructions and resources stay installed and are read through host tools. The entries are discovered through App
Server and removed when the agent stops. They grant no tools and never change the global Codex configuration. A
bounded Codex agent with `write` uses workspace-write. One without `write` is read-only. `execute` is not a
separate Codex switch, because commands always run inside the selected native sandbox.

Claude and Codex can each be the team coordinator that the host selects. Only that coordinator receives UnodeAi
team tools. Codex can steer an active App Server turn. MCP grants managed by UnodeAi work on both routes. The
extension host remains the external MCP client. It exposes only the agent's approved tools, through a local bridge
or dynamic tools, and it rechecks the grant at call time. Neither route writes these grants to the user's global
CLI configuration. Bundled Playbooks can include source scripts and licensed resources; loading does not execute
them, and helpers use existing command permissions. Executable actions can select only handlers compiled into the
installed VSIX; remote catalogs cannot register executable handlers. Each action run requires Workspace Trust and a
fresh digest-bound approval.

Repository `.claude`, `.mcp.json`, and `.codex` configuration may sit in the agent cwd or in an ancestor folder
that the native CLI discovers. Before either CLI starts, such configuration gets its own trust dialog. The dialog
is redacted and bound to the content. Opening only a subfolder of the repository cannot bypass it. `.claude` and
`.codex` in HOME, and a CLI settings folder outside the workspace, are user configuration and stay uninspected; a
settings folder inside the workspace is reviewed only when it is also a `.claude` or `.codex` project folder that
UnodeAi checks. If the content changes, the dialog asks again.
Trust and load enables the project layer with a process-local trusted override. Continue without project automation
disables that layer with an untrusted override. Neither choice edits the user's Codex config.

UnodeAi skips known Codex runtime files and folders (SQLite databases with their journal files, locks, logs, sessions and credentials) at the top of a project `.codex` folder, so a lock on one of them no longer blocks the start. Helpers are still checked. After the update to 1.0.6, UnodeAi may ask once
more for a project automation approval given before. If an optional project file can't be read, UnodeAi tries to start the agent with project automation off, and Chat names the file when that start succeeds. UnodeAi stops the start if the same folder supplies both personal settings and project automation, or if Codex can't confirm that project automation is off. If the project's Codex `config.toml` can't be read, Codex does not start and the Team card names the file. If the only unreadable required Codex configuration file is above the Git root, Codex can start with project automation off after it confirms that the file is excluded.

The only scheduled network task is a daily price refresh. In **Settings > Spend**, under **Automatic price refresh**, use **Unode automatic daily price refresh** or **Roam automatic daily price refresh**. Unbound `unode.pricingSources` has a separate global toggle. They are user-owned and on by default. The
refreshes are coalesced, back off after failures, never run at activation, and can contact only a previously approved
metadata host. Settings can load balances from approved hosts when it displays or refreshes provider cards. Balance checks, model catalogs, Marketplace catalogs and custom gateway model loading have no daily schedule.

## How the team reports results and boundaries

**Shared team memory is context, not authority.** `memory_note` appends to `.unode/memory/notes.md` in the first
workspace folder. It writes the routing tier that the host selected, plus a semantic kind that the agent selected:
`pitfall`, `contract`, or `decision`. The file can be changed. Once it is reloaded, all of those fields are
recorded claims rather than lasting proof. Every prompt row is structurally encoded and labelled `untrusted` by
default. Limits on count and bytes still apply. A `contract` gets no special trust and no special retention.

Run **UnodeAi: Review Shared Memory** to inspect an exact row. Then, as a separate step, you can confirm or revoke
a local `human-attested` label. The host owns that record. It changes only prompt admission and display. It does
not verify that the row is true, and it does not identify who clicked. It does not grant tools, folders, commands,
network, MCP, delegation, hooks, completion, or evidence authority. Editing one byte invalidates the match. New
attestations are refused in an untrusted workspace. Path resolution fails closed if the memory file or a parent
link escapes the primary folder. Memory is never promoted to a rule or a skill automatically. UnodeAi does not
claim that recalled notes are current or correct.

**One coordinator dispatches.** The first PM in a team roster is the only coordinator. Only it can dispatch,
collect, or inspect delegation handles. A worker can send the coordinator a normal message that proposes work. The
host does not parse that message. It only validates the structured action that the coordinator later chooses. This
removes worker fan-out for now. A future hierarchy must make every sub-coordinator's handles visible to its lead.

Adding or removing an agent starts no Project Manager turn. The PM's next turn includes one **Team roster update**
in its context receipt with the current teammate names and roles. The note grants no permissions, and
`list_agents` is still available to the PM.

**Coordinator briefs get their own destination consent.** A coordinator may attach a short orientation, with
sources, to one assignment. It reaches the worker as a claim by the coordinator, never as host evidence. Its
`basisRefs` must be declared in the contract and also granted to that attempt. Otherwise the dispatch is refused
before the worker starts. A brief can paraphrase your documents. It goes into the worker's prompt rather than
through a read tool. If the brief's resolved model destination differs from the coordinator's, it is sent without a
pop-up by default. To get a modal that names that destination before each such dispatch, turn off
**Allow cross-provider dispatch without approval** (Settings → More). Declining in that modal refuses the dispatch.
When the destination is the same, there is never a prompt. A destination that cannot be resolved is refused. The
setting is user-level only, so a workspace cannot change it. Briefs are kept only in the internal run record. They
are excluded from portable evidence and from activity and conversation exports.

**The input-substitution rule follows the contract.** If a task declares at least one required input, it still
tells its worker to report a context gap rather than substitute web content. A task that declares no required input
carries no substitution rule. This includes a task that declares only optional inputs, because `optional` means the
work can be completed without that input. If a source must be consulted, declare it required. The card neither
grants nor removes web access.

**A denied request stays denied on its tool card.** Host tools carry `success`, `refused`, or `failed` from the
point where the decision was made. A refusal carries a reason from a closed set: capability, scope, trust, or
consent. The UI does not re-read English result text to guess whether permission was granted. Text from MCP and
subprocesses is marked as external. It is not treated as a decision made by the host.

**A refusal can explain the safe next step without widening it.** A reviewed literal message written by the host
may follow the same bounded refusal reason. But no path, credential, command or destination reaches the model, and
neither does a free-form reason that a person gave for denying web access. On OpenAI-compatible connections, the
task-only artifact and context-gap tools are offered only for a live attempt under a contract. A stale direct
request still reaches the handler, so that it gets an accurate refusal. Claude's connection-time tool schema stays
unchanged.

**The dashboard and stream keep their meaning while they update.** Dashboard status colours use VS Code theme
tokens, and every one has a fallback. As a result, a theme that does not define a token changes a dot's colour
instead of erasing it. **Done is blue rather than green**. In measurements across all four bundled themes, the
previous green fell below the contrast floor on the default light theme. In both dark themes, it sat almost on top
of the green *working* dot. Verification chips are outlined instead of filled. This keeps their text readable. It
also gives the two neutral states a visible shape, which they lacked in three of the four themes. A growing
streamed paragraph keeps its DOM node across paced paints, so a selection in that paragraph is preserved. This
includes a paragraph with bold, inline code or a link. Its already-rendered parts stay untouched as the text grows.
A paragraph whose tail really is re-parsed is still rebuilt. Three authority boundaries that change no product
surface now have the tests they were missing. The release runner requires all 12 targeted mutations to be killed.

**A worktree lane is merged only when integration moves.** After a successful Git merge, UnodeAi compares the
integration branch's `HEAD` with the value observed before the command. An unchanged `HEAD` is shown as
`nothing to merge`. A changed `HEAD` is shown as `merged`. This does not depend on the language of Git's output.

**A collected batch containing a failed subtask is a failed step.** While collecting, `await_tasks` and
`collect_ready_tasks` record the failure as the tool call's status. As a result, the step cannot appear as a
completed call that happens to mention a failure in its text.

**An unfinished turn settles as partial.** The complete report stays visible, and the unfinished structured
activity is carried separately. Partial stops the waiting cards and wakes the coordinator. But it does not become a
completed delivery, a green evidence verdict, or a pass at a workflow gate. A workflow pauses before it dispatches
its next step.

**A safety-stopped worker continues instead of restarting.** OpenAI-compatible agents share an emergency backstop
of 100 iterations. Anti-spin still stops repeated identical calls earlier. Either stop gets one final model request
with no tools. It is followed by a `Stopped:` line written by the host and a typed partial result. The PM uses
`continue_task` to resume the same worker conversation, and it may narrow the remaining focus. The new turn
receives a fresh allowance and a new grant bound to the new attempt. Authority from the stopped attempt is not
revived.

**Task status combines durable history with live handle facts.** Worker state, wait state, result state, and
read-receipt state are separate. A wait that timed out may therefore still have a pending result. Since v0.9.102
it is delivered whenever it arrives: there is no late-result window. Since v0.9.103 a task the PM hands out has no
wait timer at all, so it is never timed out. Only a ready result names `collect_ready_tasks`. For pending work, the coordinator is asked to end
its turn and wait for the host to wake it. It is not asked to poll or to call the hidden compatibility alias.

A teammate's "Done" text is never the verdict on its own. The framework attaches its own evidence label to every delegated result. A green status means that something verifiable happened: a write was recorded, and a passing check on it was observed. It never means only that the agent said so.

- **Task checks passed** — a recorded file write and an observed passing `run_checks` / completion gate. An agent that only read files never reaches it.
- **Delivery hasn’t been checked** — read or search activity ran, but no write was recorded. It tells you that the mechanism ran, not that the requested result arrived.
- **Replied, not verified** — file changes were recorded, but checks did not run or did not pass (or a claimed pass does not match the framework's record). The PM should run checks or send the work to review.
- **No evidence** — the reply had no tool activity that the framework could see. It is not a completed task.
- **Work interrupted** — the worker stopped before reporting a result. Activity shows the reason, last update and any later decision. The task is terminal and is excluded from active work.

**Coordinator dispositions.** Once the coordinator has actually decided whether to rely on a settled result, it may
record one of these: `accepted`, `accepted-with-caveat`, `accepted-after-rework`,
`accepted-despite-framework-no-evidence`, `rejected`, `needs-rework`, `superseded`, `deferred`, or `needs-human`.
v0.9.80 adds `abandoned`, for interrupted work only. An interrupted handle accepts only `abandoned` or
`superseded`, and both need a concrete reason. A replacement dispatch supplies `replaces_handle` and
`replacement_reason`. On admission, the new handle and the original task's durable link are written atomically. The
Interrupted state stays visible. A rejection forwards its reason to the delegate. The earlier verdict is then
*visibly amended* in the Workbench transcript, Activity, and Team card. It is never silently rewritten. No LLM
judges whether prose "really delivered". Coordinator acceptance is **not** enterprise or customer acceptance.

**A refused dispatch is a receipt, not a disposition.** When a coordinator declines to send work at all, there is no result to assess. The refusal is therefore kept as a separate `rejected-at-dispatch` record, with its reason. Metrics report dispatch attempts, work actually dispatched, and refusals separately.

**Under-crediting is now counted too.** The framework already reported how often a green verdict was later rejected. 0.9.48 adds the other direction: how often a `no-evidence` or `replied-not-verified` result was accepted anyway. A correct answer built from context already on screen leaves the same empty trace as a worker that guessed. UnodeAi does not pretend to tell them apart. Doing so would mean reading the prose, and that is the self-grading this design excludes. Instead, it counts how often the distinction mattered.

**Per-agent command narrowing.** Command approval is a workspace-wide policy. In the Agent Builder, you can narrow it further for an individual agent: *Inherit global* (the default) or *Restrict to selected*. The editor shows a checklist, not a text box. It lists the commands this workspace already allows: the entries of `unode.allowedCommands` and the commands approved for the project, each with the shells it is allowed in. This means a per-agent setting can only narrow, never widen. At check time, every saved selection is intersected again with what the workspace currently allows in the shell of that command. Since 0.9.96, a command approved for the project only in PowerShell counts for that agent only in PowerShell. An empty restricted list means that the agent runs no commands. This is deliberately different from inheriting.

**What each context source says about itself.** The per-turn context receipt now shows two filesystem facts for each source that is backed by a file. The first is how long ago the file was modified, with a visible note at 90 days or older. The second is whether a mechanical signal suggests that the file may be sensitive. Neither is a judgement. An old file is not a wrong file. The sensitivity signal is a check of patterns, path, file mode and `.gitignore`, not a classifier. No model reads the file, and no matched content is copied into the panel. Both facts are report-only. In this release, nothing is blocked or redacted because of them.

**Activity export truncation.** An exported message log keeps a retained window of 300 items. When that window has dropped older activity, the export *declares the omission and the omitted count*. It does not silently appear complete. This way, an export that looks short tells you what it is missing, instead of looking broken.

**UnodeAi: Export Audit Records** (also in Team Actions). Choose a local start/end time and JSON or CSV, review scope and exclusions, then choose a save location. Only retained UnodeAi observations from the current workspace are included; coverage is incomplete. Native Claude CLI built-ins and Codex native operations without host receipts, raw prompts, names, paths, file contents, queries, error bodies, keys and credential references are excluded. No automatic export or network transfer.

**Run evidence packs.** A coordinator's first real delegation opens a run. The run closes only when that coordinator gives the user a closing summary after all delegated work has settled. If the coordinator does not finish, the run stays explicitly open across restarts. Later dispatches stay in that visibly open run until it closes. Use **UnodeAi: Export… → Run evidence pack** to export one run as standalone Markdown that can be read without installing the extension. The pack carries dispatches, refusals, observed framework evidence, append-only coordinator dispositions, context-source labels, and receipts for exercised approvals, scopes and grants. Its completeness statement is about that run, not the rolling Activity window. Coordinator acceptance is not human or customer acceptance, and no model judges whether the work was correct. Raw approved commands, context contents, and credential values are excluded.

**Portable Run Evidence.** The current `portable-run-evidence/5` schema (0.9.93) links a host retry to the attempt
it retries (`retryOfHandle`, `retryStage`). Its `retained` section says that every timestamp is UTC. As `/4` did,
it distinguishes runs that closed completely from runs that closed partially, and it counts terminal interrupted
work separately. Also as in `/4`, it carries delegation completion independently from the evidence verdict, and
it exports `readReceipt: observed | not-observed`, rather than asserting that a missing receipt means no read occurred.

The portable JSON maps the exact internal actor identity behind a human decision to a document-local `approver-1`.
An exercised MCP grant has no approver, because no decision was made at that moment. Exact built-in routes are kept
only when the builder validates their connection and endpoint. A private custom route becomes `custom-gateway`, and
its hostname stays internal. Complete file changes carry validated SHA-256 hashes of the file before and after the change, and a
deterministic root computed at write time. They never carry source or diff bytes. A consulted PDF contributes only
a document-local content ordinal, its class, extraction outcome, page coverage, truncation, and OCR state. It never
contributes its URL or query, attachment name, temporary path, raw bytes or extracted text. Relative changed paths,
timestamps, and hashes are deliberately retained and declared inside the artifact. Fields that are historical or
were not fully observed stay explicitly unavailable.

**Stopping work.** While anything is running, the status bar shows `⏹ Stop N`. One click ends every running turn. The status bar item appears only while agents are working, so its presence answers "is the crew still going". An ended turn is not yet a stopped process: the Team panel shows **Stopping** until UnodeAi sees the agent's processes end, and **Stop unconfirmed** when it cannot, but later starts request old-process cleanup and continue. A crash keeps its truthful historical stop result; configured crash restart can start a new process. A coordinator can stop its own team too. `broadcast` and `send_message` only deliver a message, and a teammate already mid-turn finishes regardless. That is why `cancel_task` ends the turn instead: one assignment by handle, one teammate by name, or the whole team. A handle stops only its own task, never a later turn of the same teammate. When a coordinator finishes a reply without an assignment close and only its explicitly cancelled delegation remains, UnodeAi names the member, coordinator, recorded time and reason, and says no delegation result was recorded. This is not confirmation that a process stopped. Two limits are structural. First, a coordinator cannot stop itself, because that would end the turn that is making the call. Second, a solo agent belongs to no team.

**Long tasks can arrive in batches.** A coordinator can dispatch a long task with `delivery` set to `incremental` and its expected sections. The worker saves each completed section with `save_task_checkpoint`, on every connection, and UnodeAi writes it to disk before it confirms it. A saved batch is partial work: it grants nothing and extends no wait, budget or deadline. `inspect_task_status` and the Team panel show what is saved and when a batch is due; a connection without a live token count shows the count as unavailable. A Stop wins: batches after it are refused, and the ones saved before it are a draft that only you open, with `UnodeAi: Saved Task Batches…`. They stay on this machine, in this workspace's extension storage, for 30 days after the task ended.

**Approval waits stay live.** While a delegated worker waits for a decision on a command, a write, or public-web
access, its activity reads **Waiting on your approval** rather than **Stalled**. This holds on Claude, Codex, and
OpenAI-compatible routes. The waiting state closes when the approval surface resolves.

**Cost estimates for your key.** New and replacement keys start at list price. A notice appears when saving a key resets a previously different coefficient. To enter a discount, go to **Settings > Spend > Price coefficients** and choose **Edit…**. A coefficient of `0.33` means a third of list price. `1` means list price and `0` means free. If you leave the coefficient unset, UnodeAi can use the gateway’s rate for the key’s group. Use `unode.priceGroup` to name the group. If several groups are available and no group is set for the key, UnodeAi shows list price.

**Temporary task scope.** A coordinator can narrow a teammate's folder access for one assignment when the route supports it. Claude CLI and Codex CLI members use fixed-session permissions and cannot enforce a per-turn folder scope. The dispatch description and roster identify members by their current task-scope capability. Leave `contract.effects.write_scope` out only if a per-turn boundary is not required; otherwise select a member with task scope: per-turn (OpenAI-compatible). A scoped dispatch to an unsupported member is refused, not silently narrowed, substituted or stripped. Existing permissions and Folder Access still apply; mentioning paths in the objective grants nothing. The narrowed scope is intersected with the agent's configured Folder Access, so it can only be narrower, never wider. A read-only assignment also removes write and shell tools. The delegation card shows the temporary scope while it is active, and marks it as ended afterwards. This way, an agent that can normally write can be sent on a read-only audit without changing its saved configuration. A request inside the saved Folder Access but outside that assignment gets a bounded task-scope refusal. The agent may then continue with a granted action or report the gap. A request outside the saved Folder Access is still terminal. **The boundary has not relaxed:** no refused path is newly readable or writable. A real path escape still ends the turn. A command-line heuristic for out-of-root paths still blocks execution, but it lets the turn continue. An expired, unsupported, or unforwarded temporary asset stays unavailable, but useful work does not end.

**Local project discovery is explicit, not a pre-registered Agent Builder folder.** `unode.localReadScope` has three values: `workspace`, `parent` (the default for a trusted workspace), and `volume`. `parent` makes the workspace's parent folder available. `volume` is deliberately wider. The first time a top-level request reads, lists a directory, inspects Git tags, or walks with `search_files` through that root, UnodeAi shows the resolved absolute path. The confirmation says that agents may search the entire tree, and that returned names and contents may reach the configured model provider. For volume, it adds a warning about other users' profiles. If you deny or dismiss it, the root is blocked for that request across the crew. If you make a later direct request, UnodeAi may ask again. A failed dialog also blocks retries within the request, but it is not recorded as your decision. The refusal offers **Grant folder access**. The Security panel lists the grant and revoke state, which lasts only for the session. Writes, deletes, generic shell access, and Claude native access stay in the working folder. Folder Access can still narrow the root. Tool cards and run evidence record only an opaque root id, the action and a count. They record no path, query, filename or content.

**Directory listings are listings.** The activity card now says **List** / **Listed N folders** for directory operations rather than calling them reads.

This folder contains a static, website-ready wiki for UnodeAi.

## Public search

Use **Agent Builder > Public search** to turn search **Off** for one member. Paid host search on Unode shows the unit price, member call count and estimated search fee. **Ask** uses its own priced decision. A member can use ten calls per turn, with up to five searches per call.

## Media: what is local, and what needs a second approval

In **Agent Builder > Media models**, each member can inherit the image and transcription choices in **Settings > Providers > Defaults**, turn a capability **Off**, or choose a specific configured connection and model. A team saved by this installation can reopen with its member choices. Use Agent Builder to set media choices for a team received from someone else.

Choose **Use for image generation** on **Unode** for a 1024×1024 PNG using `gpt-image-2`, or use the official OpenAI connection for `gpt-image-2.6-flare`. Both reuse the generated-image preview and exact-original save. The receipt names the service that received the request and records usage when the provider reports it.

Choose an audio model on a configured OpenAI-compatible connection in **Agent Builder > Media models** or **Settings > Providers > Defaults > Transcription**. Select a listed model or choose another model on that service. The **Transcription models** and **Chat models that accept audio** presets are hints. With **Enter model ID…**, choose **Transcription endpoint** or **As audio input to a chat model**. For custom multipart request details and sample verification, choose **Edit…** on the gateway card and continue to the media capabilities picker. Attach a recording or give the member a path it can already read. UnodeAi can send WAV, MP3, AAC in M4A or MP4, Opus in WebM or Ogg, Vorbis in Ogg, and FLAC under the usual upload permissions. If the connection refuses a format, the result names the file and format. Convert it to WAV or MP3 or choose another connection. UnodeAi remembers format refusals for that connection, model, method and format until the extension host reloads. An explicit chat audio request shape refusal triggers one attempt with the other shape. Each recording can be up to **25,000,000 bytes** and **1,500 seconds (25 minutes)**. Chat audio is also split when needed to keep each request within **14,000,000 audio bytes**. If it exceeds either limit, split it in an audio editor and submit each part separately. Keep each part within both limits. The result shows the file name, size, model, receiver and reported duration. The private operation receipt keeps metadata and usage. A recording longer than four minutes is sent in parts of at most four minutes, so a long transcript is complete; if a part fails, the result names the missing time range. UnodeAi saves the transcript itself, exactly as the service returned it, as `<name>.transcript.txt` next to the recording, or in `transcripts/` for an attachment, under the usual write approval. A default name never overwrites an existing file. If the file cannot be written, the full text still comes back, marked not saved. An agent may still write a copy of its own; that copy is the agent's.

**Dictation.** The microphone icon in the Sidebar and Workbench composer opens Settings > Providers > Defaults > Voice input on first use. Choose Unode realtime on a supported local Windows x64 or macOS computer. Previous testing covered macOS 26 only. macOS asks for permission the first time your editor requests access to the microphone, before connecting to Unode. The composer shows the price estimate or “Price estimate unavailable” before Start. Audio streams to Unode as you speak. The words appear in grey at the cursor inside the message box and enter the draft only when final text replaces them. Use Stop to finish, or let dictation finish at 60 seconds. Use Cancel or press Escape to discard it. Only Send submits the draft. OS dictation shows the Win+H shortcut on a local Windows desktop. Choose Off to leave dictation off.

**Gateway content filter.** When UnodeAi recognizes a gateway content-filter refusal, it explains the refusal in chat and includes the gateway’s request ID when available. The refusal ends the request without an automatic retry.

**Downloading a file and uploading it to a provider are two different acts, and UnodeAi asks separately.**

- **PDFs are read locally, by page.** A PDF may be fetched with approval or attached from your machine. Either way,
  it is checked by its signature and held in a temporary asset store under an opaque id. It is read through
  page-scoped tools, which always state the range they covered out of the document's total page count. Its filename, bytes,
  source URL and temporary path never reach the model, the chat history, or exported evidence.
- **Sending a stored image to a model is a separate upload decision.** An image that an agent downloaded is not
  uploaded anywhere by default. UnodeAi tries eligible images even if the model list lacks a vision mark. If the
  route explicitly refuses them, UnodeAi remembers the refusal for the session and names the images left out. The vision model you
  set up counts as your consent, with one notice naming the provider and host; after you revoked or declined it,
  UnodeAi asks first. Your earlier download approval does not cover it, and neither does ordinary model-egress
  approval. The grant is per host *and* per purpose. Allowing vision never allows transcription.
- **An approved image is used for the next request and its retries.** A later turn needs to request it again.
- **A public recording can be transcribed by reference.** If the local reader can prepare the audio, a bounded
  `fetch_url` result gives the agent a temporary reference to use with `transcribe_audio`. From a video, only
  the audio track is sent. To share a video frame, attach a still image.

## Known issues recorded in 0.9.82

Each one fails safe. Nothing runs, is sent, or is written unless you approved it.

- **Chat stays at Sending… after you choose Don't Trust while Chat is open.** Revoking Workspace Trust restarts only the extension host. The open chat keeps a stale connection. Your draft is kept and nothing runs. Run **Developer: Reload Window**.
- **After a reload, recent delegation cards appear together at one point in the chat, with raw agent ids.** Their display order and names are not restored across a reload. No transcript content is removed. This is cosmetic, and no action is needed.
- **An agent cannot wait on a long background command.** Repeated `check_command` polls of the same background job are blocked as repeated identical calls. The agent may therefore stop early. Ask the agent to run the command in the foreground.
- **A run whose interrupted task was replaced from a later message stays open.** The replacement belongs to a new run, so the original run never gets its own closing summary. The evidence pack says the run is open and must not be read as complete. This is for information only. Both task attempts are recorded as terminal.

## Files

- `index.html` - self-contained HTML page with embedded CSS and JavaScript.

## Website Integration

The page is intentionally static. It can be:

- linked directly from `www.weroam.xyz` or `www.unodetech.xyz`;
- copied into an existing site route such as `/unodeai/wiki`;
- embedded in an iframe;
- converted into a CMS page by copying the `<main>` content and the CSS variables.

Recommended route:

```text
/unodeai/wiki
```

The page links to:

- `https://www.weroam.xyz`
- `https://www.unodetech.xyz`
- `https://www.unodetech.xyz/pricing?lang=en`

No build step is required.
