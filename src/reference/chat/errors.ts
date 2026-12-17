// What a failed chat turn tells the user (AC-CHAT-4): WHO failed (the provider or the tool), the CAUSE as the provider or the
// tool reported it, and what to DO about it. A raw stack trace is never the content; the cause is the failure's own message.
import { ModelError, ModelNotConfiguredError, type AgentFailure, type ModelErrorKind, type ProviderKind } from "../../domain";

export interface ErrorView {
  /** Which part failed: the model provider, a tool, the model settings, or something unexpected. */
  source: "model" | "tool" | "setup" | "unexpected";
  /** The provider or tool that failed, named for the user (`OpenAI`, `Ollama`, `mail_search`). */
  name: string;
  /** What went wrong, in the failing part's own words. */
  cause: string;
  /** What the user can do next. Never empty. */
  hint: string;
}

export const PROVIDER_NAMES: Readonly<Record<ProviderKind, string>> = Object.freeze({
  ollama: "Ollama",
  "openai-compatible": "OpenAI-compatible endpoint",
  openai: "OpenAI",
  anthropic: "Anthropic",
});

/** The remediation for each kind of model failure. A provider's own hint (the Ollama origins hint) is shown in front of it. */
const MODEL_REMEDIATION: Readonly<Record<ModelErrorKind, string>> = Object.freeze({
  unauthorized: "Check the API key in the model settings, then send the message again.",
  forbidden: "The provider refused the request. Check that the key may use this model and, for a local server, that it accepts requests from this extension.",
  rate_limited: "The provider is limiting requests. Wait a little and send the message again, or choose another model.",
  provider_error: "The provider failed or sent an answer that could not be read. Try again; if it keeps happening, check the provider's status page or the model name in the settings.",
  invalid_request: "The provider rejected the request. Check the model name and the other model settings.",
  network: "No answer came from the endpoint. Check that the server is running and that its address in the model settings is right.",
  redirect_blocked: "The endpoint redirected the request. Redirects are never followed, so the key and the conversation are not sent to another address. Set the final address of the service in the model settings.",
  aborted: "The request was cancelled. Send the message again when you are ready.",
  unsupported_capability: "This model cannot call tools, which the chat needs. Choose a model with tool calling in the model settings.",
  context_exceeded: "The conversation is too long for the model's context budget. Start a new chat, or raise the context budget in the model settings.",
  permission_denied: "Access to the model endpoint is not allowed, so nothing was sent. Open the model settings and save the endpoint again to allow the access.",
  destination_changed: "Check the model shown above, then send the message again.",
});

/** The model settings changed after the page showed the model (AC-HARD-1): before the turn ran (`nothing` was sent), or during its run. */
const changedView = (when: "before" | "during"): ErrorView => ({
  source: "setup",
  name: "Model settings",
  cause: when === "before" ? "The model settings changed after this page showed the model, so nothing was sent." : "The model settings changed after this page showed the model, so the turn stopped before its next model request.",
  hint: MODEL_REMEDIATION.destination_changed,
});

const SETUP_HINT = "Open the model settings, choose a provider and a model for the generative role, then send the message again.";

/** A model failure (from the run's `error` event or a `ModelError`), laid out for the user. */
export function describeModelFailure(failure: AgentFailure): ErrorView {
  if (failure.kind === "destination_changed") return changedView("during");
  const status = failure.status === undefined ? "" : ` (HTTP ${failure.status})`;
  const remediation = MODEL_REMEDIATION[failure.kind] ?? MODEL_REMEDIATION.provider_error;
  return {
    source: "model",
    name: PROVIDER_NAMES[failure.provider] ?? String(failure.provider),
    cause: `${failure.kind.replace(/_/g, " ")}${status}: ${failure.detail}`,
    hint: failure.hint ? `${failure.hint[0]!.toUpperCase()}${failure.hint.slice(1)}. ${remediation}` : remediation,
  };
}

/** A turn the background refused or could not start (S14): what the page shows of it was laid out where the failure happened. */
export class ChatTurnError extends Error {
  override readonly name = "ChatTurnError";
  constructor(readonly view: ErrorView) {
    super(view.cause);
  }
}

/** Anything a run can throw before it starts: a `ModelError`, a missing model configuration, a refused turn, or an unexpected error. */
export function describeError(error: unknown): ErrorView {
  if (error instanceof ChatTurnError) return { ...error.view };
  if (error instanceof ModelError) return describeModelFailure({ kind: error.kind, provider: error.provider, ...(error.status === undefined ? {} : { status: error.status }), ...(error.hint === undefined ? {} : { hint: error.hint }), detail: error.detail });
  if (error instanceof ModelNotConfiguredError) return { source: "setup", name: "Model settings", cause: `No ${error.role} model is configured, so nothing was sent anywhere.`, hint: SETUP_HINT };
  return { source: "unexpected", name: "Chat", cause: error instanceof Error ? error.message : String(error), hint: "Send the message again. If it keeps failing, reload the extension page." };
}

const MAX_CAUSE_CHARS = 600;
const clip = (text: string): string => (text.length > MAX_CAUSE_CHARS ? `${text.slice(0, MAX_CAUSE_CHARS)}...` : text);

/**
 * A failed tool call, from the text the tool result carried. The producers of that text are the registry (`<name>: no_authority:`,
 * `<name>: invalid input:`, `unknown tool:`, `<name>: <handler error>`), the gate (`not permitted by policy:`), a handler that
 * reports a guarded denial (`denied (<reason>):`, see `deniedToolResult`), the runtime (`cancelled`) and the agent loop itself
 * (`Tool <name> not found`, `Validation failed for tool ...`). A text none of them
 * recognises is still shown whole as the cause, with the generic remedy: nothing is guessed.
 */
export function describeToolFailure(tool: string, text: string): ErrorView {
  const cause = clip(text.trim() || "the tool reported a failure without a message");
  const view = (hint: string): ErrorView => ({ source: "tool", name: tool, cause, hint });
  const denied = /\bdenied \((policy|declined|cancelled|revoked|missing|ambiguous)\)/.exec(text);
  if (denied) {
    const hints: Record<string, string> = {
      policy: "The execution policy does not allow this tool here, so nothing was changed. Ask for something that only reads mail.",
      declined: "You declined the action, so nothing was changed. Ask again if you want to go ahead.",
      cancelled: "The action was cancelled before it ran, so nothing was changed.",
      revoked: "The action's authority had already ended, so nothing was changed. Send the request again.",
      missing: "The message no longer exists where it was. Search again to get a current reference.",
      ambiguous: "The message exists in more than one place, so it is unclear which is meant. Nothing was changed. Search again and pick one.",
    };
    return view(hints[denied[1]!]!);
  }
  if (/\bno_authority\b/.test(text)) return view("The call carried no authority from this chat, so nothing ran. Send the request again from this window.");
  if (/not permitted by policy/.test(text)) return view("The execution policy does not allow this tool in the chat, so it did not run. Ask for something that only reads mail.");
  if (/\bunknown tool\b|^Tool \S+ not found$/m.test(text)) return view("The model asked for a tool that does not exist. Ask again; the model may pick a listed tool.");
  if (/\binvalid input\b|\bvalidation\b|\bmust be\b|\bis required\b/i.test(text)) return view("The model sent arguments the tool does not accept, so it did not run. Ask again or rephrase the request.");
  if (/permissions it needs|is not available/.test(text)) return view("Reading mail is not allowed yet. Use Allow reading mail, then ask again.");
  if (/^cancelled$/i.test(text.trim())) return view("The run was stopped, so the tool did not finish.");
  return view("The tool failed. Try again; if it keeps failing, check the tool's configuration.");
}

/** A turn the background refused (S14) or that ended without running, by the refusal code of its answer. `provider`: the model the page showed. */
export function describeRefusal(code: string, provider: ProviderKind | undefined): ErrorView {
  switch (code) {
    case "not_configured":
      return describeError(new ModelNotConfiguredError("generative"));
    case "changed":
      return changedView("before");
    case "endpoint_permission_denied":
      if (provider !== undefined) return describeModelFailure({ kind: "permission_denied", provider, detail: "the extension may not contact the model endpoint" });
      break;
    case "timeout":
      return { source: "unexpected", name: "Chat", cause: "The turn took longer than five minutes, so it was stopped.", hint: "Ask a narrower question, or send the message again." };
    case "clearing":
      return { source: "unexpected", name: "Chat", cause: "Local data is being cleared, so the turn did not run.", hint: "Wait until the clear has finished, then send the message again." };
    default:
  }
  return { source: "unexpected", name: "Chat", cause: `The turn could not run (${clip(code)}).`, hint: "Send the message again. If it keeps failing, reload the extension page." };
}
