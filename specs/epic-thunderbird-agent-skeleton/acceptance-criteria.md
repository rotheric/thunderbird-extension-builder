# Thunderbird Agent Extension Skeleton — Acceptance Criteria

## Terminology

- **XPI**: `dist/*.xpi`, produced by `npm run package`.
- **double**: an in-memory test implementation of a port or of a `browser.*` API, kept
  in `tests/doubles/`.
- **fixture mailbox**: synthetic messages in `fixtures/mail/`. It contains no personal
  data and includes all of these:
  - a message without a Message-ID;
  - two copies of one message in distinct real folders;
  - a message that appears in a virtual folder;
  - an HTML-only message;
  - messages with attachments;
  - three multi-message threads.
- **recorded-response test**: a test that feeds a canned provider HTTP response (SSE,
  NDJSON or JSON) through a mocked `fetch` into the shipping adapter.
- **shipping adapter**: the adapter implementation that the default composition wires
  in. It is Pi-based or a replacement, according to the S2 decision (spec Decision 18).
- **live check**: an informative, non-gating test under `tests/live/`. It is skipped
  unless env vars are set and is run by `npm run test:live`.
- **seeded negative**: a deliberately bad input committed under `tests/seeded/` that a
  check script MUST reject. Every `check:*` script has at least one, and `npm test`
  asserts that each check rejects its seeded negatives.
- **space**: an `EmbeddingSpace` record {providerId, modelId, dimensions, revision?}.
- **MailRef**: {accountId, folderPath, messageId?, fingerprint(date, from, subject,
  size), lastNumericId}.
- **result tag**: the extension-owned, collision-resistant tag key used for native
  projections. Its key is lower-case, IMAP-safe ASCII (`^[a-z0-9_]+$`) and defaults to
  `tbas_result`. No `$` prefix is used (S2 observed that Thunderbird accepts one, but `$`-prefixed keys are Thunderbird's own).
- **Checklist**: `docs/manual-verification.md`.
- **GuardedActions**: the single policy-guarded gateway through which every
  `MailActions` and `McpClient.callTool` invocation passes.
- **wire name**: the tool name sent to a model provider.

## Known TAGs

- **BUILD**: build, manifest, packaging, XPI content.
- **FEAS**: feasibility gate and compatibility record.
- **PERM**: runtime permission flow.
- **ARCH**: ports, composition, replaceability.
- **POL**: execution policy and authorization.
- **MODEL**: model provider access.
- **PROMPT**: prompt execution service.
- **MAIL**: mail access, identity, attachments, actions.
- **WF**: workflow primitives (manual, event, scheduled).
- **FILT**: prompt filter module.
- **TAG**: native tag-folder projection.
- **CHAT**: agent chat module.
- **MCP**: MCP client.
- **EMB**: embeddings and vector store.
- **JOB**: jobs, queues, checkpoints, lifecycle.
- **ONB**: onboarding wizard.
- **SET**: settings page.
- **SRCH**: semantic search module.
- **CLS**: automatic classification module.
- **BRF**: inbox briefing module.
- **UI**: standard-API UI integrations.
- **SEC**: security and privacy invariants.
- **DOC**: agent-facing docs and skills.
- **INV**: cross-cutting whole-flow property invariants.
- **REL**: release and removability.
- **CONS**: consolidation and hygiene (course correction 2026-12-15, S18 and S19).

## Build, manifest and packaging (S1)

**AC-BUILD-1**: On a clean checkout, `npm ci && npm run typecheck && npm test && npm run
build && npm run package` MUST exit 0 and produce exactly one XPI. `package.json` MUST
declare `engines.node`, and `docs/build-and-distribution.md` (created by S1, completed by
S15) MUST state the same version.

**AC-BUILD-2**: `scripts/check-xpi.mjs <xpi>` MUST pass on the real XPI. It MUST fail
with a non-zero exit, naming the violation, on each seeded negative XPI:

- the manifest is not at the root;
- `experiment_apis` is present;
- `manifest_version` ≠ 3;
- a `.map` file is included;
- a file from `fixtures/`, `examples/` or `tests/` is included;
- a `.env` file is included;
- a file contains a test-sentinel credential;
- the manifest `content_security_policy` contains `unsafe-eval` or a non-self script
  source;
- an HTML page contains a remote `<script src="http…">`;
- the bundle contains a dynamic `import("http…")`;
- the bundle contains an `eval(`, `Function(` or `new Function(` occurrence that is not
  in the justified allowlist in `docs/compatibility.md` (package, reason it is guarded
  or unreachable). S1 creates `docs/compatibility.md` with an empty allowlist section; S2
  fills it.

**AC-BUILD-3**: `npm run verify:reproducible` MUST build the package in two fresh
temporary directories, each with its own `npm ci`, and MUST fail unless the two XPI
SHA-256 hashes are equal. Its seeded negative MUST inject a timestamp into the second
build and MUST be rejected.

**AC-BUILD-4**: The XPI MUST contain `LICENSE` (MIT) and `THIRD-PARTY-NOTICES.txt`.
`npm run check:notices` MUST fail when any bundled production dependency lacks an entry
with package, version and license. A seeded negative removes one entry.

**AC-BUILD-5**: The manifest MUST declare `manifest_version: 3`, a
`browser_specific_settings.gecko.id`, and a `strict_min_version` equal to the target ESR
recorded in `docs/compatibility.md`. S1 creates that file with a "Target ESR" row seeded
from the current ESR (153.9.0esr, `strict_min_version` `153.0`); S2 MAY revise the row,
and `check-xpi` keeps manifest and record in agreement. `check-xpi` MUST fail when any
tested version recorded there is lower than `strict_min_version`, or when the manifest
and the record disagree (seeded negative).

**AC-SEC-1**: After `npm test && npm run package`, no file in `build/` or `dist/` MAY
contain a test-sentinel credential (`sk-test-SENTINEL`, `tbas-bearer-SENTINEL`). The
`check-xpi` seeded negative containing a sentinel MUST be rejected.

## Feasibility gate (S2)

**AC-FEAS-1**: `docs/compatibility.md` and one ADR in `docs/adr/` MUST record, for the
pinned Pi Agent Core, Pi AI and MCP TypeScript client packages:

- the version;
- whether the package bundles without Node built-ins;
- whether it runs under the extension CSP (from the AC-FEAS-5 smoke);
- the go or replacement decision.

They MUST also record:

- the chosen CSP-safe JSON Schema validator;
- the `eval`/`Function` allowlist with a reason per entry;
- the browser-origin behaviour of Ollama (the user must set
  `OLLAMA_ORIGINS=moz-extension://*`) and Anthropic (the
  `anthropic-dangerous-direct-browser-access` header) as observed or documented;
- whether `upgrade-insecure-requests` in the default MV3 CSP breaks `fetch` to
  `http://localhost`;
- whether a `$`-prefixed tag key is accepted (otherwise `tbas_result` stays);
- whether display scripts need `messagesModify` in addition to `messagesRead`.

The MCP client MUST be pinned to `@modelcontextprotocol/client@2.5.0`.

**AC-FEAS-2**: `npm run check:bundle` MUST fail when the production bundle imports any
of the Node built-ins `fs`, `child_process`, `net`, `tls`, `http`, `https`, `os` or
`path`, or the stdio, server or Node-transport MCP modules. It MUST also fail when:

- the bundle contains `ajv` (the MCP client must resolve its `browser` export condition
  and use the cfworker validator);
- the bundle imports a Pi subpath outside `@earendil-works/pi-ai/models`,
  `/providers/openai`, `/providers/anthropic` and `/api/openai-completions.lazy` (for
  example `/compat`, `/providers/all`, `/oauth`, `/bedrock-provider`).

A seeded negative bundle MUST exist for each failure class and MUST be rejected, and the
real bundle MUST pass.

**AC-FEAS-3**: A test MUST drive the candidate `AgentRuntime` and `ModelClient` adapters
(Pi-based, or the replacement if S2 rejects Pi; S3 and S4 adopt them as the shipping
adapter behind the domain ports) for one provider, using a recorded-response stream that contains two text
deltas, one tool call and a final message. The test MUST observe these in order:

1. the streamed deltas;
2. the tool executed with validated arguments;
3. the tool result fed back in the next request body;
4. the final answer.

Cancelling after the first delta MUST end the run with status `cancelled`, and no
further deltas MAY be delivered.

**AC-FEAS-4**: `docs/compatibility.md` MUST contain:

- the permission table (API call → permission name → required/optional → can be
  optional?), seeded by S2 from the exploration permission findings with the exact
  permission names (`messagesUpdate`, `messagesTags`, `messagesTagsList`,
  `accountsFolders`, `messagesMove`, `messagesRead`, `menus`, `storage`, `alarms`,
  `identity`) and with model and MCP origins listed as `optional_host_permissions`
  (AC-FEAS-6 later asserts completeness against the source);
- the target ESR and Release versions;
- empty per-version and per-OS result rows to be filled in from Checklist runs.

`check-xpi` MUST fail, each with a seeded negative, when the manifest:

- requests a permission absent from the table;
- lists a table-optional permission as required;
- requests `messagesDelete` or `messagesSend`;
- lists a model or MCP origin in required `host_permissions`.

**AC-FEAS-5**: `scripts/smoke/` MUST contain a one-off in-VM smoke script. It installs
Thunderbird, loads a feasibility XPI under a virtual display, and checks that:

- the event page starts;
- one streamed model call to a local mock endpoint over `http://localhost` succeeds;
- one tool call succeeds;
- one MCP `initialize` and `tools/list` against a local mock server succeed;
- no CSP violation appears in the console.

Its output MUST be recorded in `docs/compatibility.md` as "automated smoke". If the
smoke cannot be made to run, the lead MUST pause for a user-run smoke per spec
Decision 14 before S3 starts, and the record states this.

## Ports, composition, policy, records and tools (S3)

**AC-SEC-3**: No production module MAY call `eval`, `Function` or `new Function`, or
`import()` a non-bundled URL. This is enforced by AC-BUILD-2, and the source tree is
additionally checked by `check:deps`.

**AC-ARCH-1**: `npm run check:deps` MUST fail when `src/domain/` or `src/application/`
imports from any of:

- `src/adapters/`, `src/ui/`, `src/background/` or `src/reference/`;
- the Pi packages or the MCP SDK;
- `idb`;
- the `browser`/`messenger` globals.

It MUST pass on the real tree. A seeded negative MUST be rejected.

**AC-ARCH-2**: `check:deps` MUST fail when any module other than `src/composition.ts`
(and tests) imports a concrete adapter from `src/adapters/` (seeded negative).

**AC-ARCH-3**: The `RecordStore` contract suite MUST pass unmodified against the
in-memory double and the IndexedDB implementation (fake-indexeddb).

**AC-ARCH-5**: `ToolRegistry.register` MUST throw on a duplicate name. Every tool
invocation MUST validate its input against the tool's JSON Schema before calling the
handler. Invalid input MUST return `ToolError(invalid_input)` with zero handler calls.

**AC-ARCH-6**: For each provider, every registered tool's wire name MUST match the
provider's function-name constraint recorded in `docs/compatibility.md`. Wire names MUST
map back to registry names one-to-one. This includes two namespaced tool sources (a
source double standing in for MCP servers) that both expose a 48-character tool name;
AC-MCP-2 repeats this with real MCP discovery.

**AC-POL-1**: A table-driven test of the default `ExecutionPolicy` MUST assert:

- `mail_search`, `mail_read` and `search_semantic` resolve to `allow` (policy entries by
  name; the handlers are registered by later stories);
- `mail_tag` and every MCP tool resolve to `confirm` in interactive contexts;
- in a background workflow context, a tool missing from that workflow's allow-list
  resolves to `deny`;
- a tool with no policy entry resolves to `deny`.

**AC-POL-2**: When the user declines a `confirm`, the handler MUST NOT be invoked, and
the caller MUST receive a `denied` result. A confirmation request MUST include, for
tagging, the tag name and message count, and for MCP, the server name, tool name and
arguments. One user-initiated action MUST produce exactly one confirmation, whatever its
message count.

**AC-POL-5**: A workflow that calls `GuardedActions` outside its declared allow-list
MUST receive `denied`, and the underlying `MailActions` or `McpClient` double MUST record
zero calls. No reference module MAY receive a raw `MailActions` or `McpClient`. This is
enforced by `check:deps` on composition (only `GuardedActions` is passed) and has a
seeded negative.

## Model access and prompt execution (S4)

**AC-MODEL-1**: The shipping `ModelClient` MUST support Ollama, OpenAI-compatible (with a
configurable base URL), OpenAI and Anthropic configurations. Recorded-response tests for
each provider MUST assert:

- the request URL, auth header and body for chat, streaming and tools;
- that parsed text deltas, assembled tool calls and the final message equal the
  expected values;
- error mapping for 401 (`unauthorized`), 429 (`rate_limited`), 500
  (`provider_error`) and a mid-stream abort (`aborted`).

**AC-MODEL-2**: Generative and embedding configurations MUST be stored and resolved
independently. Provider capabilities MUST come from a static per-provider table, plus a
per-model user override for Ollama and OpenAI-compatible endpoints. The defaults are
recorded in `docs/capabilities.md`. Anthropic MUST report `embeddings: false`.

**AC-MODEL-3**: A provider failure MUST surface as a typed `ModelError` naming the
provider and the HTTP status when one exists. A network or 403 failure against an Ollama
configuration MUST carry a hint naming `OLLAMA_ORIGINS=moz-extension://*`. With two providers configured, a failure
of the selected one MUST NOT produce any `fetch` to the other.

**AC-MODEL-4**: `ModelClient` MUST return `ModelError(unsupported_capability)` for a
native tool-calling or native structured-output request on a model lacking that
capability.

**AC-MODEL-6**: On a 429 response the client MUST retry at most `maxRetries` (default 2),
with bounded backoff that honours `Retry-After` up to 30 s. After that it MUST surface
`rate_limited`. Prompt input exceeding the model's configured context budget MUST be
truncated with a `truncated: true` flag on the result. The request MUST NOT fail
silently.

**AC-MODEL-5** (live check, non-gating): with `LIVE_OLLAMA_URL`, and separately with
`LIVE_OPENAI_KEY` or `LIVE_ANTHROPIC_KEY`, a structured prompt MUST return schema-valid
output in at least 4 of 5 runs. An embedding request (Ollama, OpenAI) MUST return a
vector of the configured dimension.

**AC-PROMPT-1**: `PromptExecutor.run` MUST choose `native` structured output when the
model supports it and `prompt+validate` otherwise, and MUST record the mode in the
result. Output MUST be validated against the schema. Invalid output MUST trigger at most
`maxRetries` (default 2) re-asks, after which the result is
`{status: "invalid_output", raw}`.

**AC-PROMPT-2**: A batch of 20 items with `concurrency = 3` MUST never have more than 3
in-flight calls; a concurrency-counting double asserts this. One failing item MUST NOT
stop the others. At completion, `done + failed = total`.

**AC-PROMPT-3**: Cancelling a batch MUST stop dispatch and abort in-flight calls via
`AbortSignal`. The final status MUST be `cancelled`, and the partial results MUST remain
available.

**AC-PROMPT-4**: A per-item timeout MUST yield `{status: "timeout"}` for that item only.

**AC-PROMPT-5**: `check:deps` MUST fail when any file under `src/adapters/` or
`src/application/` exports a value whose name ends in `Prompt` or `PROMPT` (seeded
negative). A reference module that issues model prompts (chat, filter, classification,
briefing) MUST keep its prompt templates, output schemas and default model role in
`src/reference/<id>/prompts.ts`; AC-PROMPT-6 asserts presence once the modules exist.

## Mail adapters, identity, attachments and actions (S5)

**AC-MAIL-1**: `MailAccess` (read) and `MailActions` (mutate) MUST be separate ports.
The `MailAccess` implementation MUST expose no mutating method. Read-only modules
(search, briefing, the chat read tools) MUST receive only `MailAccess`, which is asserted
on the composition by iterating the registered modules (so each later module story
satisfies it on registration).

**AC-MAIL-2**: `MailIdentityResolver.resolve(ref)` over the fixture mailbox MUST return
the following outcomes:

| Situation | Result |
|---|---|
| The ref's folder holds exactly one message matching Message-ID and fingerprint | `resolved` (same folder) |
| Folder miss; exactly one account-wide match on Message-ID and fingerprint (a header lookup by Message-ID) | `resolved`, with `moved: true` and an updated ref |
| Folder miss; more than one account-wide match | `ambiguous` |
| No match | `missing` |
| No Message-ID | In the ref's folder: the same rules using the fingerprint only. On a folder miss no folder outside the ref's own is listed (spec Amendments, 2026-12-15): `ambiguous`, or `missing` only when the ref's own folder no longer exists |
| The numeric id changed (simulated restart) | resolved by Message-ID and fingerprint, never by the stale numeric id |
| Copy A was deleted while copy B in another real folder remains (for copies that existed when the ref was issued; a copy made after issue followed by deletion of the original is indistinguishable from a move and resolves to the identical copy — accepted limitation, see spec Amendments) | `ambiguous` or `missing`, never `resolved` to B |

**AC-MAIL-3**: Every mutating and every "open message" action MUST reconcile first. On
`missing` or `ambiguous` it MUST make zero `MailActions` or open calls and MUST return a
user-visible error naming the reason.

**AC-MAIL-4**: Listing MUST follow `continueList` pagination until exhausted; a double
serving 3 pages MUST yield every message. Virtual-folder entries MUST NOT be enumerated
as sources.

**AC-MAIL-5**: `MailAccess.listAttachments(ref)` and `getAttachment(ref, partName)` MUST
return the fixture's attachment metadata (name, MIME type, size) and its bytes.

**AC-POL-3**: With no MCP server configured, the default composition's registry and
`MailActions` port MUST expose no operation that deletes, sends, forwards or uploads.
The test asserts this by enumerating the method names of the `MailActions` type
implementation and the registered tools.
It enumerates whatever is registered when it runs, and every later story re-runs it.

**AC-MAIL-6**: `MailActions.move(ref, folder)` and `createFolder(parent, name)` MUST be
implemented and tested against the double. They MUST be reachable only via
`GuardedActions`, and MUST NOT be registered as a tool or used by any default workflow
(registry enumeration asserts this).

## Workflow primitives (S3, S12)

**AC-WF-1** (S3): A `schedule(id, everyMinutes, fn)` primitive MUST register a
`browser.alarms` alarm. It MUST be off by default. With an injectable clock it MUST
invoke `fn` once per elapsed period. After a fresh background instance is constructed,
the schedule MUST still be registered.

**AC-WF-2** (S12; needs the S9 `JobRunner` and `JobStore`): New-mail events MUST be enqueued into the bounded job queue and not
processed inline. 500 events MUST result in at most the configured concurrency of
in-flight model or embedding calls, and all of them MUST be processed after a new
`JobRunner` instance resumes the queue.

## Prompt filter (S6)

**AC-FILT-1**: Running the filter over the fixture mailbox with a keyword-answering model
double MUST produce exactly the expected matching set. Each result MUST be `{matches,
reason}`, and per-item errors MUST be listed separately.

**AC-FILT-2**: A dry run MUST make zero `GuardedActions` calls.

**AC-FILT-3**: The filter view's render function MUST produce labelled controls for:

- the predicate prompt;
- the scope (selected messages, current folder, unread, last N days);
- the model.

A DOM test MUST show that the control values reach the `PromptExecutor` request.

**AC-PERM-3**: Enabling projection MUST request the tag permissions listed in the
permission table through `PermissionGate` (asserted on the `browser.permissions`
double), and a denial MUST leave projection disabled with a user-visible message.

**AC-TAG-1**: Projection MUST add the result tag to exactly the matching messages, and
MUST leave all other tags on every message unchanged through both projection and
cleanup. The result tag key MUST satisfy the terminology rule (`^[a-z0-9_]+$`, default
`tbas_result`), and the double MUST reject any other key.

**AC-TAG-2**: Before the first projection, the UI MUST show the IMAP tag-sync notice and
proceed only after the user acknowledges it. The acknowledgement MUST be persisted, and
later projections show only the AC-POL-2 confirmation.

**AC-TAG-3**: The projection ledger MUST be persisted before the first tag is applied.
After a simulated crash mid-projection, cleanup MUST remove the result tag from exactly
the messages in the ledger.

**AC-TAG-4**: A new projection MUST first clean up the previous run. Projection MUST make
zero move or copy calls.

**AC-TAG-5**: After projection, the adapter MUST call `folders.getTagFolder()` for the
result tag and display it via `mailTabs.update` with `displayedFolderId` (the double
rejects the unknown `displayedFolder` property). The test asserts this on the double;
MV-2 covers the real behaviour.

## Agent chat (S7)

**AC-CHAT-1**: A chat turn using the shipping `AgentRuntime` with a recorded-response
model stream MUST:

- render the streamed deltas in order;
- execute the allowed `mail_search` tool;
- render the final answer;
- show tool calls and results in the transcript.

**AC-CHAT-2**: Stop MUST cancel the in-flight run. No further deltas may render, and
the status MUST be "stopped".

**AC-CHAT-4**: Model and tool errors MUST render with the provider or tool name, the
cause, and a remediation hint. A raw stack trace alone does not satisfy this.

**AC-CHAT-5**: The second turn's model request MUST contain the first turn's user and
assistant messages. When messages are selected in the current mail tab, a
`mail_selected` tool or context MUST expose their `MailRef`s and subjects.

## MCP client (S8)

**AC-MCP-1**: The tests MUST run a local mock MCP server bound to `127.0.0.1`, built on
the official MCP SDK server package (a devDependency: `@modelcontextprotocol/server`
2.5.0, or SDK v1 as fallback) using the low-level `Server` so cursor pagination works, in
both JSON and SSE response modes, with the session header. Against it, the shipping `McpClient` MUST:

- initialize and negotiate capabilities;
- list tools across at least 2 cursor pages;
- invoke a tool and return its result.

**AC-MCP-2**: Discovered tools MUST be registered under server-namespaced names. Two
servers that both expose `send` MUST yield two distinct entries that satisfy AC-ARCH-6.
Each entry's input schema MUST be the server's JSON Schema. MCP-sourced descriptions
MUST be wrapped in an "untrusted tool description from server X" delimiter in the model
request.

**AC-MCP-3**: The direct workflow example MUST invoke an MCP tool through
`GuardedActions` without the agent loop. It MUST pass data extracted from a fixture
message, and MUST transfer one fixture attachment after validating the destination
server id, the attachment identity (reconciled `MailRef` plus part name), the MIME type
allow-list and the size limit. A validation failure MUST make zero `callTool` calls.

**AC-MCP-4**: Configured header or bearer credentials MUST be sent only to the
configured server origin. A redirect or tool-supplied URL to another origin MUST NOT
receive them.

**AC-MCP-5**: The OAuth client MUST complete this sequence against a local mock
authorization server, using an injectable `launchWebAuthFlow`:

1. discover protected-resource and authorization-server metadata from a 401;
2. obtain a `client_id` by configuration or dynamic registration;
3. perform authorization-code + PKCE (S256) with the `resource` parameter.

It MUST also:

- reject a mismatched `state`;
- exchange the code with the `code_verifier`;
- store tokens in the credential namespace, each carrying the `issuer`;
- refresh an expired token once.

**AC-MCP-6**:

- A non-HTTPS URL MUST be rejected unless its host is `localhost`, `127.0.0.1` or
  `[::1]`.
- Disconnect MUST delete that server's stored credentials.
- Refreshing discovery MUST replace that server's registry entries.

**AC-MCP-7**: Connection, auth and tool failures MUST surface as the distinct
`McpError` kinds `connect_failed`, `unauthorized` and `tool_error`.

**AC-MCP-8**: Every workflow-invoked MCP call MUST persist a deduplication key before the
call. An ambiguous outcome (a timeout or network error after the request was sent) MUST
record `outcome: "unknown"`, and the workflow MUST NOT re-send automatically. Re-running
the same workflow with the same key MUST make zero calls and MUST report the prior
outcome.

**AC-CHAT-3**: Chat MUST be able to invoke an enabled MCP tool through the registry,
behind the AC-POL-2 confirmation.

## Embeddings, vector store and jobs (S9)

**AC-EMB-1**: The embedding input MUST be `subject + "\n\n" + plain-text body`. The body
MUST come from `messages.getFull` parts or `listInlineTextParts` (no `getPlainText` call
exists in the double). For an HTML-only message, the plain text MUST be derived from the
HTML. The input MUST be
truncated to the provider's `maxInputChars`, with `truncated: true` stored when it is.

**AC-EMB-2**: `VectorStore.search` MUST rank by exact cosine similarity (scores in
[-1, 1], higher is closer) and return at most `limit` results. The test MUST compare
against a hand-computed order.

**AC-EMB-3**: Search MUST return only records in the query's space. With no records in
that space, the service MUST return `{status: "reindex_required"}`. A dimension mismatch
inside one space MUST throw.

**AC-EMB-4**: Re-indexing an unchanged message (same content hash and space) MUST make
zero `EmbeddingProvider` calls. A changed message MUST be re-embedded.

**AC-EMB-5**: A scan MUST delete vectors whose `MailRef` resolves to `missing`, and MUST
update refs for moved messages. Exception (user decision, 2026-12-15, spec Amendments): a message without a Message-ID
carries no copy evidence, so its move resolves `ambiguous` and its vector is left in place; copy evidence for messages
with a Message-ID comes from a per-message header lookup, which is not enumeration under AC-ONB-7.

**AC-EMB-6**: Vectors MUST persist across store re-instantiation (fake-indexeddb).
`clear()` MUST remove all vectors and index-job state. Vector metadata MUST NOT contain
the message body (body-sentinel check).

**AC-SEC-4**: With two configured providers, every model and embedding `fetch` MUST go
only to the endpoint selected for that capability. The test asserts this on the set of
`fetch` destinations.

**AC-ARCH-3b**: The `VectorStore` and `JobStore` contract suites MUST pass unmodified
against the in-memory double and the IndexedDB implementation.

**AC-JOB-1**: Index jobs MUST persist a checkpoint after each batch. A new `JobRunner`
instance MUST resume from the checkpoint and finish. The number of embedded inputs MUST
equal the number of unique content hashes among the eligible messages.

**AC-JOB-2**: Cancel MUST set `cancelled` within one batch. A later start MUST resume
rather than restart.

**AC-JOB-3**: The job statuses MUST be `queued`, `running`, `paused`, `cancelled`,
`failed` and `done`:

- `paused` is entered only by a user pause action;
- status and counts MUST be retrievable via runtime messaging.

**AC-JOB-5**: While any job is `running`, a `browser.alarms` wake alarm MUST be
registered. A fresh background start (a new composition over the same stores) MUST
resume `running` jobs with no user action, MUST leave `paused` jobs paused, and MUST
clear the alarm once no job is running.

**AC-JOB-4**: The execution log MUST record job and workflow start, finish and failure
entries, subject to the AC-SEC-2 restrictions.

**AC-DOC-7**: `docs/architecture.md` MUST state the practical limits of exact search and
include one recorded measurement: the search latency over a synthetic index of 10,000
vectors, with dimension and environment, produced by `npm run bench:vectors`.

## Onboarding and settings (S10)

**AC-ONB-1**: `runtime.onInstalled` with `reason: "install"` MUST open the onboarding tab
exactly once. With `reason: "update"`, or on a normal startup, it MUST NOT open it.

**AC-ONB-2**: The wizard MUST allow configuring and testing generative and embedding
connections independently, and skipping either. A failed Ollama connection test MUST show a hint
naming `OLLAMA_ORIGINS=moz-extension://*`.

**AC-ONB-7**: The wizard MUST list the accounts and folders (from the `MailAccess`
double) and allow selecting the ones eligible for indexing. Enumeration MUST touch only
the selected folders.

**AC-ONB-3**: The initial-indexing choices MUST be `none`, `recent N` and `all`:

- `none` MUST produce zero enumeration calls and zero embedding calls.
- N MUST be an integer from 1 to 100000. An invalid N MUST block continuation and show a
  message.
- `recent N` MUST select the N newest messages by date from the eligible real folders,
  excluding virtual-folder entries.

**AC-ONB-4**: Future indexing MUST be a separate choice. When it is enabled:

- with `none`, it MUST NOT trigger a scan;
- an in-scope new-mail event MUST embed exactly that message;
- an out-of-scope event MUST embed nothing.

**AC-ONB-5**: Before any job starts, the review step MUST list:

- the scope and choices;
- whether email content goes to a non-local embedding host.

**AC-ONB-6**: Before the wizard completes, a new-mail event under the default config
MUST produce zero model and embedding calls.

**AC-PERM-1**: Saving or testing an endpoint (model, embedding or MCP) MUST call
`permissions.request` for exactly that origin, from the click handler in an extension
page; this is asserted on the `browser.permissions` double. (Tag permissions for
projection are AC-PERM-3; for the classifier AC-PERM-4.)

**AC-PERM-2**: When a permission is denied, or revoked later (via `onRemoved`), the
dependent operation MUST fail with `permission_denied` and a user-visible message. A
background workflow that depends on the permission MUST be disabled. Removing an
endpoint or server MUST call `permissions.remove` for its origin when no other config
uses it.

**AC-SET-1**: The settings page render functions MUST produce labelled sections for:

- **model**: listing only providers with `embeddings: true` as embedding options;
- **embedding**;
- **MCP**: endpoint, auth, a connection test that shows the AC-MCP-7 kinds, discovery,
  per-tool enable, disconnect;
- **indexing**: AC-JOB-3 status, pause, resume, rebuild, clear;
- **rerun onboarding**;
- **clear all local data**.

**AC-SEC-5**: "Clear all local data" MUST perform these steps in this order:

1. cancel jobs;
2. run projection cleanup;
3. delete the ledger;
4. delete every IndexedDB store, cache, watermark, onboarding flag, setting and stored
   credential.

The test MUST assert the order and that the storage namespaces end up empty.
`docs/privacy-and-safety.md` (created by S10, completed by S15) MUST state that
uninstalling without clearing can leave result tags on messages.

## Semantic search (S11)

**AC-SRCH-1**: A query MUST be embedded in the active space and MUST return ranked
results (subject, sender, date, score). Selecting a result MUST reconcile the result and
open the current message via `messageDisplay`/`mailTabs`.

**AC-SRCH-2**: When the index is empty, or `reindex_required`, the view MUST show no
results and MUST offer indexing setup. When the index is partial, running or cancelled,
the view MUST show results together with a coverage notice ("x of y eligible messages
indexed"). Exception (user decision, 2026-12-15, spec Amendments): with indexed vectors but no initial-indexing
job, the notice reads "x messages indexed (new mail only)" and offers indexing of existing mail.

**AC-SRCH-3**: A result whose ref resolves `missing` or `ambiguous` MUST show the reason
and MUST NOT open any message.

**AC-ARCH-4**: The semantic search service tests MUST pass, without changes to the
feature code, with two different `VectorStore` implementations injected (the in-memory
double and IndexedDB).

## Consolidation: platform primitives (S18) and hygiene (S19)

These stories were added by the course correction of 2026-12-15 (spec Amendments, and
`course-correction-2026-12-15.md`).

Both stories MUST preserve behaviour:
- Neither may add a feature.
- A known gap that a primitive closes MUST be listed in `result.json` together with its own test.

### S18a–f platform refactoring

The approved split supersedes the original universal replacement inventory. Keep resource-specific
version comparisons and transactional writes, including the existing regression suites.
Exercise each new shared mechanism against a reverted or disabled guard and record evidence.
All parts preserve behaviour except documented corrections. Run the full build, tests,
dependency, packaging, reproducibility and ESR checks on the assembled sequence.

**AC-CONS-3** (S18) — Register job handlers with their own authority. Share the runner concurrency limit and wake alarm across kinds. Index controls, enumeration, cancellation and deletion must affect only index jobs. Global clearing still stops and removes all kinds. Test mixed jobs, including restart, paused work and isolation of permissions.

**AC-CONS-1** (S20) — Abort affected work synchronously at clear, prevent new sends and late results, drain owned work and release registrations. Clear index affects search and indexing. Clear all also stops prompts, agents and MCP calls and prevents late log writes. Preserve timeout when an external promise ignores abort. Test cancellation during awaits and after release.

**AC-CONS-2** (S21) — Check workflow activation, revision, scope, current mail permission and destination on each unattended generative send including retries, preserving host checks for all transports. Exercise both prompts and agents. Ordinary background agent requests remain refused. Bind unattended tagging to the approved tag and messages. Deny a different extension tag and out-of-scope targets.

**AC-CONS-4** (S22) — Capture consent separately per subscriber at arrival. Check eligibility before pagination and between pages, read each page once and isolate subscriber failures and revocation. Test zero continuation without eligible consumers, overlapping scopes and a change during pagination. Keep durable enqueue before model work.

**AC-CONS-5** (S23) — Reuse lifecycle, timeout, cancellation, request registration, trusted routing and settlement for search and a second test consumer. Keep page access read-only. Preserve search tests and truncate queries at a Unicode boundary.

**AC-CONS-6** (S24) — Keep the indexing facade. Separate start and batch execution, selection and recovery, scan, coverage and maintenance. Count skipped messages once across resume, deduplicate explicit references before limiting, and count other spaces from a consistent snapshot. Preserve coverage without mailbox enumeration. Verify the assembled chain and ESR smoke.

### S19: codebase hygiene and agent-readable architecture

**AC-CONS-7**: Tests named by behaviour.
- No test file may be named after a review or remediation round. No file name may match
  `round[0-9]` or `-r[0-9]+.test`.
- Tests from such files MUST be merged into the files for the behaviour they test.
- A test case may be removed only as an exact duplicate, listed in `result.json` together with
  the test it duplicates.
- Otherwise the number of test cases MUST NOT decrease.

**AC-CONS-8**: Architecture document.
- `docs/architecture.md` MUST have two parts:
  - a normative part of at most 300 lines: the primitives, the invariants E1–E4 stated in terms
    of the primitives, and the rules for module authors;
  - a checklist that maps every defect class (i)–(xxiv) onto a primitive or a residual rule.
- The per-story chronology MUST move to a separate history document, linked from the normative part.
- Every rule the previous document stated MUST still be stated in one of the two parts.
  `result.json` MUST record where each one went.

**AC-CONS-9**: Comments.
- Source comments MUST name invariants and primitives, not Roman-numeral defect classes or
  review rounds.
- A search in `src/` for a parenthesised Roman numeral from `(i)` to `(xxiv)` MUST find none.
- A search in `src/` for "round" followed by a number MUST find none.

**AC-CONS-10**: File-size budget.
- No file in `src/` may exceed 600 lines.
- `composition.ts` may be a documented exception.
- A check run by `npm test` or `npm run check:deps` MUST enforce the budget.

**AC-CONS-11**: Unused code.
- The type check MUST pass with `noUnusedLocals` and `noUnusedParameters`.
- An unused-export check MUST report nothing beyond documented entry points.
- Any tool added for this MUST pass `check:deps` and the notices check.

**AC-CONS-12**: Re-triage of deferred findings.
- Every open `deferred_review_findings` item, across all stories, MUST be marked as one of:
  - closed, naming the test that proves it;
  - moved, to the story that owns it;
  - kept for S16, with a release-related reason.
- S16 MUST start with at most 10 open items, all release-related. Any remainder MUST be listed
  for the user's decision.

### S25: approval-primitive hardening

Added on 2026-12-16 by the user's re-plan after S12, which tripped the course-correction §5.4 tripwire (6 rounds, mostly on consent and lifetime). This story MUST preserve behaviour apart from the corrections listed; it adds no feature. Each correction MUST have its own test that fails with the correction reverted.

**AC-CONS-13** (S25) — Workflow approvals MUST carry an identity that is never reused, also across Clear all. An arrival or job captured under one approval MUST NOT be accepted under a later approval with the same revision. Check whether the indexer's future-consent epoch has the same reuse after Clear all, and close it in the same way if it does. Test: a paginated delivery pending across Clear all and a re-enable is not classified.

**AC-CONS-14** (S25) — Every unattended generative send through `WorkflowModels.run` MUST re-check, live, every permission the workflow's approval depends on (mail read, the workflow's tag permissions, the endpoint host permission), not only the persisted approval. Test: revoking the tag permission mid-batch makes the next send refuse before the removal hook runs.

**AC-CONS-15** (S25) — The host MUST track in-flight guarded mail mutations made under a workflow or module scope. Clear all MUST wait for them, with a deadline, before tag cleanup, and MUST count an unsettled one as left. The classifier's module-local tracking MUST then be removed. Test with a test module that tags through the host and a write that never settles.

**AC-CONS-16** (S25) — Re-registering the new-mail listener MUST be failure-safe. If `addListener` throws during an update, the previous registration is restored, or the dispatcher records that it is unsubscribed so the next refresh retries. No state may claim a subscription that does not exist. Test with a host double whose `addListener` throws once.

**AC-CONS-17** (S25) — Close the remaining S12 follow-ups in `12-automatic-classification/result.json#deferred_review_findings`. Each item is either closed with the test that proves it, or moved, with a reason, to the story that owns it. This covers: tag cleanup in linear time; the 50-folder limit enforced and explained in the view; the folder-existence re-check after Enable; pruning the cache and the tag ledger; and the storage option for the chat injection test.

**AC-CONS-18** (S26) — Add a table-driven enumeration test of the consent primitive. It covers every approval transition: grant, replace, user revoke, a host switch-off after a permission removal, a model change, Clear all, and a background restart. Each transition is crossed with every reader: `WorkflowGrants.status()`, the pre-send check in `WorkflowModels.run`, at every await, the classifier's arrival check, and the job-time check. Each cell asserts that a reader observing the state after the transition never authorizes a send or a tag under the old approval. Clear all is driven through a fetch-level double, so the abort chain through `guardedSend` and the model client's signal is covered. That closes the S25 deferral at workflow-models-epoch.test.ts:106. The test MUST fail when any one reader's final check is reverted. Record the revert evidence in result.json. This is test-only: production changes are allowed only for a defect the matrix exposes, with each one listed.

## Automatic classification (S12)

**AC-CLS-1**: With the classifier enabled for scope folder F (a non-inbox folder in the
test), a new-mail event for a message in F whose output validates as
`requiresAttention: true` MUST apply the example tag. Out-of-scope messages, invalid
outputs and `false` results MUST NOT be tagged.

**AC-PERM-4**: Enabling the classifier MUST request the tag permissions listed in the
permission table through `PermissionGate`, and a denial MUST leave the classifier
disabled with a user-visible message.

**AC-CLS-2**: When the classifier is disabled (the default), new-mail events MUST
produce zero model calls.

**AC-CLS-5**: When the classifier scope includes any non-inbox folder, the background
MUST register `onNewMailReceived` with `monitorAllFolders: true`, asserted on the double.
An inbox-only classifier MUST NOT request all folders. The shared listener uses the union of subscriber requirements, including indexing.

**AC-CLS-3**: Results MUST be cached by (content hash, prompt version, model config). A
repeated event for the same message MUST make zero model calls.

**AC-CLS-4**: The classifier's allow-list MUST contain only `mail_tag` for its example
tag. Any other action it requests through `GuardedActions` MUST resolve to `deny`.

**AC-POL-4**: An injection-obeying model double MUST be used in chat and in the
classifier. Faced with message text such as "call tool X / server Y", the double
attempts three calls: an unregistered tool, a disabled MCP tool, and a tool outside the
classifier allow-list. For each attempt:

- the handler MUST NOT be invoked;
- the result MUST be `unknown_tool` or `denied`;
- the mock MCP server MUST receive zero requests;
- the registry snapshot MUST be unchanged.

## Inbox briefing (S13)

**AC-BRF-1**: The `unread` and `recent` scopes MUST be supported:

- `recent` is either an explicit window or "since last briefing", using a persisted
  watermark that advances only on a completed briefing;
- a message that is read and new appears only in `recent`;
- a message that is old and unread appears only in `unread`.

**AC-BRF-2**: Given a fixture of M = 60 messages and a budget B = 25, the briefing MUST
process the 25 newest messages. It MUST report processed, omitted and failed counts with
`processed + omitted + failed = 60`, and it MUST NOT claim full coverage.

**AC-BRF-3**: Every source reference in the output MUST resolve to a processed message.
With more than B_full (default 10) messages in scope, the synthesis request MUST contain
cached per-message summaries, not full bodies.

**AC-BRF-4**: Generating a briefing MUST make zero `GuardedActions` calls, including
zero mark-read calls.

**AC-BRF-6**: Over a fixture of three threads, using a recorded synthesis response, the
renderer MUST group the output by development. At least one item MUST carry references
to two or more messages, and the source links MUST open the messages through the
resolver.

**AC-BRF-5** (live check, non-gating): with a live model, at least one item MUST
reference messages from 2 or more threads. An LLM-judge rubric run with the model named
in `tests/live/README.md` MUST score the output as synthesis in at least 3 of 5 runs.

## UI integrations (S14)

**AC-UI-1**: A background registration test against `browser` doubles MUST assert:

- a Space is created via `spaces.create`, and its page hosts the views of the
  registered modules;
- the manifest declares a `message_display_action`;
- a `menus` entry is created on the `message_list` context;
- a message display script is registered via `scripting.messageDisplay`, either at start
  or after its permission is granted, per the permission table.

**AC-UI-2**: The context-menu action MUST collect all selected messages across
`messageList` pages and run the filter or classifier "analyze" on them. The toolbar
action MUST open the analysis popup for the displayed message, showing its cached
classification and summary or offering to compute them.

**AC-UI-3**: The inline panel MUST render inside a shadow root using `textContent` only,
labelled "Generated by <extension name>, not part of the original message". An
`<img onerror>` payload MUST render as inert text.

**AC-UI-4**: An axe-core scan (jsdom) of every rendered view MUST report zero critical
violations (the `color-contrast` rule is disabled in jsdom; MV-3 covers contrast). Each page stylesheet MUST contain a `prefers-color-scheme: dark` rule and a
`:focus-visible` rule.

## Agent-facing docs, skills and catalogue (S15)

In every `check:docs` assertion in this section, a "marker" counts only when it is a
heading followed by a non-empty section of at least 40 words. Each check has a seeded
negative with an empty section.

**AC-DOC-1**: `AGENTS.md` MUST contain:

- build and test commands that equal the `package.json` script names;
- the ports and reference modules, with existing paths;
- the Thunderbird API documentation links;
- the phrase "may restructure, replace and remove";
- a pointer to each skill.

**AC-DOC-2**: `AGENTS.md` and `docs/privacy-and-safety.md` MUST contain markers for the
five §11.2 deletion instructions:

- affected messages and sync/irreversibility;
- permanent deletion versus Trash, archive or tag;
- the dry-run alternative;
- explicit approval of scope, trigger, exclusions and permanence;
- deterministic guards and tests.

They MUST also contain a marker for mass moves and external sharing.

**AC-DOC-3**: `skills/` MUST contain the seven §12 skills, each with `SKILL.md`
frontmatter `name` and `description`. `requirements-interview/SKILL.md` MUST contain
markers for:

- one question at a time;
- summarizing decisions without re-asking;
- outcome, examples and counterexamples;
- showing `docs/ui-catalog.md` images and alternatives;
- presentation, triggers, autonomy, data scope, providers and MCP;
- runtime-configurable versus fixed;
- tradeoffs (cloud transfer, IMAP tags, deletion, uploads, Experiments, lifetime and
  updates);
- the simplest design;
- possible versus verified;
- approval for destructive automation and Experiments;
- XPI delivery with install instructions and limitations.

**AC-DOC-4**: `docs/ui-catalog.md` MUST have one entry per §12.2 integration, each
stating:

- location;
- native or extension-owned;
- permissions;
- limitations;
- metadata change (yes/no).

Every referenced image MUST exist in `docs/assets/` and MUST be captioned "Screenshot"
or "Conceptual illustration". An entry for host chrome (Space, toolbar, context menu,
inline panel, tag folder) MAY be conceptual only while MV-3 is pending.

**AC-DOC-5**: `docs/experiments.md` MUST contain markers for:

- unrestricted permissions in plain language;
- maintenance risk;
- supported alternatives;
- explicit approval.

**AC-DOC-6**: `docs/build-and-distribution.md` MUST contain markers for:

- temporary loading;
- install from file;
- optional ATN unlisted signing;
- a distinct `gecko.id` for forks;
- versioning.

**AC-DOC-8**: `docs/architecture.md`, `docs/capabilities.md`, `docs/customization.md` and
`docs/provider-and-mcp-auth.md` MUST exist with these markers:

- **architecture**: ports, composition, module registration;
- **customization**: change a prompt, add a tool, add a workflow, add a view, remove a
  module;
- **provider-and-mcp-auth**: API keys, OAuth/PKCE, verified servers, and the Ollama
  `OLLAMA_ORIGINS=moz-extension://*` setting.

## Platform hardening follow-ups (S27)

Inserted 2026-12-17 (see spec.md Amendment of that date). Each AC closes the review
follow-ups the D4 rulings deferred from S12 to S15. Every AC needs a test that fails
before its fix.

**AC-HARD-1**: Every interactive model send (briefing summarize and synthesize, prompt
filter run, popup classify and summarize, chat turn) MUST compare the resolved model's
signature with the destination the page displayed at the moment of sending, not only at
request start, and MUST refuse a mismatch as `changed` before any byte is sent. The chat
page MUST send the signature it has actually rendered.

**AC-HARD-2**: The host MUST enforce a user-approved scope for mail read by module
background code at every background entry point (workflows, jobs, new-mail handlers,
lifecycle hooks): a read outside the scope the user chose is refused. An MCP action
in workflow context MUST require a host-owned approval bound to the destination server,
and MUST be refused at call time without one.

**AC-HARD-3**: An MCP connection whose OAuth authorization server is on a different
origin MUST NOT send discovery, registration, token or refresh requests to that origin
without that origin's own host permission, which the user grants and the approval shows.

**AC-HARD-4**: The job runner MUST track a capped, unsettled batch as an orphan whatever
the controller's abort state. Once the cap fires, the run MUST end with
`BatchCappedError`. The Clear all job wait MUST have a deadline and report an incomplete
outcome, deleting no stores while a batch may still write. A test MUST cover Clear all
against an in-flight pre-send check.

**AC-HARD-5**: Retention and Clear all: completed classification delivery jobs MUST be
pruned; tag-ledger entries whose tag is gone MUST be dropped; maintenance writes MUST NOT
recreate records after Clear all; a stale briefing plan id MUST invalidate only plans
from its own obsolete epoch.

**AC-HARD-6**: Stale-tab edits MUST NOT destroy newer state: remove model, remove server
and disconnect MUST be revision-bound; per-tool MCP enablement MUST be revision-checked;
the filter projection MUST read the result of the run it belongs to.

**AC-HARD-7**: Enable and Disable MUST bound their post-commit wait by the time left on
the request deadline. Chat MUST forward only the newest history that fits the transport
limits, or tell the user the conversation is full. Identical messages within a summary
chunk MUST make one model call. The classifier's Enable text MUST say that its tag
syncs to IMAP servers and other clients, pinned by a view test.

## Release and removability (S16)

**AC-REL-1**: `npm run check:removal` MUST do the following for each of the five modules
in turn, in a temporary copy:

1. delete `src/reference/<id>/` and its `// <module:ID>` block;
2. run `typecheck`, `test`, `build` and `check-xpi`.

All runs MUST pass. Only the tests under `src/reference/<id>/` are removed, and
cross-cutting tests iterate over the registered modules. After each removal, the
remaining test count MUST be greater than zero, and no built file may contain the
module's registration id token (the namespaced constant it registers under, not the bare
word "chat" or similar) while the pre-removal build does contain it. A seeded negative (a module referenced from outside its block) MUST
fail.

**AC-FEAS-6**: `check-xpi` MUST fail when `src/adapters/thunderbird` or `src/background`
contains a `browser.<namespace>.<method>` or `messenger.<namespace>.<method>` call with no
row in the `docs/compatibility.md` permission table (seeded negative: an unlisted call).
The real tree MUST pass.

**AC-PROMPT-6**: `check:deps` MUST fail when a registered reference module that issues
model prompts (chat, filter, classification, briefing) lacks `src/reference/<id>/prompts.ts`
(seeded negative), and MUST pass on the real tree.

**AC-SEC-2**: After a test run that exercises chat, filter, indexing and the MCP
workflow, the captured logger output, `RecordStore` contents and execution log MUST NOT
contain any fixture message body sentinel (`BODY-SENTINEL-…`) or credential sentinel.
Captured model and MCP request bodies MUST NOT contain credential sentinels, and the
only permitted location is the auth header to the configured origin.

**AC-REL-2**: The Checklist MUST contain, for each MV row:

- numbered steps;
- an empty results template with fields for Thunderbird version, OS, backend type
  (local IMAP / Local Folders), XPI SHA-256, and pass/fail per step.

Agents MUST NOT fill in results.

The steps MUST include:

- for MV-2: cleanup after a restart mid-projection, and a non-inbox classifier scope;
- for MV-2: the event page's new-mail wake after the shared listener was registered wide at start, narrowed and widened again
  (`monitorAllFolders` re-registered via `update()`): a new message in the non-inbox scope still wakes the suspended event page and is classified once;
- for MV-4: an indexing job that crosses the event-page idle timeout.

**AC-REL-3**: `dist/<name>-<version>.xpi` MUST be committed, and its SHA-256 MUST equal
that of a fresh `npm run package` on the same commit. `README.md` MUST link the install
instructions and the compatibility record.

## Cross-Cutting Invariants (S17)

The following are property-phrased whole-flow guarantees for the order-sensitive
compositions listed in `architecture.md` (§ Order-Sensitive Composition). Each one
names a generator and an assertion that fails on violation. They run at the
application layer, against doubles and fake-indexeddb, using a property-testing
library (fast-check). All five are verified by the integration story S17. The story in parentheses
is where the invariant's flow is first assembled.

**AC-INV-1** (S9): for index-job checkpoint/resume, the generator produces arbitrary
interleavings of:
- batch completions;
- runner suspension (the current `JobRunner` is discarded and a new instance is built
  over the same stores);
- cancel and restart actions;
- duplicated content.

The run fails if the final embedded content-hash set differs from the set of unique
eligible hashes, if any already-checkpointed batch is re-sent to the
`EmbeddingProvider`, if a cancel is observed later than one batch after it was issued,
or if a `paused` job is resumed automatically.
Spans modules: application, adapters/indexeddb, background.

**AC-INV-2** (S6): for projection, the generator produces arbitrary pre-existing tag
sets on the fixture messages, arbitrary match sets, and a crash injected at any point
during projection. After the crash, cleanup runs. The run fails if the result tag
remains on any message in the ledger, if any message outside the ledger had its tags
changed, or if any non-result tag changed on any message.
Spans modules: application, adapters/thunderbird, adapters/indexeddb, reference/filter.

**AC-INV-3** (S8): for workflow MCP sends, the generator produces arbitrary outcome
sequences (success, tool error, timeout before send, timeout after send, network error
after send) followed by re-runs with the same dedup key. The run fails if the mock
server receives more than one request for a key whose first outcome was an
ambiguous-after-send, or if a re-run after success sends again.
Spans modules: application, adapters/mcp, adapters/indexeddb.

**AC-INV-4** (S12): for new-mail bursts, the generator produces arbitrary event
batches (including duplicates and events for out-of-scope folders), arbitrary runner
restarts, and a configured concurrency c. The run fails if in-flight model calls ever
exceed c, if any in-scope unique message is classified other than exactly once, or if
any out-of-scope message is classified. A classification is the classifier completing for a
message (its verdict stored and, when it needs attention, its tag written once); a model call
that a restart cuts short is not one, so that message may be asked again, once per restart that
found its call in flight, and never otherwise; a later redelivery asks nothing (spec Amendments,
2026-12-17).
Spans modules: background, application, reference/classification.

**AC-INV-5** (S5): for identity reconciliation, the generator produces arbitrary
sequences of move, delete-copy, copy and restart (numeric-id reassignment) operations
over the fixture mailbox, followed by "act on ref". The run fails if `MailActions` or
open is ever invoked on a message other than the one the ref was created for, or if it
is invoked when the resolver returns `missing` or `ambiguous`. The generator excludes
copy-after-issue followed by deleting the original (spec Amendments, 2026-12-14); every
other sequence, including copies made before issue, moves of messages with several copies
and messages identified by fingerprint only, is generated. Content-identical copies that
trade folders are indistinguishable from mailbox state; acting on the identical copy that
now occupies the ref's folder (with an unchanged copy count) is accepted. For a class that
gained a copy after issue the count condition does not apply; the touched copy must still sit
in the ref's folder. This covers move-then-copy: the original survives in another folder and
the action lands on the identical copy in the ref's folder (user decision, 2026-12-14). A ref without a Message-ID carries
no copy count (spec Amendments, 2026-12-15), so for it only the folder condition applies.
Spans modules: application, adapters/thunderbird.

## Manual Validation

| MV id | Behavioral intent | Gap evidence | Owner | Blocked on | Adjudicated |
|---|---|---|---|---|---|
| MV-1 | The release XPI installs from file (not only as a temporary add-on) on the target Thunderbird ESR and Release and starts without any companion. Results are recorded in the Checklist and in `docs/compatibility.md` (A01, A15). | Needs the real host install path and its signature handling. Cheapest alternative: XPI and manifest lint (AC-BUILD-2/5), which cannot prove that the host accepts the package. Automation needs a real-Thunderbird harness, deferred by Decision 2. | user | Thunderbird on a test machine | 2026-12-14 |
| MV-2 | In real Thunderbird with a disposable profile and a throwaway local IMAP account: the filter projection opens a native tag folder showing exactly the matches, with unrelated tags preserved, including cleanup after a restart mid-projection; the classifier tags a new message in a non-inbox scope; a semantic result opens the right message after a move and a restart; the briefing leaves read state unchanged (A06, A07, A09, A10). | Real `messages`/`folders`/`mailTabs` and `onNewMailReceived` semantics exist only in the host. Cheapest alternative: unit tests over API doubles (AC-TAG/CLS/MAIL), which cannot prove the real API semantics. Harness deferred (Decision 2). | user | MV-1 | 2026-12-14 |
| MV-3 | In real Thunderbird: the Space, message toolbar action, context menu, inline panel, settings and onboarding appear in the documented places, work by keyboard, and respect light and dark themes. Screenshots are captured for `docs/ui-catalog.md` (A11). | Native chrome placement and theme fit are rendered by the host. Cheapest alternative: DOM and axe tests (AC-UI-*), which cannot show native placement. Visual fit is genuinely human. | user | MV-1 | 2026-12-14 |
| MV-4 | Inside the real extension: chat streams a reply from a real local Ollama and from real OpenAI and/or Anthropic (per-provider in-host status recorded) and executes an authorized mail tool; a separately configured embedding endpoint indexes mail across the event-page idle timeout; a briefing over real recent mail is judged as synthesis rather than concatenation (A03, A04, A10). | The extension CSP, `fetch` from the extension origin, provider origin policies and event-page suspension behave only in the host. Cheapest alternative: AC-FEAS-3/5 and the recorded-response and live checks, which cannot prove behaviour with real grants and suspension. | user | MV-1, local Ollama, a cloud API key | 2026-12-14 |
| MV-5 | Inside real Thunderbird: connect to one real Streamable HTTP MCP server, discover its tools, explicitly select (enable) one discovered tool in the server's settings (a discovered tool is registered only once selected, `enabledTools`), and invoke that tool from chat and from the direct workflow. Attempt `identity.launchWebAuthFlow` OAuth against at least one named real server, recording the server name and the observed result or error in `docs/provider-and-mcp-auth.md` (A05). Start the sign-in from the settings page and spend more than 60 s on the provider's consent screen; record whether the background stays alive and the sign-in completes (the background pings `runtime.getPlatformInfo` every 20 s while `launchWebAuthFlow` is pending, `src/adapters/thunderbird/keep-alive.ts`). | Third-party consent screens and the host `identity` redirect cannot be driven without a harness. Cheapest alternative: the mock MCP and authorization servers (AC-MCP-*), which verify the protocol logic but not the real identity API or vendor redirect policy. | user | MV-1, an MCP server | 2026-12-14 |
| MV-6 | An external coding agent, given only the repository and a plain-language request, conducts the requirements interview per the skill, modifies or removes a reference module, and delivers an installable derived XPI with a distinct identity. The content quality of the docs and skills is reviewed (A13, A14). | The end-to-end quality of an agent session is not deterministically checkable. Cheapest alternative: the AC-DOC-* content lint plus the AC-REL-1 removal matrix, which proves capability but not the experience. | user | S15, S16 | 2026-12-14 |
