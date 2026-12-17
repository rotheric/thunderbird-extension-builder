// The briefing's view in the analysis popup (AC-UI-2): the cached summary of the displayed message, or "Not summarized yet" with a click that
// summarizes this one message. A vanilla-DOM render function: it holds no store and no model path (E3'); both steps are trusted background
// requests (`message-requests.ts`). Before anything is sent the view says where the message goes; the click carries that destination and the
// background refuses it (`changed`) when another model is configured. Every text, the summary included, is set with `textContent`. Both requests
// carry the mount's abort signal: the unmount cancels a summary still running in the background.
import type { BackgroundAccess } from "../../application";
import type { JsonValue, MailRef } from "../../domain";

interface Destination {
  signature: { provider: string; model: string; endpoint: string | null };
  text: string;
  permitted: boolean;
}

const REFUSAL_TEXT: Record<string, string> = {
  invalid_request: "This message cannot be summarized.",
  not_configured: "No generative model is configured. Configure one in the settings.",
  changed: "The model settings changed, so nothing was sent. The view now shows where the message would go. Summarize again.",
  changed_after_send: "The model settings changed after the message may already have been sent; nothing more was sent. The view now shows where the message would go. Summarize again.",
  endpoint_permission_denied: "The model's endpoint may not be contacted (permission denied). Grant it in the settings and summarize again.",
  moved: "The message was moved since it was displayed, so nothing was sent. Open it again to summarize it.",
  missing: "The message cannot be found any more.",
  invalid_output: "The model's answer could not be read as a summary. Try again.",
  clearing: "Local data is being cleared. Try again when it is done.",
  timeout: "The model took too long, so the summary was stopped.",
  cancelled: "Summary cancelled.",
};
const refusalText = (code: string): string => REFUSAL_TEXT[code] ?? "The message could not be summarized.";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function renderBriefingMessageView(target: Element, deps: { background: Pick<BackgroundAccess, "request"> }, displayed: { ref: MailRef }): () => void {
  const doc = target.ownerDocument;
  const status = doc.createElement("p");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const summary = doc.createElement("p");
  summary.className = "message-summary";
  const where = doc.createElement("p");
  where.className = "hint";
  const action = doc.createElement("button");
  action.type = "button";
  action.textContent = "Summarize this message";
  action.hidden = true;
  target.replaceChildren(status, summary, where, action);

  let alive = true;
  const mounted = new AbortController();
  let shown: Destination | undefined;
  const ref = JSON.parse(JSON.stringify(displayed.ref)) as JsonValue;
  const say = (node: HTMLElement, text: string) => {
    if (alive) node.textContent = text;
  };
  const ask = async (type: string, payload: Record<string, JsonValue>): Promise<Record<string, unknown>> => {
    const answer = await deps.background.request(type, payload, { signal: mounted.signal }).catch(() => ({ ok: false, error: "failed" }));
    return isRecord(answer) ? answer : { ok: false, error: "failed" };
  };
  const showSummary = (value: { summary: string; truncated: boolean }) => {
    say(status, value.truncated ? "Summary made from part of the message (it was cut to fit the model):" : "");
    say(summary, value.summary);
    say(where, "");
    action.hidden = true;
  };
  const offer = () => {
    say(status, "Not summarized yet.");
    where.toggleAttribute("data-needs-model", shown === undefined);
    say(where, shown === undefined ? refusalText("not_configured") : `Summarizing sends this message to ${shown.text}.`);
    action.hidden = shown === undefined;
    action.disabled = false;
  };
  const summaryIn = (answer: Record<string, unknown>) => (isRecord(answer.summary) && typeof answer.summary.summary === "string" ? { summary: answer.summary.summary, truncated: answer.summary.truncated === true } : undefined);
  const refresh = async (): Promise<void> => {
    const answer = await ask("message-cached", { ref });
    if (!alive) return;
    shown = isRecord(answer.destination) ? (answer.destination as unknown as Destination) : undefined;
    if (answer.ok !== true) {
      action.hidden = true;
      return say(status, refusalText(String(answer.error)));
    }
    const cached = summaryIn(answer);
    if (cached !== undefined) showSummary(cached);
    else offer();
  };
  action.addEventListener("click", () => {
    if (shown === undefined) return;
    action.disabled = true;
    say(status, "Summarizing…");
    void ask("message-summarize", { ref, destination: shown.signature as unknown as JsonValue }).then(async (answer) => {
      if (!alive) return;
      const made = answer.ok === true ? summaryIn(answer) : undefined;
      if (made !== undefined) return showSummary(made);
      const error = String(answer.error);
      // The destination changed: show where the message would go now before saying why nothing was sent.
      if (error === "changed" || error === "changed_after_send" || error === "not_configured" || error === "endpoint_permission_denied") await refresh();
      action.disabled = false;
      say(status, refusalText(error));
    });
  });
  void refresh();
  return () => {
    alive = false;
    mounted.abort();
  };
}
