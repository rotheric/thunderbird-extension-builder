import { describe, expect, it } from "vitest";
import { GRANTS_COLLECTION, TAG_PERMISSIONS, modelSignature, type ModuleContext, type WorkflowGrant } from "../../src/application";
import { folder, refsOf, world } from "./onboarding-rig";

const origin = "https://gen.example.test";
const request = { input: "mail", instructions: "classify", schema: { jsonSchema: { type: "object" }, parse: () => ({ ok: true as const, value: true }) }, options: { maxRetries: 0 } };

async function fixture(retry = false) {
  const w = world(retry ? { fetchRoutes: { [origin]: () => new Response("{}", { status: 429, headers: { "retry-after": "1" } }) } } : {});
  w.configure(w.defaultGenerative);
  // The grant names a tag, so it depends on the tag permissions as well as on reading mail (AC-CONS-14).
  for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
  w.origins.granted.add(origin + "/*");
  const controller = new AbortController();
  const refs = await refsOf(w, [w.uids.inbox[0]!]);
  // The host's record, changed in place by a test (a module cannot write it).
  const edit = (change: (grant: WorkflowGrant) => void) => c.records.update(GRANTS_COLLECTION, "example", (raw) => {
    const grant = structuredClone(raw) as unknown as WorkflowGrant;
    change(grant);
    return JSON.parse(JSON.stringify(grant));
  });
  const c = w.startBackground({ sleep: async () => void (await edit((g) => g.revision++)) });
  c.policy.allowWorkflow("example", ["mail_tag"]);
  const granted = await c.workflowGrants.grant("example", { folders: [folder("acct", "/Inbox")], destination: modelSignature(w.defaultGenerative), tagKey: "tbas_example" }, { expectedRevision: 0, tagKeys: ["tbas_example"] });
  if (!granted.ok) throw new Error(`not granted: ${granted.error}`);
  return { w, c, edit, controller, grant: granted.grant, input: { workflowId: "example", approvalId: granted.grant.approvalId, refs, signal: controller.signal } };
}

it.each(["prompt", "agent"])("%s sends once with active consent and refuses a retry after the epoch changes", async (path) => {
  const { w, c, input } = await fixture(true);
  await c.workflowModels.run(input, async ({ actions, promptExecutor, agent }) => {
    if (path === "prompt") await promptExecutor.runOne(request);
    else await (await agent.start({ prompt: "mail", actions })).result;
  });
  expect((await c.workflowGrants.read("example"))?.revision).toBe(2);
  expect(w.fetchDouble.requests).toHaveLength(1);
});

it.each(["disabled", "identity", "revision", "scope", "model", "mail", "tag", "host", "move", "other role", "other model"])("rechecks %s before an unattended send", async (change) => {
  const { w, c, input, edit } = await fixture();
  await c.workflowModels.run(input, async ({ promptExecutor }) => {
    if (change === "disabled") await c.workflowGrants.revoke("example", { expectedRevision: 1 });
    // AC-CONS-13: another grant with the same revision (Clear all reset the revision, and the user enabled again) is another approval.
    if (change === "identity") await edit((g) => void (g.approvalId = crypto.randomUUID()));
    // AC-CONS-14: the tag permission removed with no removal event (or before its hook ran).
    if (change === "tag") w.mailPermissions.granted.delete("messagesUpdate");
    if (change === "revision") await edit((g) => void g.revision++);
    if (change === "scope") await edit((g) => void (g.folders = [folder("acct", "/Archive")]));
    if (change === "model") w.configure({ ...w.defaultGenerative, baseUrl: origin + "/different" });
    if (change === "mail") w.mailPermissions.granted.clear();
    if (change === "host") w.origins.granted.clear();
    if (change === "move") w.mailbox.moveUid(w.uids.inbox[0]!, "acct", "/Archive");
    const result = await promptExecutor.runOne({ ...request, ...(change === "other role" ? { role: "embedding" as const } : {}), ...(change === "other model" ? { model: "different" } : {}) });
    expect(result.status).toBe("error");
  });
  expect(w.fetchDouble.requests).toHaveLength(0);
});

it("binds authority to a single dispatch and refuses an unapproved initial folder", async () => {
  const { w, c, input } = await fixture();
  const retained = await c.workflowModels.run(input, async ({ promptExecutor, actions, agent }) => {
    await expect(agent.start({ prompt: "no", actions: c.guarded.interactive() })).rejects.toMatchObject({ code: "no_authority" });
    expect((await (await agent.start({ prompt: "ok", actions })).result).status).toBe("completed");
    return () => promptExecutor.runOne(request);
  });
  expect((await retained()).status).toBe("error");
  input.refs = await refsOf(w, [w.uids.archive[0]!]);
  await expect(c.workflowModels.run(input, async () => {})).rejects.toMatchObject({ code: "no_authority" });
  expect(w.fetchDouble.requests).toHaveLength(1);
});

it("a background module cannot send through the interactive executor, even after clear", async () => {
  const w = world();
  let ctx!: ModuleContext;
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const c = w.startBackground({ modules: [(context) => {
    ctx = context;
    return { id: "example", workflows: [{ id: "work", allowedActions: [], async run(actions) {
      await gate;
      await ctx.promptExecutor.runOne({ ...request, actions });
    } }] };
  }] });
  const pending = ctx.workflows.run("work");
  await c.cleaner.run();
  w.configure(w.defaultGenerative);
  w.origins.granted.add(origin + "/*");
  resume();
  await expect(pending).rejects.toMatchObject({ code: "no_authority" });
  await expect(ctx.promptExecutor.runOne({ ...request, actions: { ...c.guarded.interactive() } })).rejects.toMatchObject({ code: "no_authority" });
  expect(w.fetchDouble.requests).toHaveLength(0);
});

it("rechecks the approval if it changes while the origin grant is being read", async () => {
  const { w, c, input, edit } = await fixture();
  await c.workflowModels.run(input, async ({ promptExecutor }) => {
    w.origins.has = async () => {
      await edit((g) => void g.revision++);
      return true;
    };
    expect((await promptExecutor.runOne(request)).status).toBe("error");
  });
  expect((await c.workflowGrants.read("example"))?.revision).toBeGreaterThan(1);
  expect(w.fetchDouble.requests).toHaveLength(0);
});

it("allows a live interactive module prompt and stops a revoked one", async () => {
  const w = world();
  w.configure(w.defaultGenerative);
  w.origins.granted.add(origin + "/*");
  let ctx!: ModuleContext;
  const c = w.startBackground({ modules: [(context) => {
    ctx = context;
    return { id: "interactive" };
  }] });
  await ctx.promptExecutor.runOne({ ...request, actions: c.guarded.interactive() });
  expect(w.fetchDouble.requests).toHaveLength(1);
  const scope = c.guarded.interactiveScope();
  const pending = ctx.promptExecutor.runOne({ ...request, actions: scope.actions });
  scope.revoke();
  await pending;
  expect(w.fetchDouble.requests).toHaveLength(1);
});

it("observes origin withdrawal during the final mail checks", async () => {
  const { w, c, input } = await fixture();
  let granted = false;
  let sending = false;
  w.origins.has = async () => ((granted = sending), true);
  const status = c.workflowGrants.status.bind(c.workflowGrants);
  c.workflowGrants.status = async (id) => {
    if (granted) w.events.removed({ origins: [origin + "/*"] });
    return status(id);
  };
  await c.workflowModels.run(input, async ({ promptExecutor }) => {
    sending = true;
    expect((await promptExecutor.runOne(request)).status).toBe("error");
  });
  expect(granted).toBe(true);
  expect(w.fetchDouble.requests).toHaveLength(0);
});

it("still sends after an origin unrelated to the endpoint is removed during the run", async () => {
  const { w, c, input } = await fixture();
  await c.workflowModels.run(input, async ({ promptExecutor }) => {
    w.events.removed({ origins: ["https://unrelated.example.test/*"] });
    expect((await promptExecutor.runOne(request)).status).toBe("invalid_output");
  });
  expect(w.fetchDouble.requests).toHaveLength(1);
});

it("keeps the original message folder binding even between two approved folders", async () => {
  const { w, c, input, edit } = await fixture();
  await edit((g) => void g.folders.push(folder("acct", "/Archive")));
  await c.workflowModels.run(input, async ({ promptExecutor }) => {
    w.mailbox.moveUid(w.uids.inbox[0]!, "acct", "/Archive");
    expect((await promptExecutor.runOne(request)).status).toBe("error");
  });
  expect(w.fetchDouble.requests).toHaveLength(0);
});

describe("AC-CONS-13: an approval identity is never reused", () => {
  it("the host mints a distinct identity for every grant", async () => {
    const { c, grant, w } = await fixture();
    const ids = new Set([grant.approvalId]);
    for (let revision = 1; revision < 41; revision++) {
      const again = await c.workflowGrants.grant("example", { folders: [folder("acct", "/Inbox")], destination: modelSignature(w.defaultGenerative), tagKey: "tbas_example" }, { expectedRevision: revision, tagKeys: ["tbas_example"] });
      if (!again.ok) throw new Error(again.error);
      ids.add(again.grant.approvalId);
    }
    expect(ids.size).toBe(41);
  });

  it.each([["missing", undefined], ["empty", ""], ["not a string", 7]])("refuses a request whose identity is %s, before anything is sent", async (_label, approvalId) => {
    const { w, c, input } = await fixture();
    await expect(c.workflowModels.run({ ...input, approvalId: approvalId as unknown as string }, async () => {})).rejects.toMatchObject({ code: "no_authority" });
    expect(w.fetchDouble.requests).toHaveLength(0);
  });

  it("refuses a delivery whose grant has the revision, folders and model of the live one but another identity", async () => {
    const { w, c, input, edit } = await fixture();
    await edit((g) => void (g.approvalId = crypto.randomUUID()));
    await expect(c.workflowModels.run(input, async () => {})).rejects.toMatchObject({ code: "no_authority" });
    expect(w.fetchDouble.requests).toHaveLength(0);
  });
});

describe("AC-CONS-14: every send re-checks, live, each permission the approval depends on", () => {
  it.each([["the tag permission", "tag"], ["the endpoint's host permission", "host"]])("%s revoked between two sends of one run: the first is sent, the next is refused before any removal hook", async (_label, which) => {
    const { w, c, input } = await fixture();
    await c.workflowModels.run(input, async ({ promptExecutor }) => {
      // The first send reaches the model (its reply is not this schema's: `invalid_output`, but it was sent).
      expect((await promptExecutor.runOne(request)).status).not.toBe("error");
      expect(w.fetchDouble.requests).toHaveLength(1);
      // No `permissions.onRemoved` is delivered: only the live check can see it.
      if (which === "tag") w.mailPermissions.granted.delete("messagesTags");
      else w.origins.granted.clear();
      expect((await promptExecutor.runOne(request)).status).toBe("error");
    });
    expect(w.fetchDouble.requests).toHaveLength(1);
  });
});
