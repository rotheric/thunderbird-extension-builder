# Architecture: Thunderbird Agent Extension Skeleton

Operational architecture for all agents in this epic. It is derived from `spec.md`
(Decisions 1–21) and `exploration.json`. Where this file and the spec disagree, the
spec wins. The disagreement must be recorded in the story's `result.json`.

## Paradigm

The extension is a **modular monolith inside one standalone MV3 MailExtension**. Its
module layout is **package-by-feature** for the reference modules, and it uses
**hexagonal ports and adapters** at every external boundary:

- Thunderbird APIs
- model providers
- Pi
- MCP
- IndexedDB
- `browser.storage`
- `browser.permissions`
- `browser.alarms`

There is one obvious **composition root**, `src/composition.ts`. It uses plain
constructor injection: no DI container and no service locator.

Dependency direction:

```text
src/reference/*  ─┐
src/ui/*          ├──►  src/application/*  ──►  src/domain/*  (types + ports)
src/background/* ─┘            ▲
                               │ implements ports
src/adapters/*  ───────────────┘
src/composition.ts  — the only module that imports src/adapters/* and wires everything
```

## Module Map

| Module | Purpose | Location | Owned data |
|---|---|---|---|
| build | Vite multi-entry build, deterministic XPI packaging, check scripts | `vite.config.ts`, `scripts/`, `manifest.json` | `build/`, `dist/`, `THIRD-PARTY-NOTICES.txt` |
| domain | Plain types and port interfaces (`MailRef`, `EmbeddingSpace`, `MailScope`, `ModelClient`, `AgentRuntime`, `EmbeddingProvider`, `VectorStore`, `RecordStore`, `JobStore`, `ToolRegistry`, `McpClient`, `ExecutionPolicy`, `MailAccess`, `MailActions`, `MailIdentityResolver`, `ResultView`, `PermissionGate`, `Clock`, `Scheduler`, `Logger`) | `src/domain/` | none |
| application | Services: `PromptExecutor`, `JobRunner` and queue, `IndexingService`, `SearchService`, `GuardedActions` (policy gateway), `ToolRegistryImpl`, default `ExecutionPolicy`, `ProjectionService` (ledger and cleanup), `SummaryCache`, `CredentialStore` facade, `ModuleRegistration` types, onboarding and settings view models, `Logger` with redaction | `src/application/` | IndexedDB stores through ports: records, jobs, ledger, caches, watermark |
| adapters/thunderbird | `MailAccess`, `MailActions`, identity resolver queries, tags, tag folder, mailTabs, messageDisplay, spaces, menus, scripting, permissions, alarms, storage | `src/adapters/thunderbird/` | none (wraps `browser`/`messenger`) |
| adapters/pi | `ModelClient` (pi-ai `createModels`/`createProvider`, with injectable `fetch`) and `AgentRuntime` (pi-agent-core `Agent`); maps Pi events to domain events | `src/adapters/pi/` | none |
| adapters/models | Shared provider config and capability table; fallback `fetch` implementations if S2 rejects Pi | `src/adapters/models/` | none |
| adapters/embeddings | `EmbeddingProvider` over HTTP (Ollama `/api/embed`, OpenAI-compatible `/v1/embeddings`) | `src/adapters/embeddings/` | none |
| adapters/indexeddb | `VectorStore` (exact cosine), `RecordStore`, `JobStore` | `src/adapters/indexeddb/` | IndexedDB database `tbas` |
| adapters/mcp | `McpClient` over `@modelcontextprotocol/client` StreamableHTTP; OAuth provider bridging `identity.launchWebAuthFlow` | `src/adapters/mcp/` | MCP credentials (via `CredentialStore`) |
| background | Event page: listeners (`onInstalled`, `onNewMailReceived`, `alarms`, menus, actions, runtime messaging router), lifecycle, job resume | `src/background/` | none |
| ui | Generic page shells (space, onboarding, settings, popup), render helpers, styles (dark mode, focus) | `src/ui/` | none |
| reference/chat | Agent chat view, tools wiring, `prompts.ts` | `src/reference/chat/` | chat transcript (in memory) |
| reference/filter | Prompt filter view, batch run, projection trigger, `prompts.ts` | `src/reference/filter/` | none (projection ledger via `ProjectionService`) |
| reference/classification | Example "requires attention" classifier workflow, `prompts.ts` | `src/reference/classification/` | classification cache entries |
| reference/semantic-search | Search view, result open | `src/reference/semantic-search/` | none (vectors via `IndexingService`) |
| reference/briefing | Briefing workflow, view, `prompts.ts` | `src/reference/briefing/` | briefing watermark, summary cache entries |
| inline-panel | Message display script (IIFE build), shadow-root rendering of cached results | `src/ui/message-display/` | none |
| docs-skills | `AGENTS.md`, `docs/`, `skills/`, `examples/`, `fixtures/` | repository root | none |

## Boundary Rules

1. No direct imports across module boundaries. Cross-module access goes only through
   the declared ports in `src/domain/` and the seam contracts below.
2. `src/domain/` and `src/application/` import nothing from:
   - `src/adapters/`, `src/ui/`, `src/background/` or `src/reference/`;
   - Pi, the MCP SDK or `idb`;
   - the `browser`/`messenger` globals.

   This is enforced by `npm run check:deps` (AC-ARCH-1).
3. Only `src/composition.ts` imports concrete adapters (AC-ARCH-2). Each reference
   module has exactly one delimited block in it: `// <module:ID>` … `// </module:ID>`.
4. Reference modules never import each other. Shared needs, such as chat using semantic
   search or the inline panel reading caches, go through `src/application` services or
   through tools in the `ToolRegistry`.
5. Reference modules receive `MailAccess`, never raw `MailActions` or `McpClient`. All
   mutations and MCP calls go through `GuardedActions` (AC-POL-5).
6. Pi types, MCP SDK types and IndexedDB handles never appear in port signatures
   (spec §3.1).
7. Prompts, output schemas and default model roles live only in
   `src/reference/<id>/prompts.ts` (AC-PROMPT-5).
8. Every value crossing an external or model boundary is validated at that boundary:
   - Zod for internal and model-output types;
   - a CSP-safe JSON Schema validator for tool inputs. Candidates are `pi-schema`, which
     is already a Pi dependency, and `@cfworker/json-schema`, which the MCP client
     browser shim uses. S2 picks exactly one and records the choice.

## Seams

Populated by story-planner Mode 2; typed contracts live in `stories.json#seams`.

| Seam (type_name) | Producer | Consumers | Interface / file |
|---|---|---|---|
| ports | S3 | S4, S5, S6, S7, S8, S9, S10, S11, S12, S13 | src/domain/ (MailAccess, MailActions, MailIdentityResolver, MailRef) |
| guarded-actions | S3 | S4, S6, S7, S8, S9, S12 | src/application/guarded-actions.ts: `GuardedActions` reach a module only as a dispatch argument and are revoked after it (menu click on settle, a tool call's child scope on settle, view on unmount, workflow when `run` settles; every `GuardedMail` mutation takes an optional `{signal}` like `GuardedMcp.callTool`, and a cancelled call never prompts or reaches a raw port; revoked calls are denied with no prompt and no raw call); tag removal only for extension-owned keys; `toolGate(actions, ...)` / `toAgentTools(provider, actions)` run under the actions given + ExecutionPolicy; S8 adds `GuardedMcp.callToolOnce(..., {dedupKey})` (key persisted before the call; same key again: zero calls, prior outcome) and makes background `callTool` `dedup_required` |
| tool-registry | S3 | S7, S8 | src/application/ToolRegistryImpl. `invoke(name, args, {actions, signal?})` and `toAgentTools(provider, actions)` require `actions` at the type level: callers must pass the actions of their own dispatch; absent ⇒ no_authority (`ToolError.code`; zero handler calls, zero raw calls, no interactive fallback). S8 adds `unregister(name)` and the atomic `replace(remove, add)` (an MCP discovery refresh replaces one server's entries) |
| module-registration | S3 | S6, S7, S10, S11, S12, S13, S14 | src/application/module-registration.ts + composition.ts blocks. Fields: `id`; `views`/`settingsSections`/`wizardSteps`: `ViewContribution[]` (`mount(target, actions)`, interactive, revoked on unmount); `menus`: `MenuContribution[]` (`onClick(actions)`, revoked on settle); `tools`: `ToolContribution[]` (`handler(args, ctx & {actions /* a revocable child of the dispatching caller's actions: same context and authority, revoked when the handler settles; the caller's own actions stay live, revoking them revokes the child; pass ctx.signal to the guarded mutations */})`; callers must pass the actions of their own dispatch; absent ⇒ no_authority); `handlers`: `EventHandlerSpec[]` (no actions); `workflows`: `WorkflowSpec[]` (`{id, allowedActions, run(actions /* forWorkflow(id), revoked on settle */, input /* JSON, cloned */)}`); `ModuleContext`: `{mail, resolver, workflows: WorkflowRunner, records, clock, logger, promptExecutor, selection, projection, requestReadAccess /* requests READ_PERMISSIONS only, src/application/permission-requests.ts */, agent /* AgentAccess (S7), src/application/agent-access.ts: `start({systemPrompt?, prompt, history?, actions})` returns an AgentRun whose tools are the registry's, offered only when `actions` does not deny them and gated per call with the SAME actions; it refuses non-interactive `actions` with `AgentRefusedError` (`no_authority`) until S12's activation gate exists; the model binding is read when a run starts, a missing generative config rejects with ModelNotConfiguredError */}` (no raw scheduler). Invariants: one `// <module:ID>` block per module; registration atomic; `WorkflowRunner` resolves only its own ids; reference modules cannot import composition/background/feasibility/ui or the privileged `createGuardedActions`/`ModuleHost`, and take no `import * as` / `export *` of the application (check:deps). Residual risk: see "Residual risks" below S10: the settings page mounts `ModuleHost.settingsSections()` after its own sections (`mountModuleSections`); `wizardSteps()` are not mounted yet (no module registers one; the wizard has a fixed step list). |
| page-module-services | S10 | S12, S14 | src/application/page-role.ts: `pageModuleServices(services)`; `compose({ role: "page" })` instantiates modules over it (E3'). Records are read-only (`readOnlyRecordStore`: get/list/listKeys read, every write rejects `PageForbiddenError`), projection is read-only (`readOnlyProjection`: `isEnabled`/`enable`/`tagSyncAcknowledged`/`ledger` only; `acknowledgeTagSync`/`cleanup`/`project` reject), `promptExecutor` and `agent` refuse every run. A page-instantiated module never holds a writable IndexedDB context or a model path. REQUIRED for S12 and S14: module views mounted in a page must reach records/projection/model via a background module host over trusted messages (E3'); that host (answered by the background composition, whose modules hold the real services) is theirs to design and build, and no page-side shortcut may reintroduce a writable context. Pinned by `tests/application/page-composition.test.ts`. |
| mail-adapters | S5 | S6, S9, S11, S12, S13 | src/adapters/thunderbird/: `createMailAccess` (read-only), `createMailActions` (move, createFolder, addTag, removeTag), `createMailSelection`, `createBrowserPermissionGate`, `createIdentityResolver`, `createMailOpener`, `createBrowserMailApi` (lazy), wired in composition.ts. `GuardedActions` takes `resolver` and `opener` and reconciles every ref before `move`, `open`, `addTag`, `removeTag` (reason `missing` / `ambiguous` with a `message`; zero raw calls; reconciled again after a confirmation); `mail_open` and `mail_show_tag_folder` are policy actions (interactive `allow`; `GuardedMail.showTagFolder` shows the native tag folder and only for extension-owned keys). `MailRef.copies` records copies at issue time. `ModuleHost.contexts()` lists what each module received (AC-MAIL-1 iterates it). |
| prompt-executor | S4 | S6, S7, S12, S13 | src/application/PromptExecutor. ModuleContext.promptExecutor egress is not gated by GuardedActions; S12 (classification) MUST gate background model calls behind explicit activation and a defined scope (spec §11.1). Agent-runtime fit (S7): `fitTurn` (src/adapters/pi/context-fit.ts): a run without history pins its one user message (the task); a run with history pins only the latest user message (never dropped, cut only to its head floor after everything else is cut) and the earlier turns are question/answer units that give way whole, oldest first, so a kept suffix never opens with an assistant message that answers a dropped question; a multi-turn chat starts one agent run per turn and passes the completed earlier turns as `AgentRunRequest.history` (user and assistant text only; tool traffic is not carried). `AgentEvent` `tool_start`/`tool_end` carry Pi's `toolCallId`; consumers pair a result with its call by that id (parallel calls end in completion order). A run that fails reports a structured `AgentFailure` (`kind`, `provider`, `status?`, `hint?`, `detail`) on the `error` event and on the result; `ModelError.detail` is the raw message without the `provider HTTP n: kind:` prefix and hint. |
| index-jobs | S9 | S10, S11, S12 | src/domain/{jobs,search,vector-math}.ts (JobRecord, JobStore, JOB_TRANSITIONS, VectorStore, EmbeddingProvider); src/application/{job-runner,indexing-service,search-service,execution-log,job-messages}.ts; src/adapters/{indexeddb/{vector-store,job-store},embeddings}. `JobRunner` (`submit/pause/cancel/resume/rebuild/get/list/clearAll/resumeAll/register(handler)`) persists a checkpoint after every batch (compare-and-set: a cancel/pause is never overwritten), runs under `guarded.workflowScope("index-job")` whose allow-list is `mail_search, mail_read, index_embed`, rechecks scope liveness, policy and permission before every batch and again before the provider call, and keeps one `AlarmScheduler` wake schedule (`jobs:wake`, 1 min) while a job runs or waits. `paused` is entered only by the user. `IndexingService.start(request, interactiveActions)` needs live interactive actions, a defined scope and a configured embedding provider; `scan` re-keys moved vectors and deletes missing ones. `SearchService.search` is exact cosine in the embedding space; empty space is `reindex_required`. Control and start messages (`tbas.jobs.*`) are honoured only from extension pages. S10 additions: `MailScope.folders` (exact `{accountId, path}` pairs, so "the N newest across chosen folders" is one job; `accountIds` x `folderPaths` stays a cross product), `JobRunner.failRunning(failure)` (aborts running jobs and fails them with a given code; `PermissionWatcher` uses `permission_denied`), `IndexingService.indexMessages(refs, {actions})` for new mail under a per-event `index-job` workflow scope (`NewMailIndexer`: gated by the persisted onboarding flag, the future-indexing opt-in and the chosen folders, revoked after each event), and `tbas.setup.*` runtime messages (`clear-index`, `clear-all`, `endpoint`, `onboarding-complete`; extension pages only, refused while a clear-all runs) for what must run in the background: a page performs no endpoint network I/O and no credential or configuration write (invariant E3'). Not in `ModuleContext` yet: S11/S12 add what they need. |
| projection-service | S6 | S10, S12 | src/application/projection-service.ts: `ProjectionService` (`ModuleContext.projection`, also `Composition.projection`): `ledger(): MailRef[]`; `cleanup(actions, {signal?}): CleanupReport` and `project(actions, {refs, tagKey?, signal?}): ProjectOutcome`, which take the caller's `GuardedActions` (authority is bound at dispatch, so the seam's `cleanup: ()=>Promise<void>` gained the `actions` argument; S10 passes interactive actions); `isEnabled()`, `enable()` (the `permissions.request` of `TAG_PERMISSIONS` is the first statement, inside the click's user gesture; the service owns the tag permissions only), `tagSyncAcknowledged()` / `acknowledgeTagSync()` (persisted). Order: the ledger (`projection/ledger`, the refs about to be tagged) is durable BEFORE the first tag; a new projection cleans the previous run first; cleanup works in chunks of 50 and falls back per message when a chunk is denied (`missing` is dropped and counted, `ambiguous` and failures stay in the ledger); projection reconciles its matches first and tags the ones still there with one confirmation (a `missing`/`ambiguous` denial `stage: "pre_confirm"` is retried after a reconcile, a `stage: "post_confirm"` denial stops with a "changed while you were deciding" report, so the user is never asked twice; the `missing`/`ambiguous` counts accumulate over all passes); a fired signal makes no mailbox mutation (checked before cleanup; cleanup stops between chunks and keeps the rest in the ledger); calls are serialised. S12's classifier uses only `isEnabled()` and `enable()` (the service owns the tag permissions); it tags through the restricted actions `WorkflowModels.run` lends (allow-list `mail_tag` alone) and keeps its own tag ledger, which clear-all works off through `LifecycleContribution.clearMailEffects`. `project()` stays for user-run result sets (it cleans the previous run's tags first). S10: `LocalDataCleaner` (clear-all) calls `cleanup(interactive actions)` after `IndexingService.clear()` and before it deletes the ledger; a cleanup that leaves entries stops the clear (`cleanup_incomplete`) unless the user forces it. S10 does not call `project()`; `describeProjectOutcome` tells `busy` as "wait and retry" for the callers that do (S12). |
| result-cache | S12 | S13, S14 | classification cache + SummaryCache entries. S12: `src/reference/classification/classifier.ts`, records collection `classification-cache`, key `cacheKey(contentHash, ModelSignature)` = SHA-256 of `[contentHash, CLASSIFIER_PROMPT_VERSION, provider, endpoint, model]` (no mail text in the key), value `{requiresAttention}`; a hit makes zero model calls (AC-CLS-3). S13: `src/application/summary-cache.ts` `SummaryCache` (spec Decision 17; S14 reuses it): key = SHA-256 of `[SHA-256(input), promptVersion, provider, endpoint, model]`, value `{summary, at}`, not served and pruned (compare-and-delete, at most daily) after 30 days; the briefing's collection is `briefing-summaries`. |
| module-background | S12 | S13, S14, S17 | src/application/module-background.ts + `ModuleRegistration.{newMail, jobs, requests}` + `ModuleContext.background` (`BackgroundAccess`). `jobs: [{workflowId /* one of the module's own workflows, once */, handler}]` are registered with the shared `JobRunner` under the kind `workflowId` with authority `workflowScope(workflowId)`; `newMail: NewMailContribution[]` are added to the shared `NewMailDispatcher` (`monitorAllFolders()` is read again by `NewMailDispatcher.refresh()`, which re-registers the one host listener with the union, AC-CLS-5); `requests.handle(request, {actions, signal})` serves trusted page messages `tbas.module.<id>.<type>` through `ModuleRequests` (a `BackgroundRequests` over `BackgroundModuleHost`: busy per id, timeout, clear-latch). `background.request(type, payload)` sends from a page; `submitJob`, `runModels` (= `WorkflowModels.run`, S21) and `grants` (S25: `status` and `revoke` of the host's consent records; granting only through `ModuleRequestContext.grants`, minted per trusted page request and live only with that request's interactive actions, the tag one of the module's `lifecycle.tagKeys`) accept only the module's own workflow ids; `modelDestination()` is the configured generative `ModelSignature`, its text and `permitted` (its endpoint's host permission, read live); `newMailChanged()` refreshes the subscription. In a page every member but `request` rejects `PageForbiddenError`; in the background `request` rejects `BackgroundSelfRequestError` (only `runtime.onMessage` from an extension page reaches `ModuleRequests`, so background code never obtains interactive authority). `lifecycle: {tagKeys? /* extension-owned, one owner, never tbas_result */, started?({signal}) /* each background start: a model change or removal that reached no hook */, modelChanged?({signal}), permissionsRemoved?(removed, {signal}) /* PermissionWatcher, AC-PERM-2 */, clearMailEffects?(actions, {signal})}`, each hook under a deadline (`LIFECYCLE_HOOK_TIMEOUT_MS`): `modelChanged` runs after every committed generative save or removal (`EndpointOps.onConfigChanged(role)`, which never rejects; the classifier switches an approval for another model off with `model_changed`, compare-and-set on the revision it judged); `clearMailEffects` runs in clear-all's projection step under `GuardedActionsHost.untagScope(tagKeys)` (context kind `cleanup`: only `mail_untag` of the declared keys, refused by every model and agent path, revoked when the hook settles; S25: the host's `InflightMutations` tracks the raw mail writes of workflow and module scopes, and Clear all waits for them before this step, stopping an unforced clear while one is unsettled and counting it as left when forced) and its `remaining` counts like the projection's (the classifier's ledger: records collection `classification-tagged`, written before each tag). The composition wires these generically, naming no module outside its block. |
| compat-permission-table | S2 | S16 | docs/compatibility.md permission table |

### Residual risks

- **Identity cannot be proven from mailbox state alone** (seam `mail-adapters`). The resolver finds a message by Message-ID and fingerprint and uses `MailRef.copies` (copies in real folders when the ref was issued, counted by Message-ID or, without one, by fingerprint over the account's real folders) to refuse a lone survivor after a possible copy deletion; a ref with no `copies` fails closed (a folder miss is `ambiguous`). Not covered, and accepted by the user on 2026-12-14 (spec.md "Amendments"): a copy created *after* a ref was issued (deleting the original later resolves the ref to the identical copy, same Message-ID and fingerprint, never a different email), and identical copies that trade folders while the account keeps the same number of them. AC-INV-5's generator excludes exactly the first (a post-issue copy together with the deletion of an original); it generates everything else, and for copies of one identity it asserts that the action touches a message of the ref's own identity and never a deleted one (see `docs/compatibility.md`, "Mail adapters"). Revisit with `messages.onMoved`/`onCopied`/`onDeleted` events if a destructive-class action is ever added.
- **A tag call with several refs is all-or-nothing on identity** (seam `mail-adapters`). `GuardedMail.addTag/removeTag` reconcile every ref and act only if all resolve; one vanished message denies the whole call (`missing`). S6's cleanup must therefore reconcile or call per message where it must tolerate vanished messages.
- **A mounted view's interactive authority lasts for its mount** (seam `module-registration`). A view, settings section or wizard step receives interactive `GuardedActions` that are revoked only when the unmount function the host returns runs, so a mounted view (or code it leaks the actions to) can act as the user for as long as it stays mounted, not just during one click. Accepted for the MVP: every confirm-class action (adding a tag, any MCP call) still prompts the user at the moment it acts, with the real details, and the only effects that run without a prompt are the reads and extension-owned tag removal (the key rule in `GuardedMail` keeps a user's own tags out of reach; move and folder creation have no policy entry and are denied). Revisit if a module ever gains a silent, non-reversible effect.
- **The chat view has no production host yet, and `mail_selected` needs an active mail tab** (seam `module-registration`, S7 to S14). `renderChatView` is mounted by tests only; S14 hosts it. `mail_selected` reads `mailTabs` for the ACTIVE mail tab, so from a Space-tab page it answers "No messages are selected (or no mail tab is active)" until S14 decides how the selection reaches the chat. The tool refuses every dispatch that is not user-started, so a workflow never receives subjects through it.
- **The chat sends mail text to the configured model provider by design** (seam `module-registration`). `mail_search`, `mail_read` and `mail_selected` results go to the model during a user-started turn, framed as untrusted data; the logger carries counts only.
- **Model egress is not gated by `GuardedActions`; two egress paths exist** (seams `prompt-executor`, `module-registration`). `ModuleContext.promptExecutor` (single-shot prompts) and `ModuleContext.agent` (`AgentAccess.start`, agent runs with tools) can each send mail text to the configured model provider without any policy check or confirmation: `GuardedActions` covers mail effects and MCP calls, not model calls. `AgentAccess.start` therefore refuses every non-interactive dispatch (workflow and background actions) with `AgentRefusedError` (`code: no_authority`, "agent runs require a user-started interactive dispatch") before the model binding is read, so no model fetch happens; only a user-started turn (the chat view) can start a run. `promptExecutor` is accepted for S4, whose consumers are user-initiated. S12 (classification) MUST gate BOTH paths (`promptExecutor` and `agent`) behind explicit activation and a defined scope (spec §11.1); lifting the interactive-only rule on `AgentAccess` is part of S12's work. No model call runs on new mail unless the user turned classification on and chose the folders it covers. **S12 resolution:** `AgentAccess.start` keeps refusing non-interactive dispatches; unattended model work goes only through `ModuleContext.background.runModels` (`WorkflowModels.run`, S21), whose prompt executor and agent recheck the host-owned grant (S25: `WorkflowGrants`, written pending and made active only by the host's final checks; `approvalId` minted by the host, never reused across Clear all; refused at once when the consent epoch logged a removal or model change since its activation) and, live, the mail-read, tag and endpoint host permissions before every send. The classifier calls it only from its job, for refs that passed its approval at arrival and at their turn.
- **Embedding egress in the background is a third model path, gated only by `index_embed`** (seam `index-jobs`). The `index-job` workflow sends message subject and body text (cut to the provider limit) to the configured EMBEDDING endpoint without a per-batch confirmation. Its gate is: a user-started job (`IndexingService.start` needs live interactive actions and a defined scope, spec 11.1), the policy action `index_embed` in the workflow's allow-list (checked before each batch and again before the provider call; removing it stops the job `policy_denied`), the live workflow scope (revocation stops it within one batch) and a configured embedding provider. `SearchService` sends the query text to the same endpoint on a user search. Neither path can reach the generative endpoint, and the keys are per role (AC-SEC-4). S12 must declare its own workflow and allow-list entry for classification and must not reuse `index-job`'s authority; S10's initial indexing starts through `IndexingService.start` with the interactive actions of the confirming click. S10's future (new-mail) indexing has no click to capture: it persists the opt-in at review confirmation and embeds each in-scope message with `indexMessages` under a fresh revocable `index-job` workflow scope per event (the allow-list stays `mail_search`, `mail_read`, `index_embed`; the authority is minted for this one purpose). The gates, in order: wizard completed, opt-in on, message in a chosen folder, mail permission, embedding endpoint permission; a removed permission switches the opt-in off with a recorded reason. Residual risk: from opt-in on, every message arriving in a chosen folder is sent to the embedding endpoint without a per-message prompt (the review step says where it goes).
- **A model call that ignores its abort signal can outlive its item's timeout, and such calls accumulate across batches** (seam `prompt-executor`). A timed-out item reports at once and keeps its concurrency slot for `abandonGraceMs` (then logs the call as leaked and releases the slot), so a client that never settles lets leaked calls pile up over successive batches. Accepted: the shipping `ModelClient` honours abort, so the accumulation needs a client that does not; no code change.

- **The prompt filter's view has no production host yet** (seam `module-registration`). S6 registers the `filter` view and tests its render function in a DOM, but the Space shell that mounts registered views is S14; until then the view is reachable only through `ModuleHost.views()`. Accepted: the shell is S14's scope (`src/ui/pages/space.html` is still a placeholder).
- **A projection can leave tags the ledger cannot clean** (seam `projection-service`). Cleanup keeps ledger entries whose message is now `ambiguous` (several identical candidates) or whose removal failed, and a later cleanup retries them; nothing else does. The residual `tbas_result` on such a message stays visible in IMAP clients until it is resolved. A message deleted since the run is dropped (its tag went with it). Real-host semantics of `messages.update` on tags, and of tag-folder display with no mail tab, are MV-2.

## Implementation Constraints

These come from `exploration.json` and the spec.

### Target and manifest

- **Target versions.** Current ESR is **153.9.0esr** and Release is **162.0**. MV3 is
  supported since 128. `strict_min_version` is set to the ESR S2 targets, recommended
  `153.0`, and is recorded in `docs/compatibility.md`.
- **Signing.** Both 153.9.0esr and 162.0 ship `xpinstall.signatures.required=false` and
  `MOZ_REQUIRE_SIGNING=false`, which is consistent with Decision 1. MV-1 confirms this
  with a real install.
- **Permissions.** Build from the `exploration.json#thunderbird.permissions_table`:
  - Tagging needs `messagesUpdate` plus `messagesTags`/`messagesTagsList`.
  - Folder ops need `accountsFolders`.
  - Move needs `messagesMove`.
  - Display scripts need `messagesRead`; whether they also need `messagesModify` is
    verified in S2.
  - `menus`, `storage`, `alarms` and `identity` are no-prompt permissions.
  - Model and MCP origins go in `optional_host_permissions`.
  - Never request `messagesDelete` or `messages.send`.

### Thunderbird APIs

- **Message IDs.** The numeric `messageId` is not stable across restart or move. Use
  `headerMessageId` plus the folder and a fingerprint (spec Decision 16 and AC-MAIL-2).
- **Missing APIs.** There is no `getPlainText`. Use `messages.getFull` parts or
  `listInlineTextParts`, and derive text from HTML for HTML-only mail.
- **Tag folders.** `folders.getTagFolder` exists from v127.
- **Mail tabs.** `mailTabs.update` takes `displayedFolderId`, not `displayedFolder`.
- **New-mail events.** `onNewMailReceived(folder, messages)` takes a
  `monitorAllFolders` option, needed for non-inbox classifier scope.
- **Tag keys.** Keys are lower-case, IMAP-safe ASCII (`^[a-z0-9_]+$`, AC-TAG-1). S2 observed that a `$` prefix is accepted, but
  the extension does not use it: its namespace is `tbas_` + `[a-z0-9_]+` (default `tbas_result`); `$`-prefixed keys are
  Thunderbird's own (`$label1..5`).

### CSP and bundling

- **Default MV3 CSP:** `script-src 'self'; upgrade-insecure-requests;`
  - no `eval`, no `new Function`, no WASM without an explicit CSP;
  - `upgrade-insecure-requests` may rewrite `http://localhost` (Ollama), which S2 must
    verify;
  - `fetch` is not `connect-src` restricted.
- **Pi 1.10.0: go, conditional on the S2 in-host smoke.**
  - Import only these subpaths: `@earendil-works/pi-ai/models`,
    `/providers/openai`, `/providers/anthropic` and
    `/api/openai-completions.lazy`.
  - Never import `/compat`, `/providers/all`, `/oauth`, `/bedrock-provider` or the bun
    builds.
  - Ollama is reached through `createProvider` with the OpenAI-completions API at
    `http://localhost:11434/v1`, using a dummy apiKey.
  - The test seam wraps `streamFn` to inject `fetch`.
  - Pi offers no embeddings, so a separate adapter is needed.
- **MCP: pin `@modelcontextprotocol/client@2.5.0`** (patched for GHSA-6qxp-vccf-f47h and
  GHSA-6prh-2h8m-c8cw).
  - The Vite build must resolve the `browser` export condition, so the cfworker
    validator is used and not Ajv. A build check must fail if `ajv` reaches the bundle
    (extend `check:bundle`).
  - Stored OAuth tokens carry `issuer`.
  - Never import `./stdio`.
- **Testing stack:**
  - vitest 5, jsdom for UI tests, fake-indexeddb, axe-core (dev-only, with
    `color-contrast` disabled);
  - hand-written `browser`/`messenger` doubles; no webextension-polyfill;
  - recorded-response tests through a stubbed `fetch`;
  - the MCP mock server runs on `@modelcontextprotocol/server@2.5.0`, or on sdk v1 as a
    devDependency fallback. It uses the low-level `Server` for cursor pagination and
    binds `127.0.0.1`.
- **Build:**
  - Vite 8: background, pages and the space in one ES build; the message display script
    in a separate IIFE build.
  - Output file names have no time-based hashes.
  - The XPI is zipped with `fflate` `zipSync`: sorted entries, fixed mtime
    1980-01-01, fixed level/os/attrs.
  - Notices are produced by a custom `generateBundle` module-id scan.
- **Event pages** can be suspended. All job state is persisted. A running job holds an
  `alarms` wake alarm. A fresh background start resumes running jobs (AC-JOB-5).

### Build VM and smoke

- **The build VM is aarch64.** Mozilla publishes no Linux aarch64 tarball, so the S2
  smoke uses the snap (`esr/stable` 153.9.0esr) under `xvfb-run`. The profile goes
  under `$HOME`, because snap confinement may block other paths, with
  `extensions.autoDisableScopes=0` and the XPI at `<profile>/extensions/<id>.xpi`.
- **web-ext does not support Thunderbird.**
- **Fallback:** if the smoke cannot run, apply Decision 14 and pause for the user.

### Provider browser access

- Anthropic: Pi sets the `anthropic-dangerous-direct-browser-access` header
  automatically.
- Ollama: the user must set `OLLAMA_ORIGINS=moz-extension://*`. Document this in
  `docs/provider-and-mcp-auth.md` and surface it in the connection test error hint.

## Order-Sensitive Composition

**Yes.** Several flows depend on ordering, crash recovery and redelivery.

1. **Index job checkpoint and resume across event-page suspension.**
   - Participants: application (`src/application/`: `JobRunner`, `IndexingService`),
     adapters/indexeddb (`src/adapters/indexeddb/`: `JobStore`, `VectorStore`),
     background (`src/background/`: alarm wake and resume).
   - Guarantees:
     - for any interleaving of batch completion, suspension (a new runner instance) and
       cancel, the final set of embedded content hashes equals the eligible unique
       hashes, with no duplicate provider calls for an already-checkpointed batch;
     - cancel is observed within one batch;
     - `paused` is never auto-resumed.
2. **Projection ledger and tag cleanup.**
   - Participants: application (`src/application/`: `ProjectionService`),
     adapters/thunderbird (`src/adapters/thunderbird/`: tags),
     adapters/indexeddb (`src/adapters/indexeddb/`: `RecordStore` ledger),
     reference/filter (`src/reference/filter/`).
   - Guarantees:
     - for any crash point during projection, cleanup removes the result tag from
       exactly the ledger's messages, and other tags are invariant;
     - a new projection always cleans the prior run first;
     - "clear all data" runs cleanup before deleting the ledger (AC-SEC-5).
3. **Non-idempotent MCP sends (dedup keys).**
   - Participants: application (`src/application/`: `GuardedActions`, workflow
     runner), adapters/mcp (`src/adapters/mcp/`),
     adapters/indexeddb (`src/adapters/indexeddb/`: `RecordStore`).
   - Guarantees:
     - the dedup key is persisted before the call;
     - an ambiguous outcome is never re-sent automatically;
     - a re-run with the same key makes zero calls (AC-MCP-8).
4. **New-mail event bursts into the bounded queue.**
   - Participants: background (`src/background/`), application (`src/application/`:
     `JobRunner` queue), reference/classification (`src/reference/classification/`),
     application (`IndexingService`, future indexing).
   - Guarantees:
     - in-flight work never exceeds the configured concurrency;
     - every enqueued event is processed exactly once across runner restarts (cache
       keys make reprocessing a no-op) (AC-WF-2, AC-CLS-3).
5. **Identity reconciliation before mutation or open.**
   - Participants: application (`src/application/`), adapters/thunderbird
     (`src/adapters/thunderbird/`).
   - Guarantee: under any ordering of move, delete-copy and restart events, an action
     executes only on `resolved`, and never on a different copy (AC-MAIL-2/3).

Property and model-based tests for these flows run at the application layer, against
doubles and fake-indexeddb, per the test-layer routing convention.

## Shared application services before classification

- **S18a (S18)** Job authority and concurrency. Register job handlers with their own authority. Share the runner concurrency limit and wake alarm across kinds. Index controls, enumeration, cancellation and deletion must affect only index jobs. Global clearing still stops and removes all kinds. Test mixed jobs, including restart, paused work and isolation of permissions.
- **S18b (S20)** Operation lifecycle. Abort affected work synchronously at clear, prevent new sends and late results, drain owned work and release registrations. Clear index affects search and indexing. Clear all also stops prompts, agents and MCP calls and prevents late log writes. Preserve timeout when an external promise ignores abort. Test cancellation during awaits and after release.
- **S18c (S21)** Background model authorization. Check workflow activation, revision, scope, current mail permission and destination on each unattended generative send including retries, preserving host checks for all transports. Exercise both prompts and agents. Ordinary background agent requests remain refused. Bind unattended tagging to the approved tag and messages. Deny a different extension tag and out-of-scope targets.
- **S18d (S22)** Independent new-mail subscriptions. Capture consent separately per subscriber at arrival. Check eligibility before pagination and between pages, read each page once and isolate subscriber failures and revocation. Test zero continuation without eligible consumers, overlapping scopes and a change during pagination. Keep durable enqueue before model work.
- **S18e (S23)** Background module host. Reuse lifecycle, timeout, cancellation, request registration, trusted routing and settlement for search and a second test consumer. Keep page access read-only. Preserve search tests and truncate queries at a Unicode boundary.
- **S18f (S24)** Indexing service decomposition. Keep the indexing facade. Separate start and batch execution, selection and recovery, scan, coverage and maintenance. Count skipped messages once across resume, deduplicate explicit references before limiting, and count other spaces from a consistent snapshot. Preserve coverage without mailbox enumeration. Verify the assembled chain and ESR smoke.
