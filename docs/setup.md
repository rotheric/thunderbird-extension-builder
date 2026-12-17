# Guided setup

Mail accounts start inactive. Open **Settings → General → Mail accounts**, grant access and enable the accounts you want to use. Return to setup and refresh the folder list before choosing indexing folders. See [account and classification settings](preferences.md#activate-accounts-and-classify-mail).

On first installation, choose the features to configure. The installed modules supply these choices. Running setup again from Settings lets you revisit them.

- **Answers and summaries** uses the generative model only.
- **Search by meaning** adds a search model, folders and indexing review. Opening setup with `onboarding.html#search` selects just this path when search is installed.
- **Automation** shares the generative model. After setup, open Automation to set up rules, choose folders and approve classification separately. Selecting the setup option grants no authority.
- **Set up later** goes to review without setting up a feature. Completing without search keeps current indexing jobs, consent and commit tokens unchanged. An explicit search review with indexing switched off stops earlier work as described there.

**Save and continue** writes the model immediately. Changing an endpoint may disable previous consent immediately, even if you leave setup later. **Test connection** sends a test request without saving. **Skip for now** leaves stored values alone. Back and Skip retain ordinary draft values in this tab, excluding keys and URLs with credentials, queries or fragments. **Allow reading mail** requests access and lists accounts and folders. Only the indexing choices on Review wait for confirmation. Other features you use with permission can already send mail.

## For extension authors

Set the module registration's `features` according to its dependencies. One setup path is shared across all modules with that requirement. A module with no such requirements can omit the property. Contribute custom optional steps using `wizardSteps` in the same registration.

```ts
wizardSteps: [{
  id: "orientation",
  title: "Learn the shortcuts",
  mount(target) {
    target.textContent = "Press Ctrl+Enter to submit a question.";
  },
}],
```

The host lists these by title, mounts only selected steps before Review and revokes their interactive actions on leaving or hiding the page. Return a cleanup function to release listeners and cancel requests. Save custom changes through trusted background requests and explain when they take effect. Review controls the host's indexing decisions only. Custom workflow grants still require their own explicit approval.
