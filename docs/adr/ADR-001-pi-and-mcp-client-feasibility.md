# ADR-001: Pi 1.10.0 and the MCP client 2.5.0 run in the MV3 event page (feasibility gate)

**Status**: Accepted
**Date**: 2026-12-14
**Type**: Lightweight
**Affects**: src/adapters/pi, src/adapters/mcp, scripts/check-bundle.mjs, scripts/check-xpi.mjs, docs/compatibility.md
**Supersedes**: none
**Superseded by**: none

## Context

The skeleton's agent depends on two third-party stacks that were never run inside a Thunderbird MV3
event page under the default extension CSP (`script-src 'self'; upgrade-insecure-requests;`, no
`unsafe-eval`, no `wasm-unsafe-eval`): the Pi packages (`@earendil-works/pi-ai`, `pi-agent-core`,
`pi-schema`, 1.10.0) and the MCP client (`@modelcontextprotocol/client`, 2.5.0). S2 is the gate: if they
do not bundle without Node built-ins and run under that CSP, the adapters are replaced before more
stories build on them. Evidence is in `docs/compatibility.md` ("Automated smoke", "Pi and MCP
findings"): an unsigned XPI loaded into Thunderbird 153.9.0esr and 162.0 under xvfb ran a model
stream, an agent tool call and an MCP initialize/list/call against local mocks with no CSP violation,
and a deliberately provoked `new Function` was blocked and reported (detector control).

What was found that is not obvious from the packages' READMEs:

- `zod` (pulled in by the MCP client) probes `new Function("")` at schema creation; under the CSP the
  probe is blocked and caught, but it is still a CSP violation event and an `eval` use for `check:xpi`.
  `z.config({ jitless: true })` skips the probe and the generated fast path.
- `@modelcontextprotocol/client` has a `_shims` export condition: `browser` selects the cfworker JSON
  Schema validator, the default selects Ajv, which compiles with `new Function`. The bundler must
  resolve the `browser` condition.
- The default `authContext` of `pi-ai` reads `process.env` and `node:fs` through variable dynamic
  imports. Passing a no-op `authContext` avoids it; the file is Bun-only otherwise.
- The Pi tarballs ship no LICENSE file.
- With only `host_permissions` for the endpoint, `fetch` succeeds even when the server sends no CORS
  headers; without them it fails. `localhost` and `127.0.0.1` are exempt from
  `upgrade-insecure-requests`; a non-loopback plain-HTTP address is upgraded and fails.

## Decision

1. **Go.** Pi 1.10.0 and the MCP client 2.5.0 (pinned, exact versions, `package-lock.json` committed)
   are the implementation behind the `AgentRuntime` and `ModelClient` ports. No replacement
   adapter is built. `@modelcontextprotocol/server` 2.5.0 is a dev dependency for the test and smoke
   mock server only.
2. **Validator: `@earendil-works/pi-schema`.** Tool-input validation (internal and MCP-discovered
   schemas) goes through `JsonSchemaValidator` (`src/adapters/pi/schema-validator.ts`), which wraps
   pi-schema's closure-based compile. It is already bundled for Pi's agent loop, and it works with
   code generation from strings disabled. The MCP client keeps its internal cfworker validator, so two
   validators ship; unifying them is a follow-up for S8.
3. **Eval allowlist.** Rows `zod` and `openai`, each with its reason in `docs/compatibility.md`: for
   `zod`, `jitless` is set by `src/adapters/mcp/zod-jitless.ts`, which `src/adapters/mcp/client.ts` (the
   only module that may import the MCP client) imports first, so the guarded `new Function` code is
   present in the bundle but unreachable; `openai` only reads the `Function` binding. `check:xpi` also
   flags the `Function` constructor used as a value, not only calls. `'wasm-unsafe-eval'` stays rejected;
   no dependency needed it.
4. **Bundle audit.** `check:bundle` fails the build on Node built-ins (graph, chunk text, external
   imports), MCP stdio / server / Node-transport modules, `ajv`, and Pi modules by import edge: a module
   outside `@earendil-works/*` may import only `pi-ai/models`, `pi-ai/providers/{openai,anthropic}` and
   `pi-ai/api/openai-completions.lazy`, and never the `pi-ai` root as a value (`pi-agent-core` imports
   the root; Pi packages are not restricted). A deny-list of known-bad Pi modules is the second layer.
   It also fails when an MCP module is in a chunk before, or without, `src/adapters/mcp/zod-jitless.ts`
   (`ZOD_JITLESS_ORDER`) and when `src/feasibility` is in the bundle (`FEASIBILITY_IN_PRODUCTION`). It reads
   a module graph (modules, importers, per-chunk order) the build records and binds to the emitted chunks
   by SHA-256, and fails closed when the record is missing or stale. One stub importer is allowlisted
   with a reason: `pi-ai/dist/utils/provider-env.js`, the Bun-only path.
5. **Permissions.** The permission table in `docs/compatibility.md` is data that `check:xpi` enforces
   (Decision 15). Model and MCP origins are requested at run time (`optional_host_permissions`) and
   never listed in `host_permissions`; `messagesDelete`, `messagesSend` and `messages.send` are refused.
   `messagesModify` is not needed for display scripts (`scripting` + `messagesRead`).
6. **Licenses.** `licenses/supplemental.json` supplies the license text for packages that ship none
   (the four Pi packages), copied from upstream, so `check:notices` keeps attesting every bundled package.
7. **Providers.** Ollama and other OpenAI-compatible servers use Pi's `openai-completions` API;
   users must allow the extension origin on the server (`OLLAMA_ORIGINS=moz-extension://*`). Anthropic
   works from the browser because Pi sends `anthropic-dangerous-direct-browser-access`.
8. **Tag key.** `$tbas_result` is accepted by `messages.tags.create`.

## Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Replace Pi with a hand-written OpenAI-compatible client and loop | The packages passed every check; replacement costs a loop, a streaming parser and tool-argument validation for no demonstrated gain. Kept as the fallback: the ports hide Pi. |
| Allow `'wasm-unsafe-eval'` or `'unsafe-eval'` in the CSP | No dependency needs it; a relaxed CSP weakens every later story and is a lead decision, not an adapter one. |
| Ajv for tool-input validation | Compiles with `new Function`; blocked by the CSP. |
| Zod (without `jitless`) as the validator | Same `new Function` probe; also a second schema stack beside pi-schema. |
| Stay on cfworker for our own validation as well | Would add a second validator to the surface we maintain, when pi-schema is already required by Pi. Revisit with the unification follow-up. |
| Fail `check:bundle` on every `process`/`node:` string in vendor code | Vendor feature-detection and guarded references are not imports; the rule keys on the module graph and on actual Node built-in imports. |

## Consequences

**Positive**: the later stories build on a verified stack; a CSP or Node built-in regression in any
dependency upgrade now fails the build (`check:bundle`, `check:xpi`) instead of surfacing in the host.
**Negative**: the smoke bundle is about 1.1 MB `smoke/feasibility.js` plus 11 lazy chunks (when a story
bundles Pi and MCP into the product the XPI grows by about that much); two JSON Schema validators in that
bundle; the `zod` allowlist row depends on `src/adapters/mcp/client.ts` being the only way to reach the
MCP client (enforced by `tests/adapters/pi/imports.test.ts` and `ZOD_JITLESS_ORDER`; the smoke would
catch a regression only if a CSP violation event fires). The probe lives in a separate smoke-only build
(`vite build --mode smoke`); the shipping XPI contains none of it and, until a story imports them, none
of Pi, MCP or zod either, so `check:bundle` audits the real dependencies on the smoke build.
**Accepted Risks**: smoke ran on Linux aarch64 against mocks only; Windows, macOS, live Anthropic and
live Ollama are untested and recorded as open questions. The Pi packages ship without a LICENSE file,
so the notice relies on the upstream text copied into `licenses/`.

## Evolution Triggers

- Any bump of `@earendil-works/pi-*`, `@modelcontextprotocol/client` or `zod`: re-run `npm run smoke`
  and `check:bundle`; the pinned versions are part of this decision.
- A dependency that needs WebAssembly or `unsafe-eval`.
- `zod` or the MCP client dropping the CSP-unsafe probe or the Ajv path (the allowlist row can go).
- Pi publishing a LICENSE file in its tarballs (remove `licenses/supplemental.json` entries).
- Smoke or manual-checklist results that contradict the table (for example an optional host grant
  that does not allow `fetch`).

## References

- Origin: direct, S2 feasibility gate of `specs/epic-thunderbird-agent-skeleton`
- Related ADRs: none
- Related specs: specs/epic-thunderbird-agent-skeleton (AC-FEAS-1 to AC-FEAS-5)
