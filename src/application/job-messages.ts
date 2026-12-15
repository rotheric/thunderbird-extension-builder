import type { JobStatus } from "../domain";
import { ClearInProgressError } from "./clear-latch";
import type { GuardedActions } from "./guarded-actions";
import { INDEX_JOB_KIND, OldIndexStaleError, parseIndexScope, type IndexJobParams, type IndexingService, type StartOutcome } from "./indexing-service";
import type { JobControlOutcome, JobRunner, JobView } from "./job-runner";

/** Runtime messages the background answers (AC-JOB-3: status and counts via messaging). Control messages are accepted from the extension's own pages only. */
export type JobRequest =
  | { type: "tbas.jobs.list" }
  | { type: "tbas.jobs.get"; id: string }
  /**
   * `expect` (required, xx): the status the page displayed for the job; a job in another stage by now is left alone (the click was about what the
   * page showed). A control without it is `invalid_request`: it is never taken as "whatever stage the job is in now".
   */
  | { type: "tbas.jobs.pause" | "tbas.jobs.resume" | "tbas.jobs.cancel" | "tbas.jobs.rebuild"; id: string; expect: JobStatus }
  /** `destination` is the `consentKey` of the embedding configuration the user reviewed: the background starts only while it is still the configuration (E2). */
  | { type: "tbas.jobs.start-index"; scope: IndexJobParams["scope"]; limit?: number; destination?: string }
  /** How many stored vectors belong to a space other than the active one (read-only: counts only). */
  | { type: "tbas.jobs.index-stats" }
  /**
   * "Remove old index": deletes the vectors of every space other than the active one (the settings page's action). `expect`: the active space key the page
   * displayed the old index against (`index-stats`' `active`); another active space now answers `stale` and removes nothing.
   */
  | { type: "tbas.jobs.remove-old-index"; expect: string };

export type JobResponse =
  | { ok: true; jobs: JobView[] }
  | { ok: true; job: JobView | null }
  /** A control's answer: what it did (`applied`, `stale`: the job is in another stage than the page displayed, `gone`: no such job) and the job as stored now. */
  | { ok: true; job: JobView | null; outcome: JobControlOutcome }
  | { ok: true; start: StartOutcome }
  | { ok: true; stats: { otherSpaceVectors: number; active: string } }
  | { ok: true; removed: number }
  | { ok: true; stale: true }
  | { ok: false; error: "forbidden" | "invalid_request" | "clearing"; message?: string };

export const JOB_STATUS_VALUES: readonly JobStatus[] = ["queued", "running", "paused", "cancelled", "failed", "done"];

/** The sender of a runtime message as `runtime.onMessage` reports it (the slice used here). */
export interface MessageSender {
  id?: string;
  url?: string;
  tab?: unknown;
}

/**
 * True for a message from one of this extension's own pages (settings, onboarding, the Space shell): same extension id and a
 * `moz-extension://` URL of this extension. A content or message-display script runs in the page of a mail message, so its
 * `sender.url` is not under the extension's base URL, however it was injected.
 */
export const isExtensionPage = (sender: MessageSender | undefined, extensionId: string, baseUrl: string): boolean =>
  sender !== undefined && sender.id === extensionId && typeof sender.url === "string" && baseUrl !== "" && sender.url.startsWith(baseUrl);

/** True for a message in the `tbas.jobs.*` namespace: the only messages the background answers (and so the only ones it may return a Promise for). */
export const isJobMessage = (message: unknown): boolean => typeof message === "object" && message !== null && typeof (message as { type?: unknown }).type === "string" && (message as { type: string }).type.startsWith("tbas.jobs.");

const isId = (v: unknown): v is string => typeof v === "string" && v !== "";

/**
 * Answers a job request, or returns `undefined` for a message that is not one (so other listeners can take it). Everything
 * that is not read-only needs a sender that is an extension page (`trusted`): the user acting in the extension's own UI.
 * Read-only requests (status and counts) are answered to any extension sender; the response carries counts only.
 */
export async function handleJobRequest(deps: { jobs: JobRunner; indexing: IndexingService; interactive: () => GuardedActions }, message: unknown, trusted: boolean): Promise<JobResponse | undefined> {
  if (!isJobMessage(message)) return undefined;
  const request = message as { type: string } & Record<string, unknown>;
  const { jobs, indexing } = deps;
  switch (request.type) {
    case "tbas.jobs.list":
      return { ok: true, jobs: await jobs.list(INDEX_JOB_KIND) };
    case "tbas.jobs.get":
      return isId(request.id) ? { ok: true, job: (await jobs.get(request.id, INDEX_JOB_KIND)) ?? null } : { ok: false, error: "invalid_request" };
    case "tbas.jobs.pause":
    case "tbas.jobs.resume":
    case "tbas.jobs.cancel":
    case "tbas.jobs.rebuild": {
      if (!trusted) return { ok: false, error: "forbidden" };
      if (!isId(request.id)) return { ok: false, error: "invalid_request" };
      const action = request.type.slice("tbas.jobs.".length) as "pause" | "resume" | "cancel" | "rebuild";
      // (xx) the control carries what the page displayed; without it nothing is done (the job is left as it is).
      const expect = request.expect;
      if (typeof expect !== "string" || !JOB_STATUS_VALUES.includes(expect as JobStatus)) return { ok: false, error: "invalid_request", message: "expect (the job status the page showed) is required." };
      try {
        const did = await jobs.control(action, request.id, { expect: expect as JobStatus, kind: INDEX_JOB_KIND });
        return { ok: true, job: did.job ?? null, outcome: did.outcome };
      } catch (error) {
        // E4: a resume or rebuild during "Clear all local data" is refused, not failed.
        if (error instanceof ClearInProgressError) return { ok: false, error: "clearing" };
        throw error;
      }
    }
    case "tbas.jobs.start-index": {
      if (!trusted) return { ok: false, error: "forbidden" };
      // The scope is untrusted input: only what indexing supports is accepted, with typed values; anything else is refused here.
      const scope = parseIndexScope(request.scope);
      if (!scope.ok) return { ok: false, error: "invalid_request", message: scope.message };
      const limit = request.limit;
      if (limit !== undefined && typeof limit !== "number") return { ok: false, error: "invalid_request", message: "limit must be a number." };
      const destination = request.destination;
      if (destination !== undefined && typeof destination !== "string") return { ok: false, error: "invalid_request", message: "destination must be text." };
      return { ok: true, start: await indexing.start({ scope: scope.scope, ...(limit === undefined ? {} : { limit }), ...(destination === undefined ? {} : { expectedDestination: destination }) }, deps.interactive()) };
    }
    case "tbas.jobs.index-stats":
      return { ok: true, stats: await indexing.indexStats() };
    case "tbas.jobs.remove-old-index":
      if (!trusted) return { ok: false, error: "forbidden" };
      // (xxiv) A deletion on the user's click carries what the page displayed: the active-space key the old index was counted against. Without it the
      // request is refused, never treated as "whatever is active now".
      if (typeof request.expect !== "string") return { ok: false, error: "invalid_request", message: "expect (the active index the page showed) is required." };
      try {
        return { ok: true, removed: await indexing.removeOtherSpaces(request.expect) };
      } catch (error) {
        if (error instanceof OldIndexStaleError) return { ok: true, stale: true };
        if (error instanceof ClearInProgressError) return { ok: false, error: "clearing" };
        throw error;
      }
    default:
      return undefined;
  }
}
