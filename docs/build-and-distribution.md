# Build and distribution

How to build, check, load, install, sign and version the XPI. The commands are the `package.json` scripts; `AGENTS.md` lists the
same set and `npm run check:docs` keeps the two in step.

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
| `npm run check:xpi [-- <xpi>] [-- --root <dir>]` | Lint an XPI (manifest, CSP, forbidden files, secrets in content and entry names, eval, remote scripts, `docs/compatibility.md` agreement), and check that every `browser.*` / `messenger.*` call in the project's `src/adapters/thunderbird` and `src/background` has a Permission table row, so does each method its structural API interfaces declare (`API_CALL_NOT_IN_TABLE`, `API_INTERFACE_UNMAPPED`, AC-FEAS-6; `--root` names the project, default this repository, and `npm run package` passes its own). Defaults to the single `dist/*.xpi`. |
| `npm run check:docs [-- --root <dir>]` | Check `AGENTS.md`, `docs/` and `skills/` against the repository (AC-DOC-*): the required markers (a heading followed by at least 40 words), that `AGENTS.md` names exactly these scripts, that every cited `npm run` script and repository path exists, the seven skills' frontmatter, and the UI catalogue's fields, images and captions. |
| `npm run check:removal [-- --only <id>[,<id>]] [-- --keep]` | The module-removal matrix (AC-REL-1): for each module of `scripts/lib/reference-modules.mjs` the tree has, in a temporary copy, delete `src/reference/<id>/`, its `// <module:ID>` block and `tests/reference/<id>/`, fail on any remaining mention of the module in `src/` or `tests/` (`REMOVAL_DANGLING_REFERENCE`; `tests/seeded/` is data), then run `typecheck`, `npm test` (which must still count tests), the build and `npm run package` (with `check:xpi`), and require that the module's registration constant (the factory its block registers) is in the full build and in no built file after the removal. Slow: one suite run per module. The working tree is never changed. |
| `npm run check:notices` | Fail if a bundled package has no entry (package, version, license) in `THIRD-PARTY-NOTICES.txt`, or whose license is `UNKNOWN`/empty or has no license text (`NOTICE_LICENSE_UNKNOWN`). |
| `npm run build:smoke` | `vite build --mode smoke`: builds `src/feasibility/entry.ts` (the S2 probe and CSP watcher, with the real Pi and MCP dependencies) into `build-meta/smoke/out/smoke/`, with its own chunk map, module-graph record, package list and notices in `build-meta/smoke/`. Smoke-only: the shipping XPI never contains it. `npm run smoke` runs this itself. |
| `npm run check:bundle [-- <build-dir> --modules <bundle-modules.json> [--allow-feasibility]]` | Audit the bundle's module graph (`build-meta/bundle-modules.json`, written by the build and bound to the emitted chunks by SHA-256; missing or stale record fails closed). Fails on a Node built-in import (`fs`, `child_process`, `net`, `tls`, `http`, `https`, `os`, `path`), the MCP stdio/server/Node-transport modules, `ajv` (the MCP client must resolve its `browser` export condition so the cfworker validator is used), a Pi module imported by anything outside `@earendil-works/*` other than the four allowed entry files (`@earendil-works/pi-ai/models`, `/providers/openai`, `/providers/anthropic`, `/api/openai-completions.lazy`; the pi-ai root only through `pi-agent-core`; `PI_IMPORT_EDGE_FORBIDDEN`), a deny-list of known-bad Pi modules, an MCP module in a chunk before or without `src/adapters/mcp/zod-jitless.ts` (`ZOD_JITLESS_ORDER`), any `src/feasibility` module (`FEASIBILITY_IN_PRODUCTION`), and, as a text backstop under its own code, the probe's reserved literals in an emitted chunk (`FEASIBILITY_TEXT_IN_PRODUCTION`; see "Reserved probe tokens" below). `--allow-feasibility` is for the smoke build only and `npm run package` never passes it. |
| `npm run smoke [-- --install esr/stable\|latest/candidate] [-- --out <dir>]` | One-off in-VM smoke (spec Decision 14): builds the smoke bundle (`build:smoke`), audits it, adds it and a trigger script to a copy of the packaged XPI and sideloads that copy into a disposable Thunderbird profile under `xvfb-run`, recording what the event page did and the SHA-256 of the production XPI, the smoke build and the XPI it tested in `smoke-result.json`. Needs the Thunderbird snap, `xvfb-run` and a prior `npm run package`; install the snap first with `sudo snap install thunderbird --channel=esr/stable` (ESR) or `sudo snap refresh thunderbird --channel=latest/candidate` (Release candidate), or let `--install <channel>` run the matching command (needs sudo). Without `--xpi` it tests the single `dist/*.xpi` (or `dist/<name>-<version>.xpi` when there are several) and otherwise exits 2 naming the candidates. Not part of `npm test`; results are recorded in `docs/compatibility.md` ("Automated smoke"). |
| `npm run verify:reproducible` | Build in two fresh temp copies, each with its own `npm ci`, and fail unless the XPI SHA-256 hashes are equal. npm is started without a shell on every platform: through `npm_execpath` under `npm run`, otherwise through the `npm-cli.js` installed next to node. |

## Deterministic XPI

Entries are sorted bytewise, mtime is fixed to 1980-01-01, and deflate level, OS and file attributes are fixed (fflate `zipSync`). Build output uses no hashed file names and no minification. The same commit, OS and Node version always produce byte-identical XPIs.

## Bundled dependencies

`pi-ai`, `pi-agent-core`, `pi-schema`, `@modelcontextprotocol/client` and `zod` are production dependencies. The shipping XPI contains only what `src/composition.ts` reaches: all five, with the packages they import (the OpenAI and Anthropic SDKs among them). `THIRD-PARTY-NOTICES.txt` lists the exact set of the last build. The S2 feasibility probe lives in the smoke-only build (`npm run build:smoke`), which is audited with the same checks. `THIRD-PARTY-NOTICES.txt` lists everything that reached the production module graph. `@modelcontextprotocol/server` is a dev dependency used only by the local mock MCP server in `scripts/smoke/` and the tests.

- Import Pi only from the four subpaths named under `check:bundle`; the MCP client only through `src/adapters/mcp/client.ts`, which imports the zod guard first and is the only module under `src/` allowed to import `@modelcontextprotocol/client`. `tests/adapters/pi/imports.test.ts` polices the source, `check:bundle` the bundle (import edges and per-chunk order).
- `src/adapters/mcp/zod-jitless.ts` runs before the MCP client creates any Zod schema because `client.ts` imports it first (see "Eval allowlist" in `docs/compatibility.md`).
- `src/feasibility/` is the S2 probe: never import it from product code; `check:bundle` fails the production bundle if it appears.
- A bundled package whose tarball ships no license file needs an entry in `licenses/supplemental.json` pointing at the license text copied from its repository; otherwise `check:notices` fails (`NOTICE_LICENSE_UNKNOWN`).
- `npm run build` writes three side outputs under `build-meta/` (all git-ignored): `bundled-packages.json`, `chunk-modules.json` (eval attribution) and `bundle-modules.json` (check:bundle: modules, importers and dynamic importers of every module, and per chunk the SHA-256 and the module order). `npm run build:smoke` writes the same three, plus its notices and its output, under `build-meta/smoke/`. They are hashed and indexed from the bytes that are written (`writeBundle`), because Vite rewrites chunk code after plugins' `generateBundle` hooks.

## Temporary loading

For development and debugging, load the built extension without installing it: in Thunderbird open the Add-ons Manager, choose the
gear menu, Debug Add-ons, then Load Temporary Add-on, and pick `build/manifest.json` (or the XPI in `dist/`). A temporary add-on is
removed when Thunderbird quits, and its Inspect button opens the developer tools for the background page. Use a disposable profile
(`thunderbird -P` or `-profile <dir>`) and synthetic mail such as the files in `fixtures/mail/`, never a real account, for anything
that tags, moves or sends.

## Install from file

The normal installation is the unsigned XPI from `dist/`: Add-ons Manager, gear menu, Install Add-on From File, then confirm the
permissions. This installs it permanently (spec Decision 1), unlike temporary loading, so test this path too before a delivery.
`docs/compatibility.md` records the versions on which installation was observed (the automated smoke dropped the XPI into a profile)
and the ones still to be confirmed by the manual checklist (MV-1); a release on which Thunderbird requires signatures needs signing.

## Optional ATN unlisted signing

Optionally, a fork can have its XPI signed by addons.thunderbird.net (ATN) without listing it publicly: create a developer account,
submit the XPI as an unlisted (self-distributed) add-on, provide the source code and build instructions the reviewers ask for (this
repository builds reproducibly with `npm ci`, then `npm run build`, then `npm run package`, the sequence
`npm run verify:reproducible` runs in fresh copies), and download the signed file. Signing is not needed for the
install-from-file workflow on the targeted versions, and this project performs no submission; follow the current ATN policies.

## A distinct gecko.id for forks

`manifest.json` uses `thunderbird-agent-skeleton@example.invalid` as `browser_specific_settings.gecko.id`; the `.invalid` top-level
domain cannot collide with a real extension. Thunderbird identifies an installed add-on by this id, so a fork that should coexist
with the original or with another fork must choose its own id (for example `my-mail-helper@example.org`, a domain the author
controls) and a new `name`, and keep that id for every later update of the same fork. Never reuse another extension's id.

## Versioning

Set `version` in `manifest.json` and in `package.json` together: `npm run package` refuses to build when they differ, and names the
XPI `<name>-<version>.xpi` from the `package.json` name and version. Increase the version for every build given to a user, so each
delivered file is distinguishable and an update is recognizably newer than the installed one. Keep `strict_min_version` (153.0) at the lowest version tested, and record tested
versions in `docs/compatibility.md`. A fork owns its own version history.

## Release

A release commits `dist/<name>-<version>.xpi` (the one file in `dist/` that `.gitignore` lets through) with the source it was built
from (AC-REL-3):

1. On the release tree run the checks a delivery runs (`AGENTS.md`), plus `npm run check:removal` and `npm run verify:reproducible`.
2. Run `npm run package` and commit the XPI in the same commit as its source.
3. Prove it on that commit, in a clean checkout: `npm ci`, `npm run build`, `npm run package` and then `git diff --exit-code -- dist/`,
   which fails if the fresh package differs from the committed file by a single byte. Record the SHA-256 (`sha256sum
   dist/<name>-<version>.xpi`) in the release notes; every result of the manual checklist ([manual-verification.md](manual-verification.md)) names the hash it tested.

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
