// S10: AC-ONB-1 and AC-ONB-3..7, and the prompt half of AC-PERM-2, through the composition root over fixture doubles.
import { describe, expect, it } from "vitest";
import { ONBOARDING_PAGE, parseRecentCount } from "../../src/application";
import type { Composition } from "../../src/composition";
import { EMB_KEY, folder, refsOf, settle, world, type World, confirmFlow } from "./onboarding-rig";

const embedInputs = (w: World): string[] => w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith("/embeddings")).flatMap((r) => (r.body as { input: string[] }).input);
const embedCalls = (w: World): number => w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith("/embeddings")).length;

async function ready(opts: { embedding?: boolean } = {}): Promise<{ w: World; c: Composition }> {
  const w = world();
  w.configure(w.defaultGenerative, opts.embedding === false ? undefined : w.defaultEmbedding);
  w.mailPermissions.grantRead();
  w.origins.granted.add("https://emb.example.test/*");
  const c = w.startBackground();
  return { w, c };
}

describe("AC-ONB-1: the install event opens the onboarding tab exactly once", () => {
  it("opens it for reason install, once, and never for update, browser_update or a normal start", async () => {
    const { w, c } = await ready();
    expect(await c.handleInstalled({ reason: "update" })).toBe("ignored");
    expect(await c.handleInstalled({ reason: "browser_update" })).toBe("ignored");
    expect(await c.handleInstalled({})).toBe("ignored");
    expect(w.opener.tabs).toEqual([]);
    expect(await c.handleInstalled({ reason: "install" })).toBe("opened");
    expect(w.opener.tabs).toEqual([ONBOARDING_PAGE]);
    // A second install event, and a fresh background over the same storage, open nothing.
    expect(await c.handleInstalled({ reason: "install" })).toBe("ignored");
    expect(await w.startBackground().handleInstalled({ reason: "install" })).toBe("ignored");
    expect(w.opener.tabs).toHaveLength(1);
  });

  it("a tab that could not be opened gives the claim back, so the next install event can open it", async () => {
    const { w, c } = await ready();
    w.opener.fail = true;
    expect(await c.handleInstalled({ reason: "install" })).toBe("failed");
    w.opener.fail = false;
    expect(await c.handleInstalled({ reason: "install" })).toBe("opened");
    expect(w.opener.tabs).toEqual([ONBOARDING_PAGE]);
  });

  it("the handler touches no mail, model or host-permission API", async () => {
    const { w, c } = await ready();
    await c.handleInstalled({ reason: "install" });
    expect(w.fetchDouble.requests).toHaveLength(0);
    expect(w.origins.requests).toHaveLength(0);
    expect(w.mailPermissions.requests).toHaveLength(0);
  });
});

describe("AC-ONB-6: before the wizard completes, new mail does nothing", () => {
  it("a new-mail event under the default config makes zero model or embedding calls and creates no job", async () => {
    const { w, c } = await ready();
    const [ref] = await refsOf(w, [w.uids.inbox[5]!]);
    expect(w.newMail.subscriptions).toHaveLength(1);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    await new Promise((r) => setTimeout(r, 20));
    expect(w.fetchDouble.requests).toEqual([]);
    expect(await c.jobStore.list()).toEqual([]);
    expect(await c.vectors.count?.()).toBeFalsy();
  });

  it("a persisted opt-in without completion is still ignored (the flag, not the opt-in, gates)", async () => {
    const { w, c } = await ready();
    w.storage.data.set("tbas.indexing.future", { enabled: true, folders: [folder("acct", "/Inbox")] });
    const [ref] = await refsOf(w, [w.uids.inbox[5]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    await new Promise((r) => setTimeout(r, 20));
    expect(w.fetchDouble.requests).toEqual([]);
    expect(await c.jobStore.list()).toEqual([]);
  });
});

describe("AC-ONB-7: accounts and folders come from MailAccess; only the chosen folders are enumerated", () => {
  it("lists accounts by name with their real folders and no virtual folder", async () => {
    const { c } = await ready();
    const flow = c.createOnboarding();
    const load = await flow.loadMail();
    expect(load.status).toBe("ok");
    if (load.status !== "ok") return;
    expect(load.accounts.map((a) => a.accountId).sort()).toEqual(["acct", "other"]);
    expect(load.accounts.find((a) => a.accountId === "acct")!.folders.map((f) => f.path)).toEqual(["/Archive", "/Inbox"]);
  });

  it("asks for the permission as the first synchronous act of the click", async () => {
    const { w, c } = await ready();
    w.mailPermissions.granted.clear();
    const flow = c.createOnboarding();
    const pending = flow.allowMail();
    expect(w.mailPermissions.requests).toHaveLength(1); // issued before the first await completes
    expect(w.mailPermissions.requests[0]!.sort()).toEqual(["accountsRead", "messagesRead"]);
    await pending;
  });

  it("a denied request says so and lists nothing", async () => {
    const { w, c } = await ready();
    w.mailPermissions.granted.clear();
    w.mailPermissions.allow = false;
    const result = await c.createOnboarding().allowMail();
    expect(result.status).toBe("permission_needed");
  });

  it("indexing a chosen folder reads only that folder", async () => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Archive")]);
    flow.setInitial({ kind: "all" });
    const outcome = await confirmFlow(flow, c.guarded.interactive());
    expect(outcome.status).toBe("completed");
    await settle(c);
    const inputs = embedInputs(w);
    expect(inputs).toHaveLength(3);
    expect(inputs.every((t) => t.includes("archive"))).toBe(true);
    expect(inputs.some((t) => t.includes("inbox") || t.includes("other"))).toBe(false);
  });

  it("refreshing removes hidden selections when an account was disabled in Settings", async () => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox"), folder("other", "/Inbox")]);
    expect(flow.folders).toHaveLength(2);
    await w.startPage().setAccountActive("other", false);
    await flow.loadMail();
    expect(flow.folders).toEqual([folder("acct", "/Inbox")]);
  });

  it("a folder that was never listed cannot be selected", async () => {
    const { c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Virtual"), folder("nope", "/Inbox"), folder("acct", "/Inbox")]);
    expect(flow.folders).toEqual([folder("acct", "/Inbox")]);
  });
});

describe("AC-ONB-3: none, recent N, all", () => {
  it("none: zero enumeration and zero embedding calls, and the wizard is complete", async () => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "none" });
    const outcome = await confirmFlow(flow, c.guarded.interactive());
    expect(outcome).toMatchObject({ status: "completed" });
    await settle(c);
    expect(w.fetchDouble.requests).toEqual([]);
    expect(await c.jobStore.list()).toEqual([]);
    expect((await c.onboarding.state()).completed).toBe(true);
  });

  it("recent N: the N newest by date across the chosen real folders, as one job", async () => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox"), folder("acct", "/Archive")]);
    flow.setInitial({ kind: "recent", n: "2" });
    const outcome = await confirmFlow(flow, c.guarded.interactive());
    expect(outcome.status).toBe("completed");
    await settle(c);
    expect(embedInputs(w).sort()).toEqual(expect.arrayContaining([expect.stringContaining("inbox 6"), expect.stringContaining("inbox 5")]));
    expect(embedInputs(w)).toHaveLength(2);
    expect(await c.jobStore.list()).toHaveLength(1);
  });

  it("all: every message of the chosen folders and none of the others", async () => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox"), folder("acct", "/Archive")]);
    flow.setInitial({ kind: "all" });
    await confirmFlow(flow, c.guarded.interactive());
    await settle(c);
    expect(embedInputs(w)).toHaveLength(9);
    expect(embedInputs(w).some((t) => t.includes("other"))).toBe(false);
  });

  it.each(["", "0", "-1", "1.5", "1e3", "abc", "100001", " ", "٣"])("N=%j is refused: it blocks continuing with a message and starts nothing", async (n) => {
    const { w, c } = await ready();
    expect(parseRecentCount(n).ok).toBe(false);
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "recent", n });
    expect(flow.stepProblem("indexing")).toMatch(/1 to 100000/);
    flow.goto("indexing");
    expect(flow.next()).toBe("indexing"); // does not advance
    const outcome = await confirmFlow(flow, c.guarded.interactive());
    expect(outcome.status).toBe("blocked");
    expect(w.fetchDouble.requests).toEqual([]);
    expect(await c.jobStore.list()).toEqual([]);
    expect((await c.onboarding.state()).completed).toBe(false);
  });

  it.each([["1", 1], ["100000", 100000], [" 7 ", 7], [12, 12]])("N=%j is accepted", (n, expected) => {
    expect(parseRecentCount(n as string | number)).toEqual({ ok: true, n: expected });
  });
});

describe("AC-ONB-4: future indexing is its own choice", () => {
  const setup = async (future: boolean, folders = [folder("acct", "/Inbox")]) => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders(folders);
    flow.setInitial({ kind: "none" });
    flow.setFuture(future);
    expect((await confirmFlow(flow, c.guarded.interactive())).status).toBe("completed");
    return { w, c };
  };

  it("with `none` it triggers no scan; an in-scope new message is embedded, exactly that message", async () => {
    const { w, c } = await setup(true);
    expect(w.fetchDouble.requests).toEqual([]);
    expect(await c.jobStore.list()).toEqual([]);
    const [ref] = await refsOf(w, [w.uids.inbox[3]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    for (let i = 0; i < 40 && embedCalls(w) === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(embedInputs(w)).toHaveLength(1);
    expect(embedInputs(w)[0]).toContain("inbox 4");
    // The delivery was made a job over exactly this message before anything was embedded; there is no scan of the folder.
    const jobs = await c.jobStore.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "index", params: { source: "future", scope: { refs: [{ messageId: "inbox4@x.test" }] } } });
  });

  it("an out-of-scope new message embeds nothing", async () => {
    const { w } = await setup(true);
    const [archive, other] = await refsOf(w, [w.uids.archive[0]!, w.uids.other[0]!]);
    w.newMail.emit({ folder: folder("acct", "/Archive"), refs: [archive!] });
    w.newMail.emit({ folder: folder("other", "/Inbox"), refs: [other!] });
    await new Promise((r) => setTimeout(r, 50));
    expect(w.fetchDouble.requests).toEqual([]);
  });

  it("without the opt-in, an in-scope message embeds nothing", async () => {
    const { w } = await setup(false);
    const [ref] = await refsOf(w, [w.uids.inbox[3]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    await new Promise((r) => setTimeout(r, 50));
    expect(w.fetchDouble.requests).toEqual([]);
  });

  it("the new-mail subscription is made once when the mail permissions are added, starting wide and narrowing to what its subscribers need", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.newMail.available = false; // the event does not exist without the permission
    w.startBackground();
    expect(w.newMail.subscriptions).toHaveLength(0);
    w.newMail.available = true;
    w.events.added({ permissions: ["accountsRead", "messagesRead"] });
    w.events.added({ permissions: ["accountsRead", "messagesRead"] });
    expect(w.newMail.subscriptions).toHaveLength(1);
    expect(w.newMail.subscriptions[0]!.monitorAllFolders).toBe(true);
    // AC-CLS-5: no subscriber needs a folder other than the inbox (no opt-in, classifier off), so the same listener narrows.
    await new Promise((r) => setTimeout(r, 20));
    expect(w.newMail.registrations).toEqual([true, false]);
    expect(w.newMail.subscriptions).toHaveLength(1);
  });
});

describe("AC-ONB-5: the review states the scope, the choices and where content goes; no job starts before confirmation", () => {
  it("lists folders and choices and warns when content goes to a host that is not local; nothing runs until confirm", async () => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "recent", n: 5 });
    flow.setFuture(true);
    const review = await flow.review();
    expect(review.scope).toEqual([{ accountId: "acct", accountName: "acct", path: "/Inbox" }]);
    expect(review.initial).toMatchObject({ kind: "recent", n: 5 });
    expect(review.future.enabled).toBe(true);
    expect(review.emailLeavesComputer).toBe(true);
    expect(review.egress).toContain("emb.example.test");
    expect(review.egress).toContain("not on this computer");
    expect(review.problems).toEqual([]);
    // reviewing started nothing
    await settle(c);
    expect(w.fetchDouble.requests).toEqual([]);
    expect(await c.jobStore.list()).toEqual([]);
    expect((await c.onboarding.state()).completed).toBe(false);
    expect((await confirmFlow(flow, c.guarded.interactive())).status).toBe("completed");
    await settle(c);
    expect(await c.jobStore.list()).toHaveLength(1);
  });

  it("a local embedding endpoint is not flagged", async () => {
    const w = world();
    w.configure(w.defaultGenerative, { provider: "ollama", model: "nomic-embed-text" });
    w.mailPermissions.grantRead();
    const c = w.startBackground();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    const review = await flow.review();
    expect(review.emailLeavesComputer).toBe(false);
    expect(review.egress).toContain("on this computer");
  });

  it("indexing without an embedding endpoint or folders cannot be confirmed", async () => {
    const { w, c } = await ready({ embedding: false });
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.setInitial({ kind: "all" });
    const outcome = await confirmFlow(flow, c.guarded.interactive());
    expect(outcome.status).toBe("blocked");
    expect(w.fetchDouble.requests).toEqual([]);
  });

  it("start outcomes are shown: a start that is refused leaves the wizard incomplete and says why", async () => {
    const { w, c } = await ready();
    w.origins.granted.clear(); // the embedding endpoint's access is gone
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    const outcome = await confirmFlow(flow, c.guarded.interactive());
    expect(outcome).toMatchObject({ status: "start_failed", start: { status: "permission_denied" } });
    expect(outcome.message).toMatch(/not allowed/);
    expect((await c.onboarding.state()).completed).toBe(false);
    expect(w.fetchDouble.requests).toEqual([]);
  });
});

describe("AC-PERM-2: removing a permission stops the dependent work and labels it", () => {
  it("revoking the mail permissions fails running jobs with permission_denied and switches future indexing off, labelled", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": (_r, signal) => new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })) } });
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add("https://emb.example.test/*");
    const c = w.startBackground();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    flow.setFuture(true);
    expect((await confirmFlow(flow, c.guarded.interactive())).status).toBe("completed");
    for (let i = 0; i < 50 && embedCalls(w) === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(embedCalls(w)).toBe(1);

    w.mailPermissions.granted.clear(); // the browser removed them, then reports it
    w.events.removed({ permissions: ["messagesRead"] });
    for (let i = 0; i < 100; i++) {
      const [job] = await c.jobStore.list();
      if (job?.status === "failed") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect((await c.jobStore.list())[0]).toMatchObject({ status: "failed", failure: { kind: "permission_denied" } });
    const model = await c.loadSettings();
    expect(model.indexing.future.enabled).toBe(false);
    expect(model.indexing.futureLabel).toMatch(/permission to read mail was removed/);
    expect(model.indexing.disabled).toMatch(/Disabled/);
    // new mail afterwards does nothing
    const before = embedCalls(w);
    const [ref] = await refsOf(w, [w.uids.inbox[0]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    await new Promise((r) => setTimeout(r, 50));
    expect(embedCalls(w)).toBe(before);
  });

  it("losing the embedding endpoint's origin switches future indexing off with its own label", async () => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "none" });
    flow.setFuture(true);
    await confirmFlow(flow, c.guarded.interactive());
    w.origins.granted.clear();
    w.events.removed({ origins: ["https://emb.example.test/*"] });
    for (let i = 0; i < 50 && (await c.onboarding.future()).enabled; i++) await new Promise((r) => setTimeout(r, 10));
    const model = await c.loadSettings();
    expect(model.indexing.future.enabled).toBe(false);
    expect(model.indexing.futureLabel).toMatch(/embedding endpoint was removed/);
  });

  it("an unrelated removal changes nothing", async () => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setFuture(true);
    await confirmFlow(flow, c.guarded.interactive());
    w.events.removed({ origins: ["https://other.example.test/*"], permissions: ["messagesUpdate"] });
    await new Promise((r) => setTimeout(r, 30));
    expect((await c.onboarding.future()).enabled).toBe(true);
  });

  it("a granted-looking secret never reaches the logs", async () => {
    const { w, c } = await ready();
    await c.handleInstalled({ reason: "install" });
    expect(JSON.stringify(w.log.lines ?? w.log)).not.toContain(EMB_KEY);
  });
});

describe("gates that the state alone would not catch", () => {
  it("a switched-off future indexing ignores an in-scope message even while the permissions are still granted and the folders are still stored", async () => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setFuture(true);
    await confirmFlow(flow, c.guarded.interactive());
    expect(await c.onboarding.disableFuture("embedding_not_configured", 5, (await c.onboarding.future()).epoch)).toBe(true);
    const stored = await c.onboarding.future();
    const [ref] = await refsOf(w, [w.uids.inbox[3]!]);
    // force the interesting state: disabled, but the folder list is still there
    w.storage.data.set("tbas.indexing.future", { ...stored, enabled: false, folders: [folder("acct", "/Inbox")] });
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    await new Promise((r) => setTimeout(r, 50));
    expect(w.fetchDouble.requests).toEqual([]);
  });

  it("a start that is not `started` leaves the wizard incomplete and says what happened", async () => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    // authority that is not an interactive click: the service refuses to start
    const outcome = await confirmFlow(flow, c.guarded.workflowScope("index-job").actions);
    expect(outcome).toMatchObject({ status: "start_failed", start: { status: "denied", reason: "needs_user_action" } });
    expect(outcome.message).toMatch(/click/);
    expect((await c.onboarding.state()).completed).toBe(false);
    expect((await c.onboarding.future()).enabled).toBe(false);
    expect(w.fetchDouble.requests).toEqual([]);
    expect(await c.jobStore.list()).toEqual([]);
  });
});

describe("new mail and the embedding endpoint's permission", () => {
  it("an event after the endpoint's host permission was lost embeds nothing, sends nothing and switches future indexing off", async () => {
    const { w, c } = await ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setFuture(true);
    await confirmFlow(flow, c.guarded.interactive());
    w.origins.granted.clear(); // lost while the event page was suspended: no onRemoved reached it
    const [ref] = await refsOf(w, [w.uids.inbox[3]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    for (let i = 0; i < 50 && (await c.onboarding.future()).enabled; i++) await new Promise((r) => setTimeout(r, 10));
    expect(w.fetchDouble.requests).toEqual([]);
    expect((await c.onboarding.future()).disabled?.reason).toBe("endpoint_permission_removed");
  });
});
