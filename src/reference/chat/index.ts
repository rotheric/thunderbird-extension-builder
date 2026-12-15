import type { ModuleContext, ModuleRegistration } from "../../application";
import { chatTools } from "./tools";
import { renderChatView } from "./view";

export { describeError, describeModelFailure, describeToolFailure, PROVIDER_NAMES, type ErrorView } from "./errors";
export { chatInstructions } from "./prompts";
export { ChatSession, type ChatSessionDeps, type ChatStatus, type ChatUpdate } from "./session";
export { DEFAULT_LISTED, MAX_LISTED, MAX_READ_CHARS, chatTools } from "./tools";
export { renderChatView, type ChatViewDeps } from "./view";

/**
 * The agent chat module (spec section 9; Decision 10): one view and the three read tools the model may call. A turn runs
 * the configured generative model through the agent runtime, only when the user sends a message; there is no workflow, no
 * event handler and no menu, so nothing here starts a model call, or reads a subject, by itself. The tools only read
 * mail, so the default policy allows them without a prompt; a tool that changes anything (an MCP tool, S8) is confirmed
 * by `GuardedActions` at the moment it acts.
 */
export function chatModule(context: ModuleContext): ModuleRegistration {
  const { agent, mail, selection, requestReadAccess, logger } = context;
  return {
    id: "chat",
    views: [{ id: "chat", title: "Agent chat", mount: (target, actions) => renderChatView(target, { agent, requestReadAccess, logger }, actions) }],
    tools: chatTools({ mail, selection }),
  };
}
