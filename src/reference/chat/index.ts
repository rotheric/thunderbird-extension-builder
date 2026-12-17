import type { ModuleContext, ModuleRegistration } from "../../application";
import { chatRequests } from "./requests";
import { chatTools } from "./tools";
import { renderChatView } from "./view";

export { describeError, describeModelFailure, describeToolFailure, PROVIDER_NAMES, type ErrorView } from "./errors";
export { chatInstructions } from "./prompts";
export { MAX_HISTORY_MESSAGES, MAX_TURN_CHARS } from "./requests";
export { CUT_OFF_TEXT, ChatSession, type ChatSessionDeps, type ChatStatus, type ChatUpdate } from "./session";
export { DEFAULT_LISTED, MAX_LISTED, MAX_READ_CHARS, chatTools } from "./tools";
export { renderChatView, type ChatViewDeps } from "./view";

/**
 * The agent chat module (spec section 9; Decision 10): one view, the three read tools the model may call, and the `status` and `turn` requests the
 * view sends (S14). The view is hosted in a page (the Space), which holds no agent (E3'): a turn runs in the background, under the turn request's
 * own interactive actions, and streams back to the view. A turn runs only when the user sends a message; there is no workflow, no event handler
 * and no menu, so nothing here starts a model call, or reads a subject, by itself. The tools only read mail, so the default policy allows them
 * without a prompt; a tool that changes anything (an MCP tool, S8) is confirmed by `GuardedActions` at the moment it acts, in the page that asked.
 */
export function chatModule(context: ModuleContext): ModuleRegistration {
  const { agent, mail, selection, requestReadAccess, logger, background } = context;
  return {
    id: "chat",
    features: ["generative", "tools"],
    views: [{ navigationLabel: "Chat", description: "Ask questions about your mail.", id: "chat", title: "Agent chat", mount: (target, actions) => renderChatView(target, { background, hasReadAccess: context.hasReadAccess, requestReadAccess, logger }, actions) }],
    tools: chatTools({ mail, selection }),
    requests: chatRequests({ agent, background, logger }),
  };
}
