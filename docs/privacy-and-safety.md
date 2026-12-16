# Privacy and safety

What this extension keeps, what it sends and where, and how to remove it. Everything stays on this computer except what you
configure it to send.

## What leaves this computer

- **Model requests** go to the generative endpoint you configure, and **embedding requests** to the embedding endpoint you
  configure (a different one, or the same). Prompts, and for indexing the subject and text of the messages you chose, are in those
  requests. The onboarding review step says, before anything starts, whether the embedding host is on this computer (localhost,
  127.0.0.1, ::1) or not.
- **MCP tool calls** go to the server addresses you add, only after you approve each call; the approval shows the address.
- Nothing else is sent: no telemetry, no update check, no request to any address you did not configure. Each endpoint needs the
  browser's host permission for its origin (`scheme://host/*`, any port), which the extension asks for when you save or test it
  and gives up when you remove the endpoint.

## What is stored locally

- `storage.local`: the endpoint settings with their **API keys**, MCP server settings and **credentials**, the onboarding flag
  and the future-indexing choice. This is not an operating-system vault: anyone who can read your Thunderbird profile can read
  these. Use keys with the least access that works.
- IndexedDB: index vectors and the text hashes they came from, jobs, the execution log, and the projection ledger. Message text
  is not stored; vectors, hashes and message references (account, folder, message id) are, and the briefing's short model-written
  summaries (see "Inbox briefing").
- Mail is read only for the folders you choose for indexing and classification, and for your inboxes when you generate a briefing, and only after you grant the read permissions.

## Result tags on messages

Prompt results can be written as a tag (`tbas_result` by default) on messages. The tag is stored by your mail server when your
account syncs tags (IMAP keywords) and is visible to other mail clients.

**Uninstalling the extension without clearing its data can leave result tags on messages**: the extension cannot run after it is
removed, so nothing removes the tags. Use "Clear all local data" in the settings first. It removes the tags from exactly the
messages the ledger lists, then deletes the ledger.

The automatic classifier (off by default) adds the tag `tbas_attention` to new messages it judges to require your attention. It
keeps its own ledger of the messages it tagged (message references only), written before each tag. "Clear all local data" removes
`tbas_attention` from exactly those messages as well; turning the classifier off leaves the tags it already applied in place. A tag
write that is still on its way when the clear runs is waited for (a few seconds); one that has still not finished stops the clear before
anything is removed or deleted, unless you clear anyway, and then counts as a tag that may be left. The classifier remembers its
verdicts (never mail text) for 30 days, so the same message is not sent twice; older ones are dropped when the extension starts (at most once a day).
Removing the tag permissions or the permission for the generative model's endpoint switches the classifier off; granting it again
does not switch it back on, you enable it again.

## Inbox briefing

The briefing runs only when you click Generate. It reads the newest messages of your inboxes in the scope you chose (unread, or recent)
and sends them to the generative model you configured, which the view names before you click. It never changes a message: nothing is
marked read, tagged or moved. To avoid sending the same message twice it keeps the model's short summary of each message (model-written
text about the message, not the message itself) for 30 days, the time of your last "since last briefing" (moved on only for a briefing the
view showed you, not for one you cancelled), and a random id its pending briefings are bound to. "Clear all local data" deletes all three,
and a briefing planned before the clear cannot be finished after it.

## Clear all local data

The settings page offers it (tick the confirmation box first). It runs, in this order:

From the first moment to the last, nothing new is started: new mail is not indexed, indexing cannot be started or resumed, and MCP
tools are not restored. Then it:

1. cancels every job and waits for running work to stop, and for tag writes already on their way (nothing is deleted yet);
2. removes the result tag from the messages in the ledger, and the classifier's tag from the messages in its ledger (if some cannot be reached, for example because the permissions are
   not granted, it stops with your data still in place, and says so; you can allow the permissions and retry, or clear anyway and
   leave those tags);
3. deletes the ledger;
4. deletes every IndexedDB store (the index's jobs and vectors included), every cache, watermark, the onboarding flag, every
   setting and every stored credential (the whole `tbas.` namespace of `storage.local`, MCP credentials included);
5. gives up the host permissions of the endpoints that were configured.

Afterwards nothing runs, nothing is sent, and no job comes back; the extension behaves as if just installed (without opening
the onboarding tab again until you run the setup).

## Permissions

- Required: `alarms` (wake a paused index job), `identity` (sign in to an MCP server with OAuth), `storage`.
- Optional, asked from a click: mail read (`accountsRead`, `messagesRead`), tag writing (`messagesUpdate`, `messagesTags`,
  `messagesTagsList`), moving mail (`messagesMove`, `accountsFolders`), and host access to the endpoints you configure. Removing a
  permission in the Thunderbird add-on manager stops what depends on it and the settings page says what was switched off.
- Never requested: deleting, sending or forwarding mail.
