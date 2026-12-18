# Privacy and safety

What this extension keeps, what it sends and where, and how to remove it. Everything stays on this computer except what you
configure it to send.

## Account activation

Each account starts inactive. The extension limits mail reads and semantic results to activated accounts. Turning an account off stops new work and can interrupt an interactive request covering several accounts. Background indexing of other accounts continues; an indexing job the switch stopped resumes from where it was when the account is turned on again. It cannot recall requests already sent or undo tag writes already handed to Thunderbird. Previously stored indexes, approvals, rule text, tags and job records remain subject to normal retention. Reactivation restores access and any still-valid approvals. Thunderbird itself can still display tags, including in its native tag folders. Explicit **Clear all local data** also attempts to remove ledger tags from disabled accounts.

## What leaves this computer

- **Model requests** go to the generative endpoint you configure, and **embedding requests** to the embedding endpoint you
  configure (a different one, or the same). Prompts, the mail the features below read, for indexing the subject and text of the
  messages you chose, and your semantic-search queries (the query text only) are in those requests. The onboarding review step says, before the wizard's indexing starts, whether the embedding host is on this computer (localhost,
  127.0.0.1, ::1) or not.
- **MCP tool calls** go to the server addresses you add. A call from a page (the chat, say) asks for your approval each time, and
  the approval shows the address; a module's workflow can call an MCP tool without asking only if its allow-list names it and
  you granted that workflow the server, and a server edited, removed and added again, signed in to again or given other credentials since then is not covered (the grant is switched off) (no reference module's workflow names one).
- Nothing else is sent: no telemetry, no update check, no request to any address you did not configure or allow. An MCP server
  that uses OAuth names its authorization server; the sign-in, registration and token requests go there only after you allow
  that origin as well (the settings page names it and asks), see [provider-and-mcp-auth.md](provider-and-mcp-auth.md). Each
  endpoint you configure needs the browser's host permission for its origin (`scheme://host/*`, any port), which the extension
  asks for when you save or test it and gives up when you remove the endpoint (an MCP authorization server's origin: when you
  disconnect or remove the server).

## What is stored locally

- `storage.local`: the endpoint settings with their **API keys**, MCP server settings and **credentials**, the onboarding flag
  the active account IDs and the future-indexing choice. This is not an operating-system vault: anyone who can read your Thunderbird profile can read
  these. Use keys with the least access that works.
- IndexedDB: index vectors and the text hashes they came from, classifier settings including your prompts and tag keys, jobs, the execution log, and the projection ledger. Message text
  is not stored; vectors, hashes and message references (account, folder, message id) are, and the briefing's short model-written
  summaries (see "Inbox briefing").
- Mail is read only after you grant the read permissions (`accountsRead`, `messagesRead`), and then only by something you started
  or switched on (the host limits a module's background work to the folders you granted it): indexing and classification read the folders you chose; a briefing reads your inboxes; the toolbar button reads
  the one displayed message; the inline panel identifies the displayed message to look up cached results; the prompt filter and the agent chat can reach further, as the next two sections say.

- The Space keeps unsent input in the open tab when switching views, including chat drafts, filter conditions and search queries. Closing or reloading the tab drops these drafts. Switching away ends the conversation and cancels interactive work. Returning does not resend a query. Settings and setup may retain unsaved form edits in their own tabs. Close open tabs to discard in-memory drafts when clearing stored data.
- Saving a model takes effect immediately, even during setup. Skipping search setup leaves indexing choices alone. A change to a saved destination can still invalidate consent. The review describes the effects of confirming explicit indexing choices. Classification requires separate approval under Automation.

## Agent chat

Assistant replies use Markdown formatting. Raw HTML appears as text and images show only their descriptions. The chat does not load remote images. Only HTTP and HTTPS links without embedded credentials are clickable. Check the destination before following a model-generated link. Opening a link shares its URL, including any query parameters, with the destination. Your messages and tool output remain plain text.

A chat turn runs only when you send a message, but the model then decides which mail to look at. Its `mail_search` tool searches
every folder of every active account (real folders, not saved searches or tag folders), not only the selected messages, by words in the
subject or sender, optionally only unread or recent mail. Each search returns up to 10 messages (at most 25) with subject, sender,
date, tags and unread flag, and the message's reference: account id, folder path and Message-ID (folder names can be sensitive,
for example a folder named after a person or a case). Its `mail_read` tool reads any message whose reference the model has, from
a search, the selection or an earlier turn of the conversation, and sends up to 8000 characters of its text. Neither asks you again
during the turn, and there is no limit on how many searches and reads one turn makes, so a turn can send unselected mail to the
generative model you configured. `mail_selected` lists the messages selected in a mail tab (up to 25), with the same fields. An MCP tool the
chat calls is confirmed by you each time, and what the model puts in its arguments, mail text included, goes to that server.

## Prompt filter

The prompt filter sends each message in the scope you pick to the generative model, one question per message, after you click **Preview matches**. **Check selection** reads selection information locally without contacting the model. The scopes are
the selected messages, the displayed folder, the messages handed over from the context menu, or all unread messages or the last N
days, which cover all folders of all active accounts. A run takes at most 200 messages (the newest) and sends up to 8000 characters of
each message's text with its subject, sender and date; the view shows its progress, and Cancel stops it. So that Tag matches still works
after Thunderbird pauses the extension's background, the filter keeps in IndexedDB the message references (account, folder, message id,
never text) of the matches of its newest 4 results and of the selection last handed over from the context menu. A handed-over selection
can be run for 10 minutes, but its references, like those of the results, can stay stored until newer ones replace them (at most one
selection and 4 results) or "Clear all local data" deletes them.

## The message toolbar button and the inline panel

The "Analyze this message" button opens a small window for the message shown. It shows the classifier's verdict and the
briefing's summary for that message when they are already cached, and otherwise offers a button that sends that one message to
the generative model; it never tags or changes the message. The inline panel inside the message view (after you allow
`scripting` and mail reading) shows only results that are already cached, marked as generated text and not part of the message;
it never sends anything.

## Result tags on messages

Prompt results can be written as a tag (`tbas_result` by default) on messages. The tag is stored by your mail server when your
account syncs tags (IMAP keywords) and is visible to other mail clients.

**Uninstalling the extension without clearing its data can leave result tags on messages**: the extension cannot run after it is
removed, so nothing removes the tags. Use "Clear all local data" in the settings first. It removes the tags from exactly the
messages the ledger lists, then deletes the ledger.

Automatic classification starts off. Saving enabled rules approves the displayed generative destination for new deliveries in the chosen account and folder pairs. For existing mail in that account’s selected folders, **Run now** applies only the chosen rule after confirmation. **Save and run** also saves all pending classification settings for new deliveries. A confirmed account rescan applies every active rule. On a cache miss each enabled rule can send its instructions, subject, sender, date and up to 6,000 body characters to the model. The popup uses the same rules without tagging. Each match adds the rule’s extension-owned tag. The classifier
keeps its own ledger of the messages it tagged (message references only), written before each tag. An entry is dropped at the daily start-up maintenance once it is more than a day old and a fresh look at the message shows it no longer carries the tag (you removed it); otherwise it stays until Clear all. Finished classification jobs (message references only) are kept for a day, and at least the newest 25. "Clear all local data" removes
the recorded tags from those messages as well. Turning the classifier off leaves the tags it already applied in place. A tag
write that is still on its way when the clear runs is waited for (a few seconds); one that has still not finished stops the clear before
anything is removed or deleted, unless you clear anyway, and then counts as a tag that may be left. The classifier remembers its
verdicts (never mail text) for 30 days per message content, prompt and model. A changed prompt needs a new verdict. Rescans reuse current verdicts. The extension drops older ones when the extension starts (at most once a day).
Removing the tag permissions or the permission for the generative model's endpoint switches the classifier off; granting it again
does not switch it back on, you enable it again.

## Inbox briefing

The briefing runs only when you click Generate. It reads the newest messages of your inboxes in the scope you chose (unread, or recent)
and sends them to the generative model you configured, which the view names before you click. It never changes a message: nothing is
marked read, tagged or moved. To avoid sending the same message twice it keeps the model's short summary of each message (model-written
text about the message, not the message itself) for 30 days, the time of your last "since last briefing" (moved on only for a briefing the
view showed you, not for one you cancelled), a random id its pending briefings are bound to, and its pending briefings themselves (the
message references, counts and times of each, never text). A pending briefing can be finished for 15 minutes, but it can stay stored until
newer ones replace it (at most 8 are kept). "Clear all local data" deletes all of these,
and a briefing planned before the clear cannot be finished after it.

## Clear all local data

The settings page offers it (tick the confirmation box first). Every clear needs that tick, also "Try again" and "Clear anyway" after an
earlier clear, and the tick is used up by the clear it started; the background runs no clear the page does not mark as confirmed. It runs, in this order:

From the first moment to the last, nothing new is started: new mail is not indexed, indexing cannot be started or resumed, and MCP
tools are not restored. Then it:

1. cancels every job and waits for running work to stop (indexing of new mail, endpoint tests and sign-ins, the setup's completion), and for tag writes already on their way (nothing is deleted yet); all of clearing, these waits included, has one limit of 30 seconds: if some work has not stopped by then, clearing stops with your data in place and offers to try again (clearing anyway would not help: that work could still write; if it keeps stopping there, restart Thunderbird, which ends that work, and clear again); if the limit is reached while the result tags are being removed, clearing says so (the tags removed so far stay removed, nothing is deleted) and you run it again to continue where it stopped (each run keeps what it did, so very many tags are removed over several runs), or, if removing them never finishes in time, choose "Clear anyway and leave the remaining tags" (it needs a fresh tick): that clear removes no tags, still waits for running work like any other, deletes everything else and says that some result tags may stay on messages without knowing how many; if the limit is reached while the stores are being deleted, clearing says which step it stopped at and that part of it may be done; once the limit is reached clearing starts no further deletion, so nothing you save afterwards is deleted by it (a single deletion already under way then still completes, before anything you save afterwards);
2. removes the result tag from the messages in the ledger, and the classifier's tags from the messages in its ledger (if some cannot be reached, for example because the permissions are
   not granted, it stops with your data still in place, and says so; you can allow the permissions and retry, or clear anyway and
   leave those tags);
3. deletes the ledger;
4. deletes every IndexedDB store (the index's jobs and vectors included), every cache, watermark, the onboarding flag, every
   setting and every stored credential (the whole `tbas.` namespace of `storage.local`, MCP credentials included);
5. gives up the host permissions of the endpoints that were configured (any it could not give up within the limit are counted in the result; you can remove them in Thunderbird's add-on settings). If it cannot read which origins are configured or
   granted, it gives up the ones it could read and says that it could not confirm which site permissions are still granted, rather
   than reporting this step done; check them in the Add-ons Manager under the extension's permissions.

At the end it checks once more that nothing started meanwhile wrote anything. If that final check reaches the limit, everything was
deleted but some work had not stopped: clearing says so and offers to run it again.

Afterwards nothing runs, nothing is sent, and no job comes back; the extension behaves as if just installed (without opening
the onboarding tab again until you run the setup).

## Permissions

- Required: `alarms` (wake a paused index job), `identity` (sign in to an MCP server with OAuth), `menus` (the message-list
  menu entry), `storage`. None of them shows a prompt.
- Optional, asked from a click: mail read (`accountsRead`, `messagesRead`), tag writing (`messagesUpdate`, `messagesTags`,
  `messagesTagsList`), moving mail (`messagesMove`, `accountsFolders`), `scripting` (the inline panel), and host access to the
  endpoints you configure. Removing a
  permission in the Thunderbird add-on manager stops what depends on it and the settings page says what was switched off.
- Never requested: deleting, sending or forwarding mail.

## Instructions for coding agents

This section is for an agent that changes this extension for a user (see `AGENTS.md`). The reference extension never deletes,
sends or forwards mail. A fork may, so before you implement a destructive action, identify it and explain it to the user first.
This is guidance, not something the skeleton can enforce in a fork.

### Affected messages, sync and irreversibility

Name the messages the rule would affect, with examples from the user's own description and the ones it must not catch. A deletion
on a server account (IMAP, Exchange) synchronizes to the server and to every other client and device of that account. It can be
irreversible, and a model or a rule can classify wrongly, so a false positive deletes mail the user wanted to keep.

### Permanent deletion versus Trash, archive or tag

Permanent deletion removes the message. Moving to Trash, to a review folder or to an archive, or only adding a tag, keeps it, but
Trash is not a guaranteed backup: it is emptied by retention rules, by the server or by another client, and what is gone from it is
gone. A tag (what the reference classifier does) or a review folder is the reversible option and is usually enough.

### Offer a dry-run alternative

Offer a review-first version before any automatic deletion: with a defined scope, the extension only tags or lists the candidates,
the user inspects the results in Thunderbird or in a view for as long as they like, and nothing is deleted. Only after that
experience does it make sense to discuss acting on the candidates, and the dry run stays available.

### Explicit approval of scope, trigger, exclusions and permanence

Ask for explicit, informed approval of the exact policy before adding automated deletion: the scope (which accounts and folders),
the trigger (new mail, a schedule, a click), the exclusion rules (for example starred mail, known senders, recent mail), whether the
action is permanent or recoverable, and whether later runs ask again. Write the approved policy into the code and tell the user.

### Deterministic guards and tests

When model output drives a destructive step, surround it with deterministic guards: check the message identity again just before
acting, cap the number of messages per run, log what was done (without mail text), and never let the model alone choose the target.
Add tests for the failure cases: a wrong classification, a message that moved, a partial failure, a cancelled or interrupted run.

### Mass moves and external sharing

The same applies to moving many messages, irreversible account or folder operations, and sending or sharing confidential mail or
attachments outside this computer (to an MCP server, a cloud model or another address). Explain what is moved or shared and where
it goes, offer a dry run, and get explicit approval of the scope and the destination; keep the per-call confirmation of MCP tools.
