# Manual verification

The Checklist: what only a real Thunderbird can prove, as numbered steps with an empty results template per check (MV-1 to MV-6 of
the epic's acceptance criteria). A person runs it and fills in the results. Coding agents never write results here, never mark a step
passed and never copy results from elsewhere (spec Decision 21); an agent may only change the steps. The one automated exception, the
in-VM smoke, is recorded as "automated smoke" in [compatibility.md](compatibility.md), not here.

## Before you start

1. Build the release: `npm ci`, `npm run build`, `npm run package`. Record the SHA-256 of `dist/<name>-<version>.xpi`
   (`sha256sum`, or `Get-FileHash` on Windows); every results template asks for it, so a result is tied to the exact file tested.
2. Start Thunderbird with a disposable profile (`thunderbird -P` and create a new one, or `-profile <empty directory>`); never use a
   profile that holds real mail.
3. Add a throwaway account: a local IMAP server you control (any test server with a mailbox you may wipe) or, where a check allows
   it, Local Folders only. Record which one in the results.
4. Copy the synthetic messages of `fixtures/mail/` into the account (see `fixtures/README.md`) and create one extra folder,
   `Projects`, next to the Inbox. Put `fixtures/mail/attention-contract.eml` in it as well.
5. For the new-mail checks, Thunderbird must check all folders for new messages: in the `Projects` folder's Properties tick "When
   getting new messages for this account, always check this folder" (the Inbox is always checked). A message copied or moved in
   Thunderbird itself is not new mail and fires no new-mail event, so those checks deliver it as new mail instead: from another IMAP
   client logged in to the same account (an unread `APPEND` of a fixture message into the folder), or by a server-side rule of the
   test server that files an incoming message into `Projects`. Then click "Get Messages" in Thunderbird, or wait for its next check.
6. For the model checks, have a local Ollama running and, if available, an OpenAI or Anthropic API key for a throwaway project.
7. Copy the results template of each check below into your notes or a pull request, fill it in there, and add a one-line summary per
   Thunderbird version and OS to "Manual checklist results" in [compatibility.md](compatibility.md).

## MV-1 Install from file

The release XPI installs from file, not only as a temporary add-on, on the target ESR and on the current Release, and starts
without any companion program.

1. In Thunderbird open Add-ons and Themes, choose the gear menu, "Install Add-on From File", and select the release XPI.
2. Confirm the install prompt. Note whether Thunderbird asks about a signature or refuses the unsigned file.
3. Check that the extension is listed as enabled and that its toolbar button and Space appear.
4. Check that the onboarding tab opened once, on the first install only.
5. Restart Thunderbird and check that the extension is still enabled and its event page starts (no error in the Browser Console,
   Tools > Developer Tools > Error Console).
6. Repeat steps 1 to 5 on the other channel (ESR and Release).

Results template:

| Field | Value |
|---|---|
| Thunderbird version | |
| OS | |
| Backend type (local IMAP / Local Folders) | |
| XPI SHA-256 | |
| Tester and date | |

| Step | Pass/fail | Notes |
|---|---|---|
| 1 | | |
| 2 | | |
| 3 | | |
| 4 | | |
| 5 | | |
| 6 | | |

## MV-2 Mail semantics in the host

With a disposable profile and the throwaway local IMAP account: the filter projection, the classifier, a semantic result after a move
and a restart, and the briefing, against the real `messages`, `folders`, `mailTabs` and new-mail events.

1. Put an unrelated tag (for example "Later") on one message the filter will match.
2. Open the Space, run the prompt filter over the Inbox with an instruction that matches the invoice and the contract, and apply the
   tags. Check that the native tag folder opens and shows exactly the matching messages, and that "Later" is still on its message.
3. Click "Remove result tags" in the filter view. Check that the extension's tag is gone from every message and "Later" is kept.
4. Run the projection again and, while it is tagging, quit Thunderbird. Start Thunderbird again, open the filter view and click
   "Remove result tags" (or run the filter again): check that every tag of the interrupted run is removed, none stays behind on a
   message, and "Later" is kept.
5. In General activate the test account. In Automation enable classification for `Projects` only (a non-inbox scope). Create a rule with the tag key `attention` and instructions to match direct requests. Save it. Confirm a rescan of existing mail and verify that matching messages receive `tbas_class_attention`. Add another matching rule, verify both tags, then disable and re-enable the account to check preservation. Deliver a
   message that requires attention into `Projects` as new mail (from another IMAP client or by a server-side rule, see "Before you
   start") and check that it is tagged. Then deliver one that requires attention into the Inbox the same way: check that Thunderbird
   shows it as new (unread, with its new-mail notification), so the event did fire, and that it is not tagged. Finally deliver one
   more into `Projects` and check that it is tagged, so the classifier was still running when the Inbox message arrived.
6. Event-page wake after the new-mail listener was re-registered: with the classifier scope including `Projects` at start-up (the
   listener is registered for all folders), change the scope to the Inbox only (narrowed), then back to include `Projects` (widened;
   the shared listener is registered again with `monitorAllFolders` through `update()`). Leave Thunderbird idle for at least 60 s so
   the event page is suspended (about:debugging shows it as stopped, or the Browser Console logs its unload). Deliver a message that
   requires attention into `Projects` as new mail (from another IMAP client or by a server-side rule): check that the suspended event
   page wakes and the message is classified and tagged once.
7. Index the account, search semantically for "unpaid invoices", then move the invoice to another folder and restart Thunderbird.
   Open the search result again: check that it opens the moved invoice, not another message.
8. Note which messages are unread, run an inbox briefing over unread mail, and check that every message's read state is unchanged.

Results template:

| Field | Value |
|---|---|
| Thunderbird version | |
| OS | |
| Backend type (local IMAP / Local Folders) | |
| XPI SHA-256 | |
| Tester and date | |

| Step | Pass/fail | Notes |
|---|---|---|
| 1 | | |
| 2 | | |
| 3 | | |
| 4 | | |
| 5 | | |
| 6 | | |
| 7 | | |
| 8 | | |

## MV-3 Placement, keyboard and themes

The Space, the message toolbar action, the context menu, the inline panel, settings and onboarding appear where
[ui-catalog.md](ui-catalog.md) says, work by keyboard, and fit light and dark themes.

1. Check that the Space button is in the Spaces toolbar and opens the extension's Space with its module views.
2. Display a message and check the message toolbar action opens its popup (classification and briefing insights).
3. Select messages in the message list, open the context menu and check the extension's entry opens the filter with them.
4. Display a message and check the inline panel appears in the message pane as described.
5. Open the settings (Add-ons and Themes, the extension's options) and the onboarding page; check that each opens in a tab.
6. Operate each surface by keyboard only (Tab, Shift+Tab, Enter, Space, Escape). Check visible focus. Switch between views with a draft and use Back and Forward. Verify that cancelling a switch during a run keeps the current task. Follow a missing-model link and return to the original draft. Test at increased text size and with a narrow window.
7. Switch between the light and the dark theme and check every surface stays readable.
8. Take screenshots of each surface for `docs/ui-catalog.md` and note the file names.

Results template:

| Field | Value |
|---|---|
| Thunderbird version | |
| OS | |
| Backend type (local IMAP / Local Folders) | |
| XPI SHA-256 | |
| Tester and date | |

| Step | Pass/fail | Notes |
|---|---|---|
| 1 | | |
| 2 | | |
| 3 | | |
| 4 | | |
| 5 | | |
| 6 | | |
| 7 | | |
| 8 | | |

## MV-4 Models, indexing across suspension, briefing quality

Inside the real extension: chat with real providers, indexing across the event-page idle timeout, and a briefing over real recent mail.

1. Configure the local Ollama as the generative model in the settings (allow its origin when asked). In the chat send a question and
   check that the reply streams in.
2. Ask the chat to find and read a message ("What does the overdue invoice say?") and check it runs the mail tool and answers from it.
3. If you have an OpenAI or Anthropic key, configure that provider and repeat steps 1 and 2. Note per provider whether it worked.
4. Configure a separate embedding endpoint (for example Ollama with an embedding model). Start indexing of an account with enough
   mail that the job runs for more than 60 s, leave Thunderbird idle so the event page is suspended during the job, and check that the
   job continues after the suspension (the alarm wakes it) and ends complete, with the indexed count equal to the number of messages.
5. Run an inbox briefing over recent real mail of the throwaway account and judge whether it synthesizes (developments drawn across
   messages, with sources) rather than listing the messages one by one.

Results template:

| Field | Value |
|---|---|
| Thunderbird version | |
| OS | |
| Backend type (local IMAP / Local Folders) | |
| XPI SHA-256 | |
| Tester and date | |

| Step | Pass/fail | Notes |
|---|---|---|
| 1 | | |
| 2 | | |
| 3 | | |
| 4 | | |
| 5 | | |

## MV-5 A real MCP server and OAuth

Inside real Thunderbird: one real Streamable HTTP MCP server, its tools, chat and the direct workflow, and the OAuth sign-in.

1. Add a real Streamable HTTP MCP server in the settings and discover its tools.
2. Enable (select) one discovered tool; check that only the enabled tool is offered.
3. In the chat select that tool, ask for something that needs it, confirm the call, and check the result is used in the reply.
4. Invoke the same tool from the direct workflow path (a module or workflow that calls it) and check it runs under its grant.
5. For a server with OAuth, start the sign-in from the settings page, spend more than 60 s on the provider's consent screen, then
   complete it. Check that the background stayed alive and the sign-in completed.
6. Record the server name and the observed result or error in "Verified servers" of `docs/provider-and-mcp-auth.md`.

Results template:

| Field | Value |
|---|---|
| Thunderbird version | |
| OS | |
| Backend type (local IMAP / Local Folders) | |
| XPI SHA-256 | |
| Tester and date | |

| Step | Pass/fail | Notes |
|---|---|---|
| 1 | | |
| 2 | | |
| 3 | | |
| 4 | | |
| 5 | | |
| 6 | | |

## MV-6 An external coding agent derives an extension

An external coding agent, given only this repository and a plain-language request, interviews the user, changes or removes a
reference module and delivers an installable derived XPI with its own identity.

1. Give a coding agent a fresh clone and a request such as "tag newsletters I never open, and remove the briefing".
2. Check that it runs the requirements interview of `skills/requirements-interview/SKILL.md` before changing code.
3. Check that it modifies or removes a reference module as documented, and that `npm run check:removal`, the checks of `AGENTS.md`
   and `npm run package` pass on its result.
4. Check that the derived XPI has a distinct `gecko.id` and name, and install it from file next to this extension.
5. Review the content quality of the docs and skills the agent relied on, and note what it misread or missed.

Results template:

| Field | Value |
|---|---|
| Thunderbird version | |
| OS | |
| Backend type (local IMAP / Local Folders) | |
| XPI SHA-256 | |
| Tester and date | |

| Step | Pass/fail | Notes |
|---|---|---|
| 1 | | |
| 2 | | |
| 3 | | |
| 4 | | |
| 5 | | |
