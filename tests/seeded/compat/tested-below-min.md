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
here is lower than `strict_min_version`. Empty until S2's in-host smoke records a result.

| Version | Result | Notes |
|---|---|---|
| 128.0 | loads | seeded: lower than strict_min_version |

## Eval allowlist

Bundled packages that contain `eval(`, indirect `(0, eval)(`, `Function(` or `new Function(`
and are justified as guarded or unreachable. `check-xpi` fails on any other occurrence in
the XPI, and on any row whose reason cell is empty (`EVAL_ALLOWLIST_NO_REASON`; such a row
allowlists nothing).

A position is attributed to a package through the chunk map the build writes to
`build-meta/chunk-modules.json`: for every emitted chunk it records the exact character span
of each bundled `node_modules` module (taken from the bundler's own per-module rendered code)
and the chunk's SHA-256. Own code after a vendor module, and module-boundary text inside a
string or template literal, therefore cannot change the attribution. A chunk that no longer
matches the map fails with `EVAL_ATTRIBUTION_STALE` (rebuild). Only when no map file exists
does `check-xpi` fall back to the `// <path>` module-boundary comment lines that the
unminified build emits (Vite 8 does not emit `//#region` markers); that fallback is
best-effort. Empty until S2.

| Package | Reason it is guarded or unreachable |
|---|---|

## Permission table

API call, the permission it needs, whether the extension lists it as `required` (in
`permissions`), `optional` (only in `optional_permissions` / `optional_host_permissions`,
requested at run time from a user gesture) or `never`, and whether the platform lets the
permission be optional (read from the Thunderbird 153.9.0esr API schemas, 2026-12-14).
Spec Decision 15: this table is data. `check-xpi` compares the manifest against it and fails
(`PERMISSION_NOT_IN_TABLE`, `PERMISSION_OPTIONAL_AS_REQUIRED`, `PERMISSION_FORBIDDEN`,
`PERMISSION_CANNOT_BE_OPTIONAL`, `HOST_PERMISSION_MODEL_ORIGIN`). AC-FEAS-6 (S5) later asserts
that every `browser.*` call in `src/adapters/thunderbird` and `src/background` has a row here.
`messagesDelete`, `messagesSend` and `messages.send` are refused whatever this table says.

| API call | Permission | Required or optional | Can be optional |
|---|---|---|---|
| `browser.storage.local.*`, `browser.storage.session.*` | `storage` | required | no |
| `browser.alarms.*` | `alarms` | required | no |
| `browser.menus.*` (menus, context menus) | `menus` | required | no |
| `browser.identity.getRedirectURL`, `browser.identity.launchWebAuthFlow` | `identity` | required | no |
| `browser.runtime.*`, `browser.permissions.*`, `browser.i18n.*` | none | n/a | n/a |
| `browser.spaces.*`, `browser.mailTabs.update/create/query`, `browser.windows.*` | none | n/a | n/a |
| `browser.accounts.list/get`, `browser.folders.query/get/getSubFolders/getTagFolder`, `browser.messages.list/continueList`, `browser.messages.onNewMailReceived`, `browser.mailTabs.getSelectedFolders` | `accountsRead` | optional | yes |
| `browser.messages.query/get/getFull/getRaw/listAttachments/getAttachmentFile/listInlineTextParts`, `browser.messageDisplay.*`, `browser.mailTabs.getSelectedMessages/getListedMessages` | `messagesRead` | optional | yes |
| `browser.scripting.messageDisplay.registerScripts/unregisterScripts/getRegisteredScripts` | `scripting` + `messagesRead` | optional | yes |
| `browser.messages.update` (tags, read and flagged state) | `messagesUpdate` | optional | yes |
| `browser.messages.tags.create/update/delete` | `messagesTags` | optional | yes |
| `browser.messages.tags.list/get`, `browser.messages.tags.onCreated/onUpdated/onDeleted` | `messagesTagsList` | optional | yes |
| `browser.messages.move/copy` | `messagesMove` + `accountsRead` | optional | yes |
| `browser.messages.archive` | `messagesMove` | optional | yes |
| `browser.folders.create/rename/move/copy/update/markAsRead` | `accountsFolders` | optional | yes |
| `browser.messages.delete`, `browser.folders.delete` | `messagesDelete` | never | yes |
| `browser.messages.sendMessage` | `messages.send` | never | no (optional-only) |
| `optional_host_permissions`: user-configured model and MCP endpoints, requested with `browser.permissions.request` from a user gesture on an extension page | `https://*/*` + `http://localhost/*` + `http://127.0.0.1/*` + `http://[::1]/*` | optional | yes |

Notes:

- `messages.tags.*` needs `messagesTags` (write) or `messagesTagsList` (read) only, per the
  schema; the Thunderbird documentation additionally mentions `messagesRead`, which
  `messages.query` and `messages.get` need anyway.
- Tags are written with `messages.update` and the tag API (`messagesUpdate`, `messagesTags`,
  `messagesTagsList`), never `messagesModify`; that permission belongs to the legacy
  `messageDisplayScripts` API, not to `scripting.messageDisplay` (see "Open questions").
- `fetch` to a model or MCP origin is governed by host permissions, not by this table; the
  origin is requested at run time and is never in `host_permissions`.

