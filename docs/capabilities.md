# Model capabilities

What each configured model can do, how the extension decides, and what it does when a capability is missing. The
defaults below are data: `tests/adapters/models/capabilities.test.ts` reads this table and fails when it disagrees with
the table in `src/adapters/models/capabilities.ts`. Change both together.

Generative and embedding models are configured **independently** (two stored configurations, two roles), and a
provider without an embedding API is never accepted for the embedding role merely because it can chat.

## Defaults

One row per provider. A capability that a model lacks is **reported** (`ModelError` of kind
`unsupported_capability`, before anything is sent); it is never silently simulated.

| Provider | Tool calling | Structured output | Embeddings | Context budget (tokens) | Max output tokens | Embedding input limit (tokens) |
|---|---|---|---|---|---|---|
| ollama | yes | yes | yes | 8192 | 2048 | 2048 |
| openai-compatible | yes | no | yes | 8192 | 2048 | 2048 |
| openai | yes | yes | yes | 96000 | 4096 | 8191 |
| anthropic | yes | yes | no | 160000 | 4096 | 0 |

- **Tool calling**: the request may declare `tools`; the response carries assembled `toolCalls`.
- **Structured output** ("native"): the provider itself holds the reply to a JSON Schema.
  - Ollama and OpenAI-compatible endpoints use Chat Completions `response_format: json_schema`; OpenAI uses the
    Responses API `text.format`; Anthropic uses `output_config.format` (`json_schema`) and never a forced tool.
  - **Per-model rule (Anthropic).** `output_config.format` is accepted by every model in Pi's Anthropic catalog (Fable 5.x,
    Mythos 5.x, Opus 4.5-5.5, Sonnet 4.6-5.5, Haiku 4.5/5.5), so the table's `yes` holds for all of them with no per-model
    exception. A forced `tool_choice` (`{type: "tool"}` or `any`) is not used: current Anthropic models (Opus 5.5, Sonnet 5.5,
    Fable 5.1/5.2, Mythos 5.1/5.2) answer it with HTTP 400. The schema is sent after the transform below.
  - **Anthropic schema transform** (`anthropicSchema`, `src/adapters/pi/payload.ts`), the way Anthropic's SDKs do it, from
    "Structured outputs > JSON Schema limitations" (platform.claude.com). The reply is always validated against the
    ORIGINAL schema (`PromptExecutor` does, and re-asks), so a constraint that is removed here is still enforced.
    - Removed, and written into the field's `description` as `{minimum: 0, maxLength: 5}` when the value is a scalar:
      `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`, `maxItems`,
      `uniqueItems`, `minItems` other than 0 or 1, a `format` outside `date-time, time, date, duration, email, hostname, uri,
      ipv4, ipv6, uuid`, a `pattern` with a backreference, lookaround or `\b`/`\B`. Removed without a note (the value is
      not a scalar, and it holds no schema): `minContains`, `maxContains`, `minProperties`, `maxProperties`,
      `dependentRequired`.
    - Passed through: an allowlist only, namely the keywords above that are kept (`properties`, `items`,
      `anyOf`, `allOf`, `$ref`, `$defs`, `definitions`, `enum`, `const`, `required`, `minItems` 0 or 1, the supported
      `format`s and `pattern`s), `type`, and the annotations `title`, `description`, `default`, `examples`, `$comment`,
      `$schema`, `$id`. Any other keyword (`x-...`, `readOnly`, `contentEncoding`, ...) means no native form: the transform does
      not guess what the provider does with a keyword it does not document.
    - Rewritten: `oneOf` becomes `anyOf` only when its branches are provably disjoint, that is, they differ by `type` (the
      JSON types do not overlap; `integer` overlaps `number`) or by `const`; `additionalProperties` becomes `false` on every
      object that declares `properties`.
    - No native form (the call fails `unsupported_capability` before anything is sent, and `PromptExecutor` redoes the item as
      `prompt+validate`): a root that is not an object; a recursive `$ref` (also mutual, or `#`); an external or missing
      `$ref` (found at every schema position, including under a property or definition that is named `default`, `enum`, ...);
      a map (an object with no declared `properties` that is not already closed: closing it would let the provider return
      only `{}`); `anyOf` beside other keywords; `allOf` over `$ref`/`anyOf`/`allOf` or with conflicting types; an `allOf` whose closed objects (its object branches, and its owner
      when that declares properties) do not all declare the same properties, since closing each one would make them unsatisfiable together
      (the classifier's schema takes this path); a `required`
      that names a key that is not in `properties`; an `enum` or `const` with a non-scalar member; a keyword that holds a
      schema the provider does not accept (`not`, `if`/`then`/`else`, `contains`, `patternProperties`, `propertyNames`,
      `dependentSchemas`, `unevaluatedProperties`, `unevaluatedItems`), since leaving it out would send a schema that says
      something else than the caller's; a `oneOf` whose branches are not provably disjoint; `prefixItems` (tuple schemas: it is not
      in the provider's documented list); and any constraint that closing the object makes unsatisfiable (`minProperties`
      above the number of declared properties, a `dependentRequired` entry that requires an undeclared key) when the object
      is not already closed.
  - **OpenAI Chat Completions and Responses** (Ollama, OpenAI-compatible, OpenAI) require an object root: any other root
    fails `unsupported_capability` before dispatch, with the same fallback. `strict` is off, so OpenAI's strict subset (every
    property required, `additionalProperties: false` everywhere) does not apply and the schema is sent as given.
  - `strict` is off, so an arbitrary schema is not refused for `additionalProperties`. Every reply is validated by the
    caller anyway.
  - Without it (`prompt+validate`), `PromptExecutor` prints the schema into the instructions, validates the reply and
    re-asks (at most `maxRetries`, default 2). The mode is recorded on every result. It is also the fallback: when a native
    request fails with `unsupported_capability` (for example the non-object Anthropic schema above), `PromptExecutor` redoes
    that item, and the rest of the batch, as `prompt+validate`, and the result's `mode` is the one it actually ran in. The same
    happens, once per item, when the provider refuses a native request with HTTP 400 (`invalid_request`: a schema or a
    parameter it will not take): the item is redone as `prompt+validate` and that request does not use up the re-asks; a 400
    on the redo is the item's failure. Only the refused item switches by default; the whole batch switches when the
    provider's message names the structured-output parameter (`output_config`, `response_format`, `json_schema`, `schema`),
    or once two different items were refused natively. The message is read for that classification only and is never
    logged (it can echo mail text). Any other failure is not redone.
- **Embeddings**: `ModelClient.embed` over `POST {baseUrl}/embeddings` (OpenAI's shape; Ollama serves it under `/v1`).
  Each input is limited by the table's `Embedding input limit` (tokens; a model's own input limit, not the generative
  context budget): OpenAI `text-embedding-3-*` accept 8191 tokens; Ollama and OpenAI-compatible default to a conservative
  2048 (a local model's real limit is whatever it was started with) and take a per-model override `embeddingInputLimit`.
  A longer input is cut to its head and the response is flagged `truncated`.
  OpenAI's endpoint takes a `dimensions` request; the others are checked afterwards: a vector whose length differs from
  the configured `dimensions` is a `provider_error`, never stored data. Anthropic reports `embeddings: false`.
- **Context budget**: the prompt budget in tokens. There is no tokenizer in the extension, so tokens are estimated at 3.5
  characters each (cautious for English and code). Part of the budget is reserved for the reply (`Max output tokens`).
  The local defaults are conservative on purpose (a local server's real window is whatever the user started it with); raise
  `contextBudget` for a model that has more.

## Per-model overrides (Ollama and OpenAI-compatible only)

Local and self-hosted models vary far more than the cloud ones, so a model configuration of kind `ollama` or
`openai-compatible` may carry `capabilities` (any of `toolCalling`, `structuredOutput`, `embeddings`, `contextBudget`,
`maxOutputTokens`, `embeddingInputLimit`) that replace the row above for that model, and a `contextBudget`. For example, a model that cannot call
tools: `{ provider: "ollama", model: "gemma3", capabilities: { toolCalling: false } }`. An override of the wrong type or an
impossible number is ignored. Overrides (and `contextBudget`) belong to the model id they were stored with: a request that
names another model id of the same provider (`PromptRunRequest.model`) gets the provider defaults.

The `openai` and `anthropic` rows are fixed: an override in their configuration is ignored.

## Failures

Every failure is a `ModelError` (`src/domain/model.ts`) naming the provider and, when the provider replied, the HTTP status.

| Situation | `kind` | Notes |
|---|---|---|
| HTTP 401 | `unauthorized` | |
| HTTP 403 | `forbidden` | Ollama: the Origin check, see below |
| HTTP 429, after the retries | `rate_limited` | `retryAfterMs` carries the server's `Retry-After` |
| HTTP 5xx, an unreadable reply, a stream that died | `provider_error` | not retried |
| any other 4xx | `invalid_request` | |
| no HTTP reply (refused, unreachable) | `network` | Ollama: carries the hint below |
| an HTTP redirect (301, 302, 303, 307, 308) | `redirect_blocked` | never followed, see below; `status` is the redirect status |
| the caller's `AbortSignal` | `aborted` | also mid-stream |
| a request the model cannot serve | `unsupported_capability` | nothing was sent |
| instructions larger than the whole budget | `context_exceeded` | nothing was sent |
| another model saved after an interactive request started (AC-HARD-1) | `destination_changed` | refused by the host's transport before the send, a retry's included; nothing more was sent (an earlier attempt of the same item may have been) |

**Ollama in a browser extension.** Ollama refuses requests whose `Origin` it does not allow. A refused request shows up as a
`403` or as a failed connection; both carry the hint
`start Ollama with OLLAMA_ORIGINS=moz-extension://* so it accepts requests from this extension`. Set the variable in
Ollama's environment and restart it.

**No failover.** A client talks to the one provider it was configured for. When it fails, nothing is sent to any other
configured provider (a local failure never becomes a cloud request), and the failure is shown.

## Redirects

A model or embedding request carries the API key and the mail text, so it is sent with `redirect: "manual"` and a redirect
answer is never followed, not even to the same origin: the call fails `redirect_blocked` (the message names the target's
origin, never its path or query), nothing is re-sent, and it is not retried. The message carries the hint "the endpoint
redirected; set the base URL to the final address (check http vs https, a trailing slash, or a proxy path)". In a
browser, `redirect: "manual"` yields an opaque redirect response; it is refused the same way.

## Retry on rate limits

On HTTP 429 the client retries at most `maxRetries` times (default 2; 0 turns it off), and only for 429. The wait is the
server's `Retry-After` (seconds, an HTTP date, or OpenAI's `retry-after-ms`), capped at 30 seconds; without one it backs off
exponentially from 500 ms with a little jitter, capped the same. An abort during the wait ends the call as `aborted`.
After the last retry the call fails as `rate_limited`. Each retry is logged with structured fields (provider, attempt,
delay), never with a credential.

## Truncation

Input over the context budget is cut, never dropped silently, and the response carries `truncated: true` (`PromptExecutor`
copies it onto the item result):

0. what the request carries besides messages, the serialized tool definitions and the response schema, is reserved first; when
   it and the instructions alone exceed the budget the call fails (`context_exceeded`);
1. the oldest messages go first, the newest is always kept;
2. when the newest alone is still too long, its head is kept and the tail replaced by a marker; a message that carries a
   `closing` delimiter (`PromptExecutor` sends each item's `\n</item>`) keeps it after the marker, and its size is reserved,
   so an item block always ends;
3. the instructions (system prompt) are never cut: when they alone exceed the budget the call fails (`context_exceeded`);
4. a **pinned** message is never dropped or cut, and the newest message may carry a minimal stand-in (`short`). A `PromptExecutor`
   re-ask pins the source item: the previous reply goes first, then the correction shrinks to a one-line instruction, and
   when the item plus that cannot fit the item fails `context_exceeded`.

An agent run enforces the same budget **before every model call**, not only the first: the system prompt, the task (a run's
first user message; in a conversation the latest user message, the question being answered, takes its place) and the newest turn are kept (a replayed thinking block counts with its content and its signature), older turns are dropped whole, oldest first (an assistant tool call always stays with
its tool results, and an earlier question always with its answer), and `AgentRunResult.truncated` is `true` when anything was dropped. Then the text of tool results is cut
to its head, longest first, and the task last: the task is never cut below its **head of 2000 characters** (about 570
tokens, `TASK_HEAD_FLOOR_CHARS`), or its whole text when shorter. The size is measured again after the cuts; when it still
exceeds the budget (for example an assistant message whose tool-call arguments are too large, which are never cut) the run
fails `context_exceeded` and nothing is sent. When the system prompt and tool
definitions alone exceed the budget, `AgentRuntime.run` throws `context_exceeded` before anything is sent; it likewise
throws `unsupported_capability` for a run that declares tools on a model with `toolCalling: false`.

Embedding inputs are cut to the embedding input limit (head kept) and flagged.

## Notes on Pi

- Only Pi's `openai-completions`, `openai-responses` and `anthropic-messages` APIs are bundled (the four allowed import
  subpaths, `docs/compatibility.md`).
- Pi's Anthropic catalog entries carry server-side model `fallbacks`; the adapter removes them from the request, so the
  model the user chose is the model that answers. One function (`adjustPayload`, `src/adapters/pi/payload.ts`) edits every
  outgoing body, for the single-shot client and for the agent runtime alike.
- Pi's own retry is left off; the client's retry (above) is the only one, so the number of requests is exactly the number the
  policy says.

## Mail capabilities

What the extension can do with mail, and the permission each capability needs. All seven permissions are **optional**
(`optional_permissions` in the manifest, requested at run time from a user gesture; see the Permission table in
`docs/compatibility.md`), so none is granted at install and start-up touches none of them.

| Capability | Port | Permissions | Reached through |
|---|---|---|---|
| List accounts and real folders | `MailAccess.listFolders` | `accountsRead` | modules, read-only |
| List and search messages, read text, list and fetch attachments | `MailAccess` | `accountsRead`, `messagesRead` | modules, read-only |
| Re-find a message by Message-ID and fingerprint | `MailIdentityResolver` | `accountsRead`, `messagesRead` | modules and `GuardedActions` |
| Open a message | `MailOpener` | `messagesRead` | `GuardedActions` only, after reconciling |
| Move a message | `MailActions.move` | `messagesMove`, `accountsRead`, `messagesRead` | `GuardedActions` only; adapter-only, no tool, no default workflow (Decision 13) |
| Create a folder | `MailActions.createFolder` | `accountsFolders`, `accountsRead` | `GuardedActions` only; adapter-only (Decision 13) |
| Tag messages | `MailActions.addTag/removeTag` | `messagesUpdate`, `messagesTags`, `messagesTagsList` (+ `messagesRead`) | `GuardedActions` only; adding needs one confirmation interactively, removing is allowed only for extension-owned keys (`tbas_...`) |
| Show the native tag folder | `MailOpener.showTagFolder` | `accountsRead` | `GuardedActions` only, extension-owned keys only |
| Selected messages and displayed folders | `MailSelection` | `messagesRead`, `accountsRead` | modules, read-only |

What it **cannot** do, by construction: delete, send, forward or upload mail (`messagesDelete` and `messages.send` are never
requested, and no port has such a method). Folder-affecting and tag-affecting actions are denied by the default policy until
a policy entry or a workflow allow-list names them; `mail_open` is allowed interactively.

Every action that names a message (`move`, `open`, `addTag`, `removeTag`) is reconciled first: if the message is `missing`
or `ambiguous`, nothing is called and the user sees which. The adapters log counts only, never a subject, address, body or
attachment name.

## MCP capabilities

What the extension can do with an MCP server (S8). The transport is Streamable HTTP only (no stdio, no legacy SSE
transport); the response may be JSON or an event stream. Sources: see "MCP client and auth (S8)" in `docs/compatibility.md`.

| Capability | Where | Notes |
|---|---|---|
| Initialize, negotiate protocol version and capabilities | `McpConnector.connect` | `ServerInfo` carries name, version, protocol version and the capability names |
| List tools across cursor pages | `McpClient.listTools` | The server's JSON Schema is passed on unchanged |
| Call a tool | `McpClient.callTool` | A result with `isError` is `McpError` kind `tool_error`; text only: other content blocks become a placeholder, structured content falls back to JSON; long text is cut at 100000 characters |
| Authentication | server configuration | none, fixed header(s), a bearer key, or OAuth (authorization code + PKCE S256 + `resource`, a configured `client_id` or dynamic registration) |
| Sign in | `McpConnector.authorize` | interactive only (the user clicked Sign in; the background then opens the flow); a call without tokens is `unauthorized/authorization_required` and never opens the browser |
| Refresh | transport | an expired access token is refreshed once and the request retried; a failed refresh is `unauthorized` |
| Disconnect | `McpService.disconnect` | closes the session, deletes that server's credentials and cached tools, unregisters its tools |

Rules that hold for every server:

- Server ids are `^[a-z0-9][a-z0-9-]{0,31}$`; a URL must be `https`, or `http` on `localhost`, `127.0.0.1` or `[::1]`, with no
  user information. A server must be saved with an id before anything is sent to it.
- A tool is offered to the model only after the user enables it (`enabledTools` starts empty). The registry name is
  `<server>__<tool>` with a reversible escaping, so two servers' `send` are two entries; the provider wire name follows the
  "Tool name constraints" table.
- Every MCP action is confirm-class interactively (one prompt naming server, tool and the arguments as they were when asked)
  and denied in the background unless a workflow allow-lists it, and then only through `callToolOnce` with a key and a host approval from the workflow's grant naming the server with the fingerprint the user reviewed, still its configuration's at activation.
- Error kinds: `connect_failed` (nothing listens, a timeout, a refused redirect, an HTTP error, an ended session),
  `unauthorized` (401/403, no or refused credentials, a failed sign-in) and `tool_error` (the tool reported an error, or the
  server answered a call with a JSON-RPC or HTTP error). `McpError.delivery` is `"no"` when the request provably never left.
  Messages are scrubbed of every stored secret; the logger records server id, kind and status only.
- Credentials live in `storage.local` under `tbas.credentials.mcp.<server id>`; a changed origin for an id drops them.

## Prompt filter and tag projection

The prompt filter (`src/reference/filter/`) asks the configured generative model one yes/no question per message and lists the
matches; tagging them natively is a second, explicit step.

- **Runs only when the user clicks.** The message-list menu passes the selection to the Space. Only Preview matches starts model work.
  Checking the selection reads local mail metadata. Model egress is not gated by `GuardedActions` (see `architecture.md`, Residual risks); it is safe here because only
  the user's click starts a run. S12 owns background gating.
- **Dry run.** "Preview matches" never touches `GuardedActions`: it reads mail through the read-only `MailAccess` and lists matches, errors
  (apart from the matches) and counts. Messages come from the scope the user picks: selected messages, the current folder, unread, or
  the last N days (newest first, at most 200 per run).
- **Projection.** "Tag matches and show the tag folder" (after the permission request, and after the IMAP tag-sync notice has been
  acknowledged once) persists a ledger of the messages, asks for one confirmation (tag and count), adds the extension-owned tag
  `tbas_result`, and opens Thunderbird's own tag folder (`folders.getTagFolder` + `mailTabs.update({displayedFolderId})`). Every other
  tag on every message is left alone. A new projection first removes the previous run's tag; "Remove result tags" does the same on
  demand, from the ledger, so it also works after a crash or restart. A message that was deleted or moved meanwhile is skipped and
  counted, never fatal.
- **Permissions.** Enabling projection requests `accountsRead`, `messagesRead`, `messagesUpdate`, `messagesTags` and
  `messagesTagsList` in one `permissions.request` from the click; a denial leaves projection off with a message. Nothing touches a tag
  API at start-up.

## Embeddings, the vector store and index jobs

The embedding side (`src/adapters/embeddings/`, `src/adapters/indexeddb/{vector-store,job-store}.ts`, `src/application/{indexing-service,job-runner,search-service,execution-log,job-messages}.ts`).

- **The provider.** `createEmbeddingProvider` wraps the embedding role's own `ModelClient`: every request goes to that role's configured
  endpoint with that role's key (AC-SEC-4; the generative role is never asked and never falls back). A provider with
  `embeddings: false` (Anthropic) is refused before any request. Its **space** is `{providerId, modelId, dimensions}`: `providerId` is
  the provider kind plus the endpoint origin and path (no key), and, when the endpoint URL has a query, `#query-sha256=` and 32 hex
  characters of the HMAC-SHA-256 of the canonical query under the per-install key (pairs sorted; never the query text, which may carry a key, and a short secret in it cannot be guessed offline from the id), so another endpoint,
  another query-selected deployment or another model is another space and vectors are never compared across spaces. The dimension
  cache is keyed by the same identity. An index built against a query-bearing endpoint before this identity existed is in a space no
  provider reports now, so it has to be built again (`reindex_required`); nothing had shipped. The vector length is the configured `dimensions`, else the one cached from a single probe request with
  the fixed input `dimension probe` (cached in `RecordStore` collection `embedding-dimensions`, so later starts make no request).
- **The input** (AC-EMB-1) is `subject + "\n\n" + plain-text body`; the body is `MailAccess.read(...).text`, which comes from
  `messages.getFull` parts (HTML-only mail is converted by `html-text`). It is cut to `maxInputChars` (the capability's
  `embeddingInputLimit` x 3.5 characters, never mid surrogate pair) and the vector's metadata records `truncated: true`. Nothing is cut
  silently, and the provider's own cut can never fire because the input is already within it.
- **What is stored per message.** One vector (id derived from account, folder, Message-ID and fingerprint, never the numeric id), its
  space, the SHA-256 of the input (`contentHash`), and metadata `{ref, date, truncated, indexedAt}`. No subject, body or input text.
  Identical content in several messages (copies in distinct folders) is embedded once and stored once per message (spec Decision 16).
- **Re-indexing** (AC-EMB-4) skips a message whose vector has the same id, content hash and space (zero provider calls), and reuses a
  vector of the same space and hash found elsewhere. A changed message is embedded again.
- **Search** (AC-EMB-2, -3): exact cosine over the query's space only, at most `limit` results, ties by id. An empty space is
  `reindex_required` (nothing is embedded or sent for it). A vector or query of the wrong length is a `RangeError`. `unreadOnly` and
  `lastDays` are not stored properties: a vector search refuses them; `accountIds`, `folderPaths` and `refs` filter on `metadata.ref`.
  The query text goes to the embedding endpoint (and nowhere else).
- **Scan** (AC-EMB-5): `IndexingService.scan` resolves every stored ref through the identity resolver: `missing` deletes the vector,
  a moved message gets its vector re-keyed to its current ref, `ambiguous` is left alone and counted. Because of the accepted copy
  limitation (spec Amendments 2026-12-14) a deleted original whose copy survives is `ambiguous`, so its vector is kept, never deleted on
  a guess. It reads no message text.
- **Jobs.** Statuses: `queued`, `running`, `paused`, `cancelled`, `failed`, `done`. `paused` is entered only by the user's pause; a
  suspension leaves a job `running` (the next runner continues it from the checkpoint); a failure is `failed` with a code only
  (`policy_denied`, `permission_denied`, `revoked`, `space_changed`, `not_configured`, `model_<kind>` plus HTTP status); the user starts
  a cancelled, failed or paused job again and it resumes from its checkpoint (`rebuild` resets it). A checkpoint is written after each
  batch (16 messages), and only while the job is still `running`, so a cancel or pause can never be overwritten by a late checkpoint.
  Cancel and pause write the status first, then abort the in-flight batch: the job stops within one batch.
- **Background authority.** An index job runs as the background workflow `index-job`, whose allow-list is `mail_search`, `mail_read` and
  `index_embed`. Each batch first checks that its scope is live and that the policy allows all three (a missing entry fails the job
  `policy_denied` before any mail is read or sent); liveness is checked again before each message is read and right before the provider
  call, so a revocation during a batch sends nothing further. Revoking the scope stops the run
  within one batch and fails the job `revoked`. Starting a job needs live interactive actions and a defined scope (accounts, folders or
  refs; "everything" is never a default) and a configured embedding provider: the explicit activation of spec 11.1.
- **Wake alarm** (AC-JOB-5): while a job is running or queued there is one `browser.alarms` alarm; `jobs.resumeAll()` at background
  start (and on the alarm) restarts running and queued jobs, leaves paused jobs paused, and clears the alarm when none is waiting.
- **Index job status and control by messaging** (AC-JOB-3): `tbas.jobs.list`, `tbas.jobs.get` answer status and counts to any message from this
  extension; `tbas.jobs.pause|resume|cancel|rebuild` and `tbas.jobs.start-index` are honoured only from one of the extension's own pages
  (sender id and a URL under the extension's base URL); a message-display script is never trusted.
- **The execution log** (AC-JOB-4, `RecordStore` collection `execution-log`, newest 500 kept): job start, finish (done, cancelled or
  paused) and failure, and workflow start, finish and failure, with `{at, source, event, id, kind?, status?, counts?, failure?}` only.
  A failure is its code (and HTTP status), a workflow failure its error's class name; no message, mail text, embedding, prompt or
  credential has a field to go in (the entry is rebuilt from a whitelist).
- **Model egress in the background is declared, not implied, and is a residual risk for S12.** The embedding provider is the third
  place mail text can leave the extension (besides `promptExecutor` and `agent`), and it is gated only by the `index_embed` allow-list
  entry of the `index-job` workflow, the user's start of the job, and the user's configuration of the provider; `GuardedActions` does
  not meter it and shows no confirmation per batch. S12's classifier and S10's future-indexing path must declare their own
  workflow and allow-list entry and must not reuse `index-job`'s authority.

## Onboarding, settings and clearing (S10)

What the first-run wizard and the settings page can do, and what each does when a permission is missing.

- **Endpoints.** Each of the generative model, the embedding model and every MCP server is saved and tested on its own; either
  model may be skipped. The embedding choices are the providers whose `embeddings` capability is `yes` in the table above.
  A test sends exactly one request (no retry, so a 429 is asked once) to the configured origin and nothing to any other, and every
  error shown is scrubbed of the key and of credential shapes. A failed Ollama test names `OLLAMA_ORIGINS=moz-extension://*`; a
  redirect says to set the final address (`redirect_blocked`).
- **Host permissions.** Saving, testing, discovering or signing in requests the endpoint's host permission (`scheme://host/*`, no
  port) as the first act of the click. A refusal is `permission_denied` with a message and nothing is stored or sent. Removing an
  endpoint or server gives its origin up when no other configuration uses it. If the browser removes a permission later, running
  index jobs fail with `permission_denied` and future indexing is switched off and labelled in the settings; the permission check in
  front of every effect stops anything the event missed.
- **Indexing choices.** None (no enumeration, no embedding call), the N newest (integer 1 to 100000, from real folders of the
  chosen accounts only) or all, plus a separate switch for new mail. The review step lists the folders, the choices and whether
  email subject and text will go to a host that is not this computer; no job starts before it is confirmed. Until it is, a new-mail
  event does nothing (no read, no model call, no job).
- **New mail.** After opt-in, a message that arrives in a chosen folder is embedded under the background `index-job` workflow
  (reads, embeds, nothing else); a message elsewhere is ignored.
- **Clear all local data** runs in this order: cancel jobs (and wait for them), remove the result tags the projection ledger lists,
  delete the ledger, delete every IndexedDB store (records, vectors, jobs, caches, watermarks), the MCP credentials and
  configuration and every `tbas.*` key of `storage.local`, then give up the host permissions. A cleanup that cannot remove every
  tag stops before anything is deleted unless the user chooses to go on; uninstalling without clearing leaves result tags on
  messages (`docs/privacy-and-safety.md`).

