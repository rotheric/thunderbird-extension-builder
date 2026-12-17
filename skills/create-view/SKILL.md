---
name: create-view
description: "Add or change a UI surface for a module: a view in the Space, a per-message view in the toolbar popup, an inline-panel result, a settings section or a message-list menu entry. Use when the user wants to see or start something in Thunderbird."
---

# Create a view

Show the user the options in `docs/ui-catalog.md` first. Each surface is a field of `ModuleRegistration`:

| Surface | Field | Notes |
|---|---|---|
| A screen in the Space | `views` | Mounted by `src/ui/space-shell.ts`; interactive while mounted. |
| A view of the displayed message (toolbar popup) | `messageViews` | Mounted by `src/ui/popup-shell.ts` for one message. |
| A cached result in the inline panel | `insights` | Background only, cached data only, never a model call. |
| A section of the settings page | `settingsSections` | Choose a category in [preferences](../../docs/preferences.md). |
| A message-list menu entry | `menus` | Runs in the background with every selected message; `opensView` opens one of your views. |

1. Follow [UI customization](../../docs/customization.md#shape-the-user-interface). The shell renders the heading. Declare the required features, supply a short navigation label and mark only non-secret draft fields. Render with plain DOM and the helpers in `src/presentation/dom.ts`; use native controls, labels and the styles in `src/ui/pages/pages.css`
   (dark mode and focus are covered). Insert mail text as text, never as HTML.
2. A view runs in a page, which may not write records, call a model or touch an endpoint. Send a module request instead
   (`background.request(type, payload, { signal })` in the view, `requests.handle` in the module), and give long requests a
   deadline in `requests.deadlines`. A confirm-class action inside the request is confirmed in the page that sent it.
3. Use the `actions` your mount receives for user actions such as opening a message, and stop using them after unmount.
4. Test the view in jsdom like `tests/ui/` and `tests/reference/*/view.test.ts`, including keyboard use and the axe check in
   `tests/ui/accessibility.test.ts`. Native placement and theme fit are checked by hand (MV-3).

Prefer a supported surface over an Experiment; see `docs/experiments.md` before considering one.
