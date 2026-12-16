import type { ConfirmOutcome, MailLoad, ModelForm, OnboardingFlow, ReviewModel, ReviewSnapshot, SaveOutcome, TestOutcome, WizardStep } from "../application";
import { PROVIDER_LABELS, WIZARD_STEPS, providersFor } from "../application";
import type { ModelCapabilities, ModelRole, ProviderKind } from "../domain";
import { add, button, field, h, input, select, status, uid } from "./dom";
import { outcomeLine, readModelForm } from "./settings-view";

export interface WizardActions {
  saveModel(role: ModelRole, form: ModelForm): Promise<SaveOutcome>;
  testModel(role: ModelRole, form: ModelForm): Promise<TestOutcome>;
  /** Lists accounts and folders when the permission is already there; never asks. */
  loadMail(): Promise<MailLoad>;
  /** The click on "Allow reading mail": requests the permission first, then lists accounts and folders. */
  allowMail(): Promise<MailLoad>;
  /** The review step's confirmation. The page supplies the interactive authority of this click; `reviewed` is the destination of the review that was on screen. */
  confirm(snapshot: ReviewSnapshot): Promise<ConfirmOutcome>;
  capabilitiesOf(provider: ProviderKind): ModelCapabilities;
}

/** The welcome step's promise: what waits for the confirmation (anything from the messages) and what does not (the setup actions themselves). */
export const WELCOME_TEXT =
  "This sets up the models and decides what, if anything, is indexed. Nothing from your messages is read, indexed or sent until you confirm at the end. " +
  "The setup actions you take along the way act at once: Save stores an endpoint, Test connection sends a test request to it, and Allow reading mail grants " +
  "the permission and lists your account and folder names. The folders and indexing you choose are only used once you confirm.";

const TITLES: Record<WizardStep, string> = {
  welcome: "Welcome",
  generative: "Generative model",
  embedding: "Embedding model",
  mail: "Mail access",
  indexing: "What to index",
  review: "Review",
};

/** The review step as text and a list, before anything starts (AC-ONB-5). */
export function renderReview(doc: Document, review: ReviewModel): HTMLElement {
  return h(doc, "div", { class: "review" },
    h(doc, "h3", { text: "Folders" }),
    review.scope.length === 0
      ? h(doc, "p", { text: "No folders chosen." })
      : add(h(doc, "ul", { attrs: { "aria-label": "Chosen folders" } }), ...review.scope.map((f) => h(doc, "li", { text: `${f.accountName}: ${f.path}` }))),
    h(doc, "h3", { text: "Indexing" }),
    h(doc, "p", { id: "review-initial", text: review.initial.text }),
    h(doc, "p", { id: "review-future", text: review.future.text }),
    h(doc, "h3", { text: "Where email content goes" }),
    h(doc, "p", { id: "review-egress", class: review.emailLeavesComputer ? "warn" : "", text: review.egress }),
    review.embedding.destinationLines.length > 0 ? add(h(doc, "ul", { id: "review-destination", attrs: { "aria-label": "Embedding destination" } }), ...review.embedding.destinationLines.map((line) => h(doc, "li", { text: line }))) : null,
    review.problems.length > 0 ? add(h(doc, "ul", { class: "problems", attrs: { role: "alert" } }), ...review.problems.map((p) => h(doc, "li", { text: p }))) : null,
  );
}

/**
 * What a step needs to keep the user on it while one of its actions is pending (a model save or test, the mail permission request): `track` counts the action
 * as pending until it settles, and `nav` makes a button that moves between steps (Back, Continue, Skip). While anything is pending every such button is
 * disabled and its click does nothing, so the outcome of the action is shown on the step it was started on, never on a step the user moved to meanwhile.
 */
interface StepKit {
  track<T>(work: Promise<T>): Promise<T>;
  nav(label: string, onClick: () => void, options?: { kind?: "primary" | "danger" }): HTMLButtonElement;
}

function modelStep(doc: Document, role: ModelRole, flow: OnboardingFlow, actions: WizardActions, rerender: () => void, kit: StepKit): HTMLElement {
  const ui = status(doc);
  const form = h(doc, "form", { attrs: { novalidate: true }, on: { submit: (e) => e.preventDefault() } });
  add(form,
    field(doc, "Provider", select(doc, "provider", providersFor(role, actions.capabilitiesOf).map((p) => ({ value: p, label: PROVIDER_LABELS[p] })))),
    field(doc, "Model name", input(doc, { name: "model" })),
    field(doc, "Base URL", input(doc, { name: "baseUrl", type: "url", placeholder: "http://localhost:11434/v1" }), "Leave empty for OpenAI and Anthropic. Only https, or http to this computer, is accepted."),
    field(doc, "API key", input(doc, { name: "apiKey", type: "password" })),
    role === "embedding" ? field(doc, "Dimensions (optional)", input(doc, { name: "dimensions", type: "number", min: "1" })) : null,
    h(doc, "div", { class: "row" },
      // Read the form and call the action first: the permission request needs the click's gesture, so nothing is awaited before it.
      // `kit.track` takes the action's promise, so the action itself is still the first call of the handler.
      button(doc, "Save", () => { ui.show("Saving...", "info"); void kit.track(actions.saveModel(role, readModelForm(form))).then((o) => { const l = outcomeLine(o); ui.show(l.text, l.kind, l.hint); }, () => ui.show("That did not work. Try again.", "error")); }, { kind: "primary" }),
      button(doc, "Test connection", () => { ui.show("Testing...", "info"); void kit.track(actions.testModel(role, readModelForm(form))).then((o) => { const l = outcomeLine(o); ui.show(l.text, l.kind, l.hint); }, () => ui.show("That did not work. Try again.", "error")); }),
      kit.nav("Skip for now", () => { flow.next(); rerender(); }),
    ),
    ui.el,
  );
  return h(doc, "div", {}, h(doc, "p", { text: role === "generative" ? "The model that answers prompts. You can skip this and set it up later in the settings." : "The model that turns mail into vectors for search. Email subject and text are sent to this endpoint when you index. You can skip this." }), form);
}

function mailStep(doc: Document, flow: OnboardingFlow, actions: WizardActions, load: MailLoad | undefined, setLoad: (l: MailLoad) => void, rerender: () => void, kit: StepKit): HTMLElement {
  const ui = status(doc);
  const root = h(doc, "div", {});
  const allow = button(doc, "Allow reading mail", () => { ui.show("Asking...", "info"); void kit.track(actions.allowMail()).then((l) => { setLoad(l); rerender(); }, () => ui.show("That did not work. Try again.", "error")); }, { kind: "primary" });
  if (!load || load.status !== "ok") {
    add(root, h(doc, "p", { text: "To choose what to index, the extension needs to read your account and folder names. Messages are read only for the folders you choose." }), load ? h(doc, "p", { class: "hint warn", text: load.message }) : null, allow, ui.el);
    return root;
  }
  const chosen = new Set(flow.folders.map((f) => JSON.stringify([f.accountId, f.path])));
  for (const account of load.accounts) {
    const legend = h(doc, "legend", { text: account.name });
    const set = h(doc, "fieldset", { class: "folders" }, legend);
    for (const folder of account.folders) {
      const id = uid("folder");
      const key = JSON.stringify([folder.accountId, folder.path]);
      const box = h(doc, "input", { id, attrs: { type: "checkbox", name: "folder", value: key } });
      box.checked = chosen.has(key);
      box.addEventListener("change", () => {
        if (box.checked) chosen.add(key);
        else chosen.delete(key);
        flow.selectFolders([...chosen].map((k) => { const [accountId, path] = JSON.parse(k) as [string, string]; return { accountId, path }; }));
      });
      add(set, h(doc, "div", { class: "folder" }, box, h(doc, "label", { text: folder.path, attrs: { for: id } })));
    }
    add(root, set);
  }
  if (load.accounts.length === 0) add(root, h(doc, "p", { text: "No accounts were found." }));
  return root;
}

function indexingStep(doc: Document, flow: OnboardingFlow, rerender: () => void, kit: StepKit): HTMLElement {
  const ui = status(doc);
  const name = "initial";
  const radios = (["none", "recent", "all"] as const).map((kind) => {
    const id = uid("initial");
    const r = h(doc, "input", { id, attrs: { type: "radio", name, value: kind } });
    r.checked = flow.initial.kind === kind;
    const label = kind === "none" ? "Do not index existing mail" : kind === "recent" ? "Index the newest messages (enter how many)" : "Index all messages in the chosen folders";
    return { kind, r, row: h(doc, "div", { class: "radio" }, r, h(doc, "label", { text: label, attrs: { for: id } })) };
  });
  const n = input(doc, { name: "recent", type: "text", value: flow.initial.kind === "recent" ? String(flow.initial.n) : "100" });
  n.setAttribute("inputmode", "numeric");
  const future = h(doc, "input", { id: "future", attrs: { type: "checkbox" } });
  future.checked = flow.future;
  const sync = () => {
    const kind = radios.find((item) => item.r.checked)?.kind ?? "none";
    flow.setInitial(kind === "recent" ? { kind, n: n.value } : { kind });
    flow.setFuture(future.checked);
    const problem = flow.stepProblem("indexing");
    ui.show(problem ?? "", problem ? "error" : "info");
    return problem;
  };
  for (const { r } of radios) r.addEventListener("change", sync);
  n.addEventListener("input", sync);
  future.addEventListener("change", sync);
  return h(doc, "div", {},
    h(doc, "fieldset", {}, h(doc, "legend", { text: "Existing mail" }), ...radios.map((item) => item.row), field(doc, "How many (1 to 100000)", n)),
    h(doc, "div", { class: "field check" }, future, h(doc, "label", { text: "Also index new mail that arrives in the chosen folders", attrs: { for: "future" } })),
    ui.el,
    h(doc, "div", { class: "row" }, kit.nav("Back", () => { flow.back(); rerender(); }), kit.nav("Continue", () => { if (sync() === undefined) { flow.next(); rerender(); } }, { kind: "primary" })),
  );
}

/** Mounts the wizard into `container` and re-renders it on every step change. Returns the container. */
export function mountWizard(doc: Document, container: HTMLElement, flow: OnboardingFlow, actions: WizardActions): HTMLElement {
  /** The listing the "Allow reading mail" click just made, used once by the draw it asks for; every other entry of the folder step lists again (see `draw`). */
  let allowed: MailLoad | undefined;
  /** A line the next review should open with (the review the user confirmed was out of date). */
  let notice: string | undefined;
  /**
   * The newest render. A render awaits (the mail listing, the review) before it replaces the content, so two can be in flight; only the newest
   * may touch the container, and one that finds a newer one started discards what it built (a stale render never overwrites a newer state).
   */
  let generation = 0;
  /** Step actions in flight (`StepKit.track`), and whether a step is being built (`rerender` until its content replaces the container's). */
  let pending = 0;
  let drawing = false;
  /** Navigation is off while an action is pending; it comes back when the last one settles (unless a step is being built: that one draws its own). */
  const syncNav = (): void => {
    if (drawing) return;
    for (const b of Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-nav]"))) b.disabled = pending > 0;
  };
  const kit: StepKit = {
    track: (work) => {
      pending++;
      syncNav();
      return work.finally(() => {
        pending--;
        syncNav();
      });
    },
    nav: (label, onClick, options) => {
      const b = button(doc, label, () => {
        if (pending > 0) return; // a click the disabled state did not stop (a stale render) still moves nothing
        onClick();
      }, options);
      b.setAttribute("data-nav", "");
      b.disabled = pending > 0;
      return b;
    },
  };
  const rerender = (): void => {
    // What is on screen answers no more clicks while the next step is built: a second Continue would otherwise move the flow past a step nobody saw.
    drawing = true;
    for (const b of Array.from(container.querySelectorAll("button"))) b.disabled = true;
    const mine = generation + 1;
    void draw().catch(() => {
      if (mine !== generation) return;
      drawing = false;
      for (const b of Array.from(container.querySelectorAll("button"))) b.disabled = false;
      syncNav();
    });
  };
  const draw = async (): Promise<void> => {
    const mine = ++generation;
    const step = flow.step;
    const index = WIZARD_STEPS.indexOf(step);
    const body = h(doc, "div", { class: "step" });
    const heading = h(doc, "h2", { text: TITLES[step], attrs: { tabindex: "-1" } });
    add(body, h(doc, "p", { class: "progress", text: `Step ${index + 1} of ${WIZARD_STEPS.length}` }), heading);
    const nav = (next: boolean, nextLabel = "Continue") => h(doc, "div", { class: "row" }, index > 0 ? kit.nav("Back", () => { flow.back(); rerender(); }) : null, next ? kit.nav(nextLabel, () => { flow.next(); rerender(); }, { kind: "primary" }) : null);
    switch (step) {
      case "welcome":
        // True of every step: the content of messages waits for the confirmation, the setup actions do not (a save stores and asks for the host
        // permission, a test sends a request, the mail step asks for the permission and lists folder names). Folder and indexing choices are kept in the wizard.
        add(body, h(doc, "p", { id: "welcome-text", text: WELCOME_TEXT }), nav(true, "Get started"));
        break;
      case "generative":
      case "embedding":
        add(body, modelStep(doc, step, flow, actions, rerender, kit), nav(true));
        break;
      case "mail": {
        // Listing needs no gesture and asks for nothing: without the permission it says so, and the button asks. Every entry lists again, so a permission revoked
        // after an earlier listing brings the button back (a cached listing would hide it); only the Allow click's own listing is used as it is.
        const load = allowed ?? (await actions.loadMail().catch(() => undefined));
        allowed = undefined;
        if (mine !== generation) return;
        add(body, mailStep(doc, flow, actions, load, (l) => { allowed = l; }, rerender, kit), nav(true));
        break;
      }
      case "indexing":
        add(body, indexingStep(doc, flow, rerender, kit));
        break;
      case "review": {
        const review = await flow.review();
        if (mine !== generation) return;
        const ui = status(doc);
        if (notice !== undefined) {
          ui.show(notice, "error");
          notice = undefined;
        }
        // Back is off while a confirmation is pending (and the flow refuses every edit and step move meanwhile): what is confirmed is what is on screen.
        const back = button(doc, "Back", () => { flow.back(); rerender(); });
        const confirm = button(doc, "Confirm and finish", () => {
          confirm.disabled = true;
          back.disabled = true;
          ui.show("Working...", "info");
          // What is confirmed is what is on screen: the immutable snapshot of THIS review goes along (E2, E2').
          void actions.confirm(review.snapshot).then((o) => {
            if (o.status === "review_changed") {
              notice = o.message;
              rerender();
              return;
            }
            ui.show(o.message, o.status === "completed" ? "ok" : "error");
            confirm.disabled = o.status === "completed";
            back.disabled = false;
          }, () => { ui.show("That did not work. Try again.", "error"); confirm.disabled = false; back.disabled = false; });
        }, { kind: "primary" });
        confirm.disabled = review.problems.length > 0;
        add(body, renderReview(doc, review), h(doc, "div", { class: "row" }, back, confirm), ui.el);
        break;
      }
    }
    if (mine !== generation) return;
    container.replaceChildren(body);
    drawing = false;
    syncNav();
    heading.focus();
  };
  void draw();
  return container;
}
