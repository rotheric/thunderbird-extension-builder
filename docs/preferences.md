# Preferences for extension authors

Open Settings from the Space or Thunderbird's Add-ons Manager. A hash in `ui/pages/settings.html` selects a category. Moving between categories keeps mounted controls and their unsaved edits. Back and Forward change the category. Leaving the page can discard unsaved changes.

| Hash | Content |
|---|---|
| `#general` | Run setup again. Also the default location of contributed sections. |
| `#models` | Configured destinations and model names. Expand a model to edit or test it. Testing a model does not save it. |
| `#search` | Open folder setup, monitor indexing, manage jobs or clear the index. |
| `#automation` | Review the classifier's approved folders, destination, tag and current status. Turning it off leaves existing tags in place. |
| `#tools` | Expand an MCP server or add one. Test, discovery and sign-in save the submitted configuration first. Tool selection saves immediately. |
| `#privacy` | Check the last observed mail and tag permissions and manage local data. Review current permissions in Add-ons Manager. |

## Add a preference

Declare a contribution in your module registration. Use a unique id and choose a category from the table without its hash.

```ts
settingsSections: [{
  id: "summary-length",
  title: "Summary length",
  category: "general",
  mount(target) {
    // Render labelled controls, loading and saving through module requests.
    return () => target.replaceChildren();
  },
}],
```

The host groups sections from all installed modules. Missing or unknown categories go to General. A category without sections disappears. Declare the module's `features` to include relevant built-in settings. Existing model, server or job data keeps its management controls available when a module is removed. Turning off onboarding in the appearance settings hides the general setup entry. Search still offers explicit folder setup for configuring indexing.

A mounted section receives interactive authority until unmount. Full refreshes after saved changes can remount all contributed sections. Clean up requests and listeners on unmount. Background requests should validate the displayed version before writing. Built-in forms preserve unrelated edits, including newer edits after submission, across ordinary refreshes. Clearing extension data resets drafts. Job polling replaces only the indexing section.

## Manual checks

1. Open a model editor, type a draft and follow a category link. Go Back and verify the draft remains.
2. Select each authentication type when adding a server. Verify that only fields for that method appear. Decline the site permission and check that retry remains available.
3. Review automation with no model, follow the configuration link, then return after saving. Check that the selected destination and tag synchronization notice appear before approval.
4. Remove a module in a temporary build. Verify that unrelated categories still work and the removed module's section is gone.

Before an ordinary redraw the settings host dispatches `settingsrefresh` on each mounted target just before unmount. The classifier uses this to retain explicit checkbox edits in memory for the next mount. It fetches the latest approval, folders and model again, restores edits only for available folders, and labels them as unsaved. Clearing data and leaving the page unmount without this event. Never retain actions, grants, destination signatures or credentials in a module draft.
