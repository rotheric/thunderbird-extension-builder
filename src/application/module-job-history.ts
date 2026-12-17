import type { JobRecord, Logger } from "../domain";
import type { JobHandler } from "./job-contracts";
import type { JobRunner } from "./job-runner";

/**
 * The finished history of a module job kind (AC-HARD-5), as for new-mail index jobs (`NEW_MAIL_DONE_KEPT`): a module job per delivery holds message
 * refs (a classification job does) and would otherwise grow until "Clear all local data". At least this many `done` jobs of a kind are kept, the newest.
 */
export const MODULE_DONE_KEPT = 25;
/** And every `done` job of the kind that finished less than this long ago (a day: what happened today stays visible). */
export const MODULE_DONE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Bounds the history of every module job kind, host-level: `prune(kind)` after a module job was submitted, and `handler(h)` prunes the kind after
 * each of its jobs completed. Only `done` jobs of that kind are touched, by compare-and-delete (`JobRunner.pruneDone`). Housekeeping: a failure is
 * logged and changes nothing else.
 */
export function moduleJobHistory(jobs: Pick<JobRunner, "pruneDone">, logger?: Pick<Logger, "warn">) {
  const prune = (kind: string): Promise<void> =>
    jobs.pruneDone((job) => job.kind === kind, { newest: MODULE_DONE_KEPT, minAgeMs: MODULE_DONE_MIN_AGE_MS }).then(
      () => undefined,
      (error: unknown) => logger?.warn("finished module jobs could not be pruned", { kind, errorName: error instanceof Error ? error.name : "error" }),
    );
  return {
    prune,
    handler: (handler: JobHandler): JobHandler =>
      Object.freeze({
        ...handler,
        completed: async (job: JobRecord) => {
          try {
            await handler.completed?.(job);
          } finally {
            await prune(handler.kind);
          }
        },
      }),
  };
}
