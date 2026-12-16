// The classifier's new-mail subscriber (S18d, docs/architecture.md "New mail"). Its approval is read the moment Thunderbird fires the event, before
// any page of the delivery is fetched; a delivery is judged against the approval it arrived under AND the approval at its turn, and only its
// in-scope refs are made a job. Nothing here reads a message or calls a model: the job does, later (AC-WF-2: never inline).
import type { BackgroundAccess, GrantStatus, JobView, NewMailContribution } from "../../application";
import type { JsonValue, Logger, MailFolderRef } from "../../domain";
import { distinctRefs, jobIdOf } from "./classifier";
import { CLASSIFIER_WORKFLOW_ID, activeGrant, inScope, needsAllFolders, readGrant } from "./settings";

type Arrival = Promise<GrantStatus | undefined>;

type ArrivalOutcome = { status: "ignored"; reason: "classifier_off" | "out_of_scope" | "approval_changed" } | { status: "queued"; job: JobView } | { status: "failed" };

interface Deps {
  background: BackgroundAccess;
  logger: Logger;
}

const folderIn = (status: GrantStatus, folder: MailFolderRef): boolean => {
  const grant = activeGrant(status);
  return grant !== undefined && inScope(grant, { accountId: folder.accountId, folderPath: folder.path });
};

/** Whether `now` is still the very grant `seen` was: the host mints a new identity for every grant, so this holds across Clear all as well. */
const sameGrant = (seen: GrantStatus, now: GrantStatus): boolean => seen.grant !== undefined && activeGrant(now)?.approvalId === seen.grant.approvalId;

export function classificationArrivals(deps: Deps): NewMailContribution<Arrival> {
  const { background, logger } = deps;
  return {
    monitorAllFolders: async () => needsAllFolders(await readGrant(background)),
    arrive: () => readGrant(background).catch(() => undefined),
    async eligible(folder, arrival) {
      const seen = await arrival;
      if (seen === undefined || !folderIn(seen, folder)) return false;
      const now = await readGrant(background);
      return sameGrant(seen, now) && folderIn(now, folder);
    },
    async handle(event, arrival): Promise<ArrivalOutcome> {
      try {
        const seen = await arrival;
        // AC-CLS-2: off when the delivery arrived (the default) means nothing at all, even if it is switched on before its turn.
        if (seen === undefined || activeGrant(seen) === undefined) return { status: "ignored", reason: "classifier_off" };
        const now = await readGrant(background);
        // AC-CONS-13: the grant it arrived under, by its host-minted identity; a re-Enable after Clear all is another grant.
        const grant = activeGrant(now);
        if (grant === undefined || !sameGrant(seen, now)) return { status: "ignored", reason: "approval_changed" };
        // A message the delivery names twice is one message: one job entry, one model call, one tag (AC-INV-4).
        const refs = distinctRefs(event.refs.filter((ref) => inScope(grant, ref)));
        if (refs.length === 0) return { status: "ignored", reason: "out_of_scope" };
        // Durable before any model work: the runner resumes it after a suspension, and the same delivery again is the same job.
        const job = await background.submitJob(CLASSIFIER_WORKFLOW_ID, { id: await jobIdOf(grant.approvalId, refs), params: JSON.parse(JSON.stringify({ approvalId: grant.approvalId, refs })) as JsonValue });
        return { status: "queued", job };
      } catch (error) {
        logger.warn("new mail was not queued for classification", { errorName: error instanceof Error ? error.name : "error" });
        return { status: "failed" };
      }
    },
  };
}
