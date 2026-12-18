# Extension architecture

## Normative guide

The [epic architecture](../specs/epic-thunderbird-agent-skeleton/architecture.md) defines the binding module map, ports and risks. Use this guide for implementation and review. The [architecture history](architecture-history.md) records story decisions, alternatives and benchmark results.

The [extension API](extension-api.md) lists entry points for module authors. Keep source files within 600 lines. The composition root is the sole exception because it assembles all adapters and feature registrations.

### Primitives and rules for module authors

- Register a factory in its own block in `src/composition.ts`. Keep prompts, schemas and model roles in the feature's `prompts.ts`.
  Only composition wires concrete adapters. Keep host APIs and SDKs outside application and domain code and port types. Use `ModuleContext` services and registered tools across features. Never import another reference module.
- `ModuleHost` snapshots contributions and workflow allow-lists. Use read-only mail and the dispatch's `GuardedActions` for mutations, projection and MCP. In the background a module's `mail` reads only the folders of its own workflows' active grants, checked before and after each read (`MailScopeError`), unless the call passes a dispatch's live interactive `actions` (`{ actions }`, `mailActingFor`).
  Views, settings and steps hold interactive actions until unmount, menus until settlement. Event handlers receive none. A menu runs in the background with every selected message (`MenuClick`, all list pages) and may open its own view in the Space; `messageViews` mount in the toolbar popup for the one displayed message; `insights.cached` answers the inline panel from caches only (an untrusted sender: no model, no mail text, refused while clearing); it reads the displayed message only through the host's `read` it is given.
  Run or schedule only your own workflows through `workflows`. Each gets its registered authority until settlement or revocation.
  Pass actions and cancellation through tool calls. Each tool gets a revocable child with no interactive fallback. Never cache or mint authority.
- Use one `BackgroundRequests` per module prefix for trusted extension pages, bounded live request IDs and cancellation.
  Validate payloads before dispatch. Use `BackgroundModuleHost` for fresh authority, a deadline and settlement. Return a read-only page client.
  Set `index` for index consumers. Create the `OperationScope` before any await. Track cooperating workers through settlement.
  Race external waits with `untilAborted`, check the signal again at each effect and discard late results.
  On abort revoke actions immediately. Close the scope in cleanup, release listeners and timers, drain tracked work and free the request ID before returning.
- Register each durable job kind with `JobRunner`, including its workflow for recovery. Use `NewMailDispatcher` for deliveries.
  Use `IndexingService` for indexing, `ModuleContext.search` for search and `SummaryCache` for per-message summaries (hashed keys, no mail text). Reuse these paths for retries and recovery.
- Keep conditional writes specific to the resource. Check the observed version inside the write transaction or use one atomic update.
  Serialize single-owner state. A destructive action needs explicit approval bound to the displayed state or direct evidence about the affected record under that guard.
  Counts never establish set equality. Apply this to settings, permissions, jobs, tags, references and vectors.

### Egress and consent invariants

#### E1. Every attempt needs a current host grant

Inject the permitted transport explicitly. Require model and agent `fetch` and MCP `origins` with no global fallback.
`hostPermitted` checks the exact configured origin on every request and the signal again after the permission read, immediately before fetch.
Include generation, agents, embeddings, probes, tests and retries. MCP checks every connection request, OAuth, refresh and session end against the grant of the origin it goes to: the server's for its own requests, an authorization server's own for the OAuth requests sent there (a refusal carries `refusedOrigin`).
A denied or rejected check sends nothing. Report `permission_denied` for models and jobs and that code within MCP `connect_failed`.
`PermissionWatcher` fails affected running jobs, disables and labels future indexing on mail or embedding grant loss and closes affected MCP sessions; removing only an authorization server's origin closes none, because its token goes to the still-granted server, and the next refresh is refused. Settings show live permission state. Recheck even if a removal event was missed during suspension.

#### E2. Background sends require the reviewed authority

Bind `ReviewedDestination` to provider kind, full endpoint with keyed query digest and model. Derive display and key from one configuration read.
Carry it through confirmation, initial start and persisted opt-in. Compare before provider creation, even before a probe. Reject mismatches as `review_changed` before committing or starting, or `space_changed` for an existing job.
Saving or removing the embedding configuration immediately disables mismatched consent inside a serialized update
(`embedding_changed` or `embedding_not_configured`). Recheck after commit and at delivery. Show a review warning for every mismatch.

**E2'. Future indexing** persists enabled state, epoch, destination and folders together. Advance the epoch on any change.
Disable only the epoch judged, including on permission loss. Abort tracked direct future work synchronously before withdrawal or scope changes.
Cancel superseded and older jobs after the write. Include the arrival epoch in each future job ID and carry it on direct operations.
Before each embed, including resumes, check enabled state, epoch, destination and every current folder together with the effect checks.
An invalid grant sends nothing. Report `future_indexing_off`, `future_consent_changed` or `future_out_of_scope` as applicable.

**Background model execution.** Only a trusted handler invokes composition's `workflowModels.run`.
Supply the workflow id, the host-minted `approvalId` the delivery was accepted under, exact references and a signal aborted on changes or cancellation.
A page request cannot grant approval. Build input solely from approved messages. Use the callback's structured executor, bound agent and actions limited to approved messages and tag.
Return or abort ends the grant. Bind one generative configuration. Before each send, retry and agent turn check the host's grant (active, that identity, revision, folders, tag), current locations, model signature, and live every permission the grant depends on: mail read, the tag permissions and the endpoint's host permission.

**Trust boundary: the host owns consent records (S25).** A grant of unattended work is a host record (`WorkflowGrants`, collection `workflow-grants`, one per workflow id), never a module record: the module's records view refuses it and every other host collection (`hostOwnedRecords`, `HOST_COLLECTIONS`: also projection, MCP dedup, execution log, index state, embedding dimensions) and creates no record once a Clear all began (`latchedRecords`: `put`, `putIfAbsent` and `update` go through `ClearLatch.write`, deletes pass through).
Only a trusted page request grants: `ModuleRequests` mints `ModuleRequestContext.grants.grant(workflowId, {folders, destination, tagKey}, {expectedRevision})` per request, usable only while that request's host-minted interactive actions are live and checked again inside the final atomic step, so a capability kept, or a grant left un-awaited, past its request is refused.
Background code (a job, an arrival, a lifecycle hook) has only `background.grants.status` and `revoke`, for its own workflows: revoking only takes consent away, so it needs no user authority.
The host mints `approvalId` (random, never reused, also across Clear all) and requires `tagKey` to be one of the module's declared `lifecycle.tagKeys`. A module cannot invent, reuse or revive an identity.
A grant is written **pending**. It becomes **active** only in one atomic final write, after the host checked under a deadline and the request's signal that the configured model is the destination, the tag and endpoint permissions are granted, every folder exists and the consent epoch logged nothing that takes them away.
A failed, rejected, timed-out or aborted step, or Clear all meanwhile, leaves it **inactive**: it never was active. Pending is never active; a pending grant left by an earlier session is made inactive at start. `status` is active only for an active, unsuperseded grant whose model and permissions hold live.
**Consent epoch.** `PermissionWatcher` logs every `permissions.onRemoved` in `ConsentEpoch` synchronously, before any await; `EndpointOps` hands every committed generative save or removal, with the stored configuration, to a hook that logs it before it awaits anything.
The epoch is bounded (the latest tag-permission removal, the latest removal per origin pattern, the latest model change and the latest change to another model) and supersedes exactly what a log of every change would.
An active grant records the session and generation it was activated under. A later logged removal of a tag permission or of an origin covering its endpoint, or a model other than its destination, supersedes it: refused at once, even if the permission is granted again before the removal is handled. The host then switches it off for good with the reason the settings show. Only a new grant is consent again; a grant activated after the change is unaffected.
Every reader checks the epoch, the dead identities (a committed revoke or replacing grant) and, in `status`, whether a Clear all began, after its last await (`status`, each send's check): a change that landed while a live check waited counts. `tests/application/consent-matrix-rig.ts` crosses every transition with every reader at each of its awaits (AC-CONS-18; a module's readers run with that module's tests), the restricted tag write included: its final `live()` before `messages.update` also reads the grant's dead identity and supersession, synchronously (`run` passes them as the restriction's `live`). Two more readers follow the same rule. `mailScope` serves the module mail; a background read is handed over only when the scope judged after it has the approvals it was judged under (a grant replaced meanwhile, even for the same folders, refuses). `mcpApproval` serves workflow MCP: a grant may name MCP servers, each with the fingerprint the user reviewed (`mcpServers`: a keyed HMAC of the address, the authentication, the server's per-creation instance and the identity of the credentials the user gave it, never a secret), activation binds each one only while that is its fingerprint and no revoke of the server landed meanwhile (`changed`; `mcp_unavailable` when unbound), removing, disconnecting, signing in again or saving credentials switches off every grant naming the server (`mcp_server_changed`), an allow-listed MCP action in background context is `confirm` in the policy, and the host approves it only for that server and fingerprint (`unapproved` otherwise), checked live again immediately before the call.
Clear all logs nothing in the epoch or the dead identities. So every new consent reader MUST either go through `WorkflowGrants.status()` after its last await, or capture `latch.allSignal()` before its first await and refuse once it has aborted (evidence: `tests/application/consent-matrix-clear.test.ts`).
A switch-off is a revocation write through `ClearLatch.revoker()`, the one latch-exempt write capability, handed out once to `WorkflowGrants`: it is durable even when a clear stops early (`cleanup_incomplete`). At start the host re-checks every active grant live (a change while the background did not run reached no event). Clear all deletes the collection.
Share model capacity across index batches, unattended prompts and agent runs through retries. Runner slots separately limit active jobs.
Views use live interactive actions for explicit prompt and agent requests. Scheduled workflows cannot borrow that path.

#### E3. The background owns effects

**E3'.** Only background composition registers alarms, messages, mail, permission and install listeners and runs jobs.
Page composition exposes no writable stores, job services, cleaner, scheduler, projection writer or privileged context.
Page storage writes, network fetch and web auth reject. `pageModuleServices` provides read-only records and projection with tag permission requests,
rejects local prompt and agent runs and requires remote search. Route privileged work through trusted background messages.
For endpoint operations, read the form and call `EndpointSetup` synchronously in the click. Request permission first, once per gesture. The follow-up sign-in that allows an MCP authorization server requests that origin instead of the server's.
Validate inputs before constructing an origin or match pattern. Permission patterns use scheme and host without port.
Send one `tbas.setup.endpoint` message. Only background `EndpointOps` saves, tests, discovers, signs in, disconnects, removes and coordinates MCP resync.
Use trusted `tbas.setup.*` for setup and clearing and `tbas.jobs.*` for index jobs. Refuse foreign senders.

#### E4. Clearing stops affected work before deletion

Hold `ClearLatch` from entry through final drain and deletion. Count overlapping holds and report the correct reason, with all taking precedence.
Every hold advances the generation and synchronously notifies listeners before any await. Capture `observeClear` at the request site, before any await or queue wait.
Recheck at effects and results even after release. A boolean suffices only when clearing waits for the operation or no earlier read influences the effect.
Refuse new work while held, including job starts and controls that start work, direct indexing, scans, delivery, setup and projection.
Index starts report denied/cleared. Setup requests report `clearing`. Skip new mail. MCP restore and sync skip entry during clearing and reread each server under lock. Refusals identify the index or all local data.

- Clear index aborts searches and indexing, waits for affected work, deletes index jobs and clears vectors, selections and scan cursor. Other job records, endpoint operations, prompts, agents and MCP calls survive an index-only clear.
- On confirmed Clear all local data, abort `allSignal()` synchronously. Capture it at dispatch for prompts, workflows, agents and MCP.
  Revoke actions, suppress late logs and issue a fresh signal only after the last global hold ends.
  Immediately call `EndpointOps.abortAll()`, set the onboarding barrier and cancel all job kinds and direct work without deleting stores, then drain accepted deliveries, endpoint operations and setup completion. Every wait of the clear (these, the mutation settle, the tag cleanups, the write drain, the deletions, the final drain) shares one deadline (`CLEAR_JOB_WAIT_MS`, 30 s from the latch): work that has not stopped then (the drains of the cancelled jobs, the new mail, the endpoint and onboarding operations) may still write, so the clear awaits nothing more and reports `work_running` when nothing was deleted yet (even when forced; the settings page offers a plain retry, never the forced clear), while a forced or `leaveTags` clear passes mail writes still unsettled after the 5 s settle wait and counts them as left (`unknown` with `leaveTags`), or `failed` at the deletion step it cut off, or `cleared_unconfirmed` when every step was done and only the final drain was cut off; a cut-off tag cleanup is `cleanup_cut_off` (nothing deleted), whose way on is a retry or a freshly ticked `leaveTags` clear that runs no tag cleanup, reports `tagsLeft: "unknown"` (a cleanup or projection that was running writes no ledger once a clear began after its start), and permissions not given up (`remove` rejects or resolves `false`) are listed in `permissionsKept`; the settings page keeps showing such an outcome, and `cleared_unconfirmed` with its retry, across every redraw until the next Clear all click. From the deadline on no destructive call starts: each deletion, sweep removal, MCP removal, tag removal and permission release checks the deadline's signal immediately before it is made (only one call already issued completes). At the deadline the job cancellation stops: it checks the deadline's signal after listing and before each cancel, and cancels a job only in the stage it was listed in, so a job resumed or resubmitted after the latch is given back stays.
- Follow AC-SEC-5 in order. After cancellation run serialized projection cleanup. On `cleanup_incomplete` retain the ledger and data and report this.
  Otherwise delete the ledger, then clear every store, cache, watermark, MCP credential and `tbas.*` key, and attempt to release every granted endpoint origin. Log failed releases and continue.
  Drain pending log and dedup writes before deleting records. Drain accepted deliveries, endpoint operations, setup completion and onboarding storage before the first deletion and again before the final sweep.
  Reject queued onboarding mutations at their turn and again before storage. Sweep jobs and vectors again before release. Successful completion leaves every store empty. See [privacy and safety](privacy-and-safety.md).

### Endpoint and display rules

Validate submitted model and MCP configurations at the message boundary. Malformed input is `invalid_request`.
Serialize configuration writes and origin release in `EndpointOps`. Keep credential locks and MCP generations per server in the background.
Check the latch before writes. Discovery and authorization save the submitted address first. Use background `identity.launchWebAuthFlow`.
Model tests reuse a stored key only for the same provider and full origin including port. Bound tests and discovery to 30 seconds, sign-in to 10 minutes and permission removal to 10 seconds.
Abort on global clear even if the host ignores cancellation. Check before storing discovery. Abandoned authorization returns `authorization_cancelled` without using codes or tokens. Use `keepAliveWhile` during long waits, calling `runtime.getPlatformInfo` every 20 seconds.

Release unused former origins after every successful save path. An MCP server's origins in use include the authorization-server origins its stored OAuth state names; Disconnect and Remove release them when unused. Protect stored configurations and in-flight saves under the exclusive lock.
Give unsaved test grants a renewable 10-second grace. Recheck both MCP and model grants at save. A lost grant means `permission_needed` and another Save click; with `authorizationServer` it names an MCP authorization server's origin and the page offers to allow it and sign in. Reserve `permission_denied` for refusal.
Sweep orphan grants only on `runtime.onStartup`, never ordinary wake. Retain grants if usage is unreadable or clearing.

Show what approval binds without exposing credentials. Distinguish different keys in reviews, egress notices, future settings, model and MCP notes, job rows and confirmations.
Use `describeDestination` for provider name and ID, model, scheme, host, port, path, redacted query and fingerprint.
Include authentication and the binding fingerprint for MCP calls. Redact opaque URL-safe values and path segments of 20+ characters,
known token paths such as bot credentials, `sk-`, `xoxb-`, `ghp_`, and query values under names containing
`key`, `token`, `secret`, `sig`, `auth`, `pass`, `pwd`, `cred`, `bearer`, `session`, `jwt`, `code`, `sas`, `otp`, `nonce` or `ticket`.
Short secrets under ordinary names or paths can look like visible settings. Fingerprint the full address including path.
Use HMAC-SHA-256 for consent query digests and MCP fingerprints with a stable random per-install `tbas.install.fingerprint-key`.
Pages read it and request missing-key creation via `tbas.setup.install-key`. Background checks clear generation before reading and writing. Clear all removes key and consents. Never display or persist the unkeyed settings revision digest.

### Onboarding transaction

Serialize `OnboardingStore` writes to `tbas.onboarding` and `tbas.indexing.future`. Persist the install tab claim before opening once.
Explain that Save stores an endpoint, Test sends a request and Allow grants access and lists folders. Message processing awaits confirmation.
Block Back, Continue and Skip while saving, testing or granting mail access. Show the outcome on that step. Disable controls during transitions.
Freeze the rendered destination, folders, initial choice and limit and future flag. Reject edits and navigation during confirmation.
Compare live choices to that snapshot and send only the reviewed snapshot. Reject stale reviews locally.

1. Serialize `tbas.setup.onboarding-complete` under the setup lock. Observe clear throughout. Verify destination, permissions and choices before starting.
   The review explains current-folder scope and replacement of prior work. Stop and await every other queued, running or paused initial job, all if none chosen.
2. Store new, resumed or restarted initial work held for the commit. Plan without probing. Resume interrupted jobs and rebuild explicitly requested done jobs.
   Keep the replaced record in the hold. Use a token strictly greater than stored `completedAt`. Held jobs cannot run, read or send.
3. Recheck clearing before committing completion and consent together with one `storage.local.set`. On failure preserve both previous values and earlier endpoint settings.
   Cancel only newly created work. Restore resumed, restarted and stopped records by compare-and-set on the exact hold or cancellation, including placement. Preserve unchanged jobs, takeovers and subsequent user changes. Cancellation drops holds.
4. Undo partial stops even on mid-loop failure. Attempt every restoration, report counts with `JobRestoreIncompleteError` and retry only failures.
   Run every rollback step. Report `CompletionRolledBackError` as `rollback_incomplete`, identifying stopped or held work that could not be restored.
5. After commit guard destination recheck and release separately. Report saved status, jobs stopped and notices for missed release, missed recheck or disabled future work. Never turn post-commit problems into failed saves. An unanswered completion is unconfirmed.
6. Schedule wake when placing even a paused hold. Recompute alarms after release, cancellation or restore.
   At startup and wake, `settleHold` skips local commits in flight, releases matching committed tokens and otherwise restores the previous record or cancels an orphan. Compare the exact hold within the update so recovery cannot undo a takeover.

### Settings and job controls

Only the latest render or poll generation may replace a view. Merge skipped settings redraw requests and notices into the winner.
Submit and write only the fields a form owns. Keep submitted values in memory, never in the DOM as a snapshot.
On redraw retain later edits, use stored values for unchanged fields and exclude auto-saved controls from drafts.
Mark only saving actions as submitted. Model Test saves nothing. MCP Test, Discover and Sign in save first.
Report a committed save even if the network step fails. Redraw from storage with the outcome under the ID submitted at click time.
Bind each action token to the content from the same answer. Adopt a later token only for identical displayed state. Otherwise disable actions and request reload.
Remove model requires the rendered provider, model and endpoint signature. Compare under the exclusive lock. Missing or different configuration means `stale`, with no release.

List, get and control only index jobs through settings. Offer Cancel for queued, running and paused jobs.
Pause, resume, cancel and rebuild require the displayed status as `expect`. Reject absent or invalid values as `invalid_request`.
Check kind, expected status and allowed transition inside the write. Require a known outcome and refresh in every case. Say Done only for `applied`, report change without action for `stale` and absence for `gone`.

### MCP selection authority

- Read tools, configuration, credentials counter and revision in one `McpService.snapshot`. The discovery digest covers ID, name, address, authentication, discovery time and tool names.
  The state digest covers enabled tools and a monotonic credentials counter. Increment on supplied secrets or completed sign-in, never on refresh. Never reset it.
- Missing snapshot disables selection and destructive actions and offers Retry. Read the counter before fallback configuration.
  Require revision at page, message and service boundaries. Retry, unanswered operations and saved deltas bind a new form revision only for identical
  `McpShownState` (name, address, authentication and counter). Otherwise mark stale, disable selection, Disconnect and Remove, and require reload.
  Disconnect and Remove compare the full displayed revision under the server lock. Refuse changes as `stale` and redraw with the result.
- Send disjoint `enable` and `disable` deltas only. Reject whole sets. Require current discovery and known tool names or return `stale`.
  Under the server lock apply the delta to the current set, preserving unrelated changes. Return persisted set and full revision together.
- Serialize checkbox changes per server with one request in flight. Queue latest intent. Send only differences from persisted state.
  Adopt saved tools and revision, preserving newer intent. On failure revert only unsuperseded changes. End with persisted checkboxes.
  On stale discard queued intent and redraw. On no answer reload tools. A changed server can supply saved tools without authorizing the old form.
- Forms carry no selection. Ignore selection on save. New or changed URLs start empty. Discovery only intersects existing choices with available names,
  under lock and only if no intervening save, selection or disconnect occurred. Disconnect clears tools and selection.
  Use `RecordStore.update` for MCP dedup claims and completions, comparing attempts. Never recreate cleared records. Only Clear all removes dedup and projection ledger data.

### New mail

Register all consumers before subscribing once with `NewMailDispatcher`. Request the union of folder needs.
At the raw event, synchronously start each subscriber's own approval snapshot before pagination or queueing.
Carry it across all pages. Before each `continueList`, drop ineligible consumers and stop when none remain. Read each page once. Isolate failures and revocations. Recheck at delivery and before effects.
`NewMailIndexer.arrive` captures the clear observation and starts epoch and completion reads. Require completed setup, opt-in and chosen folder at arrival.
Ignore missing approval, changed epoch or intervening clear at the queue turn. Check again before submit.
Submit exactly the eligible refs of every delivery, however small, via `submitRefs` under a fresh `index-job` scope revoked at event end.
Persist a future job from configuration and cached dimensions before any message content read, probe or model work. Checkpoint each batch for recovery.
A subscriber whose need can change declares `monitorAllFolders` as a function. The registration starts wide and `NewMailDispatcher.refresh()` re-registers the same listener with the union.
Re-registration is failure-safe. `NewMailSource.update` returns false when the previous registration still stands, restored after a failed `addListener`. It throws only when no registration is left; the dispatcher then counts itself unsubscribed. In both cases the dispatcher retries at once, up to three times on a microtask, then on the next refresh (a wake, a permission grant, an approval change). The dispatcher is the only owner of the subscription state.
Call `background.newMailChanged()` after every approval change. Only a folder that is not an inbox needs all folders. An unreadable need counts as all folders.

### Module background contributions

A module declares background work in its registration, so the composition names it only in its own block. `jobs` register a kind per own workflow under that workflow's scope, `newMail` joins the shared dispatcher, and `requests` serve trusted `tbas.module.<id>.<type>` messages through `ModuleRequests`, which only `browser.runtime.onMessage` from an extension page reaches.
A page sends with `background.request` (request permissions in the click before any await, then send); every other member rejects. In the background `background.request` rejects `BackgroundSelfRequestError` without calling the handler: fresh interactive authority stands for a user gesture on a page, so no job, new-mail handler or other background code obtains it.
Unattended model work goes only through `background.runModels` (`WorkflowModels.run`), under the host grant the delivery was accepted under (trust boundary above). Tag through the restricted `actions` it provides. A user-started model call is a page request: it runs `ModuleContext.promptExecutor` under that request's interactive actions and needs no grant. It passes the destination the page showed as `expectedSignature`, with the request's `model` as the model id when the page offers one: the host compares the configuration it sends to with it, and the stored configuration with the shown one, when it builds the client and before every fetch, retries included, and a mismatch fails `destination_changed` (the page's `changed`) before that fetch sends any byte; an item's `sent` says whether an earlier attempt of it already went out, so a batch says how many items may have reached the model (`sent`) and a single send says that nothing more was sent (`changed_after_send`). A step that sends a page-supplied ref re-resolves it and refuses when its location differs from the planned one. A type may declare a longer deadline (`deadlines`, at most `MODULE_REQUEST_MAX_MS`, the event page kept alive); `progress` streams interim results (the answer stays authoritative); aborting the page's `signal` cancels the request; a confirm-class action inside it asks the requesting page's dialog (`relayConfirmation`, `PageRelay`), never the background's decline-all; `deadline` (absolute ms) bounds any wait after the last effect. Use `projection.project` only for a user-run result set, since it removes the previous run's tags. `modelDestination().permitted` reads the endpoint's host permission live.
`lifecycle.started`, `lifecycle.modelChanged` and `lifecycle.permissionsRemoved` (each with `{signal}`) run at every background build, after every committed save or removal of the generative model (`EndpointOps.onConfigChanged`) and on `permissions.onRemoved` (`PermissionWatcher`), after the host switched off the grants concerned. They serve a module's own state, never consent. Their signal also fires when a Clear all begins.
`lifecycle.clearMailEffects(actions, {signal})` runs in step 2 of "Clear all local data". Declare the `tagKeys` it removes (extension-owned, owned by one module, never the projection's `tbas_result`; checked at registration): its `actions` come from `untagScope(tagKeys)`, context `cleanup`, which allows nothing but `mail_untag` of those keys, no model or agent path accepts, and is revoked when the hook settles.
Remove every tag the module applied outside the projection ledger from its own write-ahead ledger in `cleanupChunks`, checking `options.signal` before each removal and each ledger delete, deleting each entry once its tag is removed and leaving unfinished ones, so every attempt makes durable progress; report what is left. What is left stops the clear unless it is forced, as for the projection's tags; a hook that fails, or a report that is not two non-negative safe integers, counts as one tag left.
Every hook has a deadline (`LIFECYCLE_HOOK_TIMEOUT_MS`): one that fails or overruns is logged and the save goes on; a `clearMailEffects` still running at the clear's 30 s deadline makes it `cleanup_cut_off` (nothing deleted): retry, or run a freshly ticked `leaveTags` clear, which skips the hook.
Module job batches run under the indexing keep-alive (`keptAliveJobHandler`), so a slow model call does not outlive the event page and repeat on every wake, capped per batch (`MODULE_BATCH_CAP_MS`, 5 minutes): at the cap the batch's signal is aborted and it gets `WORK_SETTLE_GRACE_MS` to stop.
Stopped within the grace, the run ends as a suspension does (the job stays running and the run counts toward `MAX_RUNS_WITHOUT_PROGRESS`, so a batch that always hangs ends in `no_progress`). Still pending, the runner keeps the batch as an orphan whatever stopped the run first (a cancel, a pause, Clear all), which `idle()`, `cancelAll`, `dispose()` and so Clear all wait for, and quarantines the job: no second batch starts in this page until it settled and a later recovery kick (`resumeAll`, the wake) or an explicit resume. Once the cap fired the run always ends with `BatchCappedError`: a batch that resolves or rejects within the grace commits no checkpoint and is no failure.
The host tracks every raw mail mutation of a workflow or module scope (`InflightMutations`); a module keeps no in-flight list of its own. Clear all waits for them, with a deadline, after cancelling jobs and before any tag cleanup. A write unsettled at the deadline stops an unforced clear before anything is removed or deleted; a forced clear counts it as left.
An aborted `runModels` waits up to `WORK_SETTLE_GRACE_MS` for its work to settle, so a tag write already at the mail API lands before Clear all's cleanup looks at the ledger.

### Job lifecycle invariants

The runner contract lives in `src/application/job-runner.ts`. Check it against `tests/application/lifecycle-invariants.test.ts`.

- Share runner slots and one wake alarm across kinds. Never run one ID concurrently. Recover with the registered kind's own revocable workflow.
  Pump, wake, settle holds and cancel through the queued, running and paused status index. Use guarded `JobStore.update` and compare-and-delete.
- Check `mayStart` after enumeration before each start, at run entry, inside the start update and immediately before each batch.
  Require live authority, a free latch and unchanged clear generation after each await. Submit, resume and rebuild wait for startup sweep and recheck inside writes.
- Persist `runAttempts` before each run, even for running jobs. A failed write prevents mail reads and sends.
  Reset at checkpoint. Persist `no_progress` after five consecutive runs without progress across restarts. Forget in-memory quarantine on explicit submit, resume or rebuild, a successful job write or clear-all.
- Only runtime startup sweeps stale selections. List keys and compare epochs on delete. Keep work bounded per wake and persist recovery state.
  At future job creation keep the newest 25 finished future jobs and all finished within a day; at every module job submit and completion, the same for that kind (`MODULE_DONE_KEPT`, `MODULE_DONE_MIN_AGE_MS`). Compare status, timestamp and epoch on pruning. Bound execution history by `EXECUTION_LOG_LIMIT`.

### Indexing components

`IndexingService` registers jobs, activates work and commits checkpoints. Require live interactive actions, configured embeddings and a defined scope to start.
Validate at both message and service boundaries. Accept `accountIds`, `folderPaths`, exact `folders` pairs and `refs`. Reject unknown fields, `unreadOnly` and `lastDays`. A supplied limit is an integer from 1 to 100,000.
Hash space, scope and limit for job identity. Exclude discovered dimensions. Bind learned dimensions durably before sending mail and require them across batches and resume.
Rebuild uses a new generation and relearns discovered dimensions. Explicit restart of completed work takes fresh parameters.

`IndexSelection` uses message keys for plans and checkpoints. Deduplicate explicit references by the same identity before limiting newest first.
For a limited job atomically keep the first selection of its generation. A newer stored generation ends the run as `superseded` before sending.
For unlimited resume enumerate again. Backfill missing messages behind the checkpoint with one keys-only `idsInSpace` read and in-memory membership per run.
Derive remaining backfill from vectors. Checkpoint skipped keys to avoid recounting. Storage grows with skips. Legacy checkpoints lack that history. Rebuild retries them.

`IndexRuntime` gates every embed, selection, cursor and vector write, delete or re-key. Await mail permission and applicable consent.
Synchronously check abort, liveness, generation and E2' at the effect. Combine job and generation signals on provider builds, probes and sends.
On clear advance generation and abort direct operations, scans and generation synchronously. Treat late egress failures as cleared. Drain before store deletion.

`IndexBatch` re-resolves all pending locations concurrently as its last async step before the gate. Check current job and consent scope.
Skip unresolved or out-of-scope mail. Follow in-scope moves under the current ref. Read moved vector versions with resolution.
A move during this final round trip, local version read and gate checks can still allow one send. Reconcile later via scan.
Disable transport retries for mail embeddings. On 429 wait under keep-alive for the requested delay bounded to 30 seconds and the endpoint retry count.
Resolve remaining messages and repeat the gate for every attempt. Interactive retries and probes still require E1.

Cut embedding text at `maxInputChars` without splitting surrogate pairs and mark truncated vectors. Store vectors, hashes and references without mail text.
Both HTML converters separate nonempty table cells with ` | `, break rows and respect block boundaries including caption, summary, legend, menu, hgroup, center, dialog and search. Re-embed on changed content hash.

### Identity and vector writes

Require account, symmetric Message-ID including absence, and fingerprint. Include folder for location keys.
Apply consistently to resolution, copy probes, scope matches, job and projection keys, attachment deduplication and vectors.
Never enumerate unchosen folders. For a known Message-ID, query account headers for that ID only. Record copies on search and read only if the probe sees the message's numeric ID in its folder in the same session.
Absent `copies` means unprobed. Zero means unobserved, permanently ambiguous or missing, never repaired from a surviving twin.
Only fresh listing and probe on rebuild can reissue it. Follow moves only with one original copy and one account match.
Without Message-ID record no count and search only the original folder. A miss there is ambiguous unless the folder is gone.
Retain ambiguous vectors. Index a moved message afresh if still in scope. Refuse unresolved refs in chat and filter too.

**Vector-store writes are conditional.** Prefix message keys with provider, model, dimensions and revision. Never cross spaces during re-key.
Use `VectorStore.replaceIf` for application writes. Compare every source and destination version (space, hash, complete metadata including timestamp, or null for absence)
and apply removes and puts in one transaction or return `conflict`. Reserve blind writes for tests and housekeeping.
Observe each ID on first encounter, original before reading mail and resolved as soon as known. Expect those versions for all targets and stale IDs.
Keep newer records and count conflicts as skipped. Refresh reused refs conditionally. Move unchanged values and hash with current metadata atomically before counting reuse.
On re-key conflict reconsider once from fresh reads. Leave changed sources alone. Keep a destination that appeared and drop only the unchanged source.
On schema upgrade from v2 to v3 clear vectors and selections and reset index checkpoints and progress in the upgrade transaction.
Advance epochs and preserve total, scope, limit and status. Reprocess interrupted work. Finished jobs stay finished with zero progress.

### Semantic search and the index scan

**S1.** Use only `ModuleContext.search` (`SearchAccess` with search, coverage and openSetup). Pages require `createRemoteSearch` over trusted `tbas.search.*`; in the background a module's search answers `denied` and sends nothing.
Keep providers, vectors and job stores in the background. Return only displayable hit data, never bodies or vectors.

**S2. A search is bound to ONE embedding space.** Reject foreign senders, clearing, blank queries, text over 2,000 characters and supplied limits outside integer 1–50.
Require fresh interactive `search_semantic` authority and mail permission. Recheck mutable conditions after waits and mail permission after embedding before headers.
Show provider, model, origin and path before sending and with answers. User action sends only query text to that destination without separate consent.
Bind displayed coverage and destination together to `searchSpaceKey` (provider, full endpoint with keyed query digest, model, revision and configured dimensions).
Without a displayed key explain and fetch it without sending. Reject mismatching keys, including empty keys, as `changed`.
Use `plannedSpace` locally. Unknown dimensions or zero vectors means no index and no probe. Pass expected destination before provider build and verify actual space before embedding.
Truncate queries on Unicode boundaries. Derive coverage and destination from the returned space. Check configuration again at assembly.
On change drop old display and refresh under the query generation. Destination-free no-index replies belong to the requested space.

Use the ID to send `tbas.search.cancel` on replacement and unmount. Return `timeout` on expiry and `failed` on reconciliation failure.
Run all query work under one 30-second deadline and ID-based page cancellation. Register for both clears before awaiting.
Check signal and clear observation before provider build and embed, after ranking, after reconciliation and at answer. Coverage also observes clear across reads.
Return `clearing` even after intervening release. Race uncooperative read-only waits. Settle owned work before answering.
Stop database-open waits on abort. Abort the IndexedDB transaction and check each record in both stores. Reject with `AbortError` carrying the reason as cause.
Stream one exact cosine pass over `vectors.bySpace` with stored norms and bounded top-k selection and ties by ID. Request at most 100 results from the store.
Work scales with vector count times dimension, selection memory with limit. Count active-account coverage with key-only counts on `vectors.byAccountSpace`; never load vectors to count. Filter by accounts, folders and refs. Reject unread and age filters. Apply those to hits.
Target mailbox slices of tens of thousands. Treat kernel timings as lower bounds. Never quote simulated store latency as a Thunderbird prediction.
Measured (`npm run bench:vectors`, 2026-12-14, Node 22.24, Linux arm64, 1 core): exact top-10 kernel over 10,000 vectors of dimension 768 takes 5.6 ms median; full table in `docs/architecture-history.md`.
Use the scored record's own metadata. Resolve then read headers with at most four workers. On first failure abort siblings, stop dequeueing and settle all before reporting failure.
Return subject, sender, date, score and resolved ref including copies. Missing and ambiguous hits carry a reason and no openable ref.

**S3.** Cancel previous queries on replacement and unmount. Only newest results and their own open outcomes survive.
Use mounted `GuardedMail.open` under `mail_open` and reconcile immediately before display. Show unresolved reasons and open nothing.
On failed or unanswered coverage show a read error and Retry, clear destination, hide setup and disable button and Enter until successful or unconfigured. Keep Retry through clearing.

**Coverage text is true.** Read stored jobs without enumerating mail. Use `VectorStore.countSpaces` for active and total counts in a single transaction.
Choose the newest queued or running existing-mail job in the active space, else newest existing-mail job there.
Report embedded plus reused capped by current active count against that job's total. Name a larger index count separately.
Show results and progress for running, cancelled and partial (paused, failed or done short). Complete requires done with full coverage and needs no notice.
With zero vectors show running progress if applicable, otherwise `reindex_required` for other spaces' jobs or vectors and `empty` otherwise.
Both show no hits and offer wizard setup. A running job offers no setup. With vectors alone show `new_mail_only`, active count and Index existing mail.

**S4.** Run one `IndexScanner` via `index-scan` every 30 minutes and when due at wake. Require free latch, mail grant, vectors and fresh `index-job` read authority revoked at end.
Read headers only, up to 200 vectors in pages of 25. Bound all waits including permission and lookup by a 20-second deadline signal.
Persist only the last completed vector ID in `index-scan` after each page and at deadline under the gate. Wrap at end and replay interrupted pages.
Retry a cut record next run unless first, then advance as unresolved. Report progress on deadline. In both scan forms retain and advance past resolution errors as unresolved.
Cancellation, clearing, revocation and permission loss end the run. Conditionally delete confirmed missing records only at observed versions. Re-key proven moves.

**Retention of other spaces.** Only explicit Remove old index, Clear index or Clear all removes retired spaces as a group.
`IndexMaintenance` uses provider, model, revision and effective dimensions (configured or cached). Unknown dimensions keep all lengths of that model active.
Show retained count and removal only with the active key from the same `index-stats` reply. Require a trusted request with `expect` or reject as invalid.
Refuse during clear and abort on clear. A changed key means stale and no deletion. Recheck per page, stop on change, report prior removals and condition every delete.

## Defect checklist

Review every change against these classes. Check residual rules at the call site when a primitive cannot decide them.

| Class | Risk | Primitive or residual rule |
|---|---|---|
| (i) | Premature execution | Hold jobs until the onboarding commit. Persist deliveries before sending. |
| (ii) | Suspension loses progress | Use JobRunner checkpoints and wake alarms. Use keep-alive during bounded long waits. |
| (iii) | Stale async writes | Compare the observed epoch or revision in the update. |
| (iv) | Old render wins | Advance render, poll and query generations. |
| (v) | Folder overreach | Enumerate only scope. Permit targeted Message-ID header lookup. |
| (vi) | Blocked cancellation | Use OperationScope deadlines and untilAborted even inside locks and barriers. |
| (vii) | Authority changes before effect | Recheck at IndexRuntime and transport gates. Bound the location gap to the documented round trip. |
| (viii) | Misleading status | Show committed outcomes, actual coverage and clear reason. |
| (ix) | Optimistic UI survives failure | Restore unsuperseded edits or reload persisted state. |
| (x) | Unchecked resend | Repeat E1 and applicable E2 checks on retries, resumes and redelivery. |
| (xi) | Mutable identity | Exclude learned dimensions from job IDs. Use stable message and space keys. |
| (xii) | Retrospective consent | Capture per-subscriber authority at arrival and check again at use. |
| (xiii) | Divergent paths | Share hosts, runner, dispatcher and indexing facade across callers. |
| (xiv) | Unvalidated grant | Validate at the narrowest boundary before constructing origins or permission patterns. |
| (xv) | Partial commit | Use atomic updates, replaceIf and one onboarding storage write. |
| (xvi) | Failed rollback or missed recovery | Persist previous state, arm wake, attempt all restores and report incomplete recovery. |
| (xvii) | Hidden destination or exposed secret | Display all binding fields with redaction and keyed fingerprints. |
| (xviii) | Superseded work | Cancel replaced jobs, protect later edits and release unused grants under lock. |
| (xix) | Partial identity match | Require symmetric Message-ID evidence and fingerprint across all keys. |
| (xx) | Unowned settings writes | Write only displayed, owned fields with expected status, signature or revision. |
| (xxi) | Concurrent overwrite | Compare observed versions inside each transaction or serialize writers. |
| (xxii) | Missed transient state | Observe ClearLatch generations across waits, including pagination and queues. |
| (xxiii) | Token detached from evidence | Render snapshots together. Record only same-session observations. |
| (xxiv) | Inferred deletion or identity | Require bound user approval or direct evidence. Never infer from counts or surviving copies. |

## Orientation for new readers

This part is not normative and is outside the 300-line budget. It gives the map an agent needs before the rules above make sense.

### Ports

The ports are the interfaces in `src/domain/`: models (`ModelClient`, `AgentRuntime`), search (`EmbeddingProvider`,
`VectorStore`, `ResultView`), storage (`RecordStore`, `JobStore`), mail (`MailAccess`, `MailActions`, `MailIdentityResolver`,
`MailSelection`, `NewMailSource`), MCP (`McpClient`), policy (`ExecutionPolicy`, `UserConfirmation`), UI host (`UiHost`) and
platform (`PermissionGate`, `SettingsStorage`, `Clock`, `Scheduler`, `Logger`). Domain and application code depend only on these;
no SDK, IndexedDB or `browser` type appears in a port signature, and `npm run check:deps` enforces the layering.

### Composition

`src/composition.ts` is the only file that imports adapters. `compose()` builds the background composition for the event page
(`src/background/index.ts`), which owns every listener, the job runner, the stores and every network send; `compose({ role: "page" })`
builds a page composition for the Space, the toolbar popup, settings and onboarding, with read-only records, refused model and
agent paths, and a fetch that refuses (E3'). Pages reach the background through trusted runtime messages. The file's header lists
where each egress and consent invariant is wired.

### Module registration

Each reference module has one `// <module:ID>` block in the composition root that imports its factory and pushes it onto the
factory list. `ModuleHost.instantiate` calls each factory with a `ModuleContext` and registers the returned `ModuleRegistration`
(`src/application/module-registration.ts`) atomically: views, popup views, inline insights, menus, settings sections, tools,
workflows, jobs, new-mail subscribers, page requests and lifecycle hooks. Authority is bound at each dispatch and revoked when it
ends. [customization.md](customization.md) shows how to add and remove one.
