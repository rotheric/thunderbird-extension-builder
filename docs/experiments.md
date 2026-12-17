# Experiments

Thunderbird Experiments (`experiment_apis` in the manifest) are privileged add-on code that runs inside Thunderbird itself. They
can do things no standard API offers, such as a docked sidebar beside the message list, a native custom column or a custom search
term. The shipped extension contains no Experiment (spec section 10.2), and `npm run check:xpi` rejects a package whose manifest declares
one (`EXPERIMENT_APIS`). A fork may add one, but only after the steps below, and then changes that check deliberately.

## Unrestricted permissions

Explain this to the user in plain words: an Experiment is not limited by the permissions the user sees when installing. It can read
and change every message, account, password and setting in Thunderbird, and reach the network or the files on the computer,
whatever the add-on's permission list says. Installing it means trusting its code as much as Thunderbird itself. A bug in it can
damage the profile; a compromised update can do anything Thunderbird can.

## Maintenance risk

An Experiment uses Thunderbird's internal code, which changes between versions without notice. It may stop working, or break the
window it changes, after a Thunderbird update, and someone has to fix it each time, for as long as the user wants the extension.
Nobody can promise it works on a version it was not tested on, so never describe an Experiment as compatible unless it was tested
on that version.

## Supported alternatives

Offer the supported surfaces first (see [ui-catalog.md](ui-catalog.md)): a custom Space for a full workspace, the message toolbar
popup and the inline message panel for per-message results, the native tag folder for a list of matches with Thunderbird's own
sorting and actions, an extension-owned result list for ranked results, a message-list menu entry for actions on a selection, and the
settings page for options. Most requests for a "sidebar" or a "column" are met by one of these without privileged code.

## Explicit approval

Add an Experiment only after the user has heard the three points above and explicitly approves this specific Experiment, knowing
what it will access and that it may need repair after updates. Record the approval. Keep the privileged part as small as possible,
separate from model and tool execution (no model output ever reaches it as code or as unchecked arguments), and list it in the
delivery notes as unverified on every Thunderbird version you did not test.

## References

- Add-on development guide and Experiments: https://developer.thunderbird.net/add-ons/mailextensions
- WebExtension Experiments (references only): https://github.com/thunderbird/webext-experiments
