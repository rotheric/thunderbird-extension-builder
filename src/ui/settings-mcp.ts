import { mcpFromForm, mcpShownState, sameMcpShownState, type McpForm, type McpServerModel, type McpShownState, type McpTestOutcome, type McpToolView, type RemoveOutcome } from "../application";
import { add, button, field, h, input, select, status, uid } from "./dom";
import { SECTION_IDS, afterRemove, mcpServerToken, outcomeLine, removeLine, run, section, submitForm, value, type SettingsActions } from "./settings-shared";

/** The server form as typed. It carries no tool selection: the checkboxes save themselves through `setMcpTools` (MCP selection authority), a save never writes them. */
function readMcpForm(root: ParentNode): McpForm {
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
 * Per page (its actions) and server id: the authorization server's origin (a pattern) the server's last sign-in, test or discovery needed and was not granted
 * (AC-HARD-3), with the configuration that operation submitted. In memory only, and read when the server is drawn: the outcome's redraw (the save committed) shows
 * the button that allows exactly that origin. It belongs to that configuration only: a drawing of the server as another configuration (a changed save, here or in
 * another tab) discards it, and so do a Disconnect and a Remove, so it never comes back for a server that was replaced in between.
 */
const authorizationNeeds = new WeakMap<SettingsActions, Map<string, { origin: string; config: McpShownState }>>();
/** The configuration a form describes, or a server is drawn as, compared as a shown state (the credentials counter is not part of it). */
const configOf = (c: Pick<McpServerModel, "name" | "url" | "auth">): McpShownState => mcpShownState(c, 0);
function noteAuthorization(actions: SettingsActions, f: McpForm, outcome: McpTestOutcome): void {
  const needs = authorizationNeeds.get(actions) ?? new Map<string, { origin: string; config: McpShownState }>();
  authorizationNeeds.set(actions, needs);
  const id = f.id.trim();
  if (outcome.status === "permission_needed" && outcome.authorizationServer === true) needs.set(id, { origin: outcome.origin, config: configOf(mcpFromForm(f).config) });
  // A declined prompt leaves the need as it was; anything else (signed in, or a failure that is not this permission) ends it.
  else if (outcome.status !== "permission_denied") needs.delete(id);
}
/** The need to offer for `server` as drawn: only when it is the configuration the need was produced for; a need for another configuration is discarded. */
function authorizationFor(actions: SettingsActions, server: McpServerModel): { origin: string; config: McpShownState } | undefined {
  const needs = authorizationNeeds.get(actions);
  const need = needs?.get(server.id);
  if (need === undefined) return undefined;
  if (sameMcpShownState(need.config, configOf(server))) return need;
  needs!.delete(server.id);
  return undefined;
}
/** The text of an Allow pressed after the form was edited away from the configuration the prompt was made for: nothing was requested or saved. */
export const MCP_AUTHORIZATION_CHANGED_TEXT = "This server's settings changed since that prompt, so nothing was allowed or saved. Sign in again.";

/** The outcome of an operation that saves first: when the save committed the section is redrawn and the outcome travels with the redraw. */
function refreshIfSaved(actions: SettingsActions, outcome: McpTestOutcome, affected: readonly string[], submitted: McpForm): { text: string; kind: "ok" | "error"; hint?: string } {
  noteAuthorization(actions, submitted, outcome);
  const line = outcomeLine(outcome);
  // A successful step implies the save before it; a failed one says `saved` itself.
  if (outcome.saved === true || outcome.status === "ok") actions.refresh(affected, { ...line, section: SECTION_IDS.mcp });
  return line;
}

/** The notice of a server form whose stored state is not the one it displays: Disconnect and Remove are off until the server is drawn again. */
export const MCP_SERVER_CHANGED_TEXT = "This server changed in another tab — reload it.";
/** The same when the page never knew which state its form displays (it could not be read), so a newer one cannot be confirmed to be it. */
export const MCP_SERVER_UNCONFIRMED_TEXT = "This server's displayed state could not be confirmed — reload it.";

function renderMcpServer(doc: Document, server: McpServerModel, actions: SettingsActions): HTMLElement {
  const root = h(doc, "details", { class: "mcp-server editor", attrs: { "data-server": server.id } });
  const ui = status(doc);
  /** What the form displays of the server, with the credentials counter it was read with (`McpServerModel.shown`). Fixed for the life of this drawing. */
  const displayed: McpShownState | undefined = server.shown;
  /**
   * The revision of the server as this page last knew it stored, with the state the form displays: what Disconnect and Remove are bound to.
   * Bind it only when rendering the configuration it was fetched with. The first drawing takes the model's (snapshot and form are one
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
    // A revision fetched after the first drawing is bound only when it describes the configuration the form displays; otherwise the form is stale and the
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
              // Stored, but on a server state the form does not display (another tab gave it credentials, say): its revision vouches for that state, so it is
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
  const submit = (pending: string, act: (f: McpForm) => Promise<McpTestOutcome>, accepts: (f: McpForm) => boolean = () => true) => (): void => {
    if (!accepts(readMcpForm(root))) return;
    const f = form();
    const affected = mcpAffected(f.id);
    run(ui, pending, act(f), (o) => refreshIfSaved(actions, o, affected, f));
  };
  /** Disconnect and Remove are bound to the revision this page displays; with none known there is nothing to bind them to, and nothing is sent. */
  const bound = (pending: string, act: (revision: string) => Promise<RemoveOutcome>) => (): void => {
    if (stale) return ui.show(displayed === undefined ? MCP_SERVER_UNCONFIRMED_TEXT : MCP_SERVER_CHANGED_TEXT, "error");
    const revision = shownRevision;
    if (revision === undefined) return ui.show("This server's state could not be read, so nothing was changed. Retry the tool list first.", "error");
    run(ui, pending, act(revision).then((o) => {
      // Disconnected or removed: a sign-in prompt of the server as it was is over, even if the same configuration is saved again.
      if (o.status === "removed") authorizationNeeds.get(actions)?.delete(server.id);
      return afterRemove(actions, o, mcpAffected(server.id), SECTION_IDS.mcp);
    }), removeLine);
  };
  const need = server.id === "" ? undefined : authorizationFor(actions, server);
  /**
   * The Allow belongs to the configuration its prompt was made for, but its click submits the form as it is now: when that is another configuration (or another
   * id), nothing is requested or saved, the prompt is discarded and the page says to sign in again (with the edited form).
   */
  const sameAsPrompt = (f: McpForm): boolean => {
    if (need !== undefined && f.id.trim() === server.id && sameMcpShownState(need.config, configOf(mcpFromForm(f).config))) return true;
    authorizationNeeds.get(actions)?.delete(server.id);
    authorization?.remove();
    ui.show(MCP_AUTHORIZATION_CHANGED_TEXT, "error");
    return false;
  };
  const authorization = authorizationBlock(doc, need?.origin, (pattern) => submit("Signing in...", (f) => actions.authorizeMcp(f, { authorizationServer: pattern }), sameAsPrompt));
  const signIn = button(doc, "Sign in", submit("Signing in...", (f) => actions.authorizeMcp(f), (f) => f.auth === "oauth"));
  add(root,
    h(doc, "summary", { text: server.id ? `${server.name} · ${server.address ?? server.origin ?? server.id} · ${server.tools.length} tools` : "Add server" }),
    h(doc, "p", { class: "hint", text: "Testing, discovering tools or signing in saves your changes first. Tool selections save immediately." }),
    server.disabled ? h(doc, "p", { class: "hint warn", text: server.disabled }) : null,
    fields,
    h(doc, "div", { class: "row" },
      button(doc, "Save", () => {
        const f = form();
        const affected = mcpAffected(f.id);
        run(ui, "Saving...", actions.saveMcp(f), (o) => { const line = outcomeLine(o); if (o.status === "saved") actions.refresh(affected, { ...line, section: SECTION_IDS.mcp }); return line; });
      }, { kind: "primary" }),
      // Test, discovery and sign-in SAVE the submitted server first: whenever that save committed (`saved`), the stored state changed whatever the
      // network step did afterwards, so the section is redrawn from storage and the outcome (with its sentence that the save committed) is carried over.
      button(doc, "Test connection", submit("Testing...", (f) => actions.testMcp(f))),
      button(doc, "Discover tools", submit("Discovering...", (f) => actions.discoverMcp(f))),
      signIn,
      server.id !== "" ? keep(destructive, button(doc, "Disconnect", bound("Disconnecting...", (revision) => actions.disconnectMcp(server.id, revision)))) : null,
      server.id !== "" ? keep(destructive, button(doc, "Remove server", bound("Removing...", (revision) => actions.removeMcp(server.id, revision)), { kind: "danger" })) : null,
    ),
    authorization,
    staleNote,
    ui.el,
    tools,
  );
  const auth = fields.querySelector<HTMLSelectElement>('[name="auth"]')!;
  const syncAuth = () => {
    signIn.hidden = auth.value !== "oauth";
    if (authorization) authorization.hidden = signIn.hidden;
    for (const [name, kind] of Object.entries({ headerName: "header", headerValue: "header", bearer: "bearer", clientId: "oauth", scope: "oauth" })) {
      fields.querySelector(`[name="${name}"]`)!.closest<HTMLElement>(".field")!.hidden = auth.value !== kind;
    }
  };
  auth.addEventListener("change", syncAuth);
  root.addEventListener("draftrestored", syncAuth);
  syncAuth();
  if (authorization || server.disabled || server.toolsUnavailable) root.open = true;
  return root;
}

/**
 * AC-HARD-3: the server's sign-in needs its authorization server's origin, which is not allowed. Says which origin and why, and offers the one button that requests
 * exactly that origin (in its click, before anything awaits: `EndpointSetup.authorizeMcp`) and signs in again.
 */
function authorizationBlock(doc: Document, pattern: string | undefined, signIn: (pattern: string) => () => void): HTMLElement | null {
  if (pattern === undefined) return null;
  const shown = pattern.replace(/\/\*$/, "");
  return h(doc, "div", { class: "mcp-authorization" },
    h(doc, "p", { class: "hint warn", text: `Signing in to this server needs its authorization server ${shown}, which the server named. The extension contacts ${shown} only after you allow it.` }),
    button(doc, `Allow ${shown} and sign in`, signIn(pattern), { kind: "primary" }),
  );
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
