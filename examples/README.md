# Examples

Small code examples that are not part of the shipped extension.

- `examples/word-count/index.ts`: the smallest useful module, a view in the Space that sends one background request. Copy it to
  `src/reference/<id>/` (here `<id>` is word-count), register it in `src/composition.ts`, add its id to `scripts/lib/reference-modules.mjs` and name it in `AGENTS.md`, as [docs/customization.md](../docs/customization.md)
  describes. `tests/build/docs-example.test.ts` registers it with the real module host, so it keeps compiling with the code, and checks that the copy passes `npm run check:exports` and `npm run check:deps`.

The five reference modules under `src/reference/` are the larger examples: a tool (`src/reference/chat/tools.ts`), a workflow with a
host-owned grant (`src/reference/classification/`), a menu and native tagging (`src/reference/filter/`), search
(`src/reference/semantic-search/`) and a popup view (`src/reference/briefing/message-view.ts`).

There is no privileged (Experiment) example: see [docs/experiments.md](../docs/experiments.md) for why and for the references.

## Choose a starting point

Use a fresh profile and follow the [module removal guide](../docs/customization.md#remove-a-module). Keep only the registrations in the second column. Give a distributed fork its own name and add-on ID. When no module contributes a popup, remove `message_display_action` from the manifest and adjust the manifest assertion in the UI integration test.

| Example | Keep | Expected experience |
|---|---|---|
| Full assistant | All five reference modules | Four Space views, the analysis popup and opt-in classification. |
| Minimal filter | Filter | A single screen with no navigation strip. The context menu opens it with the selection. |
| Search assistant | Semantic search | Only search setup, with no generative model request. |
| Message companion | Briefing | Set `showSpace` to false. Use the message popup to summarize and the inline panel for cached results. |
| Automation | Classification | No Space. Choose Automation in Settings and review the folders and destination before enabling. |
| Local word count | The word-count example alone | No setup tab or model. The only task is counting words. |

To install the word-count example, remove the `src/` segment in both relative imports after copying it. The [fork build check](../scripts/ui-preview/README.md#smaller-forks) demonstrates all five smaller configurations. Its temporary copies exercise the build only. A maintained fork also updates the catalogue, module list, tests and permissions to match the chosen surfaces.
