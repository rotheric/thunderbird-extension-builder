---
name: create-filter
description: Build or change a user-started prompt filter that asks the configured model one question per message and shows the matches, optionally as a native tag folder. Use when the user wants to find mail by a condition in plain language.
---

# Create a filter

The reference is `src/reference/filter/`. Copy its shape rather than starting from nothing.

1. Agree on the condition in one sentence, with examples and counterexamples (`skills/requirements-interview/SKILL.md`).
2. Write the question and its output schema in the module's `prompts.ts` (`filterInstructions`, `filterSchema` and
   `FILTER_JSON_SCHEMA` in `src/reference/filter/prompts.ts`). Prompts and schemas live only there (`npm run check:deps`,
   AC-PROMPT-5). The schema is validated on every reply; a provider without native structured output gets the schema in the
   prompt and is asked again (`docs/capabilities.md`).
3. Run the model in the background, not in the page: the view sends a module request (`background.request`) and the module's
   `requests.handle` runs it with the request's interactive actions (see `src/reference/filter/requests.ts`). The view shows the
   configured model before the user clicks Run, so the send is bound to what they saw.
4. Choose the presentation with the user (`docs/ui-catalog.md`): the extension-owned list in the view (no metadata change), or a
   native tag folder. Tagging is a second, explicit step through `ModuleContext.projection` (`ProjectionService`): it asks once,
   keeps a ledger before the first tag, cleans the previous run and touches only extension-owned keys (`tbas_` prefix). Tell the user
   that tags on IMAP accounts are stored on the server.
5. Offer a message-list menu entry if the user wants to start from a selection (`menus` with `opensView`, as the reference does).
6. Test with doubles, like `tests/reference/filter/`: the verdict parsing, a model failure, a moved message, the tag step's
   confirmation and cleanup. Then run the checks in `skills/build-and-verify/SKILL.md`.

Do not add moving or deleting matches without the destructive-operations steps in `AGENTS.md`.
