// The direct workflow example (AC-MCP-3, spec Decision 12): send data extracted from one message, and one of its
// attachments, to ONE tool of ONE configured MCP server, with no agent loop. Everything is validated BEFORE the first
// MCP call and a failed check makes zero calls:
//   1. the destination server id is on the transfer's allow-list;
//   2. the attachment identity: the message ref is reconciled (`resolved` only) and `partName` names an attachment of THAT
//      message (reconcile-before-act: a vanished or ambiguous message transfers nothing);
//   3. its MIME type is on the allow-list;
//   4. its size (declared and actual) is within the limit;
//   5. the bytes that were read begin the way the declared type says they must (types with a reliable signature only).
// The call itself goes through `GuardedActions` (`callToolOnce`): the policy decides (confirm-class for a user-started run;
// a background workflow needs the action on its allow-list), and the deduplication key is persisted before the call, so a
// second run with the same key makes no call and reports the first outcome (AC-MCP-8).
import { McpError, type Logger, type MailAccess, type MailIdentityResolver, type MailMessage, type MailRef, type McpToolResult, type JsonValue } from "../domain";
import type { GuardedActions, Guarded } from "./guarded-actions";
import type { McpPriorOutcome } from "./mcp-dedup";

export interface TransferPolicy {
  /** Destination server ids the transfer may use. Anything else is refused. */
  servers: readonly string[];
  /** Lower-case `type/subtype` values, compared to the attachment's MIME type without parameters. */
  mimeTypes: readonly string[];
  maxBytes: number;
}

export interface TransferRequest {
  ref: MailRef;
  partName: string;
  server: string;
  tool: string;
  /** Identifies this one intended transfer; defaults to one derived from the message identity, part, server and tool. */
  dedupKey?: string;
  /** Name of the tool argument that receives the attachment (default `attachment`). */
  attachmentArgument?: string;
  /** Further JSON arguments, passed unchanged (the extracted data wins on a clash). */
  arguments?: Record<string, JsonValue>;
}

export type TransferRejection = "server_not_allowed" | "message_unresolved" | "attachment_missing" | "mime_not_allowed" | "size_exceeded" | "invalid_request";

export type TransferOutcome =
  | { status: "sent"; result: McpToolResult }
  /** The key had been used: nothing was called; `prior` is how the earlier call ended. */
  | { status: "duplicate"; prior: McpPriorOutcome }
  /** A validation failed: nothing was called. */
  | { status: "rejected"; reason: TransferRejection; message: string }
  /** The policy or the user said no (or the authority ended): nothing was called. */
  | { status: "denied"; denial: Extract<Guarded<unknown>, { status: "denied" }> }
  /** The call failed; `error.kind` and `error.delivery` say how (an ambiguous failure is recorded and never re-sent). */
  | { status: "failed"; error: McpError };

export interface TransferDeps {
  mail: MailAccess;
  resolver: MailIdentityResolver;
  logger?: Logger;
  /** What to pass from the message besides the attachment. Default: subject, sender and date (never the body). */
  extract?: (message: MailMessage) => Record<string, JsonValue>;
}

const baseType = (mime: string): string => mime.split(";")[0]!.trim().toLowerCase();

const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));
const ZIP = [ascii("PK\x03\x04"), ascii("PK\x05\x06")]; // a local file header, or the end record of an empty archive
const OLE = [[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]]; // the pre-2007 Office container

/**
 * The leading bytes each allow-listable type must start with: a declared type is a claim by the sender, the signature is
 * what the bytes are. Only types with a reliable signature are listed. A type without one (`text/*`, JSON, CSV, `octet-stream`,
 * anything else) is not inspected: nothing about its bytes is checked, and the allow-list alone decides.
 */
const SIGNATURES: ReadonlyMap<string, readonly (readonly number[])[]> = new Map<string, readonly (readonly number[])[]>([
  ["application/pdf", [ascii("%PDF-")]],
  ["image/png", [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]]],
  ["image/jpeg", [[0xff, 0xd8, 0xff]]],
  ["image/gif", [ascii("GIF87a"), ascii("GIF89a")]],
  ["application/gzip", [[0x1f, 0x8b]]],
  ["application/zip", ZIP],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ZIP],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ZIP],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", ZIP],
  ["application/vnd.oasis.opendocument.text", ZIP],
  ["application/vnd.oasis.opendocument.spreadsheet", ZIP],
  ["application/vnd.oasis.opendocument.presentation", ZIP],
  ["application/msword", OLE],
  ["application/vnd.ms-excel", OLE],
  ["application/vnd.ms-powerpoint", OLE],
]);

/** False only when `mime` has a known signature and `bytes` do not begin with it. */
export function bytesMatchType(mime: string, bytes: Uint8Array): boolean {
  const signatures = SIGNATURES.get(baseType(mime));
  if (signatures === undefined) return true;
  return signatures.some((sig) => bytes.length >= sig.length && sig.every((b, i) => bytes[i] === b));
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const defaultExtract = (m: MailMessage): Record<string, JsonValue> => ({ subject: m.subject, from: m.from, date: m.date });

/**
 * The default key: stable for the same message identity (not its folder), part, server and tool. The identity is the Message-ID (or its absence) AND the
 * fingerprint, both: a message that shares a Message-ID with another but differs in date, sender, subject or size is another message and must not be taken for
 * a transfer that already happened (class xix: no match on partial evidence when stronger evidence on either side disagrees). Copies of one message in
 * different folders agree on both and share the key.
 */
export const defaultTransferKey = (ref: MailRef, request: Pick<TransferRequest, "partName" | "server" | "tool">): string =>
  `transfer:${JSON.stringify([request.server, request.tool, ref.accountId, ref.messageId ?? null, ref.fingerprint, request.partName])}`;

export function createAttachmentTransfer(deps: TransferDeps, policy: TransferPolicy) {
  const reject = (reason: TransferRejection, message: string): TransferOutcome => {
    deps.logger?.info("mcp transfer refused; nothing called", { reason });
    return { status: "rejected", reason, message };
  };
  const allowedMime = new Set(policy.mimeTypes.map((m) => m.toLowerCase()));

  return {
    /** Runs the transfer with the caller's own `actions` (interactive from a button, or a workflow's). Never throws for a refusal or a failed call. */
    async run(actions: GuardedActions, request: TransferRequest, options?: { signal?: AbortSignal }): Promise<TransferOutcome> {
      const signal = options?.signal;
      if (!request || typeof request.partName !== "string" || request.partName === "" || typeof request.tool !== "string" || request.tool === "") return reject("invalid_request", "a transfer needs a message, an attachment part and a tool");
      if (!policy.servers.includes(request.server)) return reject("server_not_allowed", `server "${String(request.server)}" is not an allowed destination for this transfer`);

      // Identity: reconcile first; only `resolved` goes on, with the resolver's current ref.
      const resolution = await deps.resolver.resolve(structuredClone(request.ref), signal ? { signal } : undefined);
      if (resolution.status !== "resolved") return reject("message_unresolved", `the message is ${resolution.status}: nothing was sent`);
      const ref = resolution.ref;

      let attachments;
      try {
        attachments = await deps.mail.listAttachments(ref);
      } catch (error) {
        if (error instanceof Error && error.name === "MailUnresolvedError") return reject("message_unresolved", "the message could not be pinned to one message: nothing was sent");
        throw error;
      }
      const info = attachments.find((a) => a.partName === request.partName);
      if (!info) return reject("attachment_missing", `the message has no attachment part "${request.partName}"`);
      if (!allowedMime.has(baseType(info.mimeType))) return reject("mime_not_allowed", `attachments of type ${baseType(info.mimeType) || "(none)"} are not on the allow-list`);
      if (!Number.isFinite(info.size) || info.size < 0 || info.size > policy.maxBytes) return reject("size_exceeded", `the attachment is larger than the limit of ${policy.maxBytes} bytes`);

      const content = await deps.mail.getAttachment(ref, request.partName);
      if (!content) return reject("attachment_missing", `the attachment part "${request.partName}" could not be read`);
      // The listing's size and type are claims: the part read now is checked again. Its size is the bytes' own, its type is the
      // one the part now declares and, for a type with a reliable signature, the bytes must start the way that type does (a
      // program declared as a PDF is refused). Types without a signature (text) are not inspected beyond the allow-list.
      if (content.bytes.length > policy.maxBytes) return reject("size_exceeded", `the attachment is larger than the limit of ${policy.maxBytes} bytes`);
      if (!allowedMime.has(baseType(content.info.mimeType))) return reject("mime_not_allowed", `attachments of type ${baseType(content.info.mimeType) || "(none)"} are not on the allow-list`);
      if (!bytesMatchType(content.info.mimeType, content.bytes)) return reject("mime_not_allowed", `the attachment's content is not a ${baseType(content.info.mimeType)} file, whatever its declared type`);

      const message = await deps.mail.read(ref, { throwUnresolved: true });
      if (!message) return reject("message_unresolved", "the message could not be read any more: nothing was sent");
      const data = (deps.extract ?? defaultExtract)(message);
      const args: Record<string, JsonValue> = {
        ...(request.arguments ?? {}),
        ...data,
        [request.attachmentArgument ?? "attachment"]: { name: content.info.name, mimeType: baseType(content.info.mimeType), size: content.bytes.length, contentBase64: toBase64(content.bytes) },
      };

      const dedupKey = request.dedupKey ?? defaultTransferKey(ref, request);
      try {
        const outcome = await actions.mcp.callToolOnce(request.server, request.tool, args, { dedupKey, ...(signal ? { signal } : {}) });
        if (outcome.status === "ok") return { status: "sent", result: outcome.value };
        if (outcome.status === "duplicate") return { status: "duplicate", prior: outcome.prior };
        return { status: "denied", denial: outcome };
      } catch (error) {
        if (error instanceof McpError) return { status: "failed", error };
        throw error;
      }
    },
  };
}
