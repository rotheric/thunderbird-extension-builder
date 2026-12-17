// The briefing view: a vanilla-DOM render function. Every piece of mail text and model text is shown with `textContent`. It holds no store and no
// model path: each step is a trusted background request (`deps.background.request`), sent only after the user clicked Generate. Before anything is
// sent the view shows where mail goes; each request carries that destination, and the background refuses it (`changed`) when another model is
// configured when the request starts or before any of its sends. The plan stays in the background; the view echoes its id. The map-reduce runs
// in steps so that no request outlives its deadline: plan, summarize in chunks (when more than B_full messages are in scope), synthesize. The mount's interactive actions are used for one thing only: opening a source message (`GuardedMail.open`, which
// reconciles the ref through the resolver first). A newer Generate, Cancel or the unmount abandons the run: its requests carry the run's abort
// signal, so the one in flight is cancelled in the background too; its later answers are not drawn, and a result not drawn is never accepted
// (`accept`), so it does not move "since last briefing" on.
import { destinationNotice, actionBar, field, h, settingsLink } from "../../presentation/dom";
import type { BackgroundAccess, GuardedActions } from "../../application";
import type { JsonValue, Logger } from "../../domain";
import { SUMMARIZE_CHUNK, type Briefing, type BriefingPlan, type BriefingScope } from "./briefing";

interface BriefingViewDeps {
  background: Pick<BackgroundAccess, "request">;
  /** Asks for the mail read permissions; called first in the click, before any await (AC-PERM-3). */
  requestReadAccess: () => Promise<{ granted: boolean; message: string }>;
  logger?: Logger;
}

interface Destination {
  signature: { provider: string; model: string; endpoint: string | null };
  text: string;
  permitted: boolean;
}

/** What the view says for a refusal or failure of a step. */
function refusalText(error: string): string {
  switch (error) {
    case "not_configured":
      return "No generative model is configured. Configure one in the settings.";
    case "changed":
      return "The model settings changed, so nothing more was sent. The view now shows where mail would go. Generate again.";
    case "endpoint_permission_denied":
      return "The model's endpoint may not be contacted (permission denied). Grant it in the settings and generate again.";
    case "clearing":
      return "Local data is being cleared. Generate again when it is done.";
    case "timeout":
      return "The model took too long, so the briefing was stopped.";
    case "invalid_output":
      return "The model's answer could not be read as a briefing. Generate again.";
    case "cancelled":
      return "Briefing cancelled.";
    case "plan_expired":
      return "This briefing took too long to finish and was stopped. Generate again.";
    default:
      return "The briefing could not be generated.";
  }
}

/** The coverage line: never claims full coverage unless every message in scope was processed whole; the counts are always shown (AC-BRF-2). */
export function coverageText(counts: Briefing["counts"], fullCoverage: boolean, truncated = false): string {
  if (counts.total === 0) return "No messages in scope.";
  if (fullCoverage && !truncated) return `All ${counts.total} messages in scope are covered.`;
  const cut = truncated ? " Part of the briefing's input was cut to fit the model, so some of these messages may be missing from it, in part or whole." : "";
  return `Covers ${counts.processed} of ${counts.total} messages in scope: ${counts.omitted} omitted (only the newest are processed), ${counts.failed} failed.${cut} Not every message in scope is covered.`;
}

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, attrs: Record<string, string> = {}, text?: string): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function renderBriefingView(target: Element, deps: BriefingViewDeps, actions: GuardedActions): () => void {
  const doc = target.ownerDocument;
  const root = h(doc, "div", { class: "briefing-task" });
  const scope = el(doc, "select", { id: "briefing-scope", "data-draft": "" });
  for (const [value, label] of [["unread", "Unread messages"], ["recent", "Recent messages (last days)"], ["since_last", "Since the last briefing"]] as const) scope.append(el(doc, "option", { value }, label));
  const days = el(doc, "input", { id: "briefing-days", "data-draft": "", type: "number", min: "1", max: "90", value: "1" });
  const destination = el(doc, "p", { id: "briefing-destination" });
  const generate = el(doc, "button", { id: "briefing-generate", type: "button" }, "Generate briefing");
  const cancel = el(doc, "button", { id: "briefing-cancel", type: "button" }, "Cancel");
  cancel.setAttribute("disabled", "");
  generate.setAttribute("disabled", "");
  const status = el(doc, "p", { id: "briefing-status", role: "status", "aria-live": "polite" });
  const coverage = el(doc, "p", { id: "briefing-coverage" });
  const result = el(doc, "div", { id: "briefing-result" });
  const dayField = field(doc, "Days", days);
  const updateScope = () => { dayField.hidden = scope.value !== "recent"; };
  scope.addEventListener("change", updateScope);
  scope.addEventListener("draftrestore", updateScope);
  updateScope();
  const configure = settingsLink(doc, "models", "Configure model");
  configure.hidden = true;
  const previous = h(doc, "p", { class: "hint", text: "Showing the previous briefing." });
  previous.hidden = true;
  generate.className = "primary";
  root.append(h(doc, "div", { class: "row" }, field(doc, "Scope", scope), dayField),
    destinationNotice(doc, destination, configure), actionBar(doc, generate, cancel), status, previous, coverage, result);
  target.replaceChildren(root);

  let alive = true;
  /** Aborted by the unmount: the mount's own status reads. */
  const mounted = new AbortController();
  /** The newest run's: aborted when it is abandoned, so its answers are dropped and its request in flight is cancelled in the background. */
  let running: AbortController | undefined;
  let shown: Destination | undefined;
  let watermark: number | null = null;

  const say = (node: HTMLElement, text: string): void => {
    if (alive) node.textContent = text;
  };
  const ask = async (type: string, payload: Record<string, JsonValue>, signal: AbortSignal): Promise<Record<string, unknown>> => {
    const answer = await deps.background.request(type, payload, { signal }).catch((error: unknown) => {
      if (signal.aborted) return { ok: false, error: "cancelled" };
      deps.logger?.warn("a briefing request was not answered", { type, errorName: error instanceof Error ? error.name : "error" });
      return { ok: false, error: "failed" };
    });
    return isRecord(answer) ? answer : { ok: false, error: "failed" };
  };
  const showDestination = (): void => {
    const since = watermark === null ? "no briefing yet" : `last briefing ${new Date(watermark).toLocaleString()}`;
    say(destination, shown === undefined ? "No generative model is configured. Configure one in the settings." : `Mail in the briefing's scope is sent to ${shown.text} (${since}).`);
    configure.hidden = shown?.permitted === true;
    if (!shown?.permitted) generate.setAttribute("disabled", "");
    else generate.removeAttribute("disabled");
  };
  let revision = 0;
  const refresh = async (signal: AbortSignal = mounted.signal): Promise<void> => {
    const mine = ++revision;
    const answer = await ask("status", {}, signal);
    if (!alive || signal.aborted || mine !== revision) return;
    if (answer.ok !== true) {
      shown = undefined;
      generate.disabled = true;
      configure.hidden = false;
      return say(destination, "Where mail would be sent can't be read right now.");
    }
    shown = isRecord(answer.destination) ? (answer.destination as unknown as Destination) : undefined;
    watermark = typeof answer.watermark === "number" ? answer.watermark : null;
    showDestination();
  };

  const chosenScope = (): BriefingScope | undefined => {
    if (scope.value === "unread" || scope.value === "since_last") return { kind: scope.value };
    const n = Number(days.value);
    return Number.isSafeInteger(n) && n >= 1 && n <= 90 ? { kind: "recent", days: n } : undefined;
  };

  const renderBriefing = (briefing: Briefing): void => {
    say(coverage, coverageText(briefing.counts, briefing.fullCoverage, briefing.truncated === true));
    const sections = briefing.developments.map((development) => {
      const section = el(doc, "section", { class: "briefing-development" });
      const list = el(doc, "ul");
      for (const item of development.items) {
        const li = el(doc, "li", { class: "briefing-item" }, item.text);
        const sources = el(doc, "span", { class: "briefing-sources" }, " Sources: ");
        for (const index of item.sources) {
          const source = briefing.messages[index];
          if (source === undefined) continue;
          const link = el(doc, "button", { type: "button", class: "briefing-source" }, `${source.subject} (${source.from})`);
          link.addEventListener("click", () => void openSource(link, source.ref));
          sources.append(link, doc.createTextNode(" "));
        }
        li.append(sources);
        list.append(li);
      }
      section.append(el(doc, "h3", {}, development.title), list);
      return section;
    });
    if (alive) result.replaceChildren(...sections);
    if (briefing.developments.length === 0 && briefing.counts.processed > 0) say(status, "The model's answer named no development with a source.");
  };
  const openSource = async (link: HTMLElement, ref: Briefing["messages"][number]["ref"]): Promise<void> => {
    const outcome = await actions.mail.open(ref).catch(() => ({ status: "failed" as const }));
    if (outcome.status !== "ok") say(link, `${link.textContent ?? ""} (could not be opened)`);
  };

  const run = async (): Promise<void> => {
    // The permission request is the first statement of the click, inside its user gesture.
    const access = deps.requestReadAccess();
    running?.abort();
    cancel.disabled = true;
    root.setAttribute("data-running", "false");
    const controller = new AbortController();
    running = controller;
    const { signal } = controller;
    const current = () => alive && !signal.aborted;
    /** A step refused: say why. When the model settings changed, the destination is read again first, so the view shows where mail would go now. */
    const stop = async (error: string): Promise<void> => {
      if (error === "changed" || error === "not_configured" || error === "endpoint_permission_denied") await refresh(signal);
      if (current()) say(status, refusalText(error));
    };
    const chosen = chosenScope();
    const target = shown;
    previous.hidden = !coverage.textContent;
    if (!(await access.catch(() => ({ granted: false }))).granted) return void (current() && say(status, "Reading mail is not allowed. Allow it and generate again."));
    if (!current()) return;
    if (target === undefined) return void (current() && say(status, refusalText("not_configured")));
    if (!target.permitted) return void (current() && say(status, refusalText("endpoint_permission_denied")));
    if (chosen === undefined) return void (current() && say(status, "Choose a scope (1 to 90 days for recent messages)."));
    root.setAttribute("data-running", "true");
    cancel.removeAttribute("disabled");
    try {
      say(status, "Finding messages…");
      const planned = await ask("plan", { scope: chosen as unknown as JsonValue }, signal);
      if (!current()) return;
      if (planned.ok !== true || !isRecord(planned.plan)) return await stop(String(planned.error));
      const plan = planned.plan as unknown as BriefingPlan & { id: string };
      const refs = plan.messages.map((m) => m.ref);
      const signature = target.signature as unknown as JsonValue;
      if (plan.mode === "summaries") {
        for (let i = 0; i < refs.length; i += SUMMARIZE_CHUNK) {
          say(status, `Summarizing messages ${i + 1} to ${Math.min(i + SUMMARIZE_CHUNK, refs.length)} of ${refs.length}…`);
          const step = await ask("summarize", { planId: plan.id, refs: refs.slice(i, i + SUMMARIZE_CHUNK) as unknown as JsonValue, destination: signature }, signal);
          if (!current()) return;
          // A chunk that timed out or failed counts as failed messages; a refusal (the destination changed, say) stops the briefing.
          if (step.ok !== true && STOPPING.has(String(step.error))) return await stop(String(step.error));
        }
      }
      say(status, "Writing the briefing…");
      const answer = await ask("synthesize", { planId: plan.id, destination: signature }, signal);
      if (!current()) return;
      if (answer.ok !== true || !isRecord(answer.briefing)) return await stop(String(answer.error));
      say(status, "");
      const briefing = answer.briefing as unknown as Briefing;
      previous.hidden = true;
      renderBriefing(briefing);
      // Drawn, so accepted: only this moves "since last briefing" on (a result abandoned above, or one over a cut input, is never accepted).
      if (briefing.truncated !== true) await ask("accept", { planId: plan.id }, signal);
      await refresh(signal);
    } finally {
      if (current()) { cancel.disabled = true; root.setAttribute("data-running", "false"); }
    }
  };

  generate.addEventListener("click", () => void run());
  cancel.addEventListener("click", () => {
    running?.abort();
    root.setAttribute("data-running", "false");
    cancel.setAttribute("disabled", "");
    say(status, refusalText("cancelled"));
  });
  const onFocus = () => { if (!shown?.permitted && cancel.disabled) void refresh(); };
  doc.defaultView?.addEventListener("focus", onFocus);
  void refresh();
  return () => {
    doc.defaultView?.removeEventListener("focus", onFocus);
    alive = false;
    running?.abort();
    mounted.abort();
  };
}

/** Step refusals that end the briefing (anything else in the map step only fails those messages). */
const STOPPING: ReadonlySet<string> = new Set(["not_configured", "changed", "endpoint_permission_denied", "clearing", "invalid_request", "plan_expired"]);
