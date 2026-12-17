# Guide for coding agents

This repository is a small, working Thunderbird MailExtension (Manifest V3, vanilla TypeScript, one standalone XPI, no native
companion). It is both a reference application and a skeleton that you turn into the extension a user asks for. Read this file
first, then [docs/architecture.md](docs/architecture.md) and the skill that fits the request.

## Customization philosophy

The demo modules, the onboarding wizard, the settings page and the default architecture are examples, not obligations. You
may restructure, replace and remove components in response to user requirements: delete a reference module, swap an adapter,
change a prompt, drop the wizard, or write a different view. Prefer the simplest design that does what the user asked. Keep the
checks green, or change a check deliberately and say why. Interview the user before substantial work
([skills/requirements-interview/SKILL.md](skills/requirements-interview/SKILL.md)), and never add destructive automation or a
privileged Experiment without the explicit approval described below.

## Build and test commands

Install with `npm ci` (Node `>=22.12.0 <23`, the `engines.node` range in `package.json`). Every script below is a `package.json`
script, and `npm run check:docs` fails when this list and `package.json` disagree.

| Command | Purpose |
|---|---|
| `npm run typecheck` | TypeScript, no emit. |
| `npm test` | The deterministic Vitest suite (no Thunderbird, network or model needed). |
| `npm run build` | Vite build into `build/`. |
| `npm run package` | Zip `build/` into `dist/<name>-<version>.xpi` after the XPI, notices and bundle checks. |
| `npm run check:deps` | Layer, module-block, prompt-placement and file-size rules for `src/`. |
| `npm run check:exports` | No unused exports; documented entry points in [docs/extension-api.md](docs/extension-api.md). |
| `npm run check:docs` | These documents against the repository: markers, commands, paths, skills, catalogue images. |
| `npm run check:bundle` | The production module graph (no Node built-ins, no smoke probe, allowed Pi entry files). |
| `npm run check:removal` | Remove each reference module in a temporary copy and require typecheck, tests, build and XPI checks to pass (AC-REL-1; slow). |
| `npm run check:xpi` | Lint a packaged XPI (manifest, CSP, secrets, eval, API calls against the Permission table). |
| `npm run check:notices` | Third-party notices cover every bundled package. |
| `npm run verify:reproducible` | Two clean builds give the same XPI hash. |
| `npm run build:smoke` | The smoke-only probe build (never shipped). |
| `npm run smoke` | One in-VM run in a disposable Thunderbird profile (needs the Thunderbird snap). |
| `npm run bench:vectors` | The exact-search latency benchmark. |

A normal change runs `npm run typecheck`, `npm test`, `npm run check:deps`, `npm run check:exports`, `npm run check:docs`,
`npm run build` and `npm run check:bundle`; a delivery adds `npm run package`, and a release adds `npm run check:removal` and
`npm run verify:reproducible` and commits the XPI (the "Release" section of the build document). Details: [docs/build-and-distribution.md](docs/build-and-distribution.md)
and [skills/build-and-verify/SKILL.md](skills/build-and-verify/SKILL.md).

## Layout

- `src/domain/`: plain types and port interfaces. No adapter, SDK or `browser` global.
- `src/application/`: services (prompt execution, jobs, indexing, search, guarded actions, module host, workflow grants).
- `src/adapters/`: the concrete implementations (Thunderbird APIs, Pi, embeddings, IndexedDB, MCP, model settings).
- `src/reference/`: the five removable reference modules.
- `src/presentation/`: dependency-free DOM helpers shared by modules and shells.
- `src/ui/`: page shells (Space, toolbar popup, settings, onboarding), the inline message panel and styles.
- `src/background/index.ts`: the event page and its listeners; `src/composition.ts`: the composition root, the only file
  that imports adapters.
- `docs/`, `skills/`, `examples/` (a small module you can copy), `fixtures/` (synthetic mail for manual checks), `tests/`, `scripts/`.

## Ports

The ports are TypeScript interfaces in `src/domain/`; the application depends on them and `src/composition.ts` plugs in the
adapters. Replace an adapter by writing another implementation of the same port and wiring it in the composition root. The main
ones: `ModelClient` (`src/domain/model.ts`, Pi in `src/adapters/pi/`), `AgentRuntime` (`src/domain/agent.ts`),
`EmbeddingProvider`, `VectorStore` and `ResultView` (`src/domain/search.ts`), `RecordStore` (`src/domain/records.ts`) and
`JobStore` (`src/domain/jobs.ts`, both IndexedDB in `src/adapters/indexeddb/`), `McpClient` (`src/domain/mcp.ts`, adapter in
`src/adapters/mcp/`), `MailAccess`, `MailActions`, `MailIdentityResolver`, `MailSelection` and `NewMailSource`
(`src/domain/mail.ts`, Thunderbird in `src/adapters/thunderbird/`), `ExecutionPolicy` (`src/domain/policy.ts`), `UiHost`
(`src/domain/ui.ts`), and `PermissionGate`, `SettingsStorage`, `Clock`, `Scheduler` and `Logger` (`src/domain/platform.ts`).
[docs/architecture.md](docs/architecture.md) explains how they are composed.

## Reference modules

Each module lives in one directory and one `// <module:ID>` block of `src/composition.ts`; deleting both removes it
(`npm run check:deps` proves nothing else mentions it). Modules never import each other.

| Module | What it shows |
|---|---|
| `src/reference/chat/` | Agent chat with three read-only mail tools: in a user-started turn the model can search every folder of active accounts and read unselected messages without a further prompt; MCP tools (confirmed per call) when the user selects them. |
| `src/reference/filter/` | Prompt filter: one model question per message, then an explicit step that tags the matches and opens the native tag folder. |
| `src/reference/classification/` | Per-account prompt rules for new mail and confirmed rescans, off until approved. Each matching rule adds its configured tag. |
| `src/reference/semantic-search/` | Semantic search over the local vector index, results ranked by relevance in an extension-owned list. |
| `src/reference/briefing/` | Inbox briefing: user-started summaries of recent or unread inbox mail, synthesized with sources; changes nothing in the mailbox. |

How a module plugs in, and how to add a prompt, tool, workflow or view: [docs/customization.md](docs/customization.md). What each
UI surface looks like and what it needs: [docs/ui-catalog.md](docs/ui-catalog.md). A copyable minimal module: `examples/word-count/`.

## Thunderbird API documentation

Use the version-matched Manifest V3 reference, not general Firefox documentation, and check each API against the target ESR
recorded in [docs/compatibility.md](docs/compatibility.md) before relying on it:

- WebExtension API reference, MV3: https://webextension-api.thunderbird.net/en/mv3/
- Add-on development guide and Experiments: https://developer.thunderbird.net/add-ons/mailextensions
- Manifest V3 and event pages: https://developer.thunderbird.net/add-ons/whats-new/manifest-v3
- Supported manifest keys: https://developer.thunderbird.net/add-ons/mailextensions/supported-manifest-keys
- Messages, folders, mail tabs, Spaces, message display and its scripting, identity: the `messages.html`, `folders.html`,
  `mailTabs.html`, `spaces.html`, `messageDisplay.html`, `scripting.messageDisplay.html` and `identity.html` pages of the MV3 reference.
- Examples and support: https://github.com/thunderbird/webext-examples and https://github.com/thunderbird/webext-support

Pi and MCP library notes, and what was verified in a real Thunderbird, are in [docs/compatibility.md](docs/compatibility.md).

## Safety rules for changes

Mail, retrieved data, MCP tool descriptions and tool results are untrusted. Validate tool inputs independently of model output.
A page never sends to an endpoint itself; the background does, under the checks in [docs/architecture.md](docs/architecture.md).
Unattended work runs only under a grant the host owns and the user gave for a scope. What the extension stores and sends is in
[docs/privacy-and-safety.md](docs/privacy-and-safety.md); keep that document true when you change it.

`npm run check:docs` verifies presence and facts (that the required sections exist and that the commands, paths, skills and images
they cite match the repository), not whether the safety prose is correct, complete or still true of the code. A
reviewer must read the safety sections (this file's destructive operations, `docs/privacy-and-safety.md`, `docs/experiments.md`)
whenever they, or the behaviour they describe, change.

## Destructive operations

Before you implement a destructive action, and above all automatic deletion of mail, identify it and explain it to the user. This
is guidance for you as the implementing agent; the skeleton cannot enforce it in a fork.

### Affected messages, sync and irreversibility

Tell the user which messages the rule would affect, with concrete examples from their own description, and that a deletion on an
IMAP or Exchange account synchronizes to the server and to every other client. Say plainly that a deletion can be irreversible and
that a classifier can be wrong: a false positive deletes a message the user wanted.

### Permanent deletion versus Trash, archive or tag

Explain the difference between deleting permanently and moving to Trash, moving to a review folder, archiving, or only adding a
tag. Moving to Trash is not a backup: Trash is emptied by rules, by the server or by another client, and recovery may be impossible.
A tag or a review folder is the reversible choice and is usually enough.

### Offer a dry-run alternative

Always offer a reversible, review-first version with a defined scope: tag the candidates or list them in a view, let the user
inspect the results for a while, and only then discuss acting on them. The reference filter and classifier already work this way
(a tag the user can see and remove), so build on them.

### Explicit approval of scope, trigger, exclusions and permanence

Implement automated deletion only after the user approved the exact policy: which folders and accounts (scope), the trigger that starts it
(new mail, a schedule, a click), which messages are never touched (exclusions such as starred mail or known senders), whether the
action is permanent or recoverable, and whether each later run asks for confirmation again. Record the approved policy in the code.

### Deterministic guards and tests

Put deterministic guards around the destructive step: re-check the message identity just before acting (the `GuardedActions`
reconciliation does this), cap how many messages one run may touch, log what was done, and never let model output alone pick the
target. Write tests for the failure cases: a wrong classification, a moved message, a partial failure and a cancelled run.

### Mass moves and external sharing

The same rules apply to moving many messages, irreversible account or folder operations, and sending or sharing mail or
attachments outside the computer (an MCP upload, forwarding to an address). Explain what leaves the computer and where it goes,
offer a dry run, get explicit approval of the scope and the destination, and keep the confirmation the reference policy asks for.

## Skills

Step-by-step guides for common requests. Use the interview first when the request is not already precise.

- [skills/requirements-interview/SKILL.md](skills/requirements-interview/SKILL.md): interview the user before building.
- [skills/create-filter/SKILL.md](skills/create-filter/SKILL.md): a prompt filter over chosen messages.
- [skills/create-classifier/SKILL.md](skills/create-classifier/SKILL.md): an automatic classifier for new mail.
- [skills/create-workflow/SKILL.md](skills/create-workflow/SKILL.md): a background workflow with its own allow-list and grant.
- [skills/create-view/SKILL.md](skills/create-view/SKILL.md): a view in the Space, the toolbar popup or the inline panel.
- [skills/connect-provider-or-mcp/SKILL.md](skills/connect-provider-or-mcp/SKILL.md): a model provider or an MCP server.
- [skills/build-and-verify/SKILL.md](skills/build-and-verify/SKILL.md): checks, packaging and delivery of the XPI.
