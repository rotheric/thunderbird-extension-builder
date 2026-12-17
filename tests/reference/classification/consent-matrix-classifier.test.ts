// AC-CONS-18 for the classification module: its two readers of the consent primitive, the arrival check (`handle`, with the arrival taken first)
// and the job-time check (`runBatch` and its per-message check), crossed with every transition at each of their awaits, on the matrix of
// tests/application/consent-matrix-rig.ts. A reader of the classifier "authorizes" by submitting a job or by asking the host for model access;
// the host's own check after that is the platform's pre-send reader.
import { describe, expect, it } from "vitest";
import type { JobRecord, JsonValue } from "../../../src/domain";
import { classificationArrivals } from "../../../src/reference/classification/arrivals";
import { classificationJob, classifierInflight } from "../../../src/reference/classification/classifier";
import { CLASSIFIER_TAG_KEY } from "../../../src/reference/classification/prompts";
import { CLASSIFIER_WORKFLOW_ID } from "../../../src/reference/classification/settings";
import { FOLDER, MATRIX, REF, TRANSITIONS, awaitsOf, cell, cellsOf, moduleBackground, type ReaderFn } from "../../application/consent-matrix-rig";
import { FakeClock } from "../../doubles/ports";
import { capturingLogger } from "../../doubles/projection";
import { createInMemoryRecordStore } from "../../doubles/record-store";

MATRIX.workflowId = CLASSIFIER_WORKFLOW_ID;
MATRIX.tagKey = CLASSIFIER_TAG_KEY;
MATRIX.options = {
  tagBindings: [{ accountId: FOLDER.accountId, tagKey: CLASSIFIER_TAG_KEY }],
  configuration: [{ accountId: FOLDER.accountId, enabled: true, folders: [{ ...FOLDER }], rules: [{ tagKey: CLASSIFIER_TAG_KEY, prompt: "Match urgent requests", enabled: true }] }],
};

const READERS = {
  // The arrival is taken when the event fires (as the reader is built: its record read is not one of the walked awaits, await 0 lands right
  // after it); the delivery is handled once its later page was read (one more await). Any job means it was accepted after the transition.
  arrival: ({ session, ports }) => {
    const seen = { submitted: [] as string[], runModels: [] as string[] };
    const arrivals = classificationArrivals({ background: moduleBackground(session(), seen), logger: capturingLogger().logger });
    const arrival = arrivals.arrive();
    return {
      finish: async () => {
        await arrival;
        await ports.port("pagination", () => undefined);
        await arrivals.handle({ folder: FOLDER, refs: [REF] }, arrival);
        return seen.submitted.length > 0;
      },
    };
  },

  // A durable job made under the old approval runs a batch: asking the host for model access under it is authorizing it. Its check at the start
  // of the batch and the per-message check repeat one comparison with no await between them, so each covers for the other.
  job: ({ session, old }) => {
    const seen = { submitted: [] as string[], runModels: [] as string[] };
    const message = { ref: REF, subject: "s", from: "a@x.test", date: "2026-11-01", unread: true, tags: [], text: "URGENT" };
    const job = classificationJob({
      inflight: classifierInflight(), mail: { read: async () => message } as never, clock: new FakeClock(), records: createInMemoryRecordStore(),
      projection: { isEnabled: async () => true }, background: moduleBackground(session(), seen), logger: capturingLogger().logger,
    });
    const record = { id: "j", kind: CLASSIFIER_WORKFLOW_ID, status: "running", checkpoint: 0, params: { approvalId: old, refs: [REF] } as unknown as JsonValue, counts: {} } as unknown as JobRecord;
    return {
      finish: async () => {
        await job.handler.runBatch({ job: record, signal: new AbortController().signal, actions: undefined as never, bindParams: async () => {} });
        return seen.runModels.includes(old);
      },
    };
  },
} satisfies Record<string, ReaderFn>;

type Reader = keyof typeof READERS;
const AWAITS: Record<Reader, number> = { arrival: 8, job: 8 };

describe("AC-CONS-18: the consent transition matrix (classifier readers)", () => {
  it.each(Object.keys(AWAITS) as Reader[])("%s: authorizes the approval when nothing changes, over a fixed number of awaits", async (reader) => {
    expect(await awaitsOf(READERS[reader])).toBe(AWAITS[reader]);
  });

  const cells = cellsOf(AWAITS);
  it("has every transition, both readers and every await point", () => {
    expect(new Set(cells.map(([t]) => t)).size).toBe(TRANSITIONS.length);
    expect(cells).toHaveLength(7 * (9 + 9) + 2);
  });

  it.each(cells)("%s, read by %s, landing at await %i: nothing is authorized under the old approval", async (transition, reader, at) => {
    const { authorized, landed, awaits } = await cell(transition, READERS[reader], at);
    expect(authorized).toBe(false);
    if (!landed) expect(awaits).toBeLessThan(at);
  });
});
