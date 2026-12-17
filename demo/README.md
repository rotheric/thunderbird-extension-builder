# Five-minute demo

These files are for a short presentation to a non-technical audience. They contain a few slides, then a live demo of the real
extension code in a browser tab. The mailbox is invented sample mail kept in memory (`demo/mail.ts`). The models are real and
local: Ollama with `qwen3:4b-instruct-2507-q4_K_M` (answers) and `nomic-embed-text` (search). Nothing here is part of the build
or the XPI.

## Start (in the VM)

```sh
OLLAMA_URL=http://host.lima.internal:11434 make demo      # dev server on http://127.0.0.1:5180 (leave running)
```

Start the presenter with the `present-local-app` skill (headless Chromium on `http://127.0.0.1:5180/`). Write the control socket
path it prints into `.present-session.control`. Then on the Mac, from the shared checkout:

```sh
make present
```

This opens the viewer. Make it full screen.

## Run sheet

Each step is `make demo-step STEP=<name>`. In Claude Code you can type `! make demo-step STEP=next`, or ask Claude to run the
next step. The waits are what a rehearsal measured with qwen3 4B.

| Time | Step | Screen | What to say |
|---|---|---|---|
| 0:00 | `00` | Slide 1 | "This is a mail assistant that lives inside Thunderbird. It reads only what you allow, explains what it found, and changes nothing without asking." |
| 0:20 | `next` | Slide 2 | The problem: too much mail, and the important messages look like the rest. Search needs exact words. Most AI tools send everything to the cloud. |
| 0:50 | `next` | Slide 3 | The four things it does. Keep it to one sentence each. |
| 1:20 | `next` | Slide 4 | Control: it runs locally, you choose the folders, it asks before acting, it never deletes, and one button clears everything. |
| 1:50 | `next` | Slide 5 | "Let's try it. The mail is invented, the model is real and runs on this laptop." |
| 2:00 | `01` | Inbox | Ten messages: a bill, a lease to sign, an invitation, newsletters. Unread ones are bold. |
| 2:15 | `02` (about 25 s) | Setup | While it types, say: "First run: choose answers and search, then pick a model. Here it's a local one. Test it, choose the folder, decide what gets indexed." It stops on the review page. |
| 2:40 | (pause) | Review | Point at "Where email content goes": it names the endpoint and says it is on this computer. The models are saved. Indexing waits for confirmation. |
| 2:50 | `03` | Review | Confirm. Indexing starts. |
| 3:00 | `04` (about 10 s) | Briefing | "What happened in my inbox?" It groups the unread mail into topics, and every point links to its message. |
| 3:30 | `05` (about 4 s) | Search | "bills I still have to pay": the electricity bill and the overdue invoice come first, and neither mentions those words. |
| 3:50 | `06` (about 8 s) | Filter | A plain-language question: "asks me to pay, sign or reply by a deadline". A dry run: each match comes with a reason, and nothing was changed. |
| 4:15 | `07` | Filter | Tag the matches. First a notice says that tags sync to the mail server. Then it asks for confirmation and names the tag and the number of messages. Stop and point at it. |
| 4:30 | `08` | Inbox | Approve. The two messages carry the tag in the inbox, and it is easy to remove again. |
| 4:45 | `09` | Summary | Close with the summary slide and take questions. |

`prev` and `next` move between slides from any screen. Run `00` before a new run: it reloads the page, which empties the settings
and the index.

## Notes

The presenter uses the guided setup path for answers and search. Settings shortcuts reopen setup in the same tab, preserving the synthetic mailbox. Automation approval and the complete preferences page are available in the extension. The [browser checks](../scripts/ui-preview/README.md) cover the extension pages independently of this presentation.

- The model can word a briefing or a filter reason differently on each run. Rehearsals matched the same two messages each time
  (the lease and the overdue invoice).
- This tab runs the real compositions (background and page). Only the mailbox, the permission prompts and the browser's tab and
  alarm APIs are stand-ins (`demo/main.ts`). Opening a message or a tag folder therefore shows nothing; the Inbox screen shows the
  tags instead.
- If the first briefing seems slow, Ollama is loading the model. Running `02` already loads it.
