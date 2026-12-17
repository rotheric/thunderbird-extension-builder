# Customization

How to change what the extension does. Every feature is a module: a directory under `src/reference/` and one block in
`src/composition.ts`. A module's factory receives a `ModuleContext` and returns a `ModuleRegistration`
(`src/application/module-registration.ts`); the host registers what it contributes and binds authority at each dispatch. The
rules a change must keep are in [architecture.md](architecture.md); the user-facing UI options are in [ui-catalog.md](ui-catalog.md).
A copyable minimal module is `examples/word-count/index.ts`.

To add a module, create `src/reference/<id>/index.ts` exporting a factory, add its block to the composition root, add `<id>` to the
list in `scripts/lib/reference-modules.mjs` (the documentation test fails on a module directory or block missing from it, and
`npm run check:removal` removes each listed module in a copy of the tree to prove nothing else depends on it), and name it in
`AGENTS.md`:

```ts
// <module:word-count>
import { wordCountModule } from "./reference/word-count";
moduleFactories.push(wordCountModule);
// </module:word-count>
```

## Change a prompt

Prompts, output schemas and default model roles live only in the module's `prompts.ts` (for example
`src/reference/filter/prompts.ts`); `npm run check:deps` rejects a prompt-named value in the application or adapter layers. Edit the
instructions there and keep the JSON Schema and its `parse` function in step: every reply is validated, and a provider without
native structured output receives the schema in the prompt and is asked again (see [capabilities.md](capabilities.md)). When a module
caches answers by prompt, bump its version constant (`CLASSIFIER_PROMPT_VERSION`, `SUMMARY_PROMPT_VERSION`) so an answer to the old
question is never served for the new one. Update the module's tests for the new wording and any changed schema.

## Add a tool

A tool is something the agent may call. Add it to the module's `tools`: a name, a description, an input JSON Schema and a handler
`(args, { actions, signal })`. The registry validates the schema at registration and the arguments at every call, and refuses a
call without the dispatching caller's `actions`. The handler gets a revocable child of those actions, so it acts with the caller's
authority and no more; pass `signal` to every guarded call. The default policy (`src/application/policy.ts`) allows read-only mail
tools and, for a caller on a page, asks for confirmation before tagging and before every MCP call (a workflow instead runs the
actions its allow-list names without asking a person; an MCP action also needs the server in the workflow's grant); add a policy entry if your tool needs a decision. Treat
what the tool returns as untrusted mail data. The chat's read tools in `src/reference/chat/tools.ts` are the reference.

## Add a workflow

A workflow is background work that acts as itself. Declare it in `workflows` with an id, the smallest `allowedActions` list and a
`run(actions, input)`; anything not on the list is denied, and background workflows never prompt. In the background a module's
`mail` reads only inside its active grants' folders; a read under a request's or tool call's live `actions` is the user's own. Start it with
`ModuleContext.workflows.run` or `schedule`. For work that must survive suspension, add a job kind in `jobs` (checkpointed by the
shared `JobRunner`); for new mail, a subscriber in `newMail`. A workflow that sends mail to a model needs a host-owned grant
(`WorkflowGrants`, `src/application/workflow-grants.ts`) granted from a trusted page request and every send through
`background.runModels`, which re-checks it. The classifier in `src/reference/classification/` is the reference; the steps are in
`skills/create-workflow/SKILL.md`.

## Add a view

A view is a screen in the Space (`views`), a per-message view in the toolbar popup (`messageViews`), a settings section
(`settingsSections`) or a cached result for the inline panel (`insights`). A view is mounted in an extension page with
`mount(target, actions)` and keeps its interactive actions until it is unmounted. A page cannot write records, call a model or reach an
endpoint, so the view sends a module request (`background.request`) that the module's `requests.handle` answers in the background,
where a confirm-class action is relayed back to the page for the user's answer. Render with plain DOM and the shared styles; see
`skills/create-view/SKILL.md` and the reference views such as `src/reference/semantic-search/view.ts`.

## Remove a module

Delete the module's directory under `src/reference/`, its `// <module:ID>` block in `src/composition.ts`, its tests under
`tests/reference/`, and its rows in `AGENTS.md` and [ui-catalog.md](ui-catalog.md). Nothing else may mention it: `npm run check:deps`
fails when the composition root names the module outside its block or another module imports it, and `npm run check:docs` fails
while a document still cites a removed path. So remove every citation of the module in the documents too (`AGENTS.md`,
`docs/`, `skills/`, `examples/`): the backticked paths and links under `src/reference/<id>/` and `tests/reference/<id>/`. The
documentation test inside `npm test` tolerates exactly those citations of an absent module, so the test suite stays green right
after the code is gone, while `npm run check:docs` stays strict until the citations are gone too. Then run the full checks. Keep
the id in `scripts/lib/reference-modules.mjs`: an absent listed module is skipped by `npm run check:removal`, and only listed ids
have their citations tolerated.

Data the module left in a user's profile stays there after the update: its records, and any tags it put on messages, which the new
build no longer knows how to remove. "Clear all local data" in the old build removes them, but it is not a module cleanup: it also
deletes the search index, all settings, saved API keys and MCP credentials, and every other module's data, so the user has to set
the extension up again. Say this to the user before recommending it. If they want to keep the rest, the alternative is a one-time
cleanup of only the removed module's tags and records in the removing update; the skeleton does not provide one, so write it with
the same guards and tests as any other mail change, or leave the leftovers and tell the user what remains.

## Replace an adapter

Write another implementation of the port (`src/domain/`) and wire it in `src/composition.ts`, the only file that imports adapters.
For example, a different vector store implements `VectorStore` (`src/domain/search.ts`) in place of
`src/adapters/indexeddb/vector-store.ts`. Port types never mention SDK types, so the application does not change.

## Shape the user interface

Start with the [example configurations](../examples/README.md#choose-a-starting-point). Use `manifest.json` for the displayed name. Vite escapes it for the page titles and headers. The Space title and default OAuth client name follow the same setting. Choose defaults in `src/ui/appearance.ts`. Adjust `--accent`, `--accent-fg`, surface colors, spacing, radii and widths in both themes in `src/ui/pages/pages.css`.

| Default | Effect |
|---|---|
| `navigation` | `auto` removes the switcher for one view, uses a row through four and groups five or more vertically. Choose `horizontal` or `vertical` to override. Narrow windows use a scrollable row. |
| `defaultView` | Optional registered view ID. A URL fragment takes priority. An absent ID falls back to the first view. |
| `density` | `comfortable` or `compact` across the built pages. |
| `showSpace` | Controls the native Space button. A build with zero views omits it automatically. Menu entries targeting a view can still open that page. |
| `showSettings` | Controls the Space header shortcut. Contextual links and the Add-ons Manager options entry remain available. |
| `showOnboarding` | Controls the first-run tab and general setup shortcut. Explicit search setup stays reachable for index management. |

The registration declares presentation requirements. They confer no permissions. Use `features` for the built-in settings and [guided setup](setup.md), `settingsSections` for [category-specific preferences](preferences.md) and `wizardSteps` for optional module setup. Declare `generative` for answers, `search` for embedding and index management, `tools` for MCP configuration and `automation` for the classification setup choice. Existing stored connections remain manageable even after removing a consumer.

A typical contribution inside a factory can use the following shape.

```ts
views: [{
  id: "reader",
  title: "Read a selection",
  navigationLabel: "Reader",
  description: "Choose messages in Thunderbird before opening this view.",
  category: "Mail",
  order: 20,
  layout: "standard",
  mount(target, actions) {
    // Render task controls. The shell already provides the page heading.
    return () => target.replaceChildren();
  },
}],
```

Choose unique IDs for views and settings sections. Lower order numbers come first. The default order is 100 and ties retain registration order. A vertical switcher groups views by category. `icon` is optional decorative text. Use `wide` for a layout that needs the full workspace.

### Shared controls and state

The shell and modules can import `src/presentation/dom.ts`. Keep that layer free of SDKs, host access and network requests. Use `h`, `field`, `button`, `actionBar`, `section`, `disclosure` and `status` for labelled controls and progress. Pair a destination line with a `settingsLink` using `destinationNotice`. Use `mailRow` inside a list wrapped in `.mail-results`. Pass a button wired to a guarded open, or plain text when opening is unavailable. The shared stylesheet includes optional reference styles in `src/ui/pages/modules.css`. A fork can remove unused selectors there.

Use `bindReadPermission` with the module context for an explicit permission request. The optional `hasReadAccess` function checks only read permissions. It cannot grant access. Dispose the binding on unmount. An empty view should explain the next action. During work set `data-running="true"` on a descendant of the mount, expose progress through a live status and offer cancellation. Reset the attribute on every exit. Switching views prompts before interrupting marked work. Unmount still needs to cancel operations and release listeners.

For non-secret, unsent input, give the control a stable ID and a `data-draft` attribute. The Space remembers textareas, selects and explicit text, search and number inputs within that tab. A restored field receives a non-bubbling `draftrestore` event so it can update dependent controls. Do not trigger work on restoration. Never opt credentials, saved grants, results, selection tokens or message bodies into drafts. A fresh mount receives fresh authority and must check its destination again. The word-count example demonstrates the pattern.

Run the [browser checks](../scripts/ui-preview/README.md) and [manual Thunderbird checks](manual-verification.md#mv-3-placement-keyboard-and-themes) after changing the shell.
