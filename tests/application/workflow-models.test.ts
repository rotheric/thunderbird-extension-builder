import { expect, it } from "vitest";
import { modelSignature, type ModuleContext, type WorkflowApproval } from "../../src/application";
import { folder, refsOf, world } from "./onboarding-rig";

const origin = "https://gen.example.test";
const request = { input: "mail", instructions: "classify", schema: { jsonSchema: { type: "object" }, parse: () => ({ ok: true as const, value: true }) }, options: { maxRetries: 0 } };

async function fixture(retry = false) {
  const w = world(retry ? { fetchRoutes: { [origin]: () => new Response("{}", { status: 429, headers: { "retry-after": "1" } }) } } : {});
  w.configure(w.defaultGenerative);
  w.mailPermissions.grantRead();
  w.origins.granted.add(origin + "/*");
  const approved: WorkflowApproval = { workflowId: "example", enabled: true, revision: 1, destination: modelSignature(w.defaultGenerative), folders: [folder("acct", "/Inbox")], tagKey: "tbas_example" };
  const live = structuredClone(approved);
  const controller = new AbortController();
  const refs = await refsOf(w, [w.uids.inbox[0]!]);
  const c = w.startBackground({ sleep: async () => { live.revision++; } });
  c.policy.allowWorkflow("example", ["mail_tag"]);
  return { w, c, live, controller, input: { approved, refs, current: async () => live, signal: controller.signal } };
}

it.each(["prompt", "agent"])("%s sends once with active consent and refuses a retry after the epoch changes", async (path) => {
  const { w, c, input, live } = await fixture(true);
  await c.workflowModels.run(input, async ({ actions, promptExecutor, agent }) => {
    if (path === "prompt") await promptExecutor.runOne(request);
    else await (await agent.start({ prompt: "mail", actions })).result;
  });
  expect(live.revision).toBe(2);
  expect(w.fetchDouble.requests).toHaveLength(1);
});

it.each(["disabled", "revision", "scope", "model", "mail", "host", "move", "other role", "other model"])("rechecks %s before an unattended send", async (change) => {
  const { w, c, input, live } = await fixture();
  await c.workflowModels.run(input, async ({ promptExecutor }) => {
    if (change === "disabled") live.enabled = false;
    if (change === "revision") live.revision++;
    if (change === "scope") live.folders = [folder("acct", "/Archive")];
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
  const { w, c, input, live } = await fixture();
  await c.workflowModels.run(input, async ({ promptExecutor }) => {
    w.origins.has = async () => {
      await Promise.resolve();
      live.revision++;
      return true;
    };
    expect((await promptExecutor.runOne(request)).status).toBe("error");
  });
  expect(live.revision).toBeGreaterThan(1);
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
  w.origins.has = async () => (granted = true);
  const read = input.current;
  input.current = async () => {
    if (granted) w.events.removed({ origins: [origin + "/*"] });
    return read();
  };
  await c.workflowModels.run(input, async ({ promptExecutor }) => {
    expect((await promptExecutor.runOne(request)).status).toBe("error");
  });
  expect(granted).toBe(true);
  expect(w.fetchDouble.requests).toHaveLength(0);
});

it("keeps the original message folder binding even between two approved folders", async () => {
  const { w, c, input, live } = await fixture();
  for (const approval of [input.approved, live]) approval.folders.push(folder("acct", "/Archive"));
  await c.workflowModels.run(input, async ({ promptExecutor }) => {
    w.mailbox.moveUid(w.uids.inbox[0]!, "acct", "/Archive");
    expect((await promptExecutor.runOne(request)).status).toBe("error");
  });
  expect(w.fetchDouble.requests).toHaveLength(0);
});
