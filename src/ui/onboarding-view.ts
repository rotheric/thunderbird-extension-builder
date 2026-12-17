import type { ConfirmOutcome, MailLoad, SettingsModel, ModelSectionModel, ModelForm, OnboardingFlow, ReviewModel, ReviewSnapshot, SaveOutcome, TestOutcome, WizardStep } from "../application";
import { PROVIDER_LABELS, providersFor } from "../application";
import type { ModelCapabilities, ModelRole, ProviderKind } from "../domain";
import { add, button, field, h, input, select, status, uid } from "./dom";
import { settingsLink } from "../presentation/dom";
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
  "You choose what to set up. Save and continue stores a model immediately. Test connection sends a test request. Allow reading mail grants the permission and lists account and folder names. " +
  "This wizard starts indexing only after confirmation. Other features you use can already send mail to a configured model with the required permissions.";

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
  /** `carry`: a line the next step opens with (a save's outcome, which can carry a warning the user must see after the step is gone). */
  move(direction: 1 | -1, carry?: CarriedLine): void;
  track<T>(work: Promise<T>): Promise<T>;
  nav(label: string, onClick: () => void, options?: { kind?: "primary" | "danger" }): HTMLButtonElement;
}

interface CarriedLine {
  text: string;
  kind: "ok" | "error";
  hint?: string;
}

interface ModelDraft {
  provider: ProviderKind;
  model: string;
  dimensions?: string;
  baseUrl?: string;
  reenterUrl?: true;
  reenterKey?: true;
}

function modelStep(doc: Document, role: ModelRole, actions: WizardActions, kit: StepKit, drafts: Map<ModelRole, ModelDraft>, saved?: ModelSectionModel): HTMLElement {
  const ui = status(doc);
  const form = h(doc, "form", { attrs: { novalidate: true }, on: { submit: (e) => e.preventDefault() } });
  const draft = drafts.get(role);
  const config = saved?.config;
  const provider = select(doc, "provider", providersFor(role, actions.capabilitiesOf).map((p) => ({ value: p, label: PROVIDER_LABELS[p] })), draft?.provider ?? config?.provider);
  const model = input(doc, { name: "model", value: draft?.model ?? config?.model ?? "" });
  const url = input(doc, { name: "baseUrl", type: "url", placeholder: "http://localhost:11434/v1", value: draft ? draft.baseUrl ?? "" : config?.baseUrl ?? "" });
  const key = input(doc, { name: "apiKey", type: "password" });
  const dimensions = input(doc, { name: "dimensions", type: "number", min: "1", value: draft ? draft.dimensions ?? "" : String(config?.dimensions ?? "") });
  const urlField = field(doc, "Base URL", url, "Use HTTPS or HTTP on this computer.");
  const keyField = field(doc, "API key", key, config?.hasApiKey ? "A key is stored. Leave blank to keep it for the same endpoint." : undefined);
  const advanced = h(doc, "details", {}, h(doc, "summary", { text: "Connection options" }), urlField, keyField, role === "embedding" ? field(doc, "Dimensions (optional)", dimensions) : null);
  const sync = () => {
    // Stored custom endpoints remain visible and editable for every provider.
    advanced.open = provider.value !== "ollama" || Boolean(url.value || dimensions.value || draft?.reenterUrl || draft?.reenterKey);
  };
  sync();
  provider.addEventListener("change", () => {
    key.value = "";
    url.value = "";
    dimensions.value = "";
    sync();
  });
  const remember = () => {
    // In-memory only. Never copy a typed key, URL credentials, query or fragment into draft state.
    const d: ModelDraft = { provider: provider.value as ProviderKind, model: model.value, dimensions: dimensions.value };
    if (URL.canParse(url.value)) {
      const parsed = new URL(url.value);
      if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) d.baseUrl = url.value;
    } else if (!/[@?#]/.test(url.value)) {
      // Half-typed text that is not a URL yet (no scheme, a space) cannot hold credentials, a query or a fragment without one of these characters: keep it.
      d.baseUrl = url.value;
    }
    if (!d.baseUrl && (url.value || (draft?.reenterUrl && draft.provider === provider.value))) d.reenterUrl = true;
    if (key.value) d.reenterKey = true;
    drafts.set(role, d);
  };
  /** Whether this entry already asked to re-enter a dropped URL: asked once, a second Save or Test with the field empty means the provider's default is wanted. */
  let reminded = false;
  const submit = (save: boolean) => {
    if (draft?.reenterUrl && provider.value === draft.provider && !url.value && !reminded) {
      reminded = true;
      advanced.open = true;
      ui.show("Re-enter the connection URL before using this draft, or leave it empty and click again to use the provider's default.", "error");
      url.focus();
      return;
    }
    const data = readModelForm(form);
    const work = save ? actions.saveModel(role, data) : actions.testModel(role, data);
    ui.show(save ? "Saving…" : "Testing…");
    const fields = [provider, model, url, key, dimensions];
    for (const control of fields) control.disabled = true;
    void kit.track<SaveOutcome | TestOutcome>(work).then((outcome) => {
      if (save && outcome.status === "saved") {
        drafts.delete(role);
        key.value = "";
        kit.move(1, outcomeLine(outcome));
        return;
      }
      const line = outcomeLine(outcome);
      ui.show(line.text, line.kind, line.hint);
    }, () => ui.show("That did not work. Try again.", "error")).finally(() => {
      for (const control of fields) control.disabled = false;
    });
  };
  add(form,
    config ? h(doc, "p", { class: "hint", text: `Saved model · ${PROVIDER_LABELS[config.provider]} · ${config.model} · ${saved?.address ?? "Check endpoint in Settings"}` }) : null,
    field(doc, "Provider", provider),
    field(doc, "Model name", model),
    advanced,
    draft?.reenterKey || draft?.reenterUrl ? h(doc, "p", { class: "warn", text: "Re-enter any credentials or private URL you typed. They were cleared when you left this step." }) : null,
    h(doc, "p", { class: "hint", text: role === "embedding"
      ? "Changing the search model can switch off automatic indexing immediately."
      : "Changing the model can switch off approved automations immediately." }),
    ui.el,
    h(doc, "div", { class: "row" },
      kit.nav("Back", () => { remember(); kit.move(-1); }),
      kit.nav("Skip for now", () => { remember(); kit.move(1); }),
      kit.nav("Test connection", () => submit(false)),
      kit.nav("Save and continue", () => submit(true), { kind: "primary" }),
    ),
  );
  return h(doc, "div", {}, h(doc, "p", { text: role === "generative" ? "Choose the model that answers prompts. Skip to keep your current settings." : "Choose a search model. Indexing sends email subjects and text to this endpoint. Skip to keep your current settings." }), form);
}

function mailStep(doc: Document, flow: OnboardingFlow, actions: WizardActions, load: MailLoad | undefined, setLoad: (l: MailLoad) => void, rerender: () => void, kit: StepKit): HTMLElement {
  const ui = status(doc);
  const root = h(doc, "div", {});
  const allow = button(doc, "Allow reading mail", () => { ui.show("Asking...", "info"); void kit.track(actions.allowMail()).then((l) => { setLoad(l); rerender(); }, () => ui.show("That did not work. Try again.", "error")); }, { kind: "primary" });
  if (!load || load.status !== "ok") {
    add(root, h(doc, "p", { text: "To choose what to index, the extension needs to read your account and folder names. Indexing reads messages in the folders you choose." }), load ? h(doc, "p", { class: "hint warn", text: load.message }) : null, allow, ui.el);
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
  if (load.accounts.length === 0) add(root, h(doc, "p", { text: "Enable a mail account in Settings, then refresh this list." }));
  add(root, h(doc, "div", { class: "row" },
    settingsLink(doc, "general", "Manage mail accounts"),
    button(doc, "Refresh folders", rerender),
  ));
  return root;
}

function indexingStep(doc: Document, flow: OnboardingFlow, kit: StepKit): HTMLElement {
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
  const count = field(doc, "How many (1 to 100000)", n);
  count.hidden = flow.initial.kind !== "recent";
  const future = h(doc, "input", { id: "future", attrs: { type: "checkbox" } });
  future.checked = flow.future;
  const sync = () => {
    const kind = radios.find((item) => item.r.checked)?.kind ?? "none";
    count.hidden = kind !== "recent";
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
    h(doc, "fieldset", {}, h(doc, "legend", { text: "Existing mail" }), ...radios.map((item) => item.row), count),
    h(doc, "div", { class: "field check" }, future, h(doc, "label", { text: "Also index new mail that arrives in the chosen folders", attrs: { for: "future" } })),
    ui.el,
    h(doc, "div", { class: "row" }, kit.nav("Back", () => { kit.move(-1); }), kit.nav("Continue", () => { if (sync() === undefined) { kit.move(1); } }, { kind: "primary" })),
  );
}

type ExtraStep = { title: string; mount(target: Element): void | (() => void) };

interface WizardOptions {
  features: readonly ("generative" | "search" | "automation" | "tools")[];
  steps: readonly ExtraStep[];
  searchOnly: boolean;
  settings(): Promise<SettingsModel>;
  finishWithoutIndexing(): Promise<ConfirmOutcome>;
}

function planWizard(doc: Document, options?: WizardOptions) {
  const available = options?.features ?? ["generative", "search"];
  const dedicated = options?.searchOnly && available.includes("search");
  const chosen = new Set<string>();
  const choices = h(doc, "fieldset", {}, h(doc, "legend", { text: "What would you like to set up?" }));
  const choose = (key: string, label: string, checked: boolean) => {
    const box = h(doc, "input", { attrs: { type: "checkbox", name: "feature", value: key } });
    box.checked = checked;
    if (checked) chosen.add(key);
    box.addEventListener("change", () => box.checked ? chosen.add(key) : chosen.delete(key));
    choices.append(h(doc, "div", { class: "field check" }, h(doc, "label", {}, box, " ", label)));
  };
  if (!dedicated && available.includes("generative")) choose("generative", "Connect a model for answers and summaries", true);
  if (available.includes("search")) choose("search", "Set up search by meaning and review indexing", !options || Boolean(dedicated) || !available.includes("generative"));
  if (!dedicated && available.includes("automation")) choose("automation", "Prepare automatic classification for separate approval in Settings", false);
  const extra = dedicated ? [] : options?.steps ?? [];
  extra.forEach((s, i) => choose(String(i), s.title, true));
  const path = () => {
    const steps: (WizardStep | ExtraStep)[] = ["welcome"];
    if (chosen.has("generative") || chosen.has("automation")) steps.push("generative");
    if (chosen.has("search")) steps.push("embedding", "mail", "indexing");
    steps.push(...extra.filter((_, i) => chosen.has(String(i))), "review");
    return steps;
  };
  return { choices, chosen, path };
}

/** Mounts the wizard into `container` and re-renders it on every step change. Returns the container. */
export function mountWizard(doc: Document, container: HTMLElement, flow: OnboardingFlow, actions: WizardActions, options?: WizardOptions): HTMLElement {
  const plan = planWizard(doc, options);
  let current: WizardStep | ExtraStep = flow.step;
  let unmount: void | (() => void);
  const leave = () => {
    const off = unmount;
    unmount = undefined;
    try { off?.(); } catch { /* The host revokes the step even when its cleanup fails. */ }
  };
  if (options?.steps.length) {
    doc.defaultView?.addEventListener("pagehide", leave);
    doc.defaultView?.addEventListener("pageshow", (e) => {
      if (e.persisted && typeof current !== "string") rerender();
    });
  }
  /** The listing the "Allow reading mail" click just made, used once by the draw it asks for; every other entry of the folder step lists again (see `draw`). */
  let allowed: MailLoad | undefined;
  /** A line the next review should open with (the review the user confirmed was out of date). */
  let notice: string | undefined;
  /** The line the step that `kit.move` went to opens with; any later move replaces or clears it. */
  let carried: CarriedLine | undefined;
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
  const drafts = new Map<ModelRole, ModelDraft>();
  const kit: StepKit = {
    move: (direction, carry) => {
      const steps = plan.path();
      const next = steps[steps.indexOf(current) + direction];
      if (!next || flow.confirming) return;
      leave();
      current = next;
      carried = carry;
      if (typeof next === "string") flow.goto(next);
      rerender();
    },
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
      container.replaceChildren(h(doc, "p", { attrs: { role: "alert" }, text: "Could not load this step." }), button(doc, "Try again", rerender), button(doc, "Back", () => kit.move(-1)));
    });
  };
  const draw = async (): Promise<void> => {
    const mine = ++generation;
    const step = current;
    const steps = plan.path();
    const index = steps.indexOf(step);
    const body = h(doc, "div", { class: "step" });
    const heading = h(doc, "h2", { text: typeof step === "string" ? TITLES[step] : step.title, attrs: { tabindex: "-1" } });
    add(body, h(doc, "p", { class: "progress", text: `Step ${index + 1} of ${steps.length}` }), heading);
    if (carried) {
      const line = status(doc);
      line.show(carried.text, carried.kind, carried.hint);
      body.append(line.el);
    }
    const nav = (next: boolean, nextLabel = "Continue") => h(doc, "div", { class: "row" }, index > 0 ? kit.nav("Back", () => { kit.move(-1); }) : null, next ? kit.nav(nextLabel, () => { kit.move(1); }, { kind: "primary" }) : null);
    if (typeof step !== "string") {
      const target = h(doc, "div");
      body.append(target, nav(true));
      try {
        unmount = step.mount(target);
      } catch {
        target.textContent = "This setup step could not load. Go back to retry or continue without it.";
      }
    } else switch (step) {
      case "welcome": {
        const progress = body.querySelector(".progress")!;
        plan.choices.onchange = () => { progress.textContent = `Step 1 of ${plan.path().length}`; };
        const controls = nav(true, "Get started");
        if (options) controls.append(kit.nav("Set up later", () => {
          plan.chosen.clear();
          for (const box of plan.choices.querySelectorAll("input")) box.checked = false;
          kit.move(1);
        }));
        add(body,
          options && plan.choices.querySelector("input") ? plan.choices : null,
          h(doc, "p", { id: "welcome-text", class: "hint", text: options && !options.features.includes("search")
            ? options.features.includes("generative") ? "Save and continue stores a model immediately. Test connection sends a test request. Features you use can send mail to a configured model with the required permissions." : "Choose the setup steps to visit. You can change these choices later."
            : WELCOME_TEXT }),
          controls,
        );
        break;
      }
      case "generative":
      case "embedding": {
        const settings = await options?.settings().catch(() => undefined);
        if (mine !== generation) return;
        add(body, modelStep(doc, step, actions, kit, drafts, settings?.[step]));
        break;
      }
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
        add(body, indexingStep(doc, flow, kit));
        break;
      case "review": {
        const review = plan.chosen.has("search") ? await flow.review() : undefined;
        const settings = await options?.settings().catch(() => undefined);
        if (mine !== generation) return;
        const ui = status(doc);
        if (notice !== undefined) {
          ui.show(notice, "error");
          notice = undefined;
        }
        // Back is off while a confirmation is pending (and the flow refuses every edit and step move meanwhile): what is confirmed is what is on screen.
        const back = button(doc, "Back", () => { kit.move(-1); });
        const confirm = button(doc, "Confirm and finish", () => {
          confirm.disabled = true;
          back.disabled = true;
          ui.show("Working...", "info");
          // What is confirmed is what is on screen: the immutable snapshot of THIS review goes along (E2, E2').
          const work = review ? actions.confirm(review.snapshot) : options!.finishWithoutIndexing();
          void work.then((o) => {
            if (o.status === "review_changed") {
              notice = o.message;
              rerender();
              return;
            }
            ui.show(o.message, o.status === "completed" ? "ok" : "error");
            confirm.disabled = o.status === "completed";
            if (o.status === "completed" && plan.chosen.has("automation")) {
              body.append(settingsLink(doc, "automation", "Review folders and approve classification"));
            }
            back.disabled = false;
          }, () => { ui.show("That did not work. Try again.", "error"); confirm.disabled = false; back.disabled = false; });
        }, { kind: "primary" });
        confirm.disabled = Boolean(review?.problems.length);
        if (plan.chosen.has("generative") || plan.chosen.has("automation")) {
          const saved = settings?.generative;
          if (options) body.append(h(doc, "p", { text: saved?.config
            ? `Saved model · ${PROVIDER_LABELS[saved.config.provider]} · ${saved.config.model} · ${saved.address ?? "Check endpoint in Settings"}`
            : saved ? "No model saved. Connect one in Settings later." : "Model status unavailable. Check Settings." }));
        }
        if (plan.chosen.has("automation")) body.append(h(doc, "p", { text: "This confirmation does not enable automatic classification. Choose folders and approve it in Settings after setup." }));
        if (review && settings) {
          const jobs = settings.indexing.jobs.filter((job) => ["queued", "running", "paused"].includes(job.status));
          body.append(h(doc, "h3", { text: "Current indexing" }),
            h(doc, "p", { text: settings.indexing.futureLabel }),
            h(doc, "p", { class: "warn", text: settings.indexing.jobsUnavailable ? "Job status unavailable. Confirmation may stop existing work." : `Running or waiting jobs · ${jobs.length}` }),
            h(doc, "h3", { text: "After confirmation" }));
        }
        add(body, review ? renderReview(doc, review) : h(doc, "p", { text: "Finish setup without changing current indexing or starting new work. Settings you saved already apply." }), h(doc, "div", { class: "row" }, back, confirm), ui.el);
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
