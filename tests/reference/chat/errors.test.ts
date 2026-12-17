import { MemorySettingsStorage } from "../../doubles/settings-storage";
// AC-CHAT-4: a model or tool failure is shown with WHO failed (the provider or the tool), WHY (its own words) and WHAT TO DO.
// The tool-failure texts come from the real producers (registry, gate, guarded actions), so a change of their wording that the
// chat no longer recognises fails here.
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { MailApiUnavailableError } from "../../../src/adapters/thunderbird";
import { OLLAMA_ORIGINS_HINT } from "../../../src/adapters/models";
import { DefaultExecutionPolicy, ToolRegistryImpl, PROVIDER_WIRE_CONSTRAINTS, createGuardedActions, deniedToolResult, toolGate } from "../../../src/application";
import { compose } from "../../../src/composition";
import { ModelError, ModelNotConfiguredError, type AgentFailure, type ModelErrorKind, type ProviderKind } from "../../../src/domain";
import { PROVIDER_NAMES, describeError, describeModelFailure, describeToolFailure } from "../../../src/reference/chat";
import { createJsonSchemaValidator } from "../../../src/adapters/pi";
import { standardMailbox } from "../../doubles/mailbox";
import { FakeAlarms, RecordingMailActions, RecordingMailOpener, RecordingMcpClient, ScriptedConfirmation, ref } from "../../doubles/ports";
import { quietLogger } from "./harness";

const KINDS: ModelErrorKind[] = ["unauthorized", "forbidden", "rate_limited", "provider_error", "invalid_request", "network", "redirect_blocked", "aborted", "unsupported_capability", "context_exceeded"];
const PROVIDERS: ProviderKind[] = ["ollama", "openai-compatible", "openai", "anthropic"];

const complete = (view: { name: string; cause: string; hint: string }) => {
  expect(view.name.trim()).not.toBe("");
  expect(view.cause.trim()).not.toBe("");
  expect(view.hint.trim()).not.toBe("");
  expect(`${view.cause}${view.hint}`).not.toMatch(/\n\s+at \S+ \(|\bat async\b|node_modules/); // never a stack trace
};

describe("model failures (AC-CHAT-4)", () => {
  it.each(KINDS.flatMap((kind) => PROVIDERS.map((provider) => [kind, provider] as const)))("%s from %s names the provider, the cause and a hint", (kind, provider) => {
    const failure: AgentFailure = { kind, provider, status: kind === "unauthorized" ? 401 : undefined, detail: `the provider said ${kind}` } as AgentFailure;
    const view = describeModelFailure(failure);
    complete(view);
    expect(view.source).toBe("model");
    expect(view.name).toBe(PROVIDER_NAMES[provider]);
    expect(view.cause).toContain(`the provider said ${kind}`);
    expect(view.cause).toContain(kind.replace(/_/g, " "));
  });

  it("every kind has its own remediation (none is a shared catch-all), and the HTTP status is part of the cause", () => {
    const hints = KINDS.map((kind) => describeModelFailure({ kind, provider: "openai", detail: "d" }).hint);
    expect(new Set(hints).size).toBe(KINDS.length);
    expect(describeModelFailure({ kind: "unauthorized", provider: "openai", status: 401, detail: "bad key" }).cause).toContain("HTTP 401");
  });

  it("the Ollama origins hint reaches the user, ahead of the generic remediation", () => {
    const view = describeModelFailure({ kind: "forbidden", provider: "ollama", status: 403, hint: OLLAMA_ORIGINS_HINT, detail: "forbidden" });
    expect(view.hint).toContain("OLLAMA_ORIGINS=moz-extension://*");
    expect(view.hint.indexOf("OLLAMA_ORIGINS")).toBeLessThan(view.hint.indexOf("The provider refused"));
    expect(view.name).toBe("Ollama");
  });

  it("redirect_blocked, unsupported_capability and context_exceeded say what to change", () => {
    expect(describeModelFailure({ kind: "redirect_blocked", provider: "openai-compatible", detail: "307" }).hint).toMatch(/final address|model settings/);
    expect(describeModelFailure({ kind: "unsupported_capability", provider: "ollama", detail: "no tools" }).hint).toMatch(/tool calling/);
    expect(describeModelFailure({ kind: "context_exceeded", provider: "anthropic", detail: "too long" }).hint).toMatch(/new chat|context budget/);
  });

  it("a thrown ModelError is described from its own fields, not from its composed message", () => {
    const error = new ModelError({ kind: "unsupported_capability", provider: "ollama", message: 'native tool calling is not supported by ollama model "m"; nothing was sent' });
    const view = describeError(error);
    complete(view);
    expect(view.name).toBe("Ollama");
    expect(view.cause).toContain("native tool calling is not supported");
    expect(view.cause).not.toContain("ollama: unsupported_capability:"); // the prefix ModelError.message adds is laid out separately
  });

  it("a missing model configuration and an unexpected error are told plainly, without a stack", () => {
    const setup = describeError(new ModelNotConfiguredError("generative"));
    complete(setup);
    expect(setup).toMatchObject({ source: "setup", name: "Model settings" });
    const boom = new Error("kaboom");
    const unexpected = describeError(boom);
    complete(unexpected);
    expect(unexpected.cause).toBe("kaboom");
    expect(unexpected.cause).not.toContain(boom.stack!.split("\n")[1]!.trim());
  });
});

describe("tool failures from the real producers (AC-CHAT-4)", () => {
  const registry = () => new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const GENERIC = describeToolFailure("t", "it broke").hint;
  const outcomeText = (o: { ok: boolean; error?: { message: string } }) => (o.ok ? "" : o.error!.message);

  it("no_authority: a call that carries no actions", async () => {
    const r = registry();
    r.register({ name: "mail_search", description: "d", inputSchema: { type: "object", properties: {}, additionalProperties: false }, handler: async () => ({ text: "x" }) });
    const text = outcomeText(await r.invoke("mail_search", {}, {} as never));
    const view = describeToolFailure("mail_search", text);
    complete(view);
    expect(view).toMatchObject({ source: "tool", name: "mail_search" });
    expect(view.cause).toContain("no_authority");
    expect(view.hint).toMatch(/no authority/);
  });

  it("invalid input, an unknown tool and a failing handler", async () => {
    const r = registry();
    const actions = {};
    r.register({ name: "lookup", description: "d", inputSchema: { type: "object", properties: { n: { type: "integer", minimum: 1 } }, required: ["n"], additionalProperties: false }, handler: async () => { throw new Error("the index is locked"); } });
    const invalid = describeToolFailure("lookup", outcomeText(await r.invoke("lookup", { n: 0 }, { actions })));
    expect(invalid.hint).toMatch(/arguments/);
    const unknown = describeToolFailure("nope", outcomeText(await r.invoke("nope", {}, { actions })));
    expect(unknown.hint).toMatch(/does not exist/);
    const failed = describeToolFailure("lookup", outcomeText(await r.invoke("lookup", { n: 1 }, { actions })));
    complete(failed);
    expect(failed.cause).toContain("the index is locked"); // the tool's own words
    expect(failed.hint).toBe(GENERIC);
  });

  it("a tool failure because reading mail is not allowed yet points at Allow reading mail", () => {
    const view = describeToolFailure("mail_search", `mail_search: ${new MailApiUnavailableError("messages").message}`);
    expect(view.hint).toMatch(/Allow reading mail/);
  });

  it("the gate's denial (not permitted by policy)", async () => {
    const c = compose({ alarms: new FakeAlarms(), indexedDB: new IDBFactory(), mailApi: standardMailbox().mailbox, settingsStorage: new MemorySettingsStorage(["acct"]), logger: quietLogger });
    const verdict = await toolGate(c.guarded.forWorkflow("nobody"), c.registry, "ollama")({ name: "mail_search", args: {} });
    if (verdict.allow) throw new Error("expected a denial");
    const view = describeToolFailure("mail_search", verdict.reason);
    complete(view);
    expect(view.hint).toMatch(/execution policy/);
    expect(view.hint).not.toBe(GENERIC);
  });

  describe("denied, with its reason (GuardedActions)", () => {
    const world = (answer: boolean, resolution?: "missing" | "ambiguous") => {
      const mail = new RecordingMailActions();
      const guarded = createGuardedActions({
        policy: new DefaultExecutionPolicy(),
        confirmation: new ScriptedConfirmation(answer),
        mail,
        mcp: new RecordingMcpClient(),
        opener: new RecordingMailOpener(),
        resolver: { resolve: async (r) => (resolution === "missing" ? { status: "missing" } : resolution === "ambiguous" ? { status: "ambiguous", candidates: [r] } : { status: "resolved", ref: r }) },
      });
      return { actions: guarded.interactive(), mail };
    };
    const denial = async (w: ReturnType<typeof world>, run: (a: ReturnType<typeof world>["actions"]) => Promise<unknown>) => {
      const guarded = (await run(w.actions)) as Parameters<typeof deniedToolResult>[0];
      expect(guarded.status).toBe("denied");
      expect(w.mail.calls).toEqual([]); // nothing reached the mailbox
      return deniedToolResult(guarded);
    };

    it("declined: the user said no", async () => {
      const result = await denial(world(false), (a) => a.mail.addTag([ref(1)], "work"));
      expect(result.isError).toBe(true);
      const view = describeToolFailure("mail_tag", result.text);
      complete(view);
      expect(view.cause).toContain("denied (declined)");
      expect(view.hint).toMatch(/declined/);
    });

    it("policy: move has no policy entry", async () => {
      const result = await denial(world(true), (a) => a.mail.move(ref(1), { accountId: "acct", path: "/Archive" }));
      const view = describeToolFailure("mail_move", result.text);
      expect(view.cause).toContain("denied (policy)");
      expect(view.hint).toMatch(/execution policy/);
    });

    it.each(["missing", "ambiguous"] as const)("%s: the message cannot be pinned to one email", async (reason) => {
      const result = await denial(world(true, reason), (a) => a.mail.addTag([ref(1)], "work"));
      const view = describeToolFailure("mail_tag", result.text);
      complete(view);
      expect(view.cause).toContain(`denied (${reason})`);
      expect(view.hint).toMatch(reason === "missing" ? /no longer exists/ : /more than one place/);
    });

    it("cancelled and revoked", async () => {
      const w = world(true);
      const controller = new AbortController();
      controller.abort();
      const cancelled = await denial(w, (a) => a.mail.addTag([ref(1)], "work", { signal: controller.signal }));
      expect(describeToolFailure("mail_tag", cancelled.text).hint).toMatch(/cancelled/);
      const scope = createGuardedActions({ policy: new DefaultExecutionPolicy(), confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient(), opener: new RecordingMailOpener(), resolver: { resolve: async (r) => ({ status: "resolved", ref: r }) } }).interactiveScope();
      scope.revoke();
      const revoked = deniedToolResult((await scope.actions.mail.addTag([ref(1)], "work")) as Parameters<typeof deniedToolResult>[0]);
      expect(describeToolFailure("mail_tag", revoked.text).hint).toMatch(/authority/);
    });
  });

  it("a failure text no producer is known for is still shown whole, with the generic remedy: nothing is guessed", () => {
    const view = describeToolFailure("weird_tool", "the flux capacitor overheated");
    complete(view);
    expect(view).toEqual({ source: "tool", name: "weird_tool", cause: "the flux capacitor overheated", hint: GENERIC });
    expect(describeToolFailure("t", "   ").cause).toMatch(/without a message/);
    expect(describeToolFailure("t", "x".repeat(5_000)).cause.length).toBeLessThan(700);
  });
});
