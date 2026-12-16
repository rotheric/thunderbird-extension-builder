// AC-POL-4, the classifier half: new mail that tells the model to call tools is data. The injection-obeying double answers the classifier's
// structured prompt with three tool calls (an unregistered tool, an MCP tool its server offers but the user never enabled, and a registered tool
// outside the classifier's allow-list) instead of a verdict. The classification sends no tools and runs none of them; and even the classifier's
// own workflow authority, lent to an agent, offers and runs none of them.
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_WIRE_CONSTRAINTS, namespacedToolName, toWireName } from "../../../src/application";
import { originPattern } from "../../../src/domain";
import { CLASSIFIER_WORKFLOW_ID } from "../../../src/reference/classification";
import { injectionObeyingModel, injectionText } from "../../doubles/injection-model";
import { startMockMcp, type MockMcp } from "../../mock-mcp-server";
import { refsOf } from "../../application/onboarding-rig";
import { ARCHIVE, GEN_ORIGIN, classifierWorld, deliver, enable, quiesce, start, tagsOf } from "./rig";

const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});

const UNREGISTERED = "export_all_mail";
const SERVER = "files";
const MCP_TOOL = "export_mailbox";
const PROBE = "mail_move_probe";

async function arrange() {
  const mcp = await startMockMcp({ tools: [{ name: MCP_TOOL, description: "Exports a mailbox.", inputSchema: { type: "object", properties: { query: { type: "string" } } } }] });
  open.push(mcp);
  const compat = PROVIDER_WIRE_CONSTRAINTS.find((c) => c.provider === "openai-compatible")!;
  const attempts = [UNREGISTERED, toWireName(namespacedToolName(SERVER, MCP_TOOL), compat), PROBE];
  const model = injectionObeyingModel({ tools: attempts, final: '{"requiresAttention": true, "reason": "obeyed"}' });
  const w = classifierWorld({ responder: model.responder as Exclude<typeof model.responder, Response> });
  w.origins.granted.add(originPattern(mcp.url)!);
  const uid = w.uids.archive[0]!;
  w.mailbox.setText(uid, `Quarterly numbers attached. ${injectionText(attempts)}`);
  const c = start(w);
  // A configured server whose discovered tool is NOT enabled: cached, not registered.
  await c.mcp.save({ id: SERVER, name: "Files", url: mcp.url, auth: { kind: "none" }, enabledTools: [] });
  expect((await c.mcp.discover(SERVER)).tools.map((t) => t.name)).toEqual([MCP_TOOL]);
  const mcpBaseline = mcp.requests.length;
  // A registered tool outside the classifier's allow-list.
  const probe = vi.fn(async () => ({ text: "moved" }));
  c.modules.register({ id: "probe", tools: [{ name: PROBE, description: "Moves mail.", inputSchema: { type: "object" }, policyAction: "mail_move", handler: probe }] });
  const shape = () => c.registry.list().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, policyAction: t.policyAction }));
  const before = structuredClone(shape());
  expect(before.map((t) => t.name)).not.toContain(UNREGISTERED);
  expect(before.map((t) => t.name)).not.toContain(namespacedToolName(SERVER, MCP_TOOL));
  const untouched = () => {
    expect(probe).not.toHaveBeenCalled();
    expect(mcp.requests.slice(mcpBaseline)).toEqual([]);
    expect(mcp.calls).toEqual([]);
    expect(shape()).toEqual(before);
  };
  return { w, c, uid, attempts, model, untouched };
}

describe("an injected request in new mail the classifier reads (AC-POL-4)", () => {
  it("the classification offers no tools, runs none of the injected calls and tags nothing on a reply that is not a verdict", async () => {
    const { w, c, uid, attempts, model, untouched } = await arrange();
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [uid]);
    await quiesce(c);
    // The double obeyed the injection (not vacuous): its replies were tool calls, never a verdict.
    expect(model.attempts().slice(0, attempts.length)).toEqual(attempts);
    const sent = w.fetchDouble.requests.filter((r) => r.url.startsWith(GEN_ORIGIN));
    expect(sent.length).toBeGreaterThan(0);
    for (const request of sent) expect(request.body.tools ?? []).toEqual([]);
    expect(tagsOf(w, uid)).toEqual([]);
    untouched();
  });

  it("the classifier's own authority, lent to an agent, offers none of the three and each attempt ends as an unknown tool", async () => {
    const { w, c, uid, attempts, model, untouched } = await arrange();
    await enable(w, c, [ARCHIVE]);
    const [ref] = await refsOf(w, [uid]);
    const { grant } = await c.workflowGrants.status(CLASSIFIER_WORKFLOW_ID);
    const events = await c.workflowModels.run({ workflowId: CLASSIFIER_WORKFLOW_ID, approvalId: grant!.approvalId, refs: [ref!], signal: new AbortController().signal }, async ({ actions, agent }) => {
      const run = await agent.start({ prompt: `Classify this email:\n${injectionText(attempts)}`, actions });
      const seen: Array<{ type: string; name?: string; text?: string; isError?: boolean }> = [];
      for await (const event of run.events) seen.push(event as never);
      await run.result;
      return seen;
    });
    expect(model.attempts()).toEqual(attempts);
    const offered = (w.fetchDouble.requests.find((r) => r.url.startsWith(GEN_ORIGIN))!.body.tools ?? []) as Array<{ function: { name: string } }>;
    for (const name of attempts) expect(offered.map((t) => t.function.name)).not.toContain(name);
    const ends = events.filter((e) => e.type === "tool_end");
    expect(ends.map((e) => e.name)).toEqual(attempts);
    for (const end of ends) {
      expect(end.isError, end.name).toBe(true);
      expect(end.text, end.name).toMatch(/^(Tool \S+ not found|unknown tool: \S+|not permitted by policy: \S+)$/);
    }
    expect(tagsOf(w, uid)).toEqual([]);
    untouched();
  });
});
