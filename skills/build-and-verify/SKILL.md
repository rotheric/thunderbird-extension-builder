---
name: build-and-verify
description: Run the type, test and architecture checks, build and package the XPI, and prepare the delivery notes with install instructions, limitations and unverified behaviour. Use before handing any change or build to the user.
---

# Build and verify

All commands are `package.json` scripts; `AGENTS.md` lists them all.

1. `npm ci` once, with Node `>=22.12.0 <23`.
2. `npm run typecheck` and `npm test`. The suite needs no Thunderbird, model or network.
3. `npm run check:deps`, `npm run check:exports` and `npm run check:docs`: the layer and module-block rules, unused exports, and
   that the documents still match the code. When you remove or rename something, update `AGENTS.md` and `docs/` until
   `npm run check:docs` is clean.
4. `npm run build` and `npm run check:bundle`.
5. `npm run package` writes `dist/<name>-<version>.xpi` only if the XPI, notices and bundle checks pass. For a fork, set a distinct
   `browser_specific_settings.gecko.id`, a name and a version first (`docs/build-and-distribution.md`).
6. Optionally `npm run verify:reproducible` (two clean builds, one hash) and, in a VM with the Thunderbird snap, `npm run smoke`.
7. Deliver the XPI with install instructions (Add-ons Manager, gear menu, Install Add-on From File), the permissions it asks for,
   the known limitations, and the behaviour you could not verify in a real Thunderbird (the manual checks in
   `docs/compatibility.md`). Never call something verified because the unit tests pass.
