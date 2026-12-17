// The classifier's view in the analysis popup (AC-UI-2): the cached verdict of the displayed message, or "Not classified yet" with a click that
// classifies this one message. A vanilla-DOM render function: it holds no store and no model path (E3'); both steps are trusted background
// requests (`message-requests.ts`). Before anything is sent the view says where the message goes; the click carries that destination and the
// background refuses it (`changed`) when another model is configured. Every text is set with `textContent`.
import type { BackgroundAccess } from "../../application";
import type { JsonValue, MailRef } from "../../domain";
import { verdictText } from "./message-requests";

interface Destination {
  signature: { provider: string; model: string; endpoint: string | null };
  text: string;
  permitted: boolean;
}

const REFUSAL_TEXT: Record<string, string> = {
  no_rules: "Set up an enabled classification rule for this account in Automation.",
  invalid_request: "This message cannot be classified.",
  not_configured: "No generative model is configured. Configure one in the settings.",
  changed: "The model settings changed, so nothing was sent. The view now shows where the message would go. Classify again.",
  changed_after_send: "The message or model changed after classification started. No further rules ran. Review the current message and model before trying again.",
  endpoint_permission_denied: "The model's endpoint may not be contacted (permission denied). Grant it in the settings and classify again.",
  moved: "The message was moved since it was displayed, so nothing was sent. Open it again to classify it.",
  missing: "The message cannot be found any more.",
  invalid_output: "The model's answer could not be read as a verdict. Try again.",
  clearing: "Local data is being cleared. Try again when it is done.",
  timeout: "The model took too long, so the classification was stopped.",
  cancelled: "Classification cancelled.",
};
const refusalText = (code: string): string => REFUSAL_TEXT[code] ?? "The message could not be classified.";

const matchesOf = (value: unknown): string[] | undefined => Array.isArray(value) && value.every((tag) => typeof tag === "string") ? value : undefined;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function renderClassificationMessageView(target: Element, deps: { background: Pick<BackgroundAccess, "request"> }, displayed: { ref: MailRef }): () => void {
  const doc = target.ownerDocument;
  const status = doc.createElement("p");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const where = doc.createElement("p");
  where.className = "hint";
  const classify = doc.createElement("button");
  classify.type = "button";
  classify.textContent = "Classify this message";
  classify.hidden = true;
  target.replaceChildren(status, where, classify);

  // Unmounting aborts the requests in flight: the page call is rejected and the background cancels its handler (and so its model call).
  const unmounted = new AbortController();
  const alive = () => !unmounted.signal.aborted;
  let shown: Destination | undefined;
  const ref = JSON.parse(JSON.stringify(displayed.ref)) as JsonValue;
  const say = (node: HTMLElement, text: string) => {
    if (alive()) node.textContent = text;
  };
  const ask = async (type: string, payload: Record<string, JsonValue>): Promise<Record<string, unknown>> => {
    const answer = await deps.background.request(type, payload, { signal: unmounted.signal }).catch(() => ({ ok: false, error: "failed" }));
    return isRecord(answer) ? answer : { ok: false, error: "failed" };
  };
  const showVerdict = (verdict: string[]) => {
    say(status, verdictText(verdict));
    say(where, "");
    classify.hidden = true;
  };
  const offer = () => {
    say(status, "Not classified yet.");
    where.toggleAttribute("data-needs-model", shown === undefined);
    say(where, shown === undefined ? refusalText("not_configured") : `Classifying sends this message to ${shown.text}. This is a dry run.`);
    classify.hidden = shown === undefined;
    classify.disabled = false;
  };
  const refresh = async (): Promise<void> => {
    const answer = await ask("message-cached", { ref });
    if (!alive()) return;
    shown = isRecord(answer.destination) ? (answer.destination as unknown as Destination) : undefined;
    if (answer.ok !== true) {
      classify.hidden = true;
      say(where, "");
      return say(status, refusalText(String(answer.error)));
    }
    const matches = matchesOf(answer.matches);
    if (matches !== undefined) showVerdict(matches);
    else offer();
  };
  classify.addEventListener("click", () => {
    if (shown === undefined) return;
    classify.disabled = true;
    say(status, "Classifying…");
    void ask("message-classify", { ref, destination: shown.signature as unknown as JsonValue }).then(async (answer) => {
      if (!alive()) return;
      const matches = matchesOf(answer.matches);
      if (answer.ok === true && matches !== undefined) return showVerdict(matches);
      const error = String(answer.error);
      // The destination changed: show where the message would go now before saying why nothing was sent.
      if (error === "no_rules" || error === "changed" || error === "changed_after_send" || error === "not_configured" || error === "endpoint_permission_denied") await refresh();
      classify.disabled = false;
      say(status, refusalText(error));
    });
  });
  void refresh();
  return () => {
    unmounted.abort();
  };
}
