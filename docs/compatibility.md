# Compatibility record

Machine-read by `scripts/check-xpi.mjs` (tables under the exact `##` headings below; keep
the heading text and the column order). S2 fills the allowlist and permission table and may
revise the target row.

## Target ESR

The ESR the extension targets, and the `strict_min_version` written to `manifest.json`.
`check-xpi` fails when the manifest and this row disagree.

| Target ESR | strict_min_version |
|---|---|
| 153.9.0esr | 153.0 |

Source: product-details.mozilla.org `thunderbird_versions.json` (2026-12-14): ESR 153.9.0esr,
Release 162.0. Manifest V3 is supported since 128.

## Tested versions

Thunderbird versions the extension was actually loaded in. `check-xpi` fails when any version
here is lower than `strict_min_version`. Rows record the **automated smoke** only (see
"Automated smoke"): no agent writes manual-validation results (spec Decision 21), so the manual
checklist columns stay empty until a person fills them in.

| Version | Result | Notes |
|---|---|---|
| 153.9.0 | automated smoke: pass (Linux aarch64, snap `153.9.0esr-1` rev 1361, 2026-12-14) | Unsigned XPI loaded with no signature override (`signedState` 0, `active` true). Event page, model stream, agent tool call, MCP initialize/list/call, tag keys, display-script registration all passed under the default MV3 CSP. |
| 162.0 | automated smoke: pass (Linux aarch64, snap `162.0-1` rev 1363, channel `latest/candidate`, 2026-12-14) | Same checks, same results. Release 162.0 is the newest Release of 2026-12-14 (product-details). |

## Eval allowlist

Bundled packages that contain `eval(`, indirect `(0, eval)(`, `Function(`, `new Function(` or the
`Function` constructor used as a bare value (`= Function`, `(Function)`, `,Function`, `Function,`,
`? Function`, `return Function`) and are justified as guarded or unreachable. `check-xpi` fails on
any other occurrence in the XPI, and on any row whose reason cell is empty
(`EVAL_ALLOWLIST_NO_REASON`; such a row allowlists nothing). `typeof Function`,
`x instanceof Function`, `Function.prototype`, a `Function:` key and names such as `isFunction` are
not flagged.

Residual limitation of the value rule: it is a text match on the emitted chunk, so a string or
comment that happens to spell `, Function)` is flagged too (it then needs a row here), and a
constructor reached some other way (`(() => {}).constructor`, `globalThis["Func" + "tion"]`) is not
found by any text rule. The extension CSP, which blocks the constructor at run time, and the
smoke's violation detector are the backstop.

Since S4 the shipping XPI contains Pi (`pi-ai`, `pi-agent-core`, `pi-schema`, `pi-telemetry`, and through
`pi-ai` the `openai` and `@anthropic-ai/sdk` SDKs) but still no MCP client and no zod; `check-xpi` runs on the production
bundle with the chunk map (`build-meta/chunk-modules.json`) and fails closed without it. The `zod` row below describes
the smoke build, which also has the MCP client (a story that bundles MCP into the product inherits it); the `openai` row
applies to the shipping XPI too.

A position is attributed to a package through the chunk map the build writes to
`build-meta/chunk-modules.json`: for every emitted chunk it records the exact character span
of each bundled `node_modules` module (taken from the bundler's own per-module rendered code)
and the chunk's SHA-256. Own code after a vendor module, and module-boundary text inside a
string or template literal, therefore cannot change the attribution. A chunk that no longer
matches the map fails with `EVAL_ATTRIBUTION_STALE` (rebuild). Attribution fails closed:
without a chunk map, or for a file the map does not cover, every `eval`/`Function` occurrence
counts as own code and is never allowlisted; comments and string literals are never used for
attribution because they are forgeable. When `--chunk-map` is passed and the file is missing,
`check-xpi` fails with `CHUNK_MAP_MISSING` (exit 1). `npm run package` resolves the map (and
`bundled-packages.json`) in `TBAS_BUILD_META_DIR`, exactly as the build writes them.

| Package | Reason it is guarded or unreachable |
|---|---|
| zod | `allowsEval()` probes `new Function("")` inside a try/catch and, only when that succeeds, compiles an object-parsing fast path with `new Function`. `src/adapters/mcp/zod-jitless.ts` calls `z.config({ jitless: true })` before the MCP client creates its schemas; with `jitless` set, zod skips the probe and the fast path (zod's own source documents this as the strict-CSP setting), so no `Function` is ever constructed. The automated smoke observed no CSP violation (see "Automated smoke"). |
| openai | The `openai` SDK (bundled through `@earendil-works/pi-ai`, chunk `openai-prompt-cache`) reads the `Function` constructor without calling it: `Function.prototype.toString.call(Function)` to record the native constructor's source, and a list of intrinsics (`Object`, `Function`, `Array`, ...) whose descriptors it snapshots. Both are reads of the binding; the package has no `eval(`, `Function(` or `new Function(` call (the smoke build's `check-xpi` finds only these two value uses, both attributed to `openai` through the chunk map). Nothing is generated from a string, so the CSP is not involved. |

## Permission table

API call, the permission it needs, whether the extension lists it as `required` (in
`permissions`), `optional` (only in `optional_permissions` / `optional_host_permissions`,
requested at run time from a user gesture) or `never`, and whether the platform lets the
permission be optional (read from the Thunderbird 153.9.0esr API schemas, 2026-12-14).
Spec Decision 15: this table is data. `check-xpi` compares the manifest against it and fails
(`PERMISSION_NOT_IN_TABLE`, `PERMISSION_OPTIONAL_AS_REQUIRED`, `PERMISSION_FORBIDDEN`,
`PERMISSION_CANNOT_BE_OPTIONAL`, `HOST_PERMISSION_MODEL_ORIGIN`). AC-FEAS-6: `check-xpi` fails
(`API_CALL_NOT_IN_TABLE`, with file and line) when a `browser.*` or `messenger.*` call in `src/adapters/thunderbird` or
`src/background` has no row here, and so does a method declared by a structural API interface there (`ThunderbirdMailApi`,
`UiApis`, ...: what a call through an object handed on from `browser` can reach); an `interface *Api` it does not know is
`API_INTERFACE_UNMAPPED`.
`messagesDelete`, `messagesSend` and `messages.send` are refused whatever this table says.

| API call | Permission | Required or optional | Can be optional |
|---|---|---|---|
| `browser.storage.local.*`, `browser.storage.session.*` | `storage` | required | no |
| `browser.alarms.*` | `alarms` | required | no |
| `browser.menus.*` (menus, context menus) | `menus` | required | no |
| `browser.identity.getRedirectURL`, `browser.identity.launchWebAuthFlow` | `identity` | required | no |
| `browser.runtime.*`, `browser.permissions.*`, `browser.i18n.*`, `browser.tabs.create` (an extension's own page), `browser.tabs.query` (tab id, `active` and `type` only: without `tabs` no URL or title is read) | none | n/a | n/a |
| `browser.spaces.*`, `browser.mailTabs.update/create/query`, `browser.windows.*` | none | n/a | n/a |
| `browser.accounts.list/get`, `browser.folders.query/get/getSubFolders/getTagFolder`, `browser.mailTabs.getSelectedFolders` | `accountsRead` | optional | yes |
| `browser.messages.onNewMailReceived` (`accountsRead` too), `browser.messages.list` (`accountsRead` too), `browser.messages.continueList/query/get/getFull/getRaw/listAttachments/getAttachmentFile/listInlineTextParts`, `browser.messageDisplay.*`, `browser.mailTabs.getSelectedMessages/getListedMessages` | `messagesRead` | optional | yes |
| `browser.scripting.messageDisplay.registerScripts/unregisterScripts/getRegisteredScripts` | `scripting` + `messagesRead` | optional | yes |
| `browser.messages.update` (tags, read and flagged state) | `messagesUpdate` | optional | yes |
| `browser.messages.tags.create/update/delete` | `messagesTags` | optional | yes |
| `browser.messages.tags.list/get`, `browser.messages.tags.onCreated/onUpdated/onDeleted` | `messagesTagsList` | optional | yes |
| `browser.messages.move/copy` | `messagesMove` + `accountsRead` + `messagesRead` | optional | yes |
| `browser.messages.archive` | `messagesMove` | optional | yes |
| `browser.folders.create` | `accountsFolders` + `accountsRead` | optional | yes |
| `browser.folders.rename/move/copy/update/markAsRead` | `accountsFolders` | optional | yes |
| `browser.messages.delete`, `browser.folders.delete` | `messagesDelete` | never | yes |
| `browser.messages.sendMessage` | `messages.send` | never | no (optional-only) |
| `optional_host_permissions`: user-configured model and MCP endpoints, requested with `browser.permissions.request` from a user gesture on an extension page | `https://*/*` + `http://localhost/*` + `http://127.0.0.1/*` + `http://[::1]/*` | optional | yes |

Notes:

- `messages.tags.*` needs `messagesTags` (write) or `messagesTagsList` (read) only, per the
  schema; the Thunderbird documentation additionally mentions `messagesRead`, which
  `messages.query` and `messages.get` need anyway.
- Tags are written with `messages.update` and the tag API (`messagesUpdate`, `messagesTags`,
  `messagesTagsList`), never `messagesModify`; that permission belongs to the legacy
  `messageDisplayScripts` API, not to `scripting.messageDisplay` (see "Findings": the automated
  smoke registered a display script with `scripting` + `messagesRead` and no `messagesModify`).
- `fetch` to a model or MCP origin is governed by host permissions, not by this table; the
  origin is requested at run time and is never in `host_permissions`.

## Mail adapters (S5)

What `src/adapters/thunderbird` (`MailAccess`, `MailActions`, `MailIdentityResolver`, the message opener) relies on.
Verified on 2026-12-14 against the Thunderbird MailExtension reference, which documents Thunderbird 162 (Manifest V3)
at <https://webextension-api.thunderbird.net/en/mv3/>; every call below is also in the ESR 153 schemas the Permission
table was read from. Nothing here was run against a real Thunderbird: host behaviour is MV-2's job.

| Call | Page | Permissions (as documented) | Added | Used for |
|---|---|---|---|---|
| `accounts.list(includeSubFolders)` | [accounts](https://webextension-api.thunderbird.net/en/mv3/accounts.html) | `accountsRead` | TB 66, `rootFolder` TB 121 | the folder tree, from `rootFolder.subFolders` |
| `messages.list(folderId)`, `messages.continueList(messageListId)` | [messages](https://webextension-api.thunderbird.net/en/mv3/messages.html) | `accountsRead` + `messagesRead`; `continueList`: `messagesRead` | TB 66, `MessageList` TB 89/96 | one folder, page by page; `MessageList.id` is null on the last page |
| `messages.query({folderId, accountId, headerMessageId})` | same | `messagesRead` (+ `accountsRead` for `folderId`) | TB 69; `headerMessageId` TB 85; `folderId`/`accountId` TB 121 | Message-ID lookup in a folder or an account |
| `messages.get(messageId)`, `messages.getFull(messageId)` | same | `messagesRead` | TB 66 | header; body parts (`body` is present for `text/*` parts) |
| `messages.listAttachments(messageId)`, `messages.getAttachmentFile(messageId, partName)` | same | `messagesRead` | TB 88 | attachment metadata (`name`, `contentType`, `size`, `partName`) and bytes (`File`) |
| `messages.move(messageIds, folderId)` | same | `accountsRead` + `messagesMove` + `messagesRead` | TB 66 | `MailActions.move` |
| `folders.create(parentFolderId, childName)` | [folders](https://webextension-api.thunderbird.net/en/mv3/folders.html) | `accountsFolders` + `accountsRead` | TB 68, returns `MailFolder` TB 91 | `MailActions.createFolder` |
| `messageDisplay.open({messageId})` | [messageDisplay](https://webextension-api.thunderbird.net/en/mv3/messageDisplay.html) | `messagesRead` | TB 102 | opening a message (exactly one of `messageId`, `headerMessageId`, `file`) |

Findings that shaped the adapters:

- **There is no `messages.open`.** Opening a message is `messageDisplay.open`. The adapter opens by the resolved numeric
  `messageId`, never by `headerMessageId`, which could open another copy.
- **`MessageId` is not stable.** It is an internal number that "does not survive a restart and does not follow a message
  moved to another folder" (messages page). The resolver never finds a message by it; it re-queries by Message-ID and
  fingerprint every time (AC-MAIL-2).
- **Folders are addressed by `MailFolderId`**, an opaque string (TB 121); the docs warn "never guess a folder's path". The
  adapter maps `(accountId, path)` to an id from a fresh `accounts.list(true)` on every call.
- **Virtual folders.** `MailFolder.isVirtual` (TB 121), `isTag` and `isUnified` (TB 127) mark folders that only show other
  folders' messages. They are never enumerated as sources, never a move target, and any message a query reports from one is
  dropped. What a real saved-search entry's `MessageId` looks like is not documented (still an open uncertainty, see "Open
  questions"); the fixture mailbox gives entries their own ids.
- **`messages.move` may copy.** "If messages cannot be removed from the source folder, they are copied instead"; moving an
  external message throws. A move out of a read-only folder can therefore leave the original in place.
- **Attachments.** A part whose `contentType` is `text/x-moz-deleted` is a placeholder for a deleted attachment; it has no
  bytes and is not listed.
- **No plain-text API.** `read` takes `text/plain` parts from `getFull`, and converts `text/html` parts only when there is
  no plain part.
- **`messages.update` (tags) is S6** (see "Tag projection (S6)" below); S5 left `MailActions.addTag/removeTag` unimplemented.

Identity (AC-MAIL-2, Decision 16): a ref's identity is `(accountId, Message-ID, fingerprint)`, with the fingerprint a 53-bit
hash of date, sender, subject and size, identical for every copy of one message. State alone cannot tell "moved" from "a copy
was deleted and another remains", so the adapter records, when it issues a ref, how many real-folder copies the message has
(`MailRef.copies`): one account-wide Message-ID header lookup (`messages.query` with `headerMessageId`, no folder listed) per
distinct returned message that has a Message-ID. A message WITHOUT a Message-ID is not counted, and nothing outside its own folder
is listed for it, neither when the ref is issued nor when it is resolved (spec.md "Amendments", 2026-12-15; AC-ONB-7): in its own
folder it resolves by fingerprint; after a folder miss it is `ambiguous` (`missing` only when its folder no longer exists), so
a move of such a message is not tracked and its vector stays. Only the messages `search` returns (after `limit`) are
probed, at most 4 probes at a time; `probeCopies: false` skips counting. After a folder miss, a single survivor is accepted
as a move only when the ref was issued for a message with no other copy; otherwise the answer is `ambiguous`. A ref with no
`copies` (not probed, or stored before the field existed) is treated the same way: a folder miss is `ambiguous`, never a
move. A count is recorded only when the probe saw the message itself (its numeric id in its folder, the same session as the
listing); a message deleted or moved between the listing and the probe gets `copies: 0`, which is no count, and the resolver
never resolves such a ref (a sibling copy in the same folder is not evidence for it). The same happens when the message's numeric
id changes between the listing and the probe (a restart, a folder repair): the message is still there, but its ref is `copies: 0`.
Such a ref stays unresolvable: the message shows as ambiguous in search results, chat cannot act on it, and the index scan leaves
its vector as it is (`ambiguous`). Nothing repairs it from a later lookup, because "exactly one identical message seen now" cannot
tell a changed numeric id from "this copy was deleted and an identical copy in another folder survives", and resolving to that
survivor would break AC-MAIL-2 row 7 (spec.md "Implementation note (S11 r6)"; identity is never re-established from inferred
evidence). This fail-closed outcome is an accepted limitation. **Repair:** Rebuild the indexing job in Settings. The rebuilt job
lists the folder again and probes each message in the same session, so the stored ref is issued again with the message's current
id and copy count. Known limits, accepted for the MVP (user decision 2026-12-14, spec.md "Amendments") and recorded in `architecture.md`
"Residual risks":

- A copy made after the ref was issued is not known to the ref. If the original is then deleted, the ref resolves to the
  copy, which has the identical Message-ID and fingerprint (never a different email). AC-INV-5's generator excludes
  exactly this sequence.
- Identical copies that trade folders (A leaves its folder and B takes it) are indistinguishable; a ref issued with
  `copies > 1` resolves only while the account still holds that many copies, which closes the delete case, not the swap.
  The action then lands on an identical message.
- Listing and counting append headers one at a time (a folder of several hundred thousand messages must not overflow the
  argument limit of `push(...items)`).

## Tag projection (S6)

What the prompt filter's native tag-folder projection (`ProjectionService`, `createMailActions` tags, `createMailOpener.showTagFolder`,
`createMailSelection`, `createBrowserPermissionGate`) relies on. Verified on 2026-12-14 against the Thunderbird MailExtension
reference for Thunderbird 162 (Manifest V3), <https://webextension-api.thunderbird.net/en/mv3/> (the `/en/esr*` paths do not
exist); the ESR 153 permission schemas were read for the Permission table earlier. Nothing here ran against a real
Thunderbird beyond the S2 key probe: host behaviour is MV-2's job.

| Call | Page | Permissions (as documented) | Added | Used for |
|---|---|---|---|---|
| `messages.update(messageId, newProperties)` with `tags` | [messages](https://webextension-api.thunderbird.net/en/mv3/messages.html) | `messagesRead` + `messagesUpdate` | TB 66 | `MailActions.addTag/removeTag`: `tags` is the message's complete list of tag keys (replace, not merge) |
| `messages.get(messageId)` (`tags` of the header) | same | `messagesRead` | TB 66 | the CURRENT tags, read right before each write, so every other tag survives |
| `messages.tags.list()` | [messages.tags](https://webextension-api.thunderbird.net/en/mv3/messages.tags.html) | `messagesRead` + `messagesTagsList` | TB 121 | whether the tag key is defined |
| `messages.tags.create(key, tag, color)` | same | `messagesRead` + `messagesTags` | TB 121 | defines the result tag (name `Agent result`, colour `#2b6cb0`) when `list` does not know the key; throws when the key is in use |
| `folders.getTagFolder(key)` | [folders](https://webextension-api.thunderbird.net/en/mv3/folders.html) | `accountsRead` | TB 127 | the native virtual tag folder (`MailFolder.isTag`, no `accountId`); throws for an unknown tag |
| `mailTabs.update([tabId], {displayedFolderId})`, `mailTabs.create({displayedFolderId})` | [mailTabs](https://webextension-api.thunderbird.net/en/mv3/mailTabs.html) | none for the call; `displayedFolderId` needs `accountsRead` | `displayedFolderId` TB 127 | shows the tag folder; `displayedFolder` is a property of the returned `MailTab` only, never of `updateProperties` |
| `mailTabs.getSelectedMessages([tabId])`, `mailTabs.getSelectedFolders([tabId])` | same | `messagesRead`; `accountsRead` | TB 121 | scope "selected messages" and "current folder" (`tabId` defaults to the active tab of the current window) |
| `permissions.request/contains` | [permissions](https://webextension-api.thunderbird.net/en/mv3/permissions.html) | none | | enabling projection; `messagesUpdate`, `messagesTags`, `messagesTagsList`, `accountsRead`, `messagesRead` are all listed as optional permissions |

Findings that shaped the code:

- **Tag key.** `messages.tags.create` lower-cases the key and requires "an ASCII string that is safe to use as an IMAP keyword";
  `update`/`delete` refuse `( ) < > { / % * "` and spaces. The page says nothing about a `$` prefix; the S2 smoke created both
  `$tbas_result` and `tbas_result` and read them back unchanged (an observation only: the smoke still probes both forms). The default
  result key is `tbas_result`, and the extension namespace is `^tbas_[a-z0-9_]+$` with no `$` form: AC-TAG-1 fixes keys to
  `^[a-z0-9_]+$`, and `$`-prefixed keys (`$label1`, `$cr_*`) are Thunderbird's own. `messages.update` with a key `tags.list` does not know is undocumented, so the adapter
  defines the tag first and the fixture mailbox refuses an unknown key.
- **Deleting a tag keeps its key on messages** ("tagged messages keep the key but appear untagged"). The extension never calls
  `messages.tags.delete`: the tag definition stays, only the key is removed from messages.
- **Permissions needed for a projection** are exactly `TAG_PERMISSIONS` (`accountsRead`, `messagesRead`, `messagesUpdate`,
  `messagesTags`, `messagesTagsList`), all optional in the manifest; the filter itself (reading mail) needs `accountsRead` and
  `messagesRead` only. `permissions.request` must run inside a user gesture (MDN; the Thunderbird page does not say so): the
  request is the first statement of the click handler, before any `await`.
- **Selection without a mail tab.** `mailTabs.getSelectedMessages/getSelectedFolders` document no error for it. The adapter asks
  `mailTabs.query({active: true, currentWindow: true})` first: `[]` is the one empty selection (nothing is called after it),
  and every other failure (a failing `continueList`, a missing namespace, an unexpected API error) propagates.
- **Body parts.** `MessagePart` has no disposition field (`MessageAttachment.contentDisposition` is TB 135 and only on
  `listAttachments`); `getFull(id, {decodeHeaders: true})` exposes `headers["content-disposition"]`, which `read` uses to leave
  `attachment` parts out of the body whether or not they are named. The docs only say `listAttachments` omits inline `text/*`
  parts, so an unnamed `attachment` text part is expected in its list but not observed in a host (MV-2).
- **Update on a window without a mail tab** is not documented; the adapter treats a failing `mailTabs.update` as "no mail tab" and
  calls `mailTabs.create({displayedFolderId})`. Not observed in a host.
- **IMAP.** Tags are stored as IMAP keywords and synced to the server, so the result tag becomes visible to every other client of
  the account. The projection shows a notice once (acknowledgement persisted) and cleanup removes the key again.
- **No tag-folder membership API.** A tag folder is a virtual search folder Thunderbird builds; the extension never enumerates it
  (virtual folders are never sources, AC-MAIL-4).

## Tool name constraints

The function-name constraint each model provider enforces on tool names (AC-ARCH-6). Machine-read:
`tests/application/tool-registry.test.ts` reads this table, requires `PROVIDER_WIRE_CONSTRAINTS`
(`src/application/wire-names.ts`) to equal it and checks every registered tool's wire name against
it. A registry name that does not satisfy a row is rewritten for that provider (disallowed characters
become `_`, an over-long name is shortened and ends in `_<hash of the full name>`), and wire names map
back to registry names one-to-one. `Pattern` is a regular expression the whole wire name must match;
`Max length` is the documented maximum, also enforced by the pattern's quantifier.

| Provider | Pattern | Max length | Source |
|---|---|---|---|
| openai | `^[a-zA-Z0-9_-]{1,64}$` | 64 | OpenAI Chat Completions API reference, `tools[].function.name`: "a-z, A-Z, 0-9, or contain underscores and dashes, with a maximum length of 64" (checked 2026-12-14) |
| openai-compatible | `^[a-zA-Z0-9_-]{1,64}$` | 64 | Servers that copy the OpenAI wire format; the OpenAI limit is assumed because they do not publish their own |
| ollama | `^[a-zA-Z0-9_-]{1,64}$` | 64 | Ollama's OpenAI-compatible `/v1` endpoint (the one the Pi adapter uses); no limit of its own is documented, the OpenAI limit is assumed |
| anthropic | `^[a-zA-Z0-9_-]{1,128}$` | 128 | Anthropic Messages API, "Define tools", `name`: "Must match the regex `^[a-zA-Z0-9_-]{1,128}$`" (platform.claude.com, checked 2026-12-14) |

## CSP and WebAssembly

`check-xpi` applies the script-source rules to every `script-src`, `script-src-elem` and
`script-src-attr` directive of the manifest CSP and, when none of them is present, to
`default-src` (which then governs scripts). Only `'self'` is accepted; `'unsafe-eval'` and
remote sources are rejected.

`'wasm-unsafe-eval'` is rejected too (`CSP_WASM_UNSAFE_EVAL`). Decision: no dependency chosen
for this skeleton needs WebAssembly, so the default MV3 CSP stays unrelaxed. A fork that
needs WASM opts in by (1) adding `'wasm-unsafe-eval'` to `script-src` in the manifest's
`content_security_policy.extension_pages`, and (2) adding `"'wasm-unsafe-eval'"` to
`CSP_EXTRA_ALLOWED_SOURCES` in `scripts/check-xpi.mjs`, and recording the reason here.

## Automated smoke

On 2026-12-17 the UI preview passed all 11 automated probes on the installed Thunderbird 153.9.0 ESR snap with `--variant scripting --default-signing` in a disposable profile. The production XPI SHA-256 was `770b752585504b50c810366240f3127984fa9cb33dff2a8958caff5994216fc0`. The instrumented copy had SHA-256 `93d91aa8c6432bbd4d7479139dbb44dfe2d13157b8d8cf9613280bbc89d15e60`. These probes cover host capabilities. The [browser checks](../scripts/ui-preview/README.md) cover extension-owned layouts with synthetic data. Native appearance and real-account journeys remain manual checks.

What `npm run smoke` (`scripts/smoke/run-smoke.mjs`) observed on 2026-12-14. It is **not** the
manual checklist and not a manual-validation result (Decision 21): a script ran Thunderbird and
recorded what the event page reported. Command and environment:

- Host: Linux aarch64 (Ubuntu 24.04, kernel 6.8), Node 22.24.0, `xvfb-run`, Thunderbird from the
  Canonical snap (Mozilla publishes no aarch64 Linux tarball). Profile under `$HOME` because the
  snap cannot read other directories.
- Preconditions, one per channel (the script can run them: `--install esr/stable` or `--install
  latest/candidate`, which needs sudo):
  - ESR: `sudo snap install thunderbird --channel=esr/stable` (153.9.0esr)
  - Release candidate: `sudo snap refresh thunderbird --channel=latest/candidate` (162.0)
- `npm run build && npm run package`, then `node scripts/smoke/run-smoke.mjs --variant scripting
  --idle-wait-ms 60000 --out <dir>` (default run), plus `--default-signing`, `--no-cors`,
  `--no-host-permissions` runs. Output is `smoke-result.json` and `thunderbird.log` per run
  (outside the repository, under `$HOME/tbas-smoke-out/`); the figures below are copied from them.
- The smoke builds the smoke-only bundle (`vite build --mode smoke`: the probe, the CSP watcher and
  the real Pi and MCP dependencies; `check:bundle --allow-feasibility` and `check:notices` run on it
  first) and installs a **copy** of the packaged production XPI with that bundle added and its
  manifest patched (adds `messagesTags`, `messagesTagsList`, `messagesRead` and, for `--variant
  scripting`, `scripting` as required permissions, plus `host_permissions` for
  `localhost`/`127.0.0.1`, and two extra background scripts: `smoke/feasibility.js`, then the trigger
  that starts the probe). The shipping XPI is untouched, contains no feasibility code (`check:bundle`
  fails if it does) and `check-xpi` rejects the smoke manifest by design (`tests/smoke/smoke.test.ts`).
  The model and MCP servers are local mocks (`scripts/smoke/mock-model.mjs`, `mock-mcp.mjs`); no
  real provider was contacted.
- Probe steps that cannot run in the host (`ok: null`, `skipped: true`) are printed separately and
  are never counted as passes.

S3 note: the smoke was re-run on ESR 153.9.0 with the S3 production background in the XPI (`background.js` is the real composition root; the smoke scripts are appended after it in the same event page). `smoke-result.json` now records `productionBackground` and the check `productionBackgroundStarted`: the production background's own console line (`thunderbird-agent-skeleton: background started`, logged at the end of its start-up) was observed, with no `browser.alarms is unavailable` fallback line; it gates `SMOKE_STATUS`. The first S3 tree failed this in review: the manifest lacked `alarms`, so `compose()` threw before `onInstalled` was registered. The manifest now requests `alarms` (Permission table row `browser.alarms.*`; `tests/build/startup-permissions.test.ts` runs the production background against a `browser` limited to the manifest's permissions and fails on any uncovered namespace), and `compose()` survives a missing alarms API. The final-tree run (ESR 153.9.0, 2026-12-14): 11 probe steps passed, 0 failed, 0 skipped, `ran_pass`; the extension's recorded permissions were `alarms`, `storage` plus the smoke-only additions. Release 162.0 was not re-run for S3.

Hashes of the final tree (S3 remediation round 7 re-run on ESR 153.9.0, 2026-12-14, `smoke-result.json` `hashes`; run
with `--variant scripting --idle-wait-ms 60000`, 11 probe steps passed, 0 failed, 0 skipped). The smoke
bundle itself is unchanged since S2 round 3 except for the content hash below (it is rebuilt from the
current tree); the Release 162.0 row is the S2 round 1 figure for the S2 round 1 tree and was not re-run:

| Artifact | SHA-256 |
|---|---|
| Production XPI the smoke started from (`dist/thunderbird-agent-skeleton-0.1.0.xpi`, equals the `verify:reproducible` hash) | `880fc9f305c1fff6b8cfc9f64bf67924c10511abcddad9b9af55d747e6593368` |
| Smoke build (`smoke/**` of `vite build --mode smoke`; sorted `path sha256` lines) | `6a6f524e97fe7f14ae307194466e909196514c4b7f1cba7bc73738ac4f327775` |
| Patched XPI sideloaded on ESR 153.9.0 (snap rev 1361) | `7d462d77d20a0bf7d8c1c37adacb95a2dc3b1eacc4007b97c7cac435cd41c016` |
| Patched XPI sideloaded on Release 162.0 (snap rev 1363, `latest/candidate`; S2 round 1 tree, not re-run for S3) | `91157ced7c1c36398cf09a7ccc7703a9fd9c888a0086f883d20d9aa3c7c7ada1` |

The patched XPIs differ because each run's mock-server ports are written into `smoke/trigger.js`.

S4 remediation round 1 changed the production background (shared payload rules for the client and the agent, Anthropic `output_config.format`, per-turn context budget, slot-holding concurrency), so the in-host smoke was re-run on ESR 153.9.0 (`--variant scripting --idle-wait-ms 60000`, 2026-12-14): `SMOKE_STATUS: ran_pass`, 11 probe steps passed, 0 failed, 0 skipped; the hashes in the table below are those of that run. (A run without `--variant scripting` skips `display-script-registration` because `browser.scripting` is absent; that is the variant, not a regression.)

S4 remediation round 4 changed the production background again (prompt executor, module host, payload rules, redirect hint), so the in-host smoke was re-run on ESR 153.9.0 (`--variant scripting --idle-wait-ms 60000`, 2026-12-14): `SMOKE_STATUS: ran_pass`, 11 probe steps passed, 0 failed, 0 skipped. Production XPI `6eff64ed7a5880b758ef860d3b30c02ba0ee2fed85daf1851c23942fc0741a75` (equals the `verify:reproducible` hash), smoke build `f26f4b99b9c5151e113a593425a6c6c8ce45fa3a0816a05225ef8d8317312ab4`, patched XPI sideloaded `b7aa91bc056d2b1362c60f23fd14ad06196d43d8692d817b308d90c984e2f4ae`.

S7 note: the production background now also contains the chat module and `AgentAccess` (`ModuleContext.agent`); the in-host smoke was re-run on ESR 153.9.0 (`--variant scripting --idle-wait-ms 60000`, 2026-12-14): `SMOKE_STATUS: ran_pass`, 11 probe steps passed, 0 failed, 0 skipped, `productionBackgroundStarted` true. Production XPI `e4bd5bf672d28ccb0dfb8aba38704183d17148891cd965df1e48bb81cfea540c` (equals the `verify:reproducible` hash), smoke build `d0339e4e113402f07b3dfbb5b9e52a54e473c2e67b47dd1adf1264ccd153a832`, patched XPI sideloaded `b1cc923cfbe148383068a7ab0413f7db7fdfd9be5b8d48b79e5ebb1195970f98`.

S4 note: the production background now bundles Pi (model clients, agent runtime, JSON Schema validator), so the in-host smoke was re-run on ESR 153.9.0 (`--variant scripting --idle-wait-ms 60000`, 2026-12-14): `SMOKE_STATUS: ran_pass`, 11 probe steps passed, 0 failed, 0 skipped; `productionBackgroundStarted`, `modelStream`, `toolCall`, `mcpInitializeAndToolsList`, `noCspViolation` and `cspViolationDetectorControl` all true. The production background is 385 kB (`build/background.js`) plus lazy chunks (`anthropic-messages` 575 kB, `openai-prompt-cache` 931 kB). Hashes of that run (`smoke-result.json` `hashes`; the production XPI equals the `verify:reproducible` hash of two builds):

| Artifact | SHA-256 |
|---|---|
| Production XPI the smoke started from (`dist/thunderbird-agent-skeleton-0.1.0.xpi`; S4 remediation round 2) | `13825136602eccfc92b42245c0b4dbe1f2cbbafe93cabd7d447d3feb0642ef65` |
| Smoke build (`smoke/**`) | `d96c61c86854e541796853c49976d660c214d7bbe230c57b23cd144293ddf2ff` |
| Patched XPI sideloaded on ESR 153.9.0 | `01c0dcd41c9aae2984ffa610aaa85b509ff8372c99e1577d23898faba0996b99` |

S4 remediation round 2 (native-schema transform, request budget, task-head floor in the per-turn fit, embedding input limit) changed the production background again, so the smoke was re-run on ESR 153.9.0 (`--variant scripting`, 2026-12-14): `SMOKE_STATUS: ran_pass`, 11 probe steps passed, 0 failed, 0 skipped, `productionBackgroundStarted` true. The hashes above are that run's.

The Release 162.0 row above is older and was not re-run for S4.

S4 remediation round 3 (no redirect is followed, a stricter native-schema transform, the HTTP 400 fallback to `prompt+validate`, the closing delimiter kept on truncation, thinking blocks counted in the per-turn fit) changed the production background again, so the smoke was re-run on ESR 153.9.0 (`--variant scripting --idle-wait-ms 60000`, 2026-12-14): `SMOKE_STATUS: ran_pass`, 11 probe steps passed, 0 failed, 0 skipped, `productionBackgroundStarted` true. The hashes of the run:

| Artifact | SHA-256 |
|---|---|
| Production XPI the smoke started from (`dist/thunderbird-agent-skeleton-0.1.0.xpi`; S4 remediation round 3) | `d170fb1e6ad348d0176d4ad4fb7337b5a6739aa54b8e6685d010c05f8f86faca` |
| Smoke build (`smoke/**`) | `62f99ede587a14eb11e6295459d65ae1549c4fbae1218fb5cec6692a376be8b2` |
| Patched XPI sideloaded on ESR 153.9.0 | `00408b0a2463afe6bece57399f08230b1c9005f7056c9cfb825e472b097cc8ec` |

S3 remediation round 3 changed only inner-layer code (guarded actions, tool registry, module host, logger, JSON validation) and the build tooling; the start-up path is unchanged, so the in-host smoke was not re-run. The production XPI of that tree is `f2d028d8e79c83ea771f90e3f5a5fb1f9859fe644e09a733cc36e4bdcf22eabd` (equal for two `verify:reproducible` builds); the table above still describes the artifacts the last smoke actually ran.
The rows below were first observed in the previous round; round 3's re-run on ESR 153.9.0
reproduced every check (`modelStream`, `toolCall`, `mcpInitializeAndToolsList`, `noCspViolation`,
`cspViolationDetectorControl` all true, `ran_pass`); the finer observations (TLS control counts,
tag keys, idle timing) were not re-tabulated.

| Result | ESR 153.9.0 | Release 162.0 |
|---|---|---|
| Unsigned XPI sideloaded (profile `extensions/<id>.xpi`) | loaded: `active` true, `appDisabled` false, `signedState` 0 | same |
| ... without `xpinstall.signatures.required=false` (`--default-signing`) | loaded, same record | loaded, same record |
| Event page started (`background.scripts`, `type: module`) | yes | yes |
| ES-module chunks (lazy `openai-completions` chunk via dynamic `import()`) | loaded, no error | same |
| CSP violation events or console CSP lines | none (`cspViolations` empty) | none |
| CSP detector control (`new Function` provoked on purpose after the probe) | blocked, `securitypolicyviolation` fired, console lines present | same |
| Model streaming through `PiModelClient` | pass (3 deltas) | pass |
| Agent tool call through `PiAgentRuntime` (delta, tool_start, tool_end, delta, final) | pass | pass |
| MCP `initialize`, `tools/list`, `tools/call` (cfworker validation of `outputSchema`) | pass | pass |
| `schema-validate` (pi-schema coerce and reject) | pass | pass |
| `fetch` to `http://localhost` and `http://127.0.0.1` over plain HTTP | 200, mock saw 0 TLS ClientHellos | same |
| Positive control: `fetch` to a plain-HTTP server on a non-loopback address | rejected (`NetworkError`); the server received 10 TLS ClientHellos and 0 HTTP requests | same |
| `$tbas_result` and `tbas_result` as `messages.tags.create` keys | both accepted; listed as `$tbas_result` / `tbas_result` | same |
| `scripting.messageDisplay.registerScripts` with `scripting` + `messagesRead` only | registered, no error | registered, no error |
| Event page idle suspension (`runtime.onSuspend`) after the probe finished | 30,048 ms | 30,003 ms |
| Overall (`SMOKE_STATUS`) | ran_pass | ran_pass |

Reading the table:

- **upgrade-insecure-requests on `http://localhost`.** The default MV3 CSP contains
  `upgrade-insecure-requests`. Requests to `localhost` and `127.0.0.1` were **not** upgraded
  (plain HTTP reached the mock). The control proves the policy is live: the same kind of request to
  a non-loopback IPv4 address of the host was upgraded to HTTPS (the server saw TLS handshakes) and
  failed. So Ollama on `http://localhost:11434` works; an Ollama or MCP server on a LAN address
  over plain HTTP does not and needs HTTPS.
  The product enforces the same rule where an endpoint is accepted (`src/domain/endpoint.ts`: the settings store,
  the Pi provider binding and the embeddings request): `https` for any host, plain `http` only for `localhost`,
  `127.0.0.1` and `[::1]` (the three loopback origins of the permission table), and no `user:password@` in the URL.
- **Host permissions and CORS.** With `host_permissions` for the loopback origins the requests
  succeed even when the server sends **no** CORS headers (`--no-cors`). Without them (`--no-cors
  --no-host-permissions`) every request to the endpoint fails (`NetworkError`; the server only sees
  the `OPTIONS` preflight) and the probe reports `ran_fail`. The extension therefore relies on
  host permissions, which the product requests at run time as `optional_host_permissions` (see the
  permission table), not on provider CORS headers. Whether an *optional* host grant behaves the same
  was not run (the smoke grants the origins as required); it is an open question below.
- **Origin header.** The event page sends `Origin: moz-extension://<uuid>`. The uuid is
  per-profile random, so an Ollama server must allow `moz-extension://*`: set
  `OLLAMA_ORIGINS=moz-extension://*` (documented for users in `docs/provider-and-mcp-auth.md`). Not exercised against a real
  Ollama; the mock accepts any origin.
- **Event page lifetime.** `runtime.onSuspend` fired about 30 s after the last activity, the
  default idle timeout. Any run longer than that must keep the page alive with extension API
  activity or tolerate suspension (S9/S10 decide).
- **Tag key.** Both `$tbas_result` and `tbas_result` are accepted by `messages.tags.create` and
  appear in `messages.tags.list` unchanged (`$label1..$label5` are the built-in keys). The `$`
  form is therefore usable, but the extension does not use it (S6: namespace `^tbas_[a-z0-9_]+$`, AC-TAG-1); no behavioural
  difference between the two was observed. Whether the tag shows in the UI or survives an
  IMAP sync was not observed.
- **`messagesModify` is not needed** for `scripting.messageDisplay.registerScripts`: it registered
  with `scripting` + `messagesRead`. Whether a registered script then runs on a displayed message
  with exactly those permissions is not observed (no message was displayed); see "Open questions".

S5 note: the production background and manifest changed (the mail adapters are wired in `compose()`; the manifest gained `optional_permissions`: `accountsRead`, `messagesRead`, `messagesMove`, `accountsFolders`), so the smoke was re-run on ESR 153.9.0 (`--variant scripting --idle-wait-ms 60000`, 2026-12-14): `SMOKE_STATUS: ran_pass`, 11 probe steps passed, 0 failed, 0 skipped; `productionBackgroundStarted`, `modelStream`, `toolCall`, `mcpInitializeAndToolsList`, `noCspViolation` and `cspViolationDetectorControl` all true. The host accepted the manifest with the optional permissions and logged nothing about them. The adapters read no `browser.accounts/folders/messages/messageDisplay` at start-up (`tests/build/startup-permissions.test.ts`), and none of their calls is exercised by the smoke: that is MV-2.

| Artifact | SHA-256 |
|---|---|
| Production XPI the smoke started from (`dist/thunderbird-agent-skeleton-0.1.0.xpi`; equals the `verify:reproducible` hash) | `55bb114192e905a914761229562f446593ca0748f961f454737b9d0af056ecb3` |
| Smoke build (`smoke/**`) | `844f3b23805a90f5e468222520398d3ff99e7aa9d80f4499fb36eeabdb8dfd89` |
| Patched XPI sideloaded on ESR 153.9.0 | `602fb08cfe8d144307b2f9d03ecf6f1aeed4c8d537c9d9d9748652d6961f65c7` |

The Release 162.0 row above was not re-run for S5.

S6 note: the production background and manifest changed again (the filter module is registered in `compose()`, `ProjectionService` and the tag adapters are wired, the manifest gained the optional permissions `messagesUpdate`, `messagesTags`, `messagesTagsList`), so the smoke was re-run on ESR 153.9.0 (`--variant scripting --idle-wait-ms 60000`, 2026-12-14): `SMOKE_STATUS: ran_pass`, 11 probe steps passed, 0 failed, 0 skipped; `productionBackgroundStarted`, `modelStream`, `toolCall`, `mcpInitializeAndToolsList`, `noCspViolation` and `cspViolationDetectorControl` all true. The host accepted the manifest with the new optional permissions. Start-up touches no tag, mail-tab or permissions API (`tests/build/startup-permissions.test.ts`); none of the tag calls is exercised by the smoke: that is MV-2.

| Artifact | SHA-256 |
|---|---|
| Production XPI the smoke started from (`dist/thunderbird-agent-skeleton-0.1.0.xpi`; equals the `verify:reproducible` hash) | `00d0401b8169bd96798bf7e5c6563dec5b3d30e71bb2cf79ce37e5d6409c565d` |
| Smoke build (`smoke/**`) | `7a7dc77408e4100203cb4d98ff584d06ef0a2bb3e561f1ee50c5d75d920624f9` |
| Patched XPI sideloaded on ESR 153.9.0 | `a549384e0f647ae3ccec0d49d3ee7f1e06122fa7826c9e24674260ff1dcaa0a5` |

The Release 162.0 row above was not re-run for S6. The hashes are those of the S6 gate-remediation round 2 build (the same smoke result: 11 probe steps passed, production background started).

Epic release gate note (2026-12-17): the S16 attribution of the CSP detector control (only the control's own violation is exempt) first ran against a real host here and failed both CSP checks (`ran_fail`) although the control fired correctly. The host prints the CSP watcher line as `TBAS_SMOKE_CSP_VIOLATION script-src blocked=eval at moz-extension:<line>`: Gecko reports an extension script's `sourceFile` as the bare scheme, not as the `smoke/trigger.js` URL the runner required. It prints that line twice for the one `new Function`, on every recorded ESR 153.9.0 and Release 162.0 run. The runner (`scripts/smoke/smoke-inputs.mjs`) now attributes a watcher line to the control when it is an eval under `script-src` from the trigger's URL or the bare `moz-extension` scheme, at the trigger line that calls `new Function`, inside the control window. That window runs from `TBAS_SMOKE_CSP_CONTROL_BEGIN` to the control's result line. Every other CSP line, inside the window or outside it, still fails the run. Line-only attribution leaves a residual: an eval at the same line number in another extension script, within the control's 500 ms window after the probe finished, would be exempt. The fix changes only the smoke runner; no shipped file changed. Re-run on ESR 153.9.0 (`--idle-wait-ms 60000`): `SMOKE_STATUS: ran_pass` for `--variant scripting` (11 probe steps passed) and for the default variant (10 passed, `display-script-registration` skipped); `productionBackgroundStarted`, `modelStream`, `toolCall`, `mcpInitializeAndToolsList`, `noCspViolation` and `cspViolationDetectorControl` all true in both.

| Artifact | SHA-256 |
|---|---|
| Production XPI the smoke started from (`dist/thunderbird-agent-skeleton-0.1.0.xpi`; equals the `verify:reproducible` hash) | `2d231d874075c5a0c284bbef19d87e04f43c12d27815d01d3726bcd82a5e8e72` |
| Smoke build (`smoke/**`) | `f291e18cfb28dfa3a84b758a8bfa3d5bbf202f79e71fb975c4b19c0cc846a900` |
| Patched XPI sideloaded on ESR 153.9.0 (`--variant scripting`) | `d966e7f52478a1c48942e953063ed2f435362524666fa798420ef6dee1f974c2` |
| Patched XPI sideloaded on ESR 153.9.0 (default variant) | `7561be1be1aeeb2a1133b39afbaa5383e58ed7bb64308d5135eea58dcf4115d9` |

Release 162.0 was not re-run for this gate.

## Pi and MCP findings (ADR-001)

Decision record: `docs/adr/ADR-001-pi-and-mcp-client-feasibility.md`.

| Package | Version | Node built-ins in the bundle | Runs under the default CSP | Decision |
|---|---|---|---|---|
| `@earendil-works/pi-ai` | 1.10.0 | none after `check:bundle` (one guarded Bun-only path, `utils/provider-env.js`, is allowlisted with a reason) | yes (smoke) | go |
| `@earendil-works/pi-agent-core` | 1.10.0 | none | yes | go |
| `@earendil-works/pi-schema` | 1.10.0 | none | yes (closure-based compile; also run with `--disallow-code-generation-from-strings` in `tests/adapters/pi/schema-validator.test.ts`) | go; chosen validator |
| `@modelcontextprotocol/client` | 2.5.0 (pinned) | none, with the `browser` export condition (`shimsBrowser`, cfworker validator, no `ajv`) | yes (smoke) | go |
| `zod` | 4.6.7 | none | yes **only** with `z.config({ jitless: true })` (see Eval allowlist) | go, guarded |

- `'wasm-unsafe-eval'` was not needed by any of them.
- **Validator:** our own tool-input validation uses `@earendil-works/pi-schema` (already in the bundle,
  does not use `new Function`). The MCP client bundles its own cfworker validator for `outputSchema`
  checks, so two validators ship. Unifying them stays a follow-up (see "MCP client and auth (S8)").
- **Allowed Pi imports:** `@earendil-works/pi-ai/models`, `/providers/openai`, `/providers/anthropic`,
  `/api/openai-completions.lazy`. `check:bundle` enforces this as an allowlist by import edge: a
  module outside `@earendil-works/*` that imports any other pi-ai module (for example
  `/session-resources`, `/utils/hash`, `/providers/faux`, `/api/anthropic-messages`) or the pi-ai
  root as a value fails with `PI_IMPORT_EDGE_FORBIDDEN`. `pi-agent-core`, a Pi package, imports the
  `pi-ai` root, which is therefore bundled and legitimate; Pi packages may import each other freely.
  A deny-list of known-bad modules (OAuth flows, Bedrock, Google, Azure, the CLI, other providers)
  stays as a second layer.
- **Anthropic.** Pi sends `anthropic-dangerous-direct-browser-access: true` itself and puts the key
  only in `x-api-key` (recorded-request test in `tests/adapters/pi/agent-runtime.test.ts`). A live
  Anthropic call was **not** made (no key); browser-origin acceptance by the real service is
  untested here.
- **Ollama / OpenAI-compatible.** Pi's `openai-completions` API with `supportsDeveloperRole` and
  `supportsReasoningEffort` off; the key is a dummy bearer (`Bearer ollama`). See "Origin header".
- **Bundle size.** The smoke bundle (`smoke/feasibility.js`) is about 1.1 MB plus 11 lazy chunks (two
  over 500 kB: `anthropic-messages`, `openai-prompt-cache`); 696 modules in the graph. The shipping XPI
  does not contain it: `background.js` is a few lines until a story imports Pi or MCP.
- **`pi-ai/dist/auth/oauth/load.js`** is bundled but inert: it does a dynamic import with a variable
  specifier of OAuth flows that are not bundled, and nothing calls it.
- **Licenses.** The Pi tarballs ship no LICENSE file; `licenses/supplemental.json` supplies the MIT
  text fetched from the upstream repository so `check:notices` can attest to it.

## MCP client and auth (S8)

Sources read for this story (checked 2026-12-14; the SDK facts against the installed 2.5.0 `dist/`):

| Topic | Source |
|---|---|
| MCP authorization (401 + `WWW-Authenticate` `resource_metadata`, discovery order, DCR, PKCE required, `resource` in the authorization and token requests, state, bearer only in the `Authorization` header, never the query) | https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization |
| MCP Streamable HTTP (POST with `Accept` for JSON and SSE, `Mcp-Session-Id`, `MCP-Protocol-Version`, a terminated session answers 404, `DELETE` ends a session) | https://modelcontextprotocol.io/specification/2025-06-18/basic/transports |
| Protected resource metadata | RFC 9728, https://datatracker.ietf.org/doc/html/rfc9728 |
| Authorization server metadata | RFC 8414, https://datatracker.ietf.org/doc/html/rfc8414 |
| Dynamic client registration | RFC 7591, https://datatracker.ietf.org/doc/html/rfc7591 |
| Resource indicators (`resource`) | RFC 8707, https://www.rfc-editor.org/rfc/rfc8707.html |
| PKCE (`S256`) | RFC 7636, https://www.rfc-editor.org/rfc/rfc7636.html |
| `identity.launchWebAuthFlow({url, interactive})` and `identity.getRedirectURL(path)`, both `Promise`s, both need the `identity` permission, added in Thunderbird 53 | https://webextension-api.thunderbird.net/en/mv3/identity.html |

- **Thunderbird identity API in MV3 is unconfirmed.** The page above lists both functions under the MV3 reference but does
  not say whether a Manifest V3 extension can run the flow in the ESR, and no real OAuth sign-in has been made against a
  real authorization server. The code reaches them through an injectable `WebAuthFlow`; every test uses a double that
  fetches a local authorization server. **Real authorization-server check: pending (manual check MV-5, not run).** No agent run
  can drive a real Thunderbird with a third-party consent screen, so the check is recorded as open, not as passed: a person signs
  in to one named real MCP server from the settings page on 153.9.0esr and records the server, the result or error, and whether
  the background stayed alive past 60 s on the consent screen, in the "Verified servers" table of `docs/provider-and-mcp-auth.md`.
  Do not rely on OAuth in a release before that row is filled in.
- **The sign-in runs in the background (invariant E3').** The identity reference states no restriction on the caller (no user-gesture
  or page-only rule, unlike `permissions.request`), so `McpService.authorize` runs `identity.launchWebAuthFlow` from the
  background; a page composition's web-auth flow refuses. The page's click only requests the host permission and sends the
  `tbas.setup.endpoint` message. Whether a real Thunderbird ESR honours the call from an event page stays on the manual checklist.
- **Permission.** `identity` is a required permission (it shows no prompt). It is in the manifest `permissions`; the
  Permission table row for `browser.identity.*` is now true. `browser.identity` is looked up when a sign-in starts, never at
  start-up (`tests/build/startup-permissions.test.ts`).
- **Host permissions are S10's.** The manifest has no `optional_host_permissions` yet and `McpService.save/test` does not
  request one: a `fetch` to a server the user has not granted will be refused by the browser until S10 adds the request. The
  tests run against `http://127.0.0.1`, which a Node `fetch` needs no grant for.
- **SDK 2.5.0.** `Client.listTools()` follows `nextCursor` itself (cap `listMaxPages`, we set 50). The transport's OAuth
  provider hooks (`tokens`, `saveTokens`, `clientInformation`, `saveClientInformation`, `saveDiscoveryState`,
  `redirectToAuthorization`, `invalidateCredentials`, `state`, `codeVerifier`) do discovery from the 401, DCR, PKCE S256 and
  the `resource` parameter. The SDK does **not** compare the callback's `state`: `TbasOAuthProvider.redirectToAuthorization`
  does, and a missing or different `state` is `unauthorized/state_mismatch` before any code is used. Tokens and client
  information are stored with the issuer stamp the SDK passes.
- **One refresh at a time.** A rotating authorization server rejects a second use of a refresh token. The transport can
  refresh from two requests at once (the response stream and a tool call), so the fetch wrapper shares one answer between
  identical in-flight refresh requests; without it the second one fails `invalid_grant` and the SDK throws the stored tokens away.
- **Redirects.** Every MCP and OAuth request is made with `redirect: "manual"`. A redirect is `connect_failed/redirect_blocked`
  with a hint, never followed, so a credential is never re-sent to another origin; header and bearer credentials are attached
  only when the request's origin equals the server's origin. The client never fetches a URL a tool returns.
- **Sessions.** A 404 on a request that carries a session id means the server ended the session: the call fails
  `connect_failed/session_expired` (nothing was processed, `delivery: "no"`) and the next call initializes again. `close`
  sends `DELETE` with the session id.
- **Deduplication of workflow calls (AC-MCP-8).** `GuardedMcp.callToolOnce` persists `{server, tool, state: "pending"}` under
  the key before the call (`RecordStore` collection `mcp-dedup`; never arguments, results or credentials), then settles it
  `success`, `tool_error`, `unknown` or `not_sent`. A key with a blocking record (success, tool error, unknown, or a record
  still pending after a crash) makes zero calls and asks nobody. `not_sent` (the request provably never left: the connection
  or initialize failed before any `tools/call`) frees the key. A timeout or a network error after the request went out is
  `unknown` and is never re-sent automatically.
- **Tool descriptions are untrusted.** A tool's description reaches the model inside `[untrusted tool description from
  server X ...]` markers, text that imitates the markers is defused, and a tool result is framed the same way.
- The two validators noted in the ADR section remain (our own `pi-schema` and the MCP client's cfworker): unifying them stays a follow-up.

## Embeddings, vectors and index jobs (S9)

What S9 relies on, and where each fact comes from. Documentation was read on 2026-12-14; the one run in a real Thunderbird is
the automated smoke recorded under "Automated smoke" (ESR 153.9.0).

- **Alarms and the wake alarm.** A running or queued index job holds one alarm (scheduler id `jobs:wake`, alarm name
  `tbas:schedule:jobs:wake`, `periodInMinutes: 1`), created through `AlarmScheduler`; it is cleared when no job is running or queued.
  - The Thunderbird MV3 `alarms` reference documents `create(name, {delayInMinutes, periodInMinutes, when})` and gives no minimum
    period (https://webextension-api.thunderbird.net/en/mv3/alarms.html). MDN's `alarms.create` page states a limit only for Chrome
    (30 seconds, one minute before Chrome 120; https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/alarms/create).
    No Thunderbird minimum was found in documentation, so the extension uses a whole minute, the same floor `AlarmScheduler` already
    enforces (`everyMinutes >= 1`), and does not rely on anything shorter. A shorter period is not claimed.
  - MDN: "Alarms do not persist across browser sessions" (https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/alarms).
    After a Thunderbird restart there is no alarm; a running job is resumed by the start-up call `jobs.resumeAll()`, which
    re-creates the alarm. The alarm only bridges event-page suspension inside one session.
  - Alarm firings can be delayed, so "wake" means "within about a minute", not at an instant.
- **Event-page lifetime.** MDN: background scripts "unload after a few seconds of inactivity", message ports do not keep an event page
  alive, and DOM timers (`setTimeout`) "do not remain active after an event page has idled"; use alarms to wake it
  (https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Background_scripts). The Thunderbird manifest-keys page says
  nothing about event-page suspension (https://developer.thunderbird.net/add-ons/mailextensions/supported-manifest-keys). The measured
  value is this repository's own: `runtime.onSuspend` fired about 30 s after the last activity on ESR 153.9.0 (the "Event page
  lifetime" finding and the "Event page idle suspension" row of the smoke table, in "Automated smoke" above). Consequences taken in S9: no job state lives only in memory (the checkpoint is
  written to IndexedDB after every batch); a batch in flight when the page is suspended is sent again by the next runner (at most one
  batch of inputs, by design, see `docs/architecture.md`); nothing waits on a timer. Not proven in a real host: an indexing job that
  crosses the idle timeout (MV-4, step 4 of [manual-verification.md](manual-verification.md)).
- **IndexedDB in the background page.** The `tbas` database is opened from the event page (`indexedDB` is available in extension
  background pages; the production background has used it since S3 for records). S9 raises its version to 2 (adds the `jobs` and
  `vectors` object stores and their indexes; an upgrade never touches the `records` data, tested against a version-1 database).
  Every read-write transaction of the new stores asks for `durability: "strict"`, as `RecordStore` does: MDN describes `strict` as
  waiting until "all outstanding changes have been successfully written to a persistent storage medium"
  (https://developer.mozilla.org/en-US/docs/Web/API/IDBDatabase/transaction), which is what a checkpoint and the vectors it covers need.
  Vectors are stored as `Float32Array` (structured clone keeps them typed). Not measured in a real host: write throughput and the
  on-disk cost of `strict`; the bench below runs against fake-indexeddb only.
- **The stored selection of a limited index job.** A job with a `limit` (at most 100,000) stores its selection once per generation as one
  `RecordStore` record of compact tuples (about 13 MB of JSON at the largest limit), before its first embedding request, and reads it
  back on every resume; it is deleted when the job is done. `npm run bench:vectors` writes and reads a 100,000-item selection through
  the shipped IndexedDB `RecordStore` over fake-indexeddb: on the 1-core arm64 Node 22 Linux box of the other bench rows (3 timed
  runs after 1 warm-up) the median write took about 176 ms and the median read about 205 ms for 13.0 MiB. **Not measured: the
  Thunderbird timing.** fake-indexeddb is in memory, so those numbers are the code path and the structured clone only, not the cost of a
  13 MB strict-durability write or read in Thunderbird's on-disk IndexedDB; that needs a real-host check (the smoke does not write a
  selection of that size). Until then the figure for Thunderbird is unknown.
- **Permissions.** No new manifest permission. The indexer needs `accountsRead` + `messagesRead` (optional, requested by the user's
  action, rows `browser.messages.list/query/get/getFull` of the Permission table); it checks `permissions.contains` before every batch
  and fails the job `permission_denied` when the grant is gone. `browser.runtime.onMessage` (job status and control) needs none.
  Start-up touches no mail API: `jobs.resumeAll()` reads the jobs store and the alarm only, and a job that is paused or absent makes no
  mail call (asserted in `tests/application/index-composition.test.ts`).

## Onboarding, settings and permissions (S10)

Primary documentation read on 2026-12-14 (Thunderbird WebExtension API, MV3, https://webextension-api.thunderbird.net/en/mv3/),
and what each call is used for in `src/`. Where the Thunderbird page is silent the Firefox behaviour it inherits is cited
from MDN and marked so; nothing here was run in Thunderbird by an agent (the manual checklist is a person's).

| API | Page | What S10 relies on |
|---|---|---|
| `permissions.request({permissions, origins})`, `permissions.has`, `permissions.remove` | https://webextension-api.thunderbird.net/en/mv3/permissions.html | `request` resolves `true` or `false` and may only be called from a user action (MDN: "must be called from within a user action handler"; the Thunderbird page does not repeat that rule, so the code treats it as binding). Every click handler that saves or tests an endpoint calls it first, synchronously, once, for one origin. Only permissions in `optional_permissions` / `optional_host_permissions` can be requested. |
| `permissions.onRemoved`, `permissions.onAdded` | https://webextension-api.thunderbird.net/en/mv3/permissions.html | Both give a `{permissions, origins}` object. `onRemoved` fires when the user or the extension removes a permission; `PermissionWatcher` stops running jobs and switches future indexing off. Registered synchronously at start-up (an event page is woken only by listeners registered then); `onAdded` re-tries the new-mail subscription. |
| `runtime.onInstalled` | https://webextension-api.thunderbird.net/en/mv3/runtime.html | `details.reason` is `install`, `update` or `browser_update`; only `install` opens the onboarding tab. |
| `runtime.openOptionsPage`, manifest `options_ui` (`page`, `open_in_tab`) | https://webextension-api.thunderbird.net/en/mv3/runtime.html | The settings page is the `options_ui` page, opened in a tab (`open_in_tab: true`). |
| `tabs.create({url, active})` | https://webextension-api.thunderbird.net/en/mv3/tabs.html | Opens the onboarding page as a content tab; a `moz-extension://` URL of this extension needs no permission (no row in the permission table beyond "none"). |
| `messages.onNewMailReceived(listener(folder, messages), monitorAllFolders)` | https://webextension-api.thunderbird.net/en/mv3/messages.html | Needs **`accountsRead` and `messagesRead`** (the Permission table above lists both; S5 had it under `accountsRead` alone). `monitorAllFolders` (Thunderbird 121) adds special-use folders such as Sent and Trash to the inbox and normal folders that are watched by default; the subscription passes `true` and the indexer then keeps only folders the user chose. Without the permissions the event is absent, so `subscribe` registers nothing and is tried again on `permissions.onAdded`. |
| `runtime.getBackgroundPage` | https://webextension-api.thunderbird.net/en/mv3/runtime.html | Exists, and wakes an event page. **Not used**: a permission request must come from the page that was clicked, and `src/composition.ts` is the only file that may import adapters, so pages build their own composition (`role: "page"`) and send the work that must have one owner (jobs, clearing, MCP sessions) to the background as `tbas.jobs.*` / `tbas.setup.*` messages from extension pages only. |

Host-permission patterns carry **no port** (MDN, Match patterns: a pattern's host may not include a port; Firefox bugs
1362809 and 1468162 record that `http://localhost:11434/*` is not a valid pattern). The "exact origin" the code asks for is
therefore `scheme://hostname/*` (`originPattern`): `http://localhost/*` covers every port on localhost, `https://api.example.test/*`
covers that host. `optional_host_permissions` is the fixed set `https://*/*`, `http://localhost/*`, `http://127.0.0.1/*`,
`http://[::1]/*`; `check-xpi` fails on any other optional host (`OPTIONAL_HOST_PERMISSION_TOO_BROAD`, `PERMISSION_NOT_IN_TABLE`) and on a
manifest that declares optional hosts but not all four (`OPTIONAL_HOST_PERMISSION_MISSING`).

## Open questions

Unresolved by the automated smoke; each is to be settled by the manual checklist ([manual-verification.md](manual-verification.md), MV-1 to MV-6) or the story named.

- Does a registered display script run on a displayed message with only `scripting` + `messagesRead`?
  Registration succeeded; execution was not observed (no message in the profile).
- Is an *optional* host permission granted from a user gesture sufficient for `fetch` the same way
  the required grant in the smoke is? (S5/S15.)
- Live Anthropic and live Ollama behaviour (CORS/Origin handling by the real services, key
  rejection messages). Untested; mocks only.
- Does `identity.launchWebAuthFlow` complete a real OAuth sign-in from the MV3 event page against a real authorization server
  (S8)? Pending MV-5; see "Verified servers" in `docs/provider-and-mcp-auth.md`.
- Virtual-folder (saved search) semantics for `messages.query` / `messages.move`. Not probed.
- Windows and macOS: only Linux aarch64 was run. Per-OS rows below stay empty.
- Signed-state on first install through the UI (`Install Add-on From File`) rather than a
  profile-dropped XPI. The profile-drop path is what the smoke used.

## Manual checklist results

Filled in by a person (spec Decision 21) from the results templates of [manual-verification.md](manual-verification.md); agents leave these rows empty.

| Version | OS | Result | Notes |
|---|---|---|---|
| 153.9.0esr | Linux | | |
| 153.9.0esr | Windows | | |
| 153.9.0esr | macOS | | |
| 162.0 | Linux | | |
| 162.0 | Windows | | |
| 162.0 | macOS | | |

S3 remediation round 4 changed only inner-layer code and the IndexedDB open helper (logger redaction, namespaced tool names, guarded-action cancellation, JSON array validation, blocked database upgrades); the start-up path is unchanged, so the in-host smoke was not re-run. The production XPI of that tree is `2156664f866da3b0f81de30ead02e4e83b153baaad046f198a5fc77dacff1e11` (equal for two `verify:reproducible` builds).

S3 remediation round 6 changed the composition wiring (`ModuleHost.instantiate` builds each module's context; guarded actions are bound at dispatch), so the in-host smoke was re-run on ESR 153.9.0 (snap rev 1361, `--variant scripting --idle-wait-ms 60000`): `SMOKE_STATUS: ran_pass`, production background started, 11 probe steps passed, 0 failed, 0 skipped. The table in the S3 smoke section above carries the round 6 hashes; the production XPI is `064d94640e9fe0185ef26bb0e97c7abcb4423142da3a152f210cc0d88359b0ca` (equal for two `verify:reproducible` builds). The Release 162.0 row was not re-run.

S3 remediation round 7 changed the composition wiring again (a module's context no longer carries a scheduler; guarded actions are per dispatch and revoked when it ends), so the in-host smoke was re-run on ESR 153.9.0 (snap rev 1361, `--variant scripting --idle-wait-ms 60000`): `SMOKE_STATUS: ran_pass`, production background started, 11 probe steps passed, 0 failed, 0 skipped. The table in the S3 smoke section above carries the round 7 hashes; the production XPI is `880fc9f305c1fff6b8cfc9f64bf67924c10511abcddad9b9af55d747e6593368` (equal for two `verify:reproducible` builds). The Release 162.0 row was not re-run.
