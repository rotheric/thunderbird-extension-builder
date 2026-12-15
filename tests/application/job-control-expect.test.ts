// (xx) A job control (pause, resume, cancel, rebuild) carries the status the page displayed for the job (`expect`): a control without it is refused at the
// message boundary as `invalid_request` and does nothing, never taken as "whatever stage the job is in now" (S11 round 7).
import { describe, expect, it, vi } from "vitest";
import { handleJobRequest, type IndexingService, type JobRunner } from "../../src/application";
import { rig } from "./index-rig";

const CONTROLS = ["tbas.jobs.pause", "tbas.jobs.resume", "tbas.jobs.cancel", "tbas.jobs.rebuild"] as const;

describe("job controls require expect (xx)", () => {
  for (const type of CONTROLS) {
    it(`${type} without expect is invalid_request and reaches no control`, async () => {
      const control = vi.fn(async () => ({ outcome: "applied" as const, job: undefined }));
      const deps = { jobs: { control } as unknown as JobRunner, indexing: {} as IndexingService, interactive: () => ({}) as never };
      expect(await handleJobRequest(deps, { type, id: "index:1" }, true)).toMatchObject({ ok: false, error: "invalid_request" });
      expect(await handleJobRequest(deps, { type, id: "index:1", expect: 7 }, true)).toMatchObject({ ok: false, error: "invalid_request" });
      expect(await handleJobRequest(deps, { type, id: "index:1", expect: "nonsense" }, true)).toMatchObject({ ok: false, error: "invalid_request" });
      expect(control).not.toHaveBeenCalled();
      // With the status the page showed, the control goes through.
      expect(await handleJobRequest(deps, { type, id: "index:1", expect: "paused" }, true)).toMatchObject({ ok: true, outcome: "applied" });
      expect(control).toHaveBeenCalledTimes(1);
    });
  }

  it("on a real job: every control without expect leaves the stored job exactly as it was (a done job is not rebuilt)", async () => {
    const r = rig();
    r.addMessages(2);
    const deps = { jobs: r.jobs, indexing: r.indexing, interactive: r.interactive };
    await handleJobRequest(deps, { type: "tbas.jobs.start-index", scope: r.scope() }, true);
    await r.jobs.idle();
    await r.flush();
    const [job] = await r.jobs.list();
    expect(job!.status).toBe("done");
    const before = await r.jobs.get(job!.id);
    for (const type of CONTROLS) expect(await handleJobRequest(deps, { type, id: job!.id }, true)).toMatchObject({ ok: false, error: "invalid_request" });
    await r.jobs.idle();
    await r.flush();
    expect(await r.jobs.get(job!.id)).toEqual(before);
  });
});
