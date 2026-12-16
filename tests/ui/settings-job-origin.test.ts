// @vitest-environment jsdom
// Each job row says where the job came from (initial indexing or new mail), when it was created and what it covers (the folder names, or how many), so two jobs of
// one kind can be told apart. The summary is the handler's (`JobHandler.describe`), carried in the view: no message id, subject or text.
import { describe, expect, it } from "vitest";
import { INDEX_JOB_KIND, type JobView, type SettingsModel } from "../../src/application";
import { renderSettings, type SettingsActions } from "../../src/ui/settings-view";
import { folder, world } from "../application/onboarding-rig";

const noop = async () => {};
const actions = {
  saveModel: noop, testModel: noop, removeModel: noop, resetModelOverrides: noop, saveMcp: noop, testMcp: noop, discoverMcp: noop, authorizeMcp: noop, setMcpTools: noop, disconnectMcp: noop, removeMcp: noop,
  pauseJob: async () => "applied", resumeJob: async () => "applied", cancelJob: async () => "applied", rebuildJob: async () => "applied", clearIndex: noop, removeOldIndex: async () => 0, clearAll: noop, rerunOnboarding: noop, loadMcpTools: async () => undefined, allowMail: noop, refresh: () => {},
} as unknown as SettingsActions;
const counts = { total: 10, processed: 1, embedded: 1, reused: 0, skipped: 0 };
const view = (id: string, extra: Partial<JobView>): JobView => ({ id, kind: "index", status: "running", counts, createdAt: Date.UTC(2026, 10, 3, 12), updatedAt: 1, ...extra });
const model = (jobs: JobView[]): SettingsModel =>
  ({
    generative: { role: "generative", options: ["openai-compatible"] },
    embedding: { role: "embedding", options: ["openai-compatible"] },
    mcp: [],
    indexing: { jobs, future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true },
    onboarding: { completed: true },
    tags: { granted: true },
    watched: [],
  }) as unknown as SettingsModel;
const originOf = (root: ParentNode, id: string): string => root.querySelector(`[data-job="${id}"] .job-origin`)!.textContent!;

describe("a job row tells the initial indexing from new mail, and says when it was created and what it covers", () => {
  it("shows the source, the creation time and the folder names (few folders) or their number (many); new mail by its message count", () => {
    const jobs = [
      view("a", { summary: { source: "initial", folders: ["/Archive", "/Inbox"], folderCount: 2, limit: 50 } }),
      view("b", { summary: { source: "initial", folderCount: 5 }, createdAt: Date.UTC(2026, 10, 4, 8) }),
      view("c", { summary: { source: "new_mail", messageCount: 3, folderCount: 1, folders: ["/Inbox"] } }),
      view("d", {}), // a handler that says nothing: the kind, never an empty line
    ];
    const root = renderSettings(document, model(jobs), actions);
    const a = originOf(root, "a");
    expect(a).toContain("Initial indexing");
    expect(a).toContain(new Date(Date.UTC(2026, 10, 3, 12)).toLocaleString());
    expect(a).toContain("folders /Archive, /Inbox");
    expect(a).toContain("newest 50");
    const b = originOf(root, "b");
    expect(b).toContain("Initial indexing");
    expect(b).toContain("5 folders");
    expect(b).toContain(new Date(Date.UTC(2026, 10, 4, 8)).toLocaleString());
    expect(b).not.toMatch(/folders? \//); // no names when there are many
    const c = originOf(root, "c");
    expect(c).toContain("New mail");
    expect(c).toContain("folder /Inbox");
    expect(c).toContain("3 messages");
    expect(originOf(root, "d")).toContain("index, created");
    // The two jobs of one kind differ in what the user reads.
    expect(new Set([a, b, c]).size).toBe(3);
  });
});

describe("the background's list carries the summary the handler derives from the stored params", () => {
  it("an initial job lists its folders; a new-mail job is `new_mail` with its message count; many folders are counted, not named", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add("https://emb.example.test/*");
    const background = w.startBackground();
    const space = { providerId: "p", modelId: "m", dimensions: 4 };
    const put = (id: string, params: unknown) => background.jobStore.put({ id, kind: INDEX_JOB_KIND, status: "paused", checkpoint: null, params: params as never, counts: { total: 0, processed: 0, embedded: 0, reused: 0, skipped: 0 }, createdAt: 1, updatedAt: 1 });
    await put("initial", { scope: { folders: [folder("acct", "/Inbox"), folder("acct", "/Archive")] }, space, limit: 25 });
    await put("many", { scope: { folderPaths: ["/a", "/b", "/c", "/d"] }, space });
    await put("mail", { scope: { refs: [{ accountId: "acct", folderPath: "/Inbox", fingerprint: "f", lastNumericId: 1 }, { accountId: "acct", folderPath: "/Inbox", fingerprint: "g", lastNumericId: 2 }] }, space, source: "future", epoch: 1 });
    const listed = new Map((await background.jobs.list()).map((j) => [j.id, j]));
    expect(listed.get("initial")?.summary).toMatchObject({ source: "initial", folders: ["/Archive", "/Inbox"], folderCount: 2, limit: 25, destination: expect.any(String) });
    expect(listed.get("many")?.summary).toMatchObject({ source: "initial", folderCount: 4 });
    expect(listed.get("mail")?.summary).toMatchObject({ source: "new_mail", messageCount: 2 });
    expect(JSON.stringify(listed.get("mail"))).not.toContain("fingerprint"); // no message identity reaches the view
  });
});
