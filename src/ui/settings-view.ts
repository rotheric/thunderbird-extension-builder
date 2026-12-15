import type { ClearOutcome, McpForm, McpSaveOutcome, McpShownState, McpTestOutcome, McpToolDelta, McpToolsOutcome, ModelForm, ModelSectionModel, ModelSignature, RemoveOutcome, SaveOutcome, SettingsModel, TestOutcome, McpServerModel, McpToolsView, McpToolView, IndexingSectionModel, JobControlOutcome, JobView } from "../application";
import { PROVIDER_LABELS, modelSignature, sameMcpShownState } from "../application";
import type { ModelRole, ProviderKind } from "../domain";
import { add, button, field, h, input, select, status, uid } from "./dom";

// The settings page as pure render functions: a model (`loadSettingsModel`) and a set of actions in, DOM out. No function here
// reads a global, a storage or the network, so every section renders in a test with a plain model and recording actions.
//
// The permission rule (AC-PERM-1): a click handler reads its form and calls the action as its first statements, with no `await`
// before it. The action starts with `permissions.request` for the endpoint's origin, which the browser honours only while the
// click's user gesture is live. Awaiting anything first (a storage read, a confirm dialog) would lose the gesture.

/** An outcome line carried across a redraw. */
export interface RefreshNotice {
  text: string;
  kind: "ok" | "error";
  hint?: string;
  /** The section (element id) the outcome came from: the notice is shown in THAT section, whatever else is redrawn with it. Absent: the first affected section. */
  section?: string;
}

/** One notice, or several (a redraw that folds the outcomes of actions in different sections). */
export type RefreshNotices = RefreshNotice | readonly RefreshNotice[];
const noticeList = (notices: RefreshNotices | undefined): RefreshNotice[] => (notices === undefined ? [] : Array.isArray(notices) ? [...(notices as readonly RefreshNotice[])] : [notices as RefreshNotice]);
/** Folds `later` over `earlier`: one notice per section, the newest wins. */
export function foldNotices(earlier: RefreshNotices | undefined, later: RefreshNotices | undefined): RefreshNotices | undefined {
  const bySection = new Map<string, RefreshNotice>();
  for (const n of [...noticeList(earlier), ...noticeList(later)]) bySection.set(n.section ?? "", n);
  const all = [...bySection.values()];
  return all.length === 0 ? undefined : all.length === 1 ? all[0]! : all;
}

export interface SettingsActions {
  saveModel(role: ModelRole, form: ModelForm): Promise<SaveOutcome>;
  testModel(role: ModelRole, form: ModelForm): Promise<TestOutcome>;
  /** Bound to the configuration the page displayed (`ModelSignature`): a stored one that differs is `stale` and nothing is removed. */
  removeModel(role: ModelRole, expected: ModelSignature): Promise<RemoveOutcome>;
  saveMcp(form: McpForm): Promise<McpSaveOutcome>;
  testMcp(form: McpForm): Promise<McpTestOutcome>;
  discoverMcp(form: McpForm): Promise<McpTestOutcome>;
  authorizeMcp(form: McpForm): Promise<McpTestOutcome>;
  /** A per-tool delta on the stored set, made on the displayed `revision` (MCP selection authority); `saved` carries the persisted set and the new revision. */
  setMcpTools(id: string, change: McpToolDelta, revision: string): Promise<McpToolsOutcome>;
  /**
   * Reads ONE server again (`McpService.snapshot`: its configuration, credentials counter, tools and revision from one answer) and redraws nothing but the tools: the
   * Retry of an unavailable list, so what the user typed into the server's form is not touched. The answer's `shown` is the server state its revision vouches for;
   * the page binds Disconnect and Remove to that revision only when `shown` is what the form displays (xxiii). `undefined`: there is no such server. Rejects when the
   * background does not answer.
   */
  loadMcpTools(id: string): Promise<McpToolsView | undefined>;
  /** Bound to the server's displayed revision: another stored state is `stale` and nothing is changed. */
  disconnectMcp(id: string, revision: string): Promise<RemoveOutcome>;
  /** As `disconnectMcp`. */
  removeMcp(id: string, revision: string): Promise<RemoveOutcome>;
  /**
   * The job controls. Each carries the status the page displayed (`expect`) and resolves with what the background did: `applied`, `stale` (the job is in another
   * stage by now: another tab moved it, nothing changed) or `gone` (no such job any more). The section says "Done." only for `applied` (viii).
   */
  pauseJob(id: string, expect: string): Promise<JobControlOutcome>;
  resumeJob(id: string, expect: string): Promise<JobControlOutcome>;
  /** Stops a queued, running or paused job within one batch; it keeps its checkpoint, and "Rebuild" or a new start of the same scope resumes it. */
  cancelJob(id: string, expect: string): Promise<JobControlOutcome>;
  rebuildJob(id: string, expect: string): Promise<JobControlOutcome>;
  /** Cancels all jobs and deletes vectors, jobs and selections. */
  clearIndex(): Promise<void>;
  /**
   * Deletes the vectors of every space other than the active one ("Remove old index"); resolves with how many. `expect`: the active space the section counted the
   * old index against (`IndexingSectionModel.oldIndexActive`); another one now is `stale` and nothing is removed.
   */
  removeOldIndex(expect: string): Promise<number | "stale">;
  /** Asks the user (a confirmation) and clears everything in the ordered sequence of AC-SEC-5. */
  clearAll(options: { force: boolean }): Promise<ClearOutcome>;
  /** Opens the onboarding wizard again. */
  rerunOnboarding(): Promise<void>;
  /** Requests the mail read permissions (the click is the gesture). */
  allowMail(): Promise<{ granted: boolean; message: string }>;
  /**
   * Called after an action changed what the page shows. `affected` names the sections (their element ids) whose persisted state changed:
   * only those are drawn from scratch; the form input of every other section (including credentials typed and not yet saved) is kept
   * across the redraw (`redrawSettings`). Omitted: everything changed (local data was cleared), and nothing is kept.
   * `notice`: the outcome line of the action, which the redraw would otherwise replace with the section's fresh content: it is shown at the top of the first
   * section named in `affected`, so a failure that follows a committed save is still read.
   */
  refresh(affected?: readonly string[], notice?: RefreshNotice): void;
}

/**
 * What an affected entry names: a whole section (its element id) or ONE MCP server of the MCP section (`section-mcp/<id>`; the new-server form is
 * `section-mcp/`). A change of one server draws that server from scratch and keeps what the user typed in every other server's form and in the new-server form.
 */
export const mcpServerToken = (serverId: string): string => `section-mcp/${serverId}`;
const sectionOf = (token: string): string => token.split("/", 1)[0]!;

const SECTION_IDS = { generative: "section-generative", embedding: "section-embedding", mcp: "section-mcp", indexing: "section-indexing" } as const;

/**
 * The sections a change of a model section makes stale. The embedding endpoint is also what future indexing is bound to: saving or removing it can switch the
 * opt-in off (E2), so the indexing section (its label, its disabled reason) is drawn again with it.
 */
const affectedByModel = (role: ModelRole): string[] => (role === "embedding" ? [SECTION_IDS.embedding, SECTION_IDS.indexing] : [SECTION_IDS[role]]);

const value = (root: ParentNode, name: string): string => (root.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`)?.value ?? "");

/** An outcome (save, test, MCP) as a status line: the sentence, its kind, and the hint when there is one. */
export function outcomeLine(outcome: SaveOutcome | TestOutcome | McpTestOutcome | McpSaveOutcome): { text: string; kind: "ok" | "error"; hint?: string } {
  const hint = "hint" in outcome ? outcome.hint : undefined;
  return { text: outcome.message, kind: outcome.status === "ok" || outcome.status === "saved" ? "ok" : "error", ...(hint ? { hint } : {}) };
}

export function readModelForm(root: ParentNode): ModelForm {
  const form: ModelForm = { provider: value(root, "provider") as ProviderKind, model: value(root, "model") };
  const baseUrl = value(root, "baseUrl");
  if (baseUrl) form.baseUrl = baseUrl;
  const apiKey = value(root, "apiKey");
  if (apiKey) form.apiKey = apiKey;
  const dimensions = value(root, "dimensions");
  if (dimensions) form.dimensions = dimensions;
  return form;
}

/** The server form as typed. It carries no tool selection: the checkboxes save themselves through `setMcpTools` (MCP selection authority), a save never writes them. */
export function readMcpForm(root: ParentNode): McpForm {
  return {
    id: value(root, "id"),
    name: value(root, "name"),
    url: value(root, "url"),
    auth: (value(root, "auth") || "none") as McpForm["auth"],
    headerName: value(root, "headerName"),
    headerValue: value(root, "headerValue"),
    bearer: value(root, "bearer"),
    clientId: value(root, "clientId"),
    scope: value(root, "scope"),
  };
}

/**
 * Runs an action and shows its outcome; a rejection is shown as a generic failure (never the raw error). A redraw (`actions.refresh`)
 * replaces every section, and with it the form input and the status line, so a handler asks for one only when persisted state
 * changed (the save, discovery or grant succeeded): a refused, denied or failed action keeps what the user typed and its message.
 */
function run<T>(ui: StatusUi, pending: string, promise: Promise<T>, show: (result: T) => { text: string; kind: "ok" | "error"; hint?: string }, options: { once?: string } = {}): void {
  ui.show(pending, "info");
  // `once`: while this action is pending its own button is disabled, also in a section a poll draws again meanwhile: no duplicate of an action in flight.
  const key = options.once;
  if (key !== undefined) setPending(ui, key, 1);
  promise
    .then(
      (result) => {
        const line = show(result);
        ui.show(line.text, line.kind, line.hint);
      },
      () => ui.show("That did not work. Try again.", "error"),
    )
    .finally(() => {
      if (key !== undefined) setPending(ui, key, -1);
    });
}

type StatusUi = ReturnType<typeof status>;
/** The actions in flight per status line, by key (`data-once` of the button that starts each). */
const pendingActions = new WeakMap<HTMLElement, Map<string, number>>();
const isPending = (ui: StatusUi, key: string): boolean => (pendingActions.get(ui.el)?.get(key) ?? 0) > 0;
/** Disables the buttons of `section` whose action is pending, and re-enables those the pending state disabled that no longer are. */
function syncPending(ui: StatusUi, section: Element | null): void {
  for (const b of section?.querySelectorAll<HTMLButtonElement>("button[data-once]") ?? []) {
    const pending = isPending(ui, b.getAttribute("data-once")!);
    if (pending && !b.disabled) {
      b.disabled = true;
      b.setAttribute("data-busy", "");
    } else if (!pending && b.hasAttribute("data-busy")) {
      b.disabled = false;
      b.removeAttribute("data-busy");
    }
  }
}
function setPending(ui: StatusUi, key: string, delta: number): void {
  const map = pendingActions.get(ui.el) ?? new Map<string, number>();
  pendingActions.set(ui.el, map);
  map.set(key, Math.max(0, (map.get(key) ?? 0) + delta));
  syncPending(ui, ui.el.closest("section"));
}
/** `button` that names the action it starts (see `run`'s `once`). */
const onceButton = (key: string, el: HTMLButtonElement): HTMLButtonElement => {
  el.setAttribute("data-once", key);
  return el;
};
/** The status line each rendered indexing section owns: a poll draws the section again around the SAME line (its pending or failure text, and the action still writing to it). */
const indexingStatus = new WeakMap<Element, StatusUi>();

/** A Remove or Disconnect outcome as a status line. */
const removeLine = (o: RemoveOutcome): { text: string; kind: "ok" | "error" } => ({ text: o.message, kind: o.status === "removed" ? "ok" : "error" });
/** After a Remove or Disconnect: removed, the section shows what is stored now; stale, too (the page showed another state), with the outcome carried into the redraw. */
function afterRemove(actions: SettingsActions, o: RemoveOutcome, affected: readonly string[], sectionId: string): RemoveOutcome {
  if (o.status === "removed") actions.refresh(affected);
  else if (o.status === "stale") actions.refresh(affected, { ...removeLine(o), section: sectionId });
  return o;
}

/** The outcome of an operation that saves first: when the save committed the section is redrawn and the outcome travels with the redraw. */
function refreshIfSaved(actions: SettingsActions, outcome: McpTestOutcome, affected: readonly string[]): { text: string; kind: "ok" | "error"; hint?: string } {
  const line = outcomeLine(outcome);
  // A successful step implies the save before it; a failed one says `saved` itself.
  if (outcome.saved === true || outcome.status === "ok") actions.refresh(affected, { ...line, section: SECTION_IDS.mcp });
  return line;
}

function section(doc: Document, id: string, title: string, ...children: Array<Node | null | undefined>): HTMLElement {
  const headingId = `${id}-heading`;
  return h(doc, "section", { id, class: "card", attrs: { "aria-labelledby": headingId } }, h(doc, "h2", { id: headingId, text: title }), ...children);
}

/** The model and embedding sections (AC-SET-1). The embedding section offers only providers with an embedding API. */
export function renderModelSection(doc: Document, model: ModelSectionModel, actions: SettingsActions): HTMLElement {
  const role = model.role;
  const title = role === "generative" ? "Generative model" : "Embedding model";
  const form = h(doc, "form", { attrs: { novalidate: true }, on: { submit: (e) => e.preventDefault() } });
  const provider = select(doc, "provider", model.options.map((p) => ({ value: p, label: PROVIDER_LABELS[p] })), model.config?.provider);
  const ui = status(doc);
  add(form,
    field(doc, "Provider", provider),
    field(doc, "Model name", input(doc, { name: "model", ...(model.config ? { value: model.config.model } : {}) })),
    field(doc, "Base URL", input(doc, { name: "baseUrl", type: "url", placeholder: "http://localhost:11434/v1", ...(model.config?.baseUrl ? { value: model.config.baseUrl } : {}) }), "Required for an OpenAI-compatible endpoint. Only https, or http to this computer, is accepted."),
    field(doc, "API key", input(doc, { name: "apiKey", type: "password", autocomplete: "off" }), model.config?.hasApiKey ? "A key is stored. Leave this empty to keep it, or type a new one to replace it." : undefined),
    role === "embedding" ? field(doc, "Dimensions (optional)", input(doc, { name: "dimensions", type: "number", min: "1", ...(model.config?.dimensions ? { value: String(model.config.dimensions) } : {}) })) : null,
  );
  // The handlers read the form and call the action in their first statements: no await, so the gesture is live for the permission request.
  add(form,
    h(doc, "div", { class: "row" },
      button(doc, "Save", () => run(ui, "Saving...", actions.saveModel(role, submitForm(form, readModelForm)), (o) => { if (o.status === "saved") actions.refresh(affectedByModel(role)); return outcomeLine(o); }), { kind: "primary" }),
      // A model test persists nothing, so it reads the form without marking it submitted (`submitForm` is for the actions that store it): a save's
      // later redraw must keep what was typed after the save, tested or not.
      button(doc, "Test connection", () => run(ui, "Testing...", actions.testModel(role, readModelForm(form)), outcomeLine)),
      // Remove is bound to what this section displays (provider, model, endpoint): a newer configuration saved in another tab is not removed (`stale`, redrawn).
      model.config ? button(doc, "Remove", () => run(ui, "Removing...", actions.removeModel(role, modelSignature(model.config!)).then((o) => afterRemove(actions, o, affectedByModel(role), `section-${role}`)), removeLine), { kind: "danger" }) : null,
    ),
    ui.el,
  );
  const note = model.origin ? h(doc, "p", { class: model.disabled ? "hint warn" : "hint", text: model.disabled ?? `Requests go to ${model.address ?? model.origin}.` }) : null;
  const intro = role === "embedding" ? h(doc, "p", { class: "hint", text: "Used to index mail for search. Email subject and text are sent to this endpoint." }) : null;
  return section(doc, `section-${role}`, title, intro, note, form);
}

/** The notice of a server form whose stored state is not the one it displays (class xxiii): Disconnect and Remove are off until the server is drawn again. */
export const MCP_SERVER_CHANGED_TEXT = "This server changed in another tab — reload it.";
/** The same when the page never knew which state its form displays (it could not be read), so a newer one cannot be confirmed to be it. */
export const MCP_SERVER_UNCONFIRMED_TEXT = "This server's displayed state could not be confirmed — reload it.";

function renderMcpServer(doc: Document, server: McpServerModel, actions: SettingsActions): HTMLElement {
  const root = h(doc, "div", { class: "mcp-server", attrs: { "data-server": server.id } });
  const ui = status(doc);
  /** What the form displays of the server, with the credentials counter it was read with (`McpServerModel.shown`). Fixed for the life of this drawing. */
  const displayed: McpShownState | undefined = server.shown;
  /**
   * The revision of the server as this page last knew it stored, with the state the form displays: what Disconnect and Remove are bound to. STRUCTURAL RULE
   * (class xxiii): it is set ONLY together with rendering the configuration it was fetched with. The first drawing takes the model's (snapshot and form are one
   * read); any revision fetched later (Retry, reload, a saved selection) is taken only when the state it was computed from is `displayed`, else the form is stale.
   */
  let shownRevision = server.revision;
  /** The stored server is not the one the form displays: Disconnect and Remove are refused and off, the tools are not selectable, and the page says to reload it. */
  let stale = false;
  const destructive: HTMLButtonElement[] = [];
  const staleNote = h(doc, "div", { class: "mcp-stale", attrs: { hidden: "" } });
  const markStale = (): void => {
    stale = true;
    shownRevision = undefined;
    for (const b of destructive) b.disabled = true;
    staleNote.replaceChildren(
      h(doc, "p", { class: "hint warn", text: displayed === undefined ? MCP_SERVER_UNCONFIRMED_TEXT : MCP_SERVER_CHANGED_TEXT }),
      button(doc, "Reload server", () => actions.refresh([mcpServerToken(server.id)])),
    );
    staleNote.removeAttribute("hidden");
  };
  /** Whether a revision fetched with `shown` may be bound to this form: only when `shown` is the state the form displays. */
  const describesForm = (shown: McpShownState | undefined): boolean => sameMcpShownState(shown, displayed);
  const fields = h(doc, "div", { class: "fields" },
    field(doc, "Id", input(doc, { name: "id", value: server.id })),
    field(doc, "Name", input(doc, { name: "name", value: server.name })),
    field(doc, "Address", input(doc, { name: "url", type: "url", value: server.url }), server.origin ? `Calls go to ${server.address ?? server.origin}.` : undefined),
    field(doc, "Authentication", select(doc, "auth", [{ value: "none", label: "None" }, { value: "header", label: "Header (for example an API key)" }, { value: "bearer", label: "Bearer token" }, { value: "oauth", label: "Sign in (OAuth)" }], server.auth.kind)),
    field(doc, "Header name", input(doc, { name: "headerName", value: server.auth.kind === "header" ? (server.auth.headerNames[0] ?? "") : "" })),
    field(doc, "Header value", input(doc, { name: "headerValue", type: "password" })),
    field(doc, "Bearer token", input(doc, { name: "bearer", type: "password" })),
    field(doc, "OAuth client id (optional)", input(doc, { name: "clientId", value: server.auth.kind === "oauth" ? (server.auth.clientId ?? "") : "" })),
    field(doc, "OAuth scope (optional)", input(doc, { name: "scope", value: server.auth.kind === "oauth" ? (server.auth.scope ?? "") : "" })),
  );
  const tools = h(doc, "fieldset", { class: "tools" }, h(doc, "legend", { text: "Tools offered to the model" }));
  // `toolsEpoch` numbers the drawings of the tool list: an answer to a change made on an older drawing neither updates nor reconciles this one.
  let toolsEpoch = 0;
  /**
   * Draws the tool list (the fieldset only) from ONE state: the tools with the revision they were read with. MCP selection authority: with no revision there is no
   * selection. The checkboxes are disabled, and the page says the list is unavailable and offers a retry. Called for the first drawing, by the Retry, and when an
   * answer is unknown (which therefore redraws nothing of the server's form).
   *
   * Changes are serialized per server: one `setMcpTools` in flight, the user's latest intent queued behind it. Each send is the DELTA between the intent and the set
   * the background last persisted (`persisted`, adopted from every `saved` answer with its revision). A failure takes back only the tools of the failed change that
   * were not changed again since; when nothing is left to send the checkboxes show `persisted`, so after the queue settles the display is what is stored.
   */
  const drawTools = (view: { revision?: string; shown?: McpShownState; toolsUnavailable?: boolean; tools: McpToolView[] }, first = false): void => {
    const epoch = ++toolsEpoch;
    // (xxiii) A revision fetched after the first drawing is bound only when it describes the configuration the form displays; otherwise the form is stale and the
    // tools are shown without a selection (the revision is of a server this form does not show).
    if (!first && view.revision !== undefined && !describesForm(view.shown)) markStale();
    let revision = stale ? undefined : view.revision;
    shownRevision = revision;
    const selectable = revision !== undefined && view.toolsUnavailable !== true;
    /** What storage holds, as far as this page knows: the snapshot's set, then the set each `saved` answer returned. */
    let persisted = new Set(view.tools.filter((t) => t.enabled).map((t) => t.name));
    /** What the user wants now (the checkboxes): `persisted` plus the changes not yet confirmed. */
    const desired = new Set(persisted);
    /** How often each tool was changed: a failed change is taken back only for the tools nobody changed again since it was sent. */
    const changes = new Map<string, number>();
    let inFlight = false;
    const boxes = new Map<string, HTMLInputElement>();
    const show = (set: ReadonlySet<string>): void => {
      for (const [name, box] of boxes) box.checked = set.has(name);
    };
    /** Sends the next delta, or, when there is none, settles: the display is the persisted set. */
    const pump = (): void => {
      if (epoch !== toolsEpoch || inFlight || revision === undefined) return;
      const enable = [...desired].filter((n) => !persisted.has(n) && boxes.has(n));
      const disable = [...persisted].filter((n) => !desired.has(n) && boxes.has(n));
      if (enable.length === 0 && disable.length === 0) {
        desired.clear();
        for (const n of persisted) desired.add(n);
        return show(persisted);
      }
      inFlight = true;
      /** How often each tool had been changed when this delta was sent: what was not changed since follows the answer. */
      const atSend = new Map(changes);
      const unchangedSince = (n: string): boolean => (changes.get(n) ?? 0) === (atSend.get(n) ?? 0);
      ui.show("Saving...", "info");
      const settled = (): boolean => {
        inFlight = false;
        return epoch === toolsEpoch;
      };
      /** Every tool the user did not change since the send shows what is persisted (after a failure: the tools of the failed change go back). */
      const adopt = (): void => {
        for (const n of boxes.keys()) {
          if (!unchangedSince(n)) continue;
          if (persisted.has(n)) desired.add(n);
          else desired.delete(n);
        }
        show(desired);
      };
      actions.setMcpTools(server.id, { enable, disable }, revision).then(
        (r) => {
          if (!settled()) return ui.show(r.message, r.status === "saved" ? "ok" : "error"); // the list was drawn again meanwhile: that drawing shows what is stored
          if (r.status === "saved") {
            // The answer is the stored set after this delta, another tab's changes of other tools included: those are adopted, never sent back.
            persisted = new Set(r.enabled);
            adopt();
            ui.show(r.message, "ok");
            if (!describesForm(r.shown)) {
              // (xxiii) Stored, but on a server state the form does not display (another tab gave it credentials, say): its revision vouches for that state, so it is
              // never bound to Disconnect or Remove here. Nothing queued is sent; the page says to reload.
              toolsEpoch++;
              for (const box of boxes.values()) box.disabled = true;
              show(persisted);
              return markStale();
            }
            revision = r.revision;
            shownRevision = r.revision;
            return pump();
          }
          if (r.status === "stale") {
            // The server this page displayed is not the server that is stored now (another tab changed or rediscovered it): nothing was saved, and the server is
            // redrawn from storage so the choice is made on what is really there. Nothing queued is sent.
            toolsEpoch++;
            show(persisted);
            ui.show(r.message, "error");
            actions.refresh([mcpServerToken(server.id)], { text: r.message, kind: "error", section: SECTION_IDS.mcp });
            return;
          }
          adopt();
          ui.show(r.message, "error");
          pump();
        },
        () => {
          if (!settled()) return;
          // No answer: whether the change was stored is not known, so the list is read again from storage (the fieldset only) instead of guessed.
          ui.show("That did not work. Try again.", "error");
          reload();
        },
      );
    };
    tools.replaceChildren(h(doc, "legend", { text: "Tools offered to the model" }));
    if (view.toolsUnavailable === true) {
      tools.append(h(doc, "div", { class: "tools-unavailable" }, h(doc, "p", { class: "hint warn", text: "Tool list unavailable; retry." }), button(doc, "Retry", () => retryTools())));
    } else if (view.tools.length === 0) tools.append(h(doc, "p", { class: "hint", text: "No tools yet. Run discovery." }));
    for (const tool of view.tools) {
      const id = uid("tool");
      // `data-autosaved`: this control saves itself on change, so it always shows what is stored and is never part of a restored draft (`fieldsOf`).
      const box = h(doc, "input", { id, attrs: { type: "checkbox", name: "tool", value: tool.name, "data-autosaved": "" } });
      box.checked = tool.enabled;
      box.disabled = !selectable;
      boxes.set(tool.name, box);
      box.addEventListener("change", () => {
        if (!selectable || epoch !== toolsEpoch) return void (box.checked = persisted.has(tool.name)); // never a selection without a revision
        if (box.checked) desired.add(tool.name);
        else desired.delete(tool.name);
        changes.set(tool.name, (changes.get(tool.name) ?? 0) + 1);
        pump();
      });
      tools.append(h(doc, "div", { class: "tool" }, box, h(doc, "label", { text: tool.name, attrs: { for: id } }), tool.description ? h(doc, "span", { class: "hint", text: ` ${tool.description}` }) : null));
    }
  };
  /** Reads this server's tool list again and draws it (the fieldset only); a list that cannot be read is drawn unavailable, never as a guess. */
  const reload = (): void => {
    actions.loadMcpTools(server.id).then(
      (view) => drawTools(view ?? { toolsUnavailable: true, tools: [] }),
      () => drawTools({ toolsUnavailable: true, tools: [] }),
    );
  };
  /** The Retry: reads this server's tool list again and draws it (the fieldset only). The form's fields are not redrawn, so unsaved edits in them survive. */
  const retryTools = (): void =>
    run(ui, "Reading the tool list...", actions.loadMcpTools(server.id).then((view) => {
      if (view !== undefined) drawTools(view);
      return view;
    }), (view) => (view === undefined ? { text: "Tool list unavailable; this server is not stored.", kind: "error" as const } : stale ? { text: displayed === undefined ? MCP_SERVER_UNCONFIRMED_TEXT : MCP_SERVER_CHANGED_TEXT, kind: "error" as const } : { text: "Tool list loaded.", kind: "ok" as const }));
  drawTools({ ...(server.revision === undefined ? {} : { revision: server.revision }), ...(server.toolsUnavailable === true ? { toolsUnavailable: true } : {}), tools: server.tools }, true);
  /** The form as submitted now: read once, and remembered as submitted (`submitForm`), so the redraw after its save keeps what is typed afterwards. */
  const form = () => submitForm(root, readMcpForm);
  // What a change made here redraws: THIS server's form and the id the form was SUBMITTED under (the new server when this is the new-server form). The id is taken
  // when the click starts, never when the answer comes: the field may have been edited meanwhile.
  const mcpAffected = (submittedId: string): string[] => [...new Set([mcpServerToken(server.id), mcpServerToken(submittedId)])];
  /** Starts an action on the submitted form: the form is read once, synchronously in the click, and the outcome redraws what THAT form was submitted as. */
  const submit = (pending: string, act: (f: McpForm) => Promise<McpTestOutcome>) => (): void => {
    const f = form();
    const affected = mcpAffected(f.id);
    run(ui, pending, act(f), (o) => refreshIfSaved(actions, o, affected));
  };
  /** Disconnect and Remove are bound to the revision this page displays; with none known there is nothing to bind them to, and nothing is sent. */
  const bound = (pending: string, act: (revision: string) => Promise<RemoveOutcome>) => (): void => {
    if (stale) return ui.show(displayed === undefined ? MCP_SERVER_UNCONFIRMED_TEXT : MCP_SERVER_CHANGED_TEXT, "error");
    const revision = shownRevision;
    if (revision === undefined) return ui.show("This server's state could not be read, so nothing was changed. Retry the tool list first.", "error");
    run(ui, pending, act(revision).then((o) => afterRemove(actions, o, mcpAffected(server.id), SECTION_IDS.mcp)), removeLine);
  };
  add(root,
    h(doc, "h3", { text: server.name }),
    server.disabled ? h(doc, "p", { class: "hint warn", text: server.disabled }) : null,
    fields,
    h(doc, "div", { class: "row" },
      button(doc, "Save", () => {
        const f = form();
        const affected = mcpAffected(f.id);
        run(ui, "Saving...", actions.saveMcp(f), (o) => { if (o.status === "saved") actions.refresh(affected); return outcomeLine(o); });
      }, { kind: "primary" }),
      // Test, discovery and sign-in SAVE the submitted server first: whenever that save committed (`saved`), the stored state changed whatever the
      // network step did afterwards, so the section is redrawn from storage and the outcome (with its sentence that the save committed) is carried over.
      button(doc, "Test connection", submit("Testing...", (f) => actions.testMcp(f))),
      button(doc, "Discover tools", submit("Discovering...", (f) => actions.discoverMcp(f))),
      server.auth.kind === "oauth" ? button(doc, "Sign in", submit("Signing in...", (f) => actions.authorizeMcp(f))) : null,
      server.id !== "" ? keep(destructive, button(doc, "Disconnect", bound("Disconnecting...", (revision) => actions.disconnectMcp(server.id, revision)))) : null,
      server.id !== "" ? keep(destructive, button(doc, "Remove server", bound("Removing...", (revision) => actions.removeMcp(server.id, revision)), { kind: "danger" })) : null,
    ),
    staleNote,
    ui.el,
    tools,
  );
  return root;
}

/** Collects `el` into `into` and returns it (for buttons a later state change disables). */
const keep = <T>(into: T[], el: T): T => (into.push(el), el);

/** The MCP section: endpoint, authentication, connection test with its AC-MCP-7 kinds, discovery, per-tool enable, disconnect. */
export function renderMcpSection(doc: Document, servers: McpServerModel[], actions: SettingsActions): HTMLElement {
  const blank: McpServerModel = { id: "", name: "New server", url: "", originGranted: false, auth: { kind: "none" }, tools: [] };
  return section(doc, "section-mcp", "MCP servers",
    h(doc, "p", { class: "hint", text: "Tools from an MCP server run only after you approve each call. Calls go to the address you enter." }),
    ...servers.map((s) => renderMcpServer(doc, s, actions)),
    renderMcpServer(doc, blank, actions),
  );
}

/** Where a job came from, when it was created and what it covers, as one line: two jobs of one kind can be told apart, and the user can tell the initial indexing from new mail. */
export function describeJob(job: JobView): string {
  const summary = job.summary;
  const source = summary === undefined ? job.kind : summary.source === "new_mail" ? "New mail" : "Initial indexing";
  const scope: string[] = [];
  if (summary?.folders !== undefined) scope.push(summary.folders.length === 1 ? `folder ${summary.folders[0]}` : `folders ${summary.folders.join(", ")}`);
  else if (summary?.folderCount !== undefined) scope.push(`${summary.folderCount} folders`);
  if (summary?.accountCount !== undefined) scope.push(summary.accountCount === 1 ? "1 account" : `${summary.accountCount} accounts`);
  if (summary?.messageCount !== undefined) scope.push(summary.messageCount === 1 ? "1 message" : `${summary.messageCount} messages`);
  if (summary?.limit !== undefined) scope.push(`newest ${summary.limit}`);
  return `${source}, created ${new Date(job.createdAt).toLocaleString()}${scope.length > 0 ? `, ${scope.join(", ")}` : ""}${summary?.destination === undefined ? "" : `, embedded by ${summary.destination}`}`;
}

const JOB_ACTIONS = { running: ["pause", "cancel"], queued: ["pause", "cancel"], paused: ["resume", "cancel"], failed: ["resume", "rebuild"], done: ["rebuild"], cancelled: ["rebuild"] } as const;

/** The old-index line: how many vectors of a previous model are stored. Nothing removes them by itself (xxiv): they stay until the user removes them. */
export const oldIndexText = (n: number): string => `(${n} vector${n === 1 ? "" : "s"} of a previous model, kept until you remove ${n === 1 ? "it" : "them"})`;
/** The status line of a job control: "Done." only when the background applied it. */
export const JOB_STALE_TEXT = "This job changed in another tab, so nothing was done. The section was refreshed.";
export const JOB_GONE_TEXT = "This job no longer exists. The section was refreshed.";
export const jobOutcomeLine = (outcome: JobControlOutcome): { text: string; kind: "ok" | "error" } =>
  outcome === "applied" ? { text: "Done.", kind: "ok" } : outcome === "stale" ? { text: JOB_STALE_TEXT, kind: "error" } : outcome === "gone" ? { text: JOB_GONE_TEXT, kind: "error" } : { text: "That did not work. Try again.", kind: "error" };
/** "Remove old index" from a section that counted the old index against another active model (or other dimensions of it) than the one configured now. */
export const OLD_INDEX_STALE_TEXT = "The embedding model or its dimensions changed after this page showed the old index, so nothing was removed. The section was refreshed.";

/** The indexing section: job status (AC-JOB-3), pause, resume, cancel, rebuild, clear, and the label of future indexing. */
export function renderIndexingSection(doc: Document, model: IndexingSectionModel, actions: SettingsActions, keep?: StatusUi): HTMLElement {
  // `keep`: the status line of the section this one replaces in a poll. The line is the node an action in flight writes to and the place its failure is shown,
  // so the refreshed section is drawn around it instead of getting an empty one (a redraw for the user's own action does not pass it: that outcome is shown by the new content).
  const ui = keep ?? status(doc);
  const jobs = model.jobsUnavailable === true
    ? [h(doc, "div", { class: "job-unavailable" }, h(doc, "p", { class: "hint warn", text: "Indexing status is unavailable: the background did not answer. What is running is not shown." }), button(doc, "Retry", () => actions.refresh([SECTION_IDS.indexing])))]
    : model.jobs.length === 0
    ? [h(doc, "p", { class: "hint", text: "No indexing jobs." })]
    : model.jobs.map((job) => {
        const verbs: readonly string[] = (JOB_ACTIONS as Record<string, readonly string[]>)[job.status] ?? [];
        const act = (verb: string) => {
          const once = `${job.id}:${verb}`;
          // Every outcome refreshes the section (a stale or gone job is shown as it is now); only `applied` says "Done.".
          return onceButton(once, button(doc, verb[0]!.toUpperCase() + verb.slice(1), () => run(ui, "Working...", (verb === "pause" ? actions.pauseJob : verb === "resume" ? actions.resumeJob : verb === "cancel" ? actions.cancelJob : actions.rebuildJob)(job.id, job.status).then((outcome) => (actions.refresh([SECTION_IDS.indexing]), outcome)), jobOutcomeLine, { once })));
        };
        return h(doc, "div", { class: "job", attrs: { "data-job": job.id } },
          h(doc, "p", { class: "job-origin", text: describeJob(job) }),
          h(doc, "p", { text: `${job.kind}: ${job.status}, ${job.counts.processed} of ${job.counts.total} processed${job.counts.skipped ? `, ${job.counts.skipped} skipped` : ""}${job.failure ? ` (${job.failure.kind})` : ""}` }),
          h(doc, "progress", { attrs: { max: String(Math.max(job.counts.total, 1)), value: String(job.counts.processed), "aria-label": "Indexing progress" } }),
          ...verbs.map(act),
        );
      });
  const drawn = section(doc, "section-indexing", "Indexing",
    model.disabled ? h(doc, "p", { class: "hint warn", text: model.disabled }) : null,
    h(doc, "p", { id: "future-indexing", text: `Future mail: ${model.futureLabel}` }),
    ...jobs,
    // The vectors of a model the user left stay until the user removes them (here, Clear index or Clear all): nothing removes them by itself (xxiv).
    // The button carries the active-space key the count was made against; with no key there is nothing to bind the removal to, so it is not offered.
    (model.otherSpaceVectors ?? 0) > 0
      ? h(doc, "div", { class: "row old-index" },
          h(doc, "p", { class: "hint", text: oldIndexText(model.otherSpaceVectors!) }),
          model.oldIndexActive === undefined ? null : onceButton("old-index", button(doc, "Remove old index", () => run(ui, "Removing...", actions.removeOldIndex(model.oldIndexActive!).then((n) => (actions.refresh([SECTION_IDS.indexing]), n)), (n) => (n === "stale" ? { text: OLD_INDEX_STALE_TEXT, kind: "error" as const } : { text: `${n} vector${n === 1 ? "" : "s"} of a previous model removed.`, kind: "ok" as const }), { once: "old-index" }))),
        )
      : null,
    h(doc, "div", { class: "row" },
      !model.mailGranted ? onceButton("allow", button(doc, "Allow reading mail", () => run(ui, "Asking...", actions.allowMail().then((r) => { if (r.granted) actions.refresh([SECTION_IDS.indexing]); return r; }), (r) => ({ text: r.message, kind: r.granted ? "ok" as const : "error" as const }), { once: "allow" }))) : null,
      onceButton("clear", button(doc, "Clear index", () => run(ui, "Clearing...", actions.clearIndex().then(() => actions.refresh([SECTION_IDS.indexing])), () => ({ text: "The index was cleared.", kind: "ok" as const }), { once: "clear" }), { kind: "danger" })),
    ),
    ui.el,
  );
  indexingStatus.set(drawn, ui);
  syncPending(ui, drawn);
  return drawn;
}

export function renderOnboardingSection(doc: Document, model: SettingsModel["onboarding"], actions: SettingsActions): HTMLElement {
  const ui = status(doc);
  return section(doc, "section-onboarding", "Setup",
    h(doc, "p", { text: model.completed ? "Setup is complete." : "Setup has not been completed." }),
    button(doc, "Run setup again", () => run(ui, "Opening...", actions.rerunOnboarding(), () => ({ text: "Setup opened.", kind: "ok" as const }))),
    ui.el,
  );
}

/** Clear all local data: a confirmation step, then the ordered clear with its outcome (and a way to go on when tags could not be removed). */
export function renderClearAllSection(doc: Document, actions: SettingsActions): HTMLElement {
  const ui = status(doc);
  const confirmBox = h(doc, "input", { id: "clear-all-confirm", attrs: { type: "checkbox" } });
  const retry = h(doc, "div", { class: "row" });
  const clear = (force: boolean) =>
    // The page is redrawn only after a clear that succeeded: a redraw replaces the sections, and with them the "incomplete" message and its
    // "Clear anyway" button, which the user still needs after `cleanup_incomplete` (nothing was deleted, so there is nothing new to show).
    run(ui, "Clearing...", actions.clearAll({ force }).then((outcome) => { if (outcome.status === "cleared") actions.refresh(); return outcome; }), (outcome) => {
      retry.replaceChildren();
      if (outcome.status === "cleared") return { text: outcome.tagsLeft > 0 ? `Everything was cleared. ${outcome.tagsLeft} result tag(s) stay on messages.` : "Everything was cleared.", kind: "ok" as const };
      if (outcome.status === "cleanup_incomplete") {
        retry.append(button(doc, "Clear anyway and leave the tags", () => clear(true), { kind: "danger" }));
        return { text: outcome.message, kind: "error" as const };
      }
      return { text: outcome.message, kind: "error" as const };
    });
  return section(doc, "section-clear-all", "Clear all local data",
    h(doc, "p", { text: "Removes the index, jobs, settings, saved keys and credentials, and the result tags this extension added to messages. Uninstalling the extension without clearing can leave result tags on messages." }),
    h(doc, "div", { class: "field check" }, confirmBox, h(doc, "label", { text: "I want to delete all local data of this extension.", attrs: { for: "clear-all-confirm" } })),
    button(doc, "Clear all local data", () => {
      if (!confirmBox.checked) return ui.show("Tick the box to confirm first.", "error");
      clear(false);
    }, { kind: "danger" }),
    retry,
    ui.el,
  );
}

/** The whole settings page: model, embedding, MCP, indexing, rerun onboarding, clear all (AC-SET-1). */
export function renderSettings(doc: Document, model: SettingsModel, actions: SettingsActions): HTMLElement {
  return h(doc, "div", { class: "settings" },
    renderModelSection(doc, model.generative, actions),
    renderModelSection(doc, model.embedding, actions),
    renderMcpSection(doc, model.mcp, actions),
    renderIndexingSection(doc, model.indexing, actions),
    renderOnboardingSection(doc, model.onboarding, actions),
    renderClearAllSection(doc, actions),
  );
}

// ---- redraw that keeps what the user typed ------------------------------------------------------------------------------------------

type FieldElement = HTMLInputElement | HTMLSelectElement;
interface FieldState {
  value: string;
  checked: boolean;
  /** The field was submitted by an action that stores it (Save; for an MCP server also Test, Discover and Sign in, which save first) and changed since: the edit is newer than what the save stored. */
  editedSinceSubmit?: boolean;
}
export type FormState = Map<string, FieldState>;

const isModuleSection = (section: Element): boolean => section.id.startsWith("section-module-");
/**
 * The form controls whose edits are drafts: what the user typed and has not saved. A control that saves itself on change (`data-autosaved`: the tool checkboxes)
 * is never a draft, so a redraw always shows what is stored, whatever another tab changed meanwhile.
 */
const fieldsOf = (page: ParentNode): Array<{ el: FieldElement; key: string; section: string; server: string }> => {
  const out: Array<{ el: FieldElement; key: string; section: string; server: string }> = [];
  for (const section of page.querySelectorAll("section[id]")) {
    if (isModuleSection(section)) continue;
    for (const el of section.querySelectorAll<FieldElement>("input[name]:not([data-autosaved]), select[name]:not([data-autosaved])")) {
      const server = el.closest("[data-server]")?.getAttribute("data-server") ?? "";
      const tail = el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") ? el.value : "";
      out.push({ el, key: JSON.stringify([section.id, server, el.getAttribute("name"), tail]), section: section.id, server });
    }
  }
  return out;
};
const stateOf = (el: FieldElement): FieldState => ({ value: el.value, checked: el instanceof HTMLInputElement ? el.checked : false });

/**
 * What each field held when its form was last submitted. In memory only (a credential typed into a form is never written into the DOM): a redraw after the save
 * draws the section from storage, and a field whose value is still the submitted one shows what was stored, while a field the user changed after the submit
 * keeps the newer edit (the save's redraw comes later, after the background answered and the page waited).
 */
const submittedState = new WeakMap<Element, FieldState>();
/** Remembers every field of `root` as submitted and reads the form with `read` (synchronously: the click's gesture stays live). */
function submitForm<T>(root: ParentNode, read: (root: ParentNode) => T): T {
  for (const el of root.querySelectorAll<FieldElement>("input[name]:not([data-autosaved]), select[name]:not([data-autosaved])")) submittedState.set(el, stateOf(el));
  return read(root);
}
const sameState = (a: FieldState, b: FieldState): boolean => a.value === b.value && a.checked === b.checked;

/** Marks every field of a freshly rendered page with the value it was rendered with: what differs from it later is the user's unsaved edit. */
function markBaseline(page: ParentNode): void {
  for (const { el } of fieldsOf(page)) el.setAttribute("data-baseline", JSON.stringify(stateOf(el)));
}

/**
 * The fields the user changed (and has not saved) in `page`, by section, server and name: those that differ from what they were drawn with, and those changed
 * since their form was submitted (`editedSinceSubmit`). Credentials are kept in memory only, for the redraw.
 */
export function captureFormState(page: ParentNode): FormState {
  const state: FormState = new Map();
  for (const { el, key } of fieldsOf(page)) {
    const baseline = el.getAttribute("data-baseline");
    const now = stateOf(el);
    const submitted = submittedState.get(el);
    const editedSinceSubmit = submitted !== undefined && !sameState(submitted, now);
    if (baseline === null || !sameState(JSON.parse(baseline) as FieldState, now) || editedSinceSubmit) state.set(key, editedSinceSubmit ? { ...now, editedSinceSubmit } : now);
  }
  return state;
}

/**
 * Puts back the captured edits into every section of `page` except `affected`: those were just saved or removed, so they show what is stored. In an affected
 * section only a field changed AFTER its form was submitted is put back: that edit is newer than the save the redraw shows, so it is not lost.
 */
export function restoreFormState(page: ParentNode, state: FormState, affected: ReadonlySet<string>): void {
  for (const { el, key, section, server } of fieldsOf(page)) {
    const kept = state.get(key);
    if (kept === undefined) continue;
    if ((affected.has(section) || (section === SECTION_IDS.mcp && affected.has(mcpServerToken(server)))) && kept.editedSinceSubmit !== true) continue;
    el.value = kept.value;
    if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) el.checked = kept.checked;
  }
}

/**
 * Draws the settings page again after an action changed persisted state. Sections named in `affected` are drawn from scratch (their saved
 * values, no typed credentials); every other section keeps the edits the user has not saved. `affected` omitted: everything is drawn from
 * scratch (a clear removed everything the forms described). `notice` is carried into the first affected section.
 */
export function redrawSettings(doc: Document, container: HTMLElement, model: SettingsModel, actions: SettingsActions, affected?: readonly string[], notice?: RefreshNotices): HTMLElement {
  const previous = container.firstElementChild;
  const state = previous && affected !== undefined ? captureFormState(previous) : undefined;
  const page = renderSettings(doc, model, actions);
  markBaseline(page);
  if (state) restoreFormState(page, state, new Set(affected));
  // The outcome that caused this redraw (a failure after a committed save, say) is shown in the section it concerns, which was drawn from scratch.
  // Each outcome is shown in the section it came from (`notice.section`), never in whichever section happens to be named first.
  for (const n of noticeList(notice)) {
    const id = n.section ?? (affected?.[0] === undefined ? undefined : sectionOf(affected[0]));
    const target = id === undefined ? null : page.querySelector(`#${id}`);
    if (!target) continue;
    const line = status(doc);
    line.show(n.text, n.kind, n.hint);
    (target.querySelector("h2") ?? target.firstChild)?.after(line.el);
  }
  container.replaceChildren(page);
  return page;
}

/**
 * The settings page's one redraw path: `load` reads the model (it awaits storage and the background), `apply` draws it. Only the NEWEST request
 * draws: a model that arrives after a newer request started is dropped, so a slow read can never put an older state over a newer one. A dropped
 * request's sections are not lost: what it was going to redraw (`affected`, and its `notice`) is folded into the request that supersedes it, so the
 * newer draw replaces every section either of them named. `affected` omitted means everything.
 */
export function createSettingsRenderer(load: () => Promise<SettingsModel>, apply: (model: SettingsModel, affected: readonly string[] | undefined, notice: RefreshNotices | undefined) => void): (affected?: readonly string[], notice?: RefreshNotices) => Promise<void> {
  let generation = 0;
  /** What was requested and not yet drawn: `affected === undefined` is "everything". */
  let undrawn: { affected: Set<string> | undefined; notice: RefreshNotices | undefined } | undefined;
  return async (affected, notice) => {
    const mine = ++generation;
    undrawn = undrawn === undefined ? { affected: affected === undefined ? undefined : new Set(affected), notice } : { affected: undrawn.affected === undefined || affected === undefined ? undefined : new Set([...undrawn.affected, ...affected]), notice: foldNotices(undrawn.notice, notice) };
    const model = await load();
    if (mine !== generation) return; // a newer request is on its way and carries what this one wanted drawn
    const { affected: now, notice: carried } = undrawn;
    undrawn = undefined;
    apply(model, now === undefined ? undefined : [...now], carried);
  };
}

/**
 * Replaces the named sections of the live page with their drawing from `model`, and touches nothing else: every other section keeps its DOM nodes, so what
 * the user is typing there (a credential, a half-written URL, the focus and the caret) is not disturbed. Returns whether it replaced anything.
 */
export function refreshSections(doc: Document, container: HTMLElement, model: SettingsModel, actions: SettingsActions, ids: readonly string[]): boolean {
  const page = container.firstElementChild;
  if (!page) return false;
  const fresh = renderSettings(doc, model, actions);
  markBaseline(fresh);
  let replaced = false;
  for (const id of ids) {
    const old = page.querySelector(`#${id}`);
    // The indexing section is drawn again around its own status line (the poll must not wipe a pending or failed action's line).
    const kept = old ? indexingStatus.get(old) : undefined;
    const next = kept ? renderIndexingSection(doc, model.indexing, actions, kept) : fresh.querySelector(`#${id}`);
    if (old && next) {
      old.replaceWith(next);
      replaced = true;
    }
  }
  return replaced;
}

export const INDEXING_POLL_MS = 2000;
/** The longest wait between two polls while the job status cannot be read. */
export const INDEXING_POLL_MAX_BACKOFF_MS = 30_000;
const jobActive = (status: string): boolean => status === "queued" || status === "running";

/**
 * Keeps the indexing section current while a job is active. It polls about every `periodMs` while some job is queued or running, stops when none is
 * (and when the page is hidden: nothing draws in a tab nobody looks at; becoming visible refreshes at once and goes on), and draws ONLY the indexing section
 * (`refreshSections`). A result is dropped when a full redraw happened while it was being read (`epoch` moved): that redraw is at least as new.
 * `update(model)` is called with every model the page draws (the full redraws as well), so the poll starts and ends with what the jobs do.
 * When the job status cannot be read (a failed read, or a model with `jobsUnavailable`) NOTHING is learned about the jobs: the previous active state is kept and
 * polling goes on with a growing wait (up to `INDEXING_POLL_MAX_BACKOFF_MS`), so a transient failure does not stop the display for good and the first answer after it resumes it.
 */
export function createIndexingPoller(options: { load(): Promise<SettingsModel>; apply(model: SettingsModel): void; hidden(): boolean; epoch(): number; periodMs?: number }): { update(model: SettingsModel): void; visibilityChanged(): void; stop(): void } {
  const period = options.periodMs ?? INDEXING_POLL_MS;
  let active = false;
  /** Reads in a row that could not read the job status; the wait before the next one grows with it. */
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The poll generation: every read takes a new one, and `stop()` and hiding move it too. A read that is not of the current generation when it
   * returns is discarded: it neither draws, nor sets `active`, nor restarts the timer. So a read in flight when the page is hidden or the poller
   * is stopped cannot revive polling, and after a hide and show an older read can never overwrite the newer one.
   */
  let generation = 0;
  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const poll = async (mine: number): Promise<void> => {
    const seen = options.epoch();
    try {
      const model = await options.load();
      if (mine !== generation || seen !== options.epoch()) return;
      options.apply(model);
      if (model.indexing.jobsUnavailable === true) {
        failures++; // the page shows "unavailable"; what the jobs do is not known, so `active` stays as it was and the poll goes on
        return;
      }
      failures = 0;
      active = model.indexing.jobs.some((j) => jobActive(j.status));
    } catch {
      /* the next tick tries again, later each time, while the jobs were active */
      if (mine === generation) failures++;
    }
  };
  const schedule = (): void => {
    clear();
    if (!active || options.hidden()) return;
    timer = setTimeout(() => {
      timer = undefined;
      read();
    }, failures === 0 ? period : Math.min(period * 2 ** failures, Math.max(period, INDEXING_POLL_MAX_BACKOFF_MS)));
  };
  /** One read; the timer goes on after it only when it is still the current read. */
  const read = (): void => {
    const mine = ++generation;
    void poll(mine).finally(() => {
      if (mine === generation) schedule();
    });
  };
  return {
    update(model) {
      // A model whose job status could not be read says nothing about the jobs: keep what was known (and keep polling when it was active).
      if (model.indexing.jobsUnavailable !== true) {
        active = model.indexing.jobs.some((j) => jobActive(j.status));
        failures = 0;
      }
      if (!active) clear();
      else if (timer === undefined && !options.hidden()) schedule();
    },
    visibilityChanged() {
      if (options.hidden()) {
        generation++; // a read still in flight is of the hidden page: its result is dropped
        return clear();
      }
      // Becoming visible always reads once, whatever was known when the page was hidden (a job may have started or ended meanwhile); what that
      // read shows decides whether polling goes on (`poll` sets `active`, `schedule` follows it).
      clear();
      read();
    },
    stop() {
      generation++;
      active = false;
      failures = 0;
      clear();
    },
  };
}

/**
 * Mounts the sections modules contributed (`ModuleHost.settingsSections()`) after the built-in ones, each in its own labelled
 * `<section>`. A module whose `mount` throws gets an error line in its own section and the others still mount. Returns one
 * function that unmounts everything (it revokes the interactive authority the host handed each module).
 */
export function mountModuleSections(doc: Document, parent: HTMLElement, specs: ReadonlyArray<{ id: string; title: string; mount(target: Element): void | (() => void) }>): () => void {
  const unmounts: Array<() => void> = [];
  for (const spec of specs) {
    const body = h(doc, "div", { class: "module-section" });
    parent.append(section(doc, `section-module-${spec.id}`, spec.title, body));
    try {
      const unmount = spec.mount(body);
      if (typeof unmount === "function") unmounts.push(unmount);
    } catch {
      body.textContent = "This section could not be shown.";
    }
  }
  return () => {
    for (const unmount of unmounts.splice(0)) {
      try {
        unmount();
      } catch {
        /* the page is going away */
      }
    }
  };
}
