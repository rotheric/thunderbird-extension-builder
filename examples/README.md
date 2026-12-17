# Examples

Small code examples that are not part of the shipped extension.

- `examples/word-count/index.ts`: the smallest useful module, a view in the Space that sends one background request. Copy it to
  `src/reference/<id>/` (here `<id>` is word-count), register it in `src/composition.ts`, add its id to `scripts/lib/reference-modules.mjs` and name it in `AGENTS.md`, as [docs/customization.md](../docs/customization.md)
  describes. `tests/build/docs-example.test.ts` registers it with the real module host, so it keeps compiling with the code, and checks that the copy passes `npm run check:exports` and `npm run check:deps`.

The five reference modules under `src/reference/` are the larger examples: a tool (`src/reference/chat/tools.ts`), a workflow with a
host-owned grant (`src/reference/classification/`), a menu and native tagging (`src/reference/filter/`), search
(`src/reference/semantic-search/`) and a popup view (`src/reference/briefing/message-view.ts`).

There is no privileged (Experiment) example: see [docs/experiments.md](../docs/experiments.md) for why and for the references.
