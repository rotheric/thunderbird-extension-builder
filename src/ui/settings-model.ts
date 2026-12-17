import { PROVIDER_LABELS, modelSignature, type ModelForm, type ModelSectionModel } from "../application";
import type { ModelRole, ProviderKind } from "../domain";
import { add, button, field, h, input, select, status } from "./dom";
import { SECTION_IDS, afterRemove, outcomeLine, removeLine, run, section, submitForm, value, type SettingsActions } from "./settings-shared";

/** The note of a model section whose stored configuration has per-model settings the form does not show: their names only, never a value (one could be a secret). */
export const keptText = (names: readonly string[]): string => `Kept from the stored configuration: ${names.join(", ")}. The form does not show these settings; saving this model at this endpoint keeps them.`;

/**
 * The sections a change of a model section makes stale. The embedding endpoint is also what future indexing is bound to: saving or removing it can switch the
 * opt-in off, so the indexing section (its label, its disabled reason) is drawn again with it.
 */
const affectedByModel = (role: ModelRole): string[] => (role === "embedding" ? [SECTION_IDS.embedding, SECTION_IDS.indexing] : [SECTION_IDS[role]]);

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

/** The model and embedding sections (AC-SET-1). The embedding section offers only providers with an embedding API. */
export function renderModelSection(doc: Document, model: ModelSectionModel, actions: SettingsActions): HTMLElement {
  const role = model.role;
  const title = role === "generative" ? "Generative model" : "Embedding model";
  const form = h(doc, "form", { attrs: { novalidate: true }, on: { submit: (e) => e.preventDefault() } });
  const provider = select(doc, "provider", model.options.map((p) => ({ value: p, label: PROVIDER_LABELS[p] })), model.config?.provider);
  const ui = status(doc);
  const kept = model.config?.kept;
  add(form,
    field(doc, "Provider", provider),
    field(doc, "Model name", input(doc, { name: "model", ...(model.config ? { value: model.config.model } : {}) })),
    field(doc, "Base URL", input(doc, { name: "baseUrl", type: "url", placeholder: "http://localhost:11434/v1", ...(model.config?.baseUrl ? { value: model.config.baseUrl } : {}) }), "Required for an OpenAI-compatible endpoint. Only https, or http to this computer, is accepted."),
    field(doc, "API key", input(doc, { name: "apiKey", type: "password", autocomplete: "off" }), model.config?.hasApiKey ? "A key is stored. Leave this empty to keep it, or type a new one to replace it." : undefined),
    role === "embedding" ? field(doc, "Dimensions (optional)", input(doc, { name: "dimensions", type: "number", min: "1", ...(model.config?.dimensions ? { value: String(model.config.dimensions) } : {}) })) : null,
  );
  const address = form.querySelector<HTMLElement>('[name="baseUrl"]')!.closest<HTMLElement>(".field")!;
  const key = form.querySelector<HTMLElement>('[name="apiKey"]')!.closest<HTMLElement>(".field")!;
  const advanced = h(doc, "details", {}, h(doc, "summary", { text: "Connection options" }));
  form.append(advanced);
  const updateProvider = () => {
    const local = provider.value === "ollama";
    const custom = provider.value === "openai-compatible";
    // A user-specified destination and a typed credential must stay visible after switching provider.
    const showAddress = custom || !!value(form, "baseUrl");
    const showKey = !local || !!value(form, "apiKey") || !!model.config?.hasApiKey;
    if (showAddress) advanced.before(address);
    else advanced.append(address);
    if (showKey) advanced.before(key);
    else advanced.append(key);
    advanced.hidden = showAddress && showKey;
  };
  provider.addEventListener("change", updateProvider);
  form.addEventListener("draftrestored", updateProvider);
  updateProvider();
  // The handlers read the form and call the action in their first statements: no await, so the gesture is live for the permission request.
  add(form,
    h(doc, "div", { class: "row" },
      button(doc, "Save", () => run(ui, "Saving...", actions.saveModel(role, submitForm(form, readModelForm)), (o) => { const line = outcomeLine(o); if (o.status === "saved") actions.refresh(affectedByModel(role), { ...line, section: SECTION_IDS[role] }); return line; }), { kind: "primary" }),
      // A model test persists nothing, so it reads the form without marking it submitted (`submitForm` is for the actions that store it): a save's
      // later redraw must keep what was typed after the save, tested or not.
      button(doc, "Test connection", () => run(ui, "Testing...", actions.testModel(role, readModelForm(form)), outcomeLine)),
      // Remove is bound to what this section displays (provider, model, endpoint): a newer configuration saved in another tab is not removed (`stale`, redrawn).
      model.config ? button(doc, "Remove", () => run(ui, "Removing...", actions.removeModel(role, modelSignature(model.config!)).then((o) => afterRemove(actions, o, affectedByModel(role), `section-${role}`)), removeLine), { kind: "danger" }) : null,
      // Bound like Remove to what is displayed: the signature AND the kept names this section shows. Done or stale, the section is drawn again from storage with the outcome.
      kept ? button(doc, "Reset kept settings", () => run(ui, "Resetting...", actions.resetModelOverrides(role, modelSignature(model.config!), kept).then((o) => (o.status === "failed" ? o : (actions.refresh(affectedByModel(role), { ...removeLine(o), section: `section-${role}` }), o))), removeLine)) : null,
    ),
    kept ? h(doc, "p", { class: "hint", text: keptText(kept) }) : null,
    ui.el,
  );
  const note = model.origin ? h(doc, "p", { class: model.disabled ? "hint warn" : "hint", text: model.disabled ?? `Requests go to ${model.address ?? model.origin}.` }) : null;
  const intro = role === "embedding" ? h(doc, "p", { class: "hint", text: "Used to index mail for search. Email subject and text are sent to this endpoint." }) : null;
  const summary = model.config
    ? `${PROVIDER_LABELS[model.config.provider]} · ${model.config.model}`
    : "Not configured";
  const editor = h(doc, "details", { class: "editor" }, h(doc, "summary", { text: model.config ? "Edit or test connection" : "Configure model" }), form);
  return section(doc, `section-${role}`, title, h(doc, "strong", { text: summary }), intro, note, editor);
}
