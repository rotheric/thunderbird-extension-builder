// @vitest-environment jsdom
// The job controls (pause, resume, cancel, rebuild) answer what they did: `applied`, `stale` (the job is in another stage than the page displayed: another
// tab moved it, nothing changed) or `gone` (no such job). The section says "Done." only for `applied`; for the others it says what happened and refreshes (viii).
import { describe, expect, it } from "vitest";
import { createBackgroundLink, handleJobRequest, type JobControlOutcome } from "../../src/application";
import { JOB_GONE_TEXT, JOB_STALE_TEXT, renderIndexingSection, type SettingsActions } from "../../src/ui/settings-view";
import { rig } from "../application/index-rig";
import { buttonByText, click, flush } from "./ui-rig";

describe("the background answers each control with its outcome", () => {
  it("applied, then stale for the same click from a page that still shows the old stage, and gone for a job that does not exist", async () => {
    const r = rig();
    r.addMessages(2);
    const deps = { jobs: r.jobs, indexing: r.indexing, interactive: r.interactive };
    await handleJobRequest(deps, { type: "tbas.jobs.start-index", scope: r.scope() }, true);
    await r.jobs.idle();
    await r.flush();
    const [job] = await r.jobs.list();
    expect(job!.status).toBe("done");
    expect(await handleJobRequest(deps, { type: "tbas.jobs.rebuild", id: job!.id, expect: "done" }, true)).toMatchObject({ ok: true, outcome: "applied", job: { id: job!.id } });
    // Another tab still shows the job as done and clicks Rebuild: the job is queued or running by now, so nothing changes.
    const before = await r.jobs.get(job!.id);
    expect(await handleJobRequest(deps, { type: "tbas.jobs.rebuild", id: job!.id, expect: "done" }, true)).toMatchObject({ ok: true, outcome: "stale", job: { id: job!.id } });
    expect((await r.jobs.get(job!.id))?.counts).toEqual(before?.counts);
    await r.jobs.idle();
    await r.flush();
    // A page that shows the job paused: it is done, so Resume is stale and Cancel (a finished job) is stale too.
    expect(await handleJobRequest(deps, { type: "tbas.jobs.resume", id: job!.id, expect: "paused" }, true)).toMatchObject({ outcome: "stale" });
    expect(await handleJobRequest(deps, { type: "tbas.jobs.cancel", id: job!.id, expect: "running" }, true)).toMatchObject({ outcome: "stale" });
    expect(await handleJobRequest(deps, { type: "tbas.jobs.pause", id: "index:none", expect: "running" }, true)).toEqual({ ok: true, job: null, outcome: "gone" });
  });

  it("the page link passes the outcome on, and an answer without a known outcome is an error, never 'done'", async () => {
    const link = (reply: unknown) => createBackgroundLink(async () => reply);
    expect(await link({ ok: true, job: null, outcome: "gone" }).jobAction("pause", "j", "running")).toEqual({ outcome: "gone", job: null });
    expect(await link({ ok: true, job: { id: "j" }, outcome: "stale" }).jobAction("cancel", "j", "running")).toMatchObject({ outcome: "stale" });
    await expect(link({ ok: true, job: { id: "j" } }).jobAction("pause", "j", "running")).rejects.toThrow();
  });
});

describe("the section says Done only when the background applied the control", () => {
  const view = { id: "j1", kind: "index", status: "running" as const, counts: { total: 10, processed: 4, embedded: 4, reused: 0, skipped: 0 }, createdAt: 1, updatedAt: 2 };
  const draw = (outcome: JobControlOutcome) => {
    const refreshed: Array<readonly string[] | undefined> = [];
    const control = async () => outcome;
    const actions = { pauseJob: control, resumeJob: control, cancelJob: control, rebuildJob: control, refresh: (affected?: readonly string[]) => void refreshed.push(affected) } as unknown as SettingsActions;
    const section = renderIndexingSection(document, { jobs: [view], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true }, actions);
    document.body.replaceChildren(section);
    return { section, refreshed, line: () => section.querySelector(".status")!.textContent };
  };

  it.each([
    ["applied", "Done."],
    ["stale", JOB_STALE_TEXT],
    ["gone", JOB_GONE_TEXT],
  ] as const)("%s: '%s', and the section is refreshed", async (outcome, text) => {
    for (const verb of ["Pause", "Cancel"]) {
      const { section, refreshed, line } = draw(outcome);
      click(buttonByText(section, verb));
      await flush();
      expect(line()).toBe(text);
      expect(refreshed).toEqual([["section-indexing"]]);
      if (outcome !== "applied") expect(line()).not.toContain("Done");
    }
  });
});
