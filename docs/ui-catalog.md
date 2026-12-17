# UI catalogue

Pictures of the places this extension can show things, for the requirements interview (`skills/requirements-interview/SKILL.md`):
show the user the entries that fit and let them choose. Each entry says where the surface appears, whether Thunderbird or the
extension renders it, which permissions it needs, its limitations and whether it changes mail metadata.

Two kinds of images are used, and every caption says which:

- **Screenshot**: the reference extension's own page, built by `npm run build` and rendered in Chromium with stubbed browser APIs
  and synthetic data (not inside Thunderbird, so the Thunderbird window around it is missing).
- **Conceptual illustration**: a sketch of Thunderbird's own chrome or of an option the reference does not build. Screenshots of the
  real host chrome are captured by the manual check MV-3 (`docs/compatibility.md`); until then these entries are conceptual only.

## Spaces toolbar and a custom Space

- **Location:** a button in Thunderbird's Spaces toolbar (the vertical bar at the far left) opens a tab that holds every module view:
  agent chat, prompt filter, semantic search and inbox briefing. The chat's tools can search every folder, not only the selection
  (`docs/privacy-and-safety.md`, "Agent chat").
- **Rendering:** extension-owned page in a native tab (`spaces.create` with `ui/pages/space.html`).
- **Permissions:** none for the Space itself; each view asks for what its work needs (mail reading, a model endpoint).
- **Limitations:** a full tab, not a panel beside the mail; it does not show the message list, so a view that works on "the selected
  messages" reads the selection of the most recently used mail tab and says which one.
- **Changes mail metadata:** no

Decision it supports: a dedicated workspace versus working inside the native mail view.

![A Space tab with the module views](assets/concept-space.svg)

*Conceptual illustration: the Space button and the Space tab with its module buttons.*

## Message toolbar action and context menu

- **Location:** an "Analyze this message" button in the toolbar of a displayed message opens a small popup for that message; a
  "Run the prompt filter on these messages" entry in the message list's context menu acts on the selected messages.
- **Rendering:** native button and menu entry; extension-owned popup and view (`ui/pages/popup.html`, the filter view in the Space).
- **Permissions:** `menus` (required, no prompt); reading the displayed or selected messages needs `messagesRead` and `accountsRead`,
  asked from a click; a model call needs the endpoint's host permission.
- **Limitations:** the popup closes when it loses focus; it works on one message and only computes a result when the user clicks.
  The menu hands the selection to the filter view, which waits for Preview matches before contacting the model.
- **Changes mail metadata:** no

Decision it supports: manual entry points per message or per selection.

![The toolbar popup and the context menu](assets/concept-toolbar-menu.svg)

*Conceptual illustration: the message toolbar button with its popup, and the message-list context menu entry.*

## Native tags, tag folders and saved searches

- **Location:** filter results tagged `tbas_result` (or classifier results with configured tags such as `tbas_class_invoice`) appear in Thunderbird's own
  message list, through the virtual tag folder `folders.getTagFolder` opens in the current mail tab.
- **Rendering:** native (Thunderbird's message list, sorting, threading and actions).
- **Permissions:** `messagesUpdate`, `messagesTags` and `messagesTagsList` to write tags, `accountsRead` and `messagesRead` to find
  the messages, all asked from a click.
- **Limitations:** it shows tagged messages, not an arbitrary list, and keeps no relevance order. The extension creates no saved search
  (standard APIs cannot define one); a user may create one by hand. Removing the extension without "Clear all local data" leaves tags.
- **Changes mail metadata:** yes

Decision it supports: native display of classification or filter results. Tags on IMAP accounts are stored on the server and seen by
other clients. The prompt filter tells the user so before its first tag, and the classifier's settings section says so before Enable. The extension removes only its own tags.

![A tag folder in the native message list](assets/concept-tag-folder.svg)

*Conceptual illustration: the tag folders in the folder pane and the tagged messages in the native list.*

## Inline message panel

- **Location:** a box at the top of a displayed message, above the original content.
- **Rendering:** extension-owned, injected by a message display script into a closed shadow root with its own styles
  (`src/ui/message-display/panel.ts`), labelled as generated and not part of the message.
- **Permissions:** `scripting` and `messagesRead`, asked from a click; until both are granted the panel is not registered.
- **Limitations:** shows only results already cached (the classifier's verdict, the briefing's summary) for the model configured now;
  it never computes, sends or shows mail text. The stored message is not modified.
- **Changes mail metadata:** no

Decision it supports: per-message analysis without a docked sidebar.

![A generated box above the message body](assets/concept-inline-panel.svg)

*Conceptual illustration: the inline panel with cached results above the unchanged message.*

## Extension-owned results list

- **Location:** the semantic search view in the Space (and the prompt filter's own result list).
- **Rendering:** extension-owned page; results ranked by similarity; a result opens the original message.
- **Permissions:** `accountsRead` and `messagesRead` to index and open mail, and the host permission of the embedding endpoint.
- **Limitations:** finds only indexed mail and says how much is indexed; the query is sent to the embedding endpoint; a message that
  was deleted or cannot be followed is listed as unavailable rather than opened.
- **Changes mail metadata:** no

Decision it supports: a metadata-free display that keeps relevance ranking.

![The semantic search view with four results](assets/screenshot-semantic-search.png)

*Screenshot: the semantic search view of the built extension with synthetic results (rendered in Chromium with stubbed browser APIs).*

## Onboarding and settings

- **Location:** an onboarding tab opens once after installation; settings open from the Space or Add-ons Manager (Options). See [guided setup](setup.md) and [preferences](preferences.md).
- **Rendering:** extension-owned pages (`ui/pages/onboarding.html`, `ui/pages/settings.html`) in a tab.
- **Permissions:** each saved or tested endpoint asks for its host permission; mail reading is asked when indexing or classification
  is set up; nothing is asked at install time beyond the required permissions.
- **Limitations:** everything shown here is runtime-configurable; a fork can fix any of it in the source and drop the page or a section.
  The wizard's own indexing waits for the last step: its initial index job is stored held until the user confirms that step, and
  new mail is not indexed before it. That is not a global gate: once a model is saved and mail reading is granted, the agent chat,
  the prompt filter and the inbox briefing can send mail to a model, and the classifier after its own approval, whether or not the
  wizard was finished. The setup buttons act at once (Save and continue stores an endpoint, Test connection sends a test request to it, Allow
  reading mail lists account and folder names).
- **Changes mail metadata:** no

Decision it supports: runtime configurability versus behaviour fixed in the source.

![The first onboarding step](assets/screenshot-onboarding.png)

*Screenshot: the first step of the onboarding wizard (rendered in Chromium with stubbed browser APIs).*

![The settings page](assets/screenshot-settings.png)

*Screenshot: the Models category, with both editors collapsed (rendered in Chromium with stubbed browser APIs).*

## Illustrative docked sidebar and native custom column

- **Location:** a panel docked beside the message list, or an extra column in the message list.
- **Rendering:** native, but only through a privileged Experiment; the reference extension does not build it.
- **Permissions:** an Experiment has unrestricted access to Thunderbird, beyond any permission the user sees (`docs/experiments.md`).
- **Limitations:** may break with Thunderbird updates and needs maintenance; never verified here. Supported alternatives are the
  Space, the toolbar popup, the inline panel and the tag folder above.
- **Changes mail metadata:** no

Decision it supports: whether an optional privileged integration is worth its risks.

![A docked sidebar and a custom column](assets/concept-docked-sidebar.svg)

*Conceptual illustration: an Experiment-based sidebar and column, not part of the reference extension.*
