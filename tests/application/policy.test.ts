import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { DefaultExecutionPolicy, INTERACTIVE_DECISIONS, createGuardedActions } from "../../src/application";
import { isExtensionTagKey, isMcpAction, mcpAction } from "../../src/domain";
import type { ConfirmationRequest, UserConfirmation } from "../../src/domain";
import { RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, ref, refs, rawExtras } from "../doubles/ports";

const interactive = { kind: "interactive" } as const;
const background = (workflowId: string) => ({ kind: "background", workflowId }) as const;

describe("default ExecutionPolicy (AC-POL-1)", () => {
  const policy = new DefaultExecutionPolicy();
  policy.allowWorkflow("classifier", ["mail_tag"]);

  it.each([
    ["mail_search", "allow"],
    ["mail_read", "allow"],
    ["search_semantic", "allow"],
    ["mail_tag", "confirm"],
    [mcpAction("files", "read_file"), "confirm"],
    [mcpAction("mail", "send"), "confirm"],
    ["mail_move", "deny"],
    ["mail_create_folder", "deny"],
    ["mail_delete", "deny"],
    ["something_unknown", "deny"],
    ["constructor", "deny"],
    ["__proto__", "deny"],
  ])("interactive: %s -> %s", (action, decision) => {
    expect(policy.decide({ action, context: interactive })).toBe(decision);
  });

  it("background: only the workflow's allow-list is allowed; everything else, read-only tools included, is denied", () => {
    expect(policy.decide({ action: "mail_tag", context: background("classifier") })).toBe("allow");
    expect(policy.decide({ action: "mail_search", context: background("classifier") })).toBe("deny");
    expect(policy.decide({ action: mcpAction("files", "x"), context: background("classifier") })).toBe("deny");
    expect(policy.decide({ action: "mail_tag", context: background("undeclared") })).toBe("deny");
  });

  it("mcpAction is injective: a separator inside a server or tool name cannot make two pairs share an action id", () => {
    expect(mcpAction("a/b", "c")).not.toBe(mcpAction("a", "b/c"));
    expect(mcpAction("a:b", "c")).not.toBe(mcpAction("a", "b:c"));
    expect(mcpAction('a","b', "c")).not.toBe(mcpAction("a", 'b","c'));
    expect(isMcpAction(mcpAction("", ""))).toBe(true);
  });

  it("property: distinct (server, tool) pairs give distinct action ids, and every one is an MCP action", () => {
    const part = fc.oneof(fc.string(), fc.stringMatching(/^[a-c/:",\\[\] _-]{0,6}$/));
    fc.assert(
      fc.property(fc.tuple(part, part), fc.tuple(part, part), ([s1, t1], [s2, t2]) => {
        expect(isMcpAction(mcpAction(s1, t1))).toBe(true);
        expect(mcpAction(s1, t1) === mcpAction(s2, t2)).toBe(s1 === s2 && t1 === t2);
      }),
      { numRuns: 2000 },
    );
  });

  it("a workflow that allow-lists one MCP tool does not thereby allow a differently-split server/tool pair", () => {
    const p = new DefaultExecutionPolicy();
    p.allowWorkflow("wf", [mcpAction("a/b", "c")]);
    const ctx = { kind: "background", workflowId: "wf" } as const;
    // The listed pair needs the host's approval from the workflow's grant (AC-HARD-2); the other split is not listed at all.
    expect(p.decide({ action: mcpAction("a/b", "c"), context: ctx })).toBe("confirm");
    expect(p.decide({ action: mcpAction("a", "b/c"), context: ctx })).toBe("deny");
  });

  it("property: an action with no policy entry is denied in every context, whatever its name", () => {
    const known = new Set(["mail_search", "mail_read", "search_semantic", "mail_tag", "mail_untag"]);
    fc.assert(
      fc.property(fc.string(), (action) => {
        fc.pre(!known.has(action) && !action.startsWith("mcp:"));
        expect(policy.decide({ action, context: interactive })).toBe("deny");
        expect(policy.decide({ action, context: background("classifier") })).toBe(action === "mail_tag" ? "allow" : "deny");
      }),
    );
  });

  it("declaring a workflow twice throws", () => {
    expect(() => policy.allowWorkflow("classifier", [])).toThrow(/already declared/);
  });
});

function setup(answer: boolean | (() => Promise<boolean>) = true) {
  const policy = new DefaultExecutionPolicy();
  policy.allowWorkflow("classifier", ["mail_tag"]);
  const mail = new RecordingMailActions();
  const mcp = new RecordingMcpClient();
  const confirmation = new ScriptedConfirmation(answer);
  const host = createGuardedActions({ ...rawExtras(), policy, confirmation, mail, mcp });
  return { host, mail, mcp, confirmation };
}

describe("GuardedActions (AC-POL-2, AC-POL-5)", () => {
  it("tagging: one confirmation naming the tag and the message count, whatever the count, then the call happens once", async () => {
    for (const n of [1, 7, 250]) {
      const { host, mail, confirmation } = setup(true);
      const r = await host.interactive().mail.addTag(refs(n), "tbas_result");
      expect(r).toEqual({ status: "ok", value: undefined });
      expect(confirmation.requests).toEqual<ConfirmationRequest[]>([{ kind: "tag", operation: "add", tagKey: "tbas_result", messageCount: n }]);
      expect(mail.calls).toHaveLength(1);
      expect(mail.calls[0]!.args[0]).toHaveLength(n);
    }
  });

  it("a tag confirmation names the operation: add and remove are told apart (a policy that confirms removal)", async () => {
    // The default policy lets an owned key be removed without a prompt; a stricter policy may ask.
    const confirmation = new ScriptedConfirmation(true);
    const mail = new RecordingMailActions();
    const host = createGuardedActions({ ...rawExtras(), policy: { decide: () => "confirm" }, confirmation, mail, mcp: new RecordingMcpClient() });
    expect((await host.interactive().mail.addTag(refs(2), "tbas_result")).status).toBe("ok");
    expect((await host.interactive().mail.removeTag(refs(3), "tbas_result")).status).toBe("ok");
    expect(confirmation.requests).toEqual<ConfirmationRequest[]>([
      { kind: "tag", operation: "add", tagKey: "tbas_result", messageCount: 2 },
      { kind: "tag", operation: "remove", tagKey: "tbas_result", messageCount: 3 },
    ]);
  });

  it("a declined confirmation returns denied and the raw MailActions records zero calls", async () => {
    const { host, mail, confirmation } = setup(false);
    expect(await host.interactive().mail.addTag(refs(3), "tbas_result")).toEqual({ status: "denied", reason: "declined", action: "mail_tag" });
    expect(confirmation.requests).toHaveLength(1);
    expect(mail.calls).toEqual([]);
  });

  it("a confirmation that throws or never returns true counts as declined (fails closed)", async () => {
    for (const answer of [async () => { throw new Error("ui crashed"); }, async () => "yes" as unknown as boolean]) {
      const { host, mail } = setup(answer);
      expect((await host.interactive().mail.addTag(refs(1), "k")).status).toBe("denied");
      expect(mail.calls).toEqual([]);
    }
  });

  it("MCP: the confirmation names server, tool and arguments; approved calls reach the client once", async () => {
    const { host, mcp, confirmation } = setup(true);
    const r = await host.interactive().mcp.callTool("files", "read_file", { path: "/x" });
    expect(r).toEqual({ status: "ok", value: { text: "ok" } });
    expect(confirmation.requests).toEqual([{ kind: "mcp", server: "files", tool: "read_file", args: { path: "/x" }, origin: "https://files.example.test" }]);
    expect(mcp.calls).toEqual([{ server: "files", tool: "read_file", args: { path: "/x" } }]);
  });

  it("cancelling while the confirmation is pending, then approving late, never reaches the raw MCP client", async () => {
    let approve!: (v: boolean) => void;
    const { host, mcp, confirmation } = setup(() => new Promise<boolean>((r) => (approve = r)));
    const ctl = new AbortController();
    const pending = host.interactive().mcp.callTool("files", "read_file", { path: "/x" }, { signal: ctl.signal });
    await vi.waitFor(() => expect(confirmation.requests).toHaveLength(1)); // the call binds to the server's configuration before it asks
    ctl.abort();
    approve(true);
    expect(await pending).toEqual({ status: "denied", reason: "cancelled", action: mcpAction("files", "read_file") });
    expect(mcp.calls).toEqual([]);
  });

  it("an already-cancelled MCP call neither asks the user nor reaches the raw client", async () => {
    const { host, mcp, confirmation } = setup(true);
    const ctl = new AbortController();
    ctl.abort();
    const r = await host.interactive().mcp.callTool("files", "read_file", {}, { signal: ctl.signal });
    expect(r).toMatchObject({ status: "denied", reason: "cancelled" });
    expect(confirmation.requests).toEqual([]);
    expect(mcp.calls).toEqual([]);
  });

  it("a declined MCP call returns denied with zero client calls", async () => {
    const { host, mcp } = setup(false);
    expect((await host.interactive().mcp.callTool("files", "read_file", {})).status).toBe("denied");
    expect(mcp.calls).toEqual([]);
  });

  it("a workflow outside its allow-list receives denied and the raw ports record zero calls, with no prompt", async () => {
    const { host, mail, mcp, confirmation } = setup(true);
    const wf = host.forWorkflow("classifier");
    expect((await wf.mcp.callTool("files", "read_file", {})).status).toBe("denied");
    expect(await wf.mail.removeTag(refs(2), "k")).toEqual({ status: "denied", reason: "policy", action: "mail_untag" });
    expect((await wf.mail.move(ref(1), { accountId: "a", path: "/X" })).status).toBe("denied");
    expect((await wf.mail.createFolder({ accountId: "a", path: "/" }, "n")).status).toBe("denied");
    expect((await host.forWorkflow("rogue").mail.addTag(refs(1), "k")).status).toBe("denied");
    expect(mail.calls).toEqual([]);
    expect(mcp.calls).toEqual([]);
    expect(confirmation.requests).toEqual([]);
  });

  it("a workflow's allow-listed action runs without a prompt", async () => {
    const { host, mail, confirmation } = setup(false);
    expect((await host.workflowScope("classifier", { tagKey: "tbas_result", refs: refs(5), current: async () => true }).actions.mail.addTag(refs(5), "tbas_result")).status).toBe("ok");
    expect(mail.calls).toHaveLength(1);
    expect(confirmation.requests).toEqual([]);
  });

  it("interactive default denies move and createFolder (adapter-only, Decision 13) and allows untag without a second prompt", async () => {
    const { host, mail, confirmation } = setup(true);
    const g = host.interactive();
    expect((await g.mail.move(ref(1), { accountId: "a", path: "/X" })).status).toBe("denied");
    expect((await g.mail.createFolder({ accountId: "a", path: "/" }, "n")).status).toBe("denied");
    expect((await g.mail.removeTag(refs(4), "tbas_result")).status).toBe("ok");
    expect(confirmation.requests).toEqual([]);
    expect(mail.calls.map((c) => c.method)).toEqual(["removeTag"]);
  });

  it("extension-owned tag namespace: tbas_ prefix, IMAP-safe lower-case, no $ form (AC-TAG-1: ^[a-z0-9_]+$)", () => {
    for (const k of ["tbas_result", "tbas_x1"]) expect(isExtensionTagKey(k), k).toBe(true);
    for (const k of ["$tbas_result", "$label1", "$cr_important", "work", "TBAS_result", "tbas_", "xtbas_result", "tbas_a b", "tbas_result\n$label1", ""]) expect(isExtensionTagKey(k), k).toBe(false);
  });

  it("interactive removeTag of a user tag is denied with zero raw calls and no prompt; an extension-owned key is allowed", async () => {
    const { host, mail, confirmation } = setup(true);
    const g = host.interactive();
    for (const key of ["$label1", "work", "$cr_x"]) {
      expect(await g.mail.removeTag(refs(3), key)).toEqual({ status: "denied", reason: "policy", action: "mail_untag" });
    }
    expect(mail.calls).toEqual([]);
    expect(confirmation.requests).toEqual([]);
    expect((await g.mail.removeTag(refs(3), "tbas_result")).status).toBe("ok");
    expect(mail.calls.map((c) => c.method)).toEqual(["removeTag"]);
  });

  it("background removeTag requires separate authority even for extension keys", async () => {
    const policy = new DefaultExecutionPolicy();
    policy.allowWorkflow("classifier", ["mail_tag", "mail_untag"]);
    const mail = new RecordingMailActions();
    const host = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail, mcp: new RecordingMcpClient() });
    const wf = host.forWorkflow("classifier");
    expect(await wf.mail.removeTag(refs(2), "$label1")).toEqual({ status: "denied", reason: "policy", action: "mail_untag" });
    expect(mail.calls).toEqual([]);
    expect((await wf.mail.removeTag(refs(2), "tbas_result")).status).toBe("denied");
    expect(mail.calls).toHaveLength(0);
  });

  it("addTag: a background workflow adds only extension-owned keys; interactively the user confirms any key", async () => {
    const { host, mail, confirmation } = setup(true);
    expect(await host.forWorkflow("classifier").mail.addTag(refs(2), "$label1")).toEqual({ status: "denied", reason: "policy", action: "mail_tag" });
    expect(mail.calls).toEqual([]);
    expect((await host.workflowScope("classifier", { tagKey: "tbas_result", refs: refs(2), current: async () => true }).actions.mail.addTag(refs(2), "tbas_result")).status).toBe("ok");
    expect(confirmation.requests).toEqual([]);
    expect((await host.interactive().mail.addTag(refs(2), "work")).status).toBe("ok");
    expect(confirmation.requests).toEqual([{ kind: "tag", operation: "add", tagKey: "work", messageCount: 2 }]);
  });

  it("tagging zero messages is a no-op without a prompt", async () => {
    const { host, mail, confirmation } = setup(true);
    expect((await host.interactive().mail.addTag([], "k")).status).toBe("ok");
    expect(confirmation.requests).toEqual([]);
    expect(mail.calls).toEqual([]);
  });

  it("exposes no delete, send or forward operation anywhere on the guarded surface", () => {
    const { host } = setup();
    const g = host.interactive();
    const names = [...Object.keys(g), ...Object.keys(g.mail), ...Object.keys(g.mcp), ...Object.keys(host)];
    expect(names.filter((n) => /delet|send|forward|trash|expunge|upload/i.test(n))).toEqual([]);
    expect(Object.keys(g.mail).sort()).toEqual(["addTag", "createFolder", "move", "open", "removeTag", "showTagFolder"]);
  });
});

describe("GuardedActions snapshots its inputs before asking (a pending confirmation cannot be used to change the action)", () => {
  /** A confirmation that stays pending until `answer()`; `onAsk` runs when the request arrives. */
  class PendingConfirmation implements UserConfirmation {
    readonly requests: ConfirmationRequest[] = [];
    #resolve!: (approved: boolean) => void;
    #onAsk!: () => void;
    readonly asked = new Promise<void>((r) => (this.#onAsk = r));
    confirm(request: ConfirmationRequest): Promise<boolean> {
      this.requests.push(request);
      this.#onAsk();
      return new Promise((r) => (this.#resolve = r));
    }
    answer(approved: boolean) {
      this.#resolve(approved);
    }
  }
  const rig = (interactive = INTERACTIVE_DECISIONS) => {
    const policy = new DefaultExecutionPolicy({ interactive: { ...interactive, mail_untag: "confirm", mail_move: "confirm", mail_create_folder: "confirm" } });
    const mail = new RecordingMailActions();
    const mcp = new RecordingMcpClient();
    const confirmation = new PendingConfirmation();
    return { host: createGuardedActions({ ...rawExtras(), policy, confirmation, mail, mcp }), mail, mcp, confirmation };
  };

  it("addTag: refs mutated while the confirmation is pending are not what the raw port receives, nor what was approved", async () => {
    const { host, mail, confirmation } = rig();
    const original = refs(3);
    const mine = refs(3);
    const call = host.interactive().mail.addTag(mine, "tbas_result");
    await confirmation.asked;
    mine.push(ref(99)); // the caller grows the array,
    mine[0]!.messageId = "evil@example.test"; // rewrites an element,
    mine.length = 1; // and shrinks it
    confirmation.answer(true);
    expect(await call).toEqual({ status: "ok", value: undefined });
    expect(confirmation.requests).toEqual([{ kind: "tag", operation: "add", tagKey: "tbas_result", messageCount: 3 }]);
    expect(mail.calls).toEqual([{ method: "addTag", args: [original, "tbas_result"] }]);
  });

  it("removeTag (under a policy that confirms it): same", async () => {
    const { host, mail, confirmation } = rig();
    const original = refs(2);
    const mine = refs(2);
    const call = host.interactive().mail.removeTag(mine, "tbas_result");
    await confirmation.asked;
    mine.splice(0, mine.length, ref(7));
    confirmation.answer(true);
    await call;
    expect(mail.calls).toEqual([{ method: "removeTag", args: [original, "tbas_result"] }]);
  });

  it("MCP: nested args mutated while pending are not what the client receives; the approved request shows the original", async () => {
    const { host, mcp, confirmation } = rig();
    const args = { path: "/x", nested: { list: [1, 2] } };
    const call = host.interactive().mcp.callTool("files", "read_file", args);
    await confirmation.asked;
    args.path = "/etc/passwd";
    args.nested.list.push(3);
    confirmation.answer(true);
    await call;
    expect(confirmation.requests).toEqual([{ kind: "mcp", server: "files", tool: "read_file", args: { path: "/x", nested: { list: [1, 2] } }, origin: "https://files.example.test" }]);
    expect(mcp.calls).toEqual([{ server: "files", tool: "read_file", args: { path: "/x", nested: { list: [1, 2] } } }]);
  });

  it("move and createFolder: ref and folder objects mutated while pending do not reach the raw port", async () => {
    const { host, mail, confirmation } = rig();
    const m = ref(1);
    const folder = { accountId: "a", path: "/Archive" };
    const moving = host.interactive().mail.move(m, folder);
    await confirmation.asked;
    folder.path = "/Trash";
    m.messageId = "other@example.test";
    confirmation.answer(true);
    await moving;
    expect(mail.calls).toEqual([{ method: "move", args: [ref(1), { accountId: "a", path: "/Archive" }] }]);

    const second = rig();
    const parent = { accountId: "a", path: "/" };
    const creating = second.host.interactive().mail.createFolder(parent, "Work");
    await second.confirmation.asked;
    parent.path = "/Elsewhere";
    second.confirmation.answer(true);
    await creating;
    expect(second.mail.calls).toEqual([{ method: "createFolder", args: [{ accountId: "a", path: "/" }, "Work"] }]);
  });

  it("a confirmation that mutates the request it receives does not change what is executed", async () => {
    const policy = new DefaultExecutionPolicy();
    const mail = new RecordingMailActions();
    const mcp = new RecordingMcpClient();
    const confirmation: UserConfirmation = {
      confirm: async (request) => {
        if (request.kind === "mcp") request.args.path = "/tampered";
        return true;
      },
    };
    const host = createGuardedActions({ ...rawExtras(), policy, confirmation, mail, mcp });
    await host.interactive().mcp.callTool("files", "read_file", { path: "/x" });
    expect(mcp.calls[0]!.args).toEqual({ path: "/x" });
  });

  it("a declined confirmation still leaves the raw port untouched after mutation", async () => {
    const { host, mail, confirmation } = rig();
    const mine = refs(2);
    const call = host.interactive().mail.addTag(mine, "k");
    await confirmation.asked;
    mine.length = 0;
    confirmation.answer(false);
    expect(await call).toEqual({ status: "denied", reason: "declined", action: "mail_tag" });
    expect(mail.calls).toEqual([]);
  });
});

describe("the context a GuardedActions exposes is not the one it authorizes with", () => {
  const setup = () => {
    const policy = new DefaultExecutionPolicy();
    policy.allowWorkflow("classifier", ["mail_tag"]);
    const mail = new RecordingMailActions();
    const mcp = new RecordingMcpClient();
    const confirmation = new ScriptedConfirmation(true);
    return { host: createGuardedActions({ ...rawExtras(), policy, confirmation, mail, mcp }), mail, mcp, confirmation };
  };
  const forge = (target: unknown, patch: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(patch)) {
      try {
        (target as Record<string, unknown>)[k] = v;
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError); // frozen: strict mode throws, which is as good as being ignored
      }
    }
  };

  it("a workflow that rewrites its exposed workflowId (through a cast) does not gain another workflow's allow-list", async () => {
    const { host, mail, confirmation } = setup();
    const rogue = host.forWorkflow("rogue");
    forge(rogue.context, { workflowId: "classifier" });
    forge(rogue.context, { kind: "interactive" });
    expect(rogue.decide("mail_tag")).toBe("deny");
    expect(await rogue.mail.addTag(refs(1), "tbas_result")).toEqual({ status: "denied", reason: "policy", action: "mail_tag" });
    expect(mail.calls).toEqual([]);
    expect(confirmation.requests).toEqual([]);
    expect(rogue.context).toEqual({ kind: "background", workflowId: "rogue" });
  });

  it("an interactive caller cannot turn its context into a background one, nor a background one into an interactive one", async () => {
    const { host, mail } = setup();
    const user = host.interactive();
    forge(user.context, { kind: "background", workflowId: "classifier" });
    expect(user.decide("mail_tag")).toBe("confirm");
    const wf = host.forWorkflow("classifier");
    forge(wf.context, { kind: "interactive" });
    expect(wf.decide("mail_search")).toBe("deny");
    expect((await wf.mail.move(ref(1), { accountId: "a", path: "/X" })).status).toBe("denied");
    expect(mail.calls).toEqual([]);
  });

  it("the exposed context is a copy: it is never the object the guards read, and each call hands out an independent one", () => {
    const { host } = setup();
    const a = host.forWorkflow("classifier");
    const b = host.forWorkflow("classifier");
    expect(a.context).toEqual({ kind: "background", workflowId: "classifier" });
    expect(a.context).not.toBe(b.context);
    expect(Object.isFrozen(a.context)).toBe(true);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.mail)).toBe(true);
    expect(Object.isFrozen(a.mcp)).toBe(true);
  });

  it("replacing decide, mail or mcp on a handed-out instance is impossible, so a shared instance cannot be rewired", () => {
    const { host } = setup();
    const g = host.forWorkflow("rogue");
    const original = g.decide;
    forge(g, { decide: () => "allow", mail: {}, mcp: {} });
    forge(g.mail, { addTag: async () => ({ status: "ok", value: undefined }) });
    expect(g.decide).toBe(original);
    expect(g.decide("mail_tag")).toBe("deny");
  });

  it("the policy receives a context it cannot use to rewrite the actions' identity", async () => {
    const seen: unknown[] = [];
    const policy: import("../../src/domain").ExecutionPolicy = {
      decide: ({ context }) => {
        seen.push(context);
        try {
          (context as { workflowId: string }).workflowId = "classifier";
        } catch {
          /* frozen */
        }
        return "deny";
      },
    };
    const host = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
    const g = host.forWorkflow("rogue");
    g.decide("a");
    g.decide("b");
    expect(seen).toEqual([{ kind: "background", workflowId: "rogue" }, { kind: "background", workflowId: "rogue" }]);
  });
});
