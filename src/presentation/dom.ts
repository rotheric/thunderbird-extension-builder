// A minimal element builder: the views are plain functions from a model to DOM, with no framework and no innerHTML. Text is always
// set as text, never as markup, so a value from a server, a model or a mail can never become an element.
type Child = Node | string | null | undefined | false;
type Props = {
  class?: string;
  id?: string;
  text?: string;
  attrs?: Record<string, string | boolean | undefined>;
  on?: Partial<Record<"click" | "change" | "input" | "submit", (event: Event) => void>>;
};

export function h<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  if (props.class) el.className = props.class;
  if (props.id) el.id = props.id;
  if (props.text !== undefined) el.textContent = props.text;
  for (const [name, value] of Object.entries(props.attrs ?? {})) {
    if (value === undefined || value === false) continue;
    el.setAttribute(name, value === true ? "" : value);
  }
  for (const [type, handler] of Object.entries(props.on ?? {})) if (handler) el.addEventListener(type, handler);
  for (const child of children) if (child) el.append(child);
  return el;
}

let counter = 0;
/** A unique id for label and description wiring within one document. */
export const uid = (prefix: string): string => `${prefix}-${++counter}`;

/** A labelled control: the label is a real `<label for>`, so the control has an accessible name. */
export function field(doc: Document, label: string, control: HTMLElement, hint?: string): HTMLElement {
  const id = control.id || uid("f");
  control.id = id;
  const wrapper = h(doc, "div", { class: "field" }, h(doc, "label", { text: label, attrs: { for: id } }), control);
  if (hint) {
    const hintId = `${id}-hint`;
    wrapper.append(h(doc, "p", { class: "hint", id: hintId, text: hint }));
    control.setAttribute("aria-describedby", hintId);
  }
  return wrapper;
}

export function input(doc: Document, props: { type?: string; name: string; value?: string; autocomplete?: string; placeholder?: string; min?: string; max?: string }): HTMLInputElement {
  const el = h(doc, "input", { attrs: { type: props.type ?? "text", name: props.name, autocomplete: props.autocomplete ?? "off", spellcheck: "false", placeholder: props.placeholder, min: props.min, max: props.max } });
  if (props.value !== undefined) el.value = props.value;
  return el;
}

export function select(doc: Document, name: string, options: ReadonlyArray<{ value: string; label: string }>, value?: string): HTMLSelectElement {
  const el = h(doc, "select", { attrs: { name } });
  for (const o of options) {
    const opt = h(doc, "option", { text: o.label, attrs: { value: o.value } });
    if (o.value === value) opt.selected = true;
    el.append(opt);
  }
  return el;
}

export const button = (doc: Document, label: string, onClick: (event: Event) => void, props: { kind?: "primary" | "danger"; id?: string; type?: "button" | "submit" } = {}): HTMLButtonElement =>
  h(doc, "button", { text: label, ...(props.id ? { id: props.id } : {}), class: props.kind ?? "", attrs: { type: props.type ?? "button" }, on: { click: onClick } });

/** A live status line: polite announcements for results, assertive for errors. */
export function status(doc: Document): { el: HTMLElement; show(text: string, kind?: "ok" | "error" | "info", hint?: string): void } {
  const el = h(doc, "div", { class: "status", attrs: { role: "status", "aria-live": "polite" } });
  return {
    el,
    show(text, kind = "info", hint) {
      el.className = `status ${kind}`;
      el.setAttribute("role", kind === "error" ? "alert" : "status");
      el.setAttribute("aria-live", kind === "error" ? "assertive" : "polite");
      el.textContent = text;
      if (hint) el.append(h(doc, "p", { class: "hint", text: hint }));
    },
  };
}

/** `parent.append` that skips the `null` and `false` of a conditional child. */
export function add<T extends HTMLElement>(parent: T, ...children: Child[]): T {
  for (const child of children) if (child) parent.append(child);
  return parent;
}

/** Keep the originating view (and its in-memory draft) open while configuring it. */
export function settingsLink(doc: Document, category: string, label: string): HTMLAnchorElement {
  return h(doc, "a", { class: "settings-link", text: label, attrs: {
    href: `./settings.html#${encodeURIComponent(category)}`, target: "_blank", rel: "noopener",
    title: "Open settings in a new tab",
  } });
}

export function disclosure(doc: Document, label: string, ...children: Node[]): HTMLDetailsElement {
  return h(doc, "details", {}, h(doc, "summary", { text: label }), ...children);
}

export function actionBar(doc: Document, ...children: Node[]): HTMLDivElement {
  return h(doc, "div", { class: "row actions" }, ...children);
}

/** A permission indicator is only a hint. The host still checks every protected operation. */
export function bindReadPermission(
  control: HTMLButtonElement,
  access: { hasReadAccess?: () => Promise<boolean>; requestReadAccess(): Promise<{ granted: boolean; message: string }> },
  report: (message: string) => void,
  failure: string,
): () => void {
  const win = control.ownerDocument.defaultView;
  let revision = 0;
  let pending = false;
  const refresh = async () => {
    if (!access.hasReadAccess || pending) return;
    const mine = ++revision;
    try {
      const granted = await access.hasReadAccess();
      if (revision === mine) control.hidden = granted;
    } catch {
      if (revision === mine) control.hidden = false;
    }
  };
  const ask = async () => {
    if (pending) return;
    const mine = ++revision;
    pending = control.disabled = true;
    try {
      const result = await access.requestReadAccess();
      if (mine !== revision) return;
      control.hidden = result.granted;
      report(result.message);
    } catch {
      if (mine === revision) report(failure);
    } finally {
      pending = control.disabled = false;
    }
  };
  control.addEventListener("click", ask);
  win?.addEventListener("focus", refresh);
  refresh();
  return () => {
    revision++;
    control.removeEventListener("click", ask);
    win?.removeEventListener("focus", refresh);
  };
}

export function section(doc: Document, id: string, title: string, ...children: Array<Node | null | undefined>): HTMLElement {
  const headingId = `${id}-heading`;
  return h(doc, "section", { id, class: "card", attrs: { "aria-labelledby": headingId } }, h(doc, "h2", { id: headingId, text: title }), ...children);
}

/** Pass an existing button for an openable result. Unresolved mail never needs a dummy link. */
export function mailRow(doc: Document, title: string | HTMLButtonElement, metadata: string, ...content: Child[]) {
  return h(doc, "li", {},
    typeof title === "string" ? h(doc, "strong", { text: title || "(no subject)" }) : title,
    h(doc, "span", { class: "hint", text: metadata }), ...content);
}

/** Keep the displayed destination and its recovery action together in every state. */
export function destinationNotice(doc: Document, line: HTMLElement, setup: HTMLAnchorElement) {
  return h(doc, "div", { class: "destination-notice" }, line, setup);
}
