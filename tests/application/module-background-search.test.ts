// S1, S2: a module's semantic search is the user's own, asked from a page. Background code (a new-mail handler, a lifecycle hook, any other code
// running in the background composition) holds `ModuleContext.search` too, but a search from it is refused (`denied`) before any embedding
// request: the host mints no interactive authority for it, so it cannot embed text of its own choosing and read back the hits of every folder.
// The page's search, answered by the same background host, still embeds and answers.
import { describe, expect, it } from "vitest";
import { READ_PERMISSIONS, type ModuleContext, type ModuleRegistration, type SearchViewOutcome } from "../../src/application";
import { refsOf, settle, world } from "./onboarding-rig";

async function indexed() {
  const w = world();
  w.configure(w.defaultGenerative, w.defaultEmbedding);
  for (const p of READ_PERMISSIONS) w.mailPermissions.granted.add(p);
  w.origins.granted.add("https://emb.example.test/*");
  const answers: Record<string, SearchViewOutcome[]> = {};
  let ctx!: ModuleContext;
  const ask = async (where: string) => {
    const coverage = await ctx.search.coverage();
    if (coverage.status !== "ok") throw new Error(`no space: ${coverage.status}`);
    (answers[where] ??= []).push(await ctx.search.search({ query: "inbox 2", space: coverage.space }));
  };
  const factory = (context: ModuleContext): ModuleRegistration => {
    ctx = context;
    return {
      id: "seeker",
      workflows: [{ id: "seeker", allowedActions: [], run: async () => undefined }],
      newMail: [{ monitorAllFolders: async () => true, arrive: () => undefined, eligible: async () => true, handle: async () => ask("new_mail") }],
      lifecycle: { modelChanged: async () => ask("lifecycle") },
    };
  };
  const c = w.startBackground({ modules: [factory] });
  expect((await c.indexing.start({ scope: { accountIds: ["acct"], folderPaths: ["/Inbox"] } }, c.guarded.interactive())).status).toBe("started");
  await settle(c);
  const embeds = () => w.fetchDouble.requests.filter((r) => new URL(r.url).origin === "https://emb.example.test").length;
  return { w, c, answers, embeds };
}

describe("background code cannot search (S1, S2)", () => {
  it("a lifecycle hook and a new-mail handler are refused, and no embedding request is sent", async () => {
    const t = await indexed();
    const before = t.embeds();
    expect(before).toBeGreaterThan(0);
    await Promise.all(t.c.modules.lifecycleHooks().map((h) => h.modelChanged?.({ signal: new AbortController().signal })));
    t.w.newMail.emit({ folder: { accountId: "acct", path: "/Inbox" }, refs: await refsOf(t.w, [t.w.uids.inbox[0]!]) });
    await settle(t.c);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.answers).toEqual({ lifecycle: [{ status: "denied" }], new_mail: [{ status: "denied" }] });
    expect(t.embeds()).toBe(before);
  });

  it("the page's search, answered by the same background, embeds its query and answers", async () => {
    const t = await indexed();
    const before = t.embeds();
    const coverage = (await t.c.handleSearchMessage({ type: "tbas.search.coverage" }, true)) as { coverage: { status: string; space: string } };
    const reply = await t.c.handleSearchMessage({ type: "tbas.search.query", queryId: "q", query: "inbox 2", space: coverage.coverage.space }, true);
    expect(reply).toMatchObject({ ok: true, outcome: { status: "ok" } });
    expect(t.embeds()).toBe(before + 1);
  });
});
