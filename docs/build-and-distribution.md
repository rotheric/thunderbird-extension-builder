# Build and distribution

S1 creates this file; S15 completes it.

## Requirements

- **Node.js `>=22.12.0 <23`** (the `engines.node` field in `package.json`; this file states the same range). Developed on Node 22.24.0.
- npm 10 (ships with Node 22). Dependencies are pinned to exact versions and `package-lock.json` is committed, so always install with `npm ci`.

## Commands

| Command | What it does |
|---|---|
| `npm ci` | Install exactly the locked dependencies. |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm test` | Vitest, including a seeded-negative test for every `check:*` script. |
| `npm run build` | Vite build into `build/`: background event page, page shells, `manifest.json`, `LICENSE`, `THIRD-PARTY-NOTICES.txt`. Also refreshes the repo-root `THIRD-PARTY-NOTICES.txt`, `build-meta/bundled-packages.json` and `build-meta/chunk-modules.json` (the chunk-to-package map `check:xpi` uses; `TBAS_NOTICES_FILE` / `TBAS_BUILD_META_DIR` redirect these outputs; `npm run package` reads `build-meta/` through the same `TBAS_BUILD_META_DIR` and checks the notices copy in `build/` and the one inside the XPI). |
| `npm run package` | Scan `build/` for test sentinels, zip it to a staged file, run `check:xpi`, `check:notices`, `check:bundle`, and only then rename it to `dist/<name>-<version>.xpi` (deterministic). A failing check leaves no XPI in `dist/`. |
| `npm run check:deps [-- --root <dir>]` | Audit `src/` against the dependency rules: `src/domain` and `src/application` import no adapter, UI, background, reference module, composition root, Pi package, MCP SDK, `idb`, TypeBox or `browser`/`messenger` global (AC-ARCH-1); only `src/composition.ts` imports `src/adapters/**` (AC-ARCH-2; `src/feasibility`, the smoke-only probe, is exempt with a stated reason); reference modules never import each other, the composition root, `background`, `feasibility` or `ui`, nor the privileged `createGuardedActions` / `ModuleHost` (by name or by the path of `application/guarded-actions` or `application/module-registration`; `REFERENCE_FORBIDDEN_IMPORT`), and never name `MailActions` or `McpClient` (AC-POL-5); the composition root has one well-formed `// <module:ID>` ... `// </module:ID>` block per module, mentions a module nowhere else and names no raw port inside a block (Decision 10); and no `eval`, `Function`, `importScripts`, remote or computed `import()`, remote `<script src>` or `import.meta` use other than `import.meta.url` (so no `import.meta.glob`, which would import modules the layer rules cannot see) appears under `src/` (AC-SEC-3). Comments, strings and regex literals are blanked first. `npm run package` runs it before the other checks. |
| `npm run check:xpi [-- <xpi>]` | Lint an XPI (manifest, CSP, forbidden files, secrets, eval, remote scripts, `docs/compatibility.md` agreement). Defaults to the single `dist/*.xpi`. |
| `npm run check:notices` | Fail if a bundled package has no entry (package, version, license) in `THIRD-PARTY-NOTICES.txt`, or whose license is `UNKNOWN`/empty or has no license text (`NOTICE_LICENSE_UNKNOWN`). |
| `npm run build:smoke` | `vite build --mode smoke`: builds `src/feasibility/entry.ts` (the S2 probe and CSP watcher, with the real Pi and MCP dependencies) into `build-meta/smoke/out/smoke/`, with its own chunk map, module-graph record, package list and notices in `build-meta/smoke/`. Smoke-only: the shipping XPI never contains it. `npm run smoke` runs this itself. |
| `npm run check:bundle [-- <build-dir> --modules <bundle-modules.json> [--allow-feasibility]]` | Audit the bundle's module graph (`build-meta/bundle-modules.json`, written by the build and bound to the emitted chunks by SHA-256; missing or stale record fails closed). Fails on a Node built-in import (`fs`, `child_process`, `net`, `tls`, `http`, `https`, `os`, `path`), the MCP stdio/server/Node-transport modules, `ajv` (the MCP client must resolve its `browser` export condition so the cfworker validator is used), a Pi module imported by anything outside `@earendil-works/*` other than the four allowed entry files (`@earendil-works/pi-ai/models`, `/providers/openai`, `/providers/anthropic`, `/api/openai-completions.lazy`; the pi-ai root only through `pi-agent-core`; `PI_IMPORT_EDGE_FORBIDDEN`), a deny-list of known-bad Pi modules, an MCP module in a chunk before or without `src/adapters/mcp/zod-jitless.ts` (`ZOD_JITLESS_ORDER`), any `src/feasibility` module (`FEASIBILITY_IN_PRODUCTION`), and, as a text backstop under its own code, the probe's reserved literals in an emitted chunk (`FEASIBILITY_TEXT_IN_PRODUCTION`; see "Reserved probe tokens" below). `--allow-feasibility` is for the smoke build only and `npm run package` never passes it. |
| `npm run smoke [-- --install esr/stable\|latest/candidate] [-- --out <dir>]` | One-off in-VM smoke (spec Decision 14): builds the smoke bundle (`build:smoke`), audits it, adds it and a trigger script to a copy of the packaged XPI and sideloads that copy into a disposable Thunderbird profile under `xvfb-run`, recording what the event page did and the SHA-256 of the production XPI, the smoke build and the XPI it tested in `smoke-result.json`. Needs the Thunderbird snap, `xvfb-run` and a prior `npm run package`; install the snap first with `sudo snap install thunderbird --channel=esr/stable` (ESR) or `sudo snap refresh thunderbird --channel=latest/candidate` (Release candidate), or let `--install <channel>` run the matching command (needs sudo). Not part of `npm test`; results are recorded in `docs/compatibility.md` ("Automated smoke"). |
| `npm run verify:reproducible` | Build in two fresh temp copies, each with its own `npm ci`, and fail unless the XPI SHA-256 hashes are equal. |

## Deterministic XPI

Entries are sorted bytewise, mtime is fixed to 1980-01-01, and deflate level, OS and file attributes are fixed (fflate `zipSync`). Build output uses no hashed file names and no minification. The same commit, OS and Node version always produce byte-identical XPIs.

## Gecko id

`manifest.json` uses `thunderbird-agent-skeleton@example.invalid`. The `.invalid` TLD cannot collide with a real extension. **Forks must change it** (and `name`), because Thunderbird identifies an installed add-on by this id.

## Bundled dependencies

`pi-ai`, `pi-agent-core`, `pi-schema`, `@modelcontextprotocol/client` and `zod` are production dependencies. The shipping XPI contains only what `src/composition.ts` reaches. Since S3 that is `@earendil-works/pi-schema` (the JSON Schema validator behind `ToolRegistry`, configured exactly like Pi's own, formats included); `pi-ai`, `pi-agent-core`, the MCP client and `zod` stay out until a later story wires their adapters. The S2 feasibility probe that exercises them all lives in the smoke-only build (`npm run build:smoke`), which is audited with the same checks. `THIRD-PARTY-NOTICES.txt` lists everything that reached the production module graph. `@modelcontextprotocol/server` is a dev dependency used only by the local mock MCP server in `scripts/smoke/` and the tests.

- Import Pi only from the four subpaths named under `check:bundle`; the MCP client only through `src/adapters/mcp/client.ts`, which imports the zod guard first and is the only module under `src/` allowed to import `@modelcontextprotocol/client`. `tests/adapters/pi/imports.test.ts` polices the source, `check:bundle` the bundle (import edges and per-chunk order).
- `src/adapters/mcp/zod-jitless.ts` runs before the MCP client creates any Zod schema because `client.ts` imports it first (see "Eval allowlist" in `docs/compatibility.md`).
- `src/feasibility/` is the S2 probe: never import it from product code; `check:bundle` fails the production bundle if it appears.
- A bundled package whose tarball ships no license file needs an entry in `licenses/supplemental.json` pointing at the license text copied from its repository; otherwise `check:notices` fails (`NOTICE_LICENSE_UNKNOWN`).
- `npm run build` writes three side outputs under `build-meta/` (all git-ignored): `bundled-packages.json`, `chunk-modules.json` (eval attribution) and `bundle-modules.json` (check:bundle: modules, importers and dynamic importers of every module, and per chunk the SHA-256 and the module order). `npm run build:smoke` writes the same three, plus its notices and its output, under `build-meta/smoke/`. They are hashed and indexed from the bytes that are written (`writeBundle`), because Vite rewrites chunk code after plugins' `generateBundle` hooks.

## Installing

The XPI is unsigned and installed from file (spec Decision 1). `docs/compatibility.md` records the versions on which that was observed (automated smoke) and the ones still to be confirmed by the manual checklist.

## Reserved probe tokens

The smoke-only probe (`src/feasibility`) is the only code that may emit these exact literals, and
`check:bundle` reports `FEASIBILITY_TEXT_IN_PRODUCTION` when an emitted production chunk contains
one (a backstop behind the module-graph rule `FEASIBILITY_IN_PRODUCTION`):

- the event names `"tbas-feasibility"` and `"tbas-feasibility-done"`, as quoted string literals;
- the console markers `TBAS_SMOKE_RESULT`, `TBAS_SMOKE_CSP_VIOLATION` and `TBAS_SMOKE_FATAL`;
- the console lines `TBAS_SMOKE event received`, `TBAS_SMOKE event-page-start` and `TBAS_SMOKE onSuspend`.

Nothing broader is reserved: `console.log("TBAS_SMOKE is just a word")` in production code passes.
Production code must not use any of the tokens above, in a string, template or comment that
survives minification. The smoke trigger's own markers (`TBAS_SMOKE_CSP_CONTROL*`) live only in
`smoke/trigger.js`, which the smoke runner adds to a copy of the XPI.
