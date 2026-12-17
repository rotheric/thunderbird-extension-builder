import { isLoopbackUrl, type ConfirmationRequest } from "../domain";
import { SERVER_CHANGED_MESSAGE } from "./endpoint-setup";
import type { DeniedReason, Guarded } from "./guarded-actions";
import type { ProjectOutcome } from "./projection-service";

/** A confirmation as it is shown: a title, the facts the user decides on, and the labels of the two buttons. Plain text only. */
interface ConfirmationText {
  title: string;
  lines: string[];
  approve: string;
  decline: string;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * The words of a confirmation (what the user approves is exactly what is listed): the tag and the message count, the MCP
 * server, tool and arguments, and for an MCP call the ORIGIN the server is configured with, so the user sees where the call goes
 * (S8: the approval is bound to that origin). Everything comes from the request; server-supplied text is not part of it.
 */
export function describeConfirmation(request: ConfirmationRequest): ConfirmationText {
  switch (request.kind) {
    case "tag":
      return {
        title: request.operation === "add" ? "Tag messages" : "Remove a tag",
        lines: [`${request.operation === "add" ? "Add" : "Remove"} the tag "${request.tagKey}" ${request.operation === "add" ? "to" : "from"} ${plural(request.messageCount, "message", "messages")}.`],
        approve: request.operation === "add" ? "Add tag" : "Remove tag",
        decline: "Cancel",
      };
    case "move":
      return { title: "Move messages", lines: [`Move ${plural(request.messageCount, "message", "messages")} to ${request.folderPath} (account ${request.accountId}).`], approve: "Move", decline: "Cancel" };
    case "createFolder":
      return { title: "Create a folder", lines: [`Create the folder "${request.name}" in ${request.parentPath} (account ${request.accountId}).`], approve: "Create", decline: "Cancel" };
    case "open":
      return { title: "Open messages", lines: [`Open ${plural(request.messageCount, "message", "messages")}.`], approve: "Open", decline: "Cancel" };
    case "mcp":
      return {
        title: "Call an MCP tool",
        lines: [
          `Server: ${request.server}`,
          // The approval is bound to the whole configuration (address with path and query, and authentication), so that is what is shown, not only the origin.
          request.origin === undefined ? "Address: not configured" : `Address: ${request.address ?? request.origin}`,
          ...(request.auth === undefined ? [] : [`Authentication: ${request.auth}`]),
          ...(request.fingerprint === undefined ? [] : [`Configuration fingerprint: ${request.fingerprint}`]),
          `Tool: ${request.tool}`,
          `Arguments: ${JSON.stringify(request.args, null, 2)}`,
          // The sentence must be true for the address shown: a server on this computer is not "leaving" it.
          request.origin !== undefined && isLoopbackUrl(request.origin.replace(/\/\*$/, "/")) ? "The call goes to the address above, which is on this computer." : "The call leaves this computer for the address above.",
        ],
        approve: "Call the tool",
        decline: "Cancel",
      };
  }
}

const REASON_TEXT: Record<DeniedReason, string> = {
  policy: "The policy does not allow this action.",
  declined: "You declined, so nothing was done.",
  cancelled: "The action was cancelled before it ran.",
  revoked: "This page's authority ended, so nothing was done.",
  missing: "A message it needs no longer exists.",
  ambiguous: "A message it needs could not be told apart from another one.",
  dedup_required: "This action needs a deduplication key from a background workflow.",
  server_changed: SERVER_CHANGED_MESSAGE,
  unapproved: "This background workflow has no approval of yours for that server, so nothing was sent.",
};

/** What a denied guarded call is told to the user as, `server_changed` included (the server was edited after the approval: nothing was sent). */
export function describeDenial(denial: Extract<Guarded<unknown>, { status: "denied" }>): string {
  return denial.message ?? REASON_TEXT[denial.reason];
}

/**
 * What a projection outcome is told as. `busy` (another `project()` of the service is running, and this one did nothing) is not an
 * error: the user is asked to wait and try again, and nothing was queued. Every other status keeps the service's own message.
 */
export function describeProjectOutcome(outcome: ProjectOutcome): { text: string; kind: "ok" | "info" | "error" } {
  switch (outcome.status) {
    case "projected":
      return { text: outcome.message, kind: "ok" };
    case "busy":
      return { text: "A tagging run is already in progress. Wait for it to finish, then try again; nothing was started.", kind: "info" };
    case "declined":
    case "notice_required":
      return { text: outcome.message, kind: "info" };
    default:
      return { text: outcome.message, kind: "error" };
  }
}
