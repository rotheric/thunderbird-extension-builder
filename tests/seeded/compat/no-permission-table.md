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

