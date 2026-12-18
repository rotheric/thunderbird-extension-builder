# Preferences for extension authors

Open Settings from the Space or Thunderbird's Add-ons Manager. A hash in `ui/pages/settings.html` selects a category. Moving between categories keeps mounted controls and their unsaved edits. Back and Forward change the category. Leaving the page can discard unsaved changes.

| Hash | Content |
|---|---|
| `#general` | Choose active mail accounts and run setup again. Also the default location of contributed sections. |
| `#models` | Configured destinations and model names. Expand a model to edit or test it. Testing a model does not save it. |
| `#search` | Open folder setup, monitor indexing, manage jobs or clear the index. |
| `#automation` | Edit per-account classification rules and folders, review the model, and start or cancel rescans. |
| `#tools` | Expand an MCP server or add one. Test, discovery and sign-in save the submitted configuration first. Tool selection saves immediately. |
| `#privacy` | Check the last observed mail and tag permissions and manage local data. Review current permissions in Add-ons Manager. |

## Choose folders

In indexing setup and Automation, expand a folder with its arrow. Each checkbox selects only that folder. **Select with subfolders** includes the folder and all its currently listed descendants, even when collapsed. Uncheck any exceptions or use **Clear with subfolders** to clear a fully selected branch. New subfolders require a new selection. With a checkbox focused, use Up and Down to move between visible folders, Left and Right to navigate the hierarchy, and Space to toggle the folder.

## Activate accounts and classify mail

1. Under **General → Mail accounts**, grant mail access and select the accounts this extension may use. All accounts start off, including accounts added later. This switch also controls chat mail tools, briefing, prompt filtering, indexing, search and message analysis. Indexing and automatic classification have separate approvals.
2. Save a generative model under **Models**. Under **Automation**, choose an account, check **Classify new mail**, then select its folders. Up to 50 folders can be approved in total.
3. Choose **Add rule**. Enter a short tag key such as `invoice` and your own matching instructions, for example “Match invoices requesting payment. Exclude payment confirmations.” The resulting Thunderbird tag is `tbas_class_invoice`. Up to 20 rules per account can run independently. A message matching several receives every matching tag.
4. Review the model destination and choose **Save classification settings**. Grant the tag permissions when prompted. New deliveries are now eligible. The message popup can preview the account’s rules without applying tags.
5. To apply one rule to existing messages, choose **Run now** beside that rule. Check the account, selected folders, model and tag. **Save and run** saves all pending classification settings, enables new-mail processing for enabled accounts and scans existing mail with just this rule. For a saved active rule with no edits, choose **Confirm run**. **Back** leaves the draft unchanged.
6. To apply every active rule to existing mail, choose **Rescan existing messages** on that account. Review the folders and destination, then **Confirm rescan**. You can monitor progress or **Cancel scan** in Automation. Cancellation leaves tags already applied. Scans reuse current cached decisions and evaluate changed prompts again. Removing a rule or changing a match never strips earlier tags.

Disabling an account keeps settings, indexes and tags. Reactivating restores access under approvals that are still valid. Model changes or revoked permissions can require fresh approval. Upgrading from the fixed classifier leaves earlier tags in place. Enter your own rules and save them before classification can run.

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

Before an ordinary redraw the settings host dispatches `settingsrefresh` on each mounted target just before unmount. The classifier uses this to retain explicit account and rule edits in memory for the next mount. It fetches the latest approval, folders and model again, restores edits only for available folders, and labels them as unsaved. Clearing data and leaving the page unmount without this event. Never retain actions, grants, destination signatures or credentials in a module draft.
