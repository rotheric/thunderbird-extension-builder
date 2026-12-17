// S25 (G): the host owns the consent records of unattended work. A module asks for a grant of its own workflow; the host mints the identity, writes
// it pending and makes it active only through a final step that checks its preconditions. Every permission removal is logged in the consent epoch
// synchronously, so a grant activated before it is refused from that moment, even when the permission is granted again before the removal is handled.
import { describe, expect, it } from "vitest";
import { EMBEDDING_DIMENSIONS_COLLECTION } from "../../src/adapters/embeddings";
import { GRANTS_COLLECTION, GRANT_MAX_MCP_SERVERS, HOST_COLLECTIONS, TAG_PERMISSIONS, modelSignature, type GrantOutcome, type GrantSpec, type ModuleContext } from "../../src/application";
import { folder, refsOf, world } from "./onboarding-rig";

const TAG = "tbas_tagger";
const ORIGIN = "https://gen.example.test/*";
const ARCHIVE = folder("acct", "/Archive");
const request = { input: "mail", instructions: "classify", schema: { jsonSchema: { type: "object" }, parse: () => ({ ok: true as const, value: true }) }, options: { maxRetries: 0 } };

async function arrange(extra: { grantTimeoutMs?: number } = {}) {
  const w = world();
  w.configure(w.defaultGenerative);
  for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
  w.origins.granted.add(ORIGIN);
  let ctx!: ModuleContext;
  const c = w.startBackground({
    ...extra,
    modules: [(context) => {
      ctx = context;
      return {
        id: "tagger",
        workflows: [{ id: "tagger", allowedActions: ["mail_tag"], run: async () => {} }],
        lifecycle: { tagKeys: [TAG] },
        // A grant is reachable only here: in a request from a trusted page, with that request's live interactive actions.
        requests: { handle: async (r, context) => JSON.parse(JSON.stringify(await context.grants.grant(String(r.workflowId), r.spec as unknown as GrantSpec, { expectedRevision: Number(r.expectedRevision) }))) },
      };
    }],
  });
  const spec: GrantSpec = { folders: [ARCHIVE], destination: modelSignature(w.defaultGenerative), tagKey: TAG };
  let n = 0;
  /** The page's Enable: a trusted module request that asks the host for a grant. */
  const grant = async (given: GrantSpec, expectedRevision: number, workflowId = "tagger"): Promise<GrantOutcome> =>
    (await c.handleModuleMessage({ type: "tbas.module.tagger.grant", id: `g${++n}`, workflowId, spec: JSON.parse(JSON.stringify(given)), expectedRevision }, true)) as GrantOutcome;
  const refs = await refsOf(w, [w.uids.archive[0]!]);
  /** One send under `approvalId`: resolves the prompt's status, or "refused" when the host refused the run itself. */
  const send = (approvalId: string) =>
    ctx.background.runModels({ workflowId: "tagger", approvalId, refs, signal: new AbortController().signal }, async ({ promptExecutor }) => (await promptExecutor.runOne(request)).status)
      .catch((error: { code?: string }) => (error.code === "no_authority" ? "refused" : Promise.reject(error)));
  return { w, c, ctx: () => ctx, spec, send, grant };
}

describe("a grant becomes active only through its final step", () => {
  it("is active after a final step that passes, and its identity is the host's", async () => {
    const { ctx, spec, grant, send, w } = await arrange();
    const granted = await grant(spec, 0);
    expect(granted).toMatchObject({ ok: true, grant: { state: "active", revision: 1, tagKey: TAG } });
    expect(await ctx().background.grants.status("tagger")).toMatchObject({ active: true, revision: 1 });
    expect(await send(granted.ok ? granted.grant.approvalId : "")).not.toBe("refused");
    expect(w.fetchDouble.requests).toHaveLength(1);
  });

  it("whose re-read of the destination rejects: nothing is ever active and no delivery is sent", async () => {
    const { c, ctx, spec, grant, send, w } = await arrange();
    const read = c.models.settings.get.bind(c.models.settings);
    c.models.settings.get = async (role) => (role === "generative" ? Promise.reject(new Error("storage failed")) : read(role));
    const seen: string[] = [];
    const update = c.records.update.bind(c.records);
    c.records.update = async (collection, key, fn) => update(collection, key, (raw) => {
      const next = fn(raw);
      if (collection === GRANTS_COLLECTION) seen.push(String((next as { state?: string } | null)?.state));
      return next;
    });
    expect(await grant(spec, 0)).toEqual({ ok: false, error: "failed" });
    c.models.settings.get = read;
    expect(seen).toEqual(["pending", "inactive"]);
    expect(await ctx().background.grants.status("tagger")).toMatchObject({ active: false, revision: 1 });
    const stored = (await ctx().background.grants.status("tagger")).grant;
    expect(await send(stored!.approvalId)).toBe("refused");
    expect(w.fetchDouble.requests).toHaveLength(0);
  });

  it("whose folder listing outlasts the deadline: it stays inactive, also when the listing completes later", async () => {
    const { ctx, spec, grant, send, w } = await arrange({ grantTimeoutMs: 20 });
    const list = () => original(true);
    const original = w.mailbox.accounts.list;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    w.mailbox.accounts.list = async () => (await held, list());
    expect(await grant(spec, 0)).toEqual({ ok: false, error: "timeout" });
    release();
    await new Promise((r) => setTimeout(r, 10));
    const { grant: stored, active } = await ctx().background.grants.status("tagger");
    expect({ active, state: stored?.state }).toEqual({ active: false, state: "inactive" });
    expect(await send(stored!.approvalId)).toBe("refused");
    expect(w.fetchDouble.requests).toHaveLength(0);
  });

  it("during which a tag permission is removed and granted again: it never becomes active", async () => {
    const { w, ctx, spec, grant } = await arrange();
    const list = () => original(true);
    const original = w.mailbox.accounts.list;
    w.mailbox.accounts.list = async () => {
      w.events.removed({ permissions: ["messagesTags"] });
      return list();
    };
    expect(await grant(spec, 0)).toEqual({ ok: false, error: "permission_denied" });
    expect(await ctx().background.grants.status("tagger")).toMatchObject({ active: false });
  });

  it.each([
    ["a tag the module did not declare", { tagKey: "tbas_other" }, "tagger"],
    ["no folder", { folders: [] }, "tagger"],
  ])("refuses %s, and writes nothing", async (_label, change, workflowId) => {
    const { c, spec, grant } = await arrange();
    expect(await grant({ ...spec, ...change }, 0, workflowId)).toEqual({ ok: false, error: "invalid_request" });
    expect(await c.records.listKeys(GRANTS_COLLECTION)).toEqual([]);
  });

  it("refuses a grant of another module's workflow, and a stale revision", async () => {
    const { spec, grant } = await arrange();
    await expect(grant(spec, 0, "classification")).rejects.toThrow(/not registered by this module/);
    expect(await grant(spec, 3)).toEqual({ ok: false, error: "stale" });
  });
});

describe("the consent epoch: a removal refuses every grant activated before it, at once", () => {
  it("a tag permission removed and granted again before the removal is handled: the old grant is refused, and never revived", async () => {
    const { w, c, ctx, spec, grant, send } = await arrange();
    const granted = await grant(spec, 0);
    if (!granted.ok) throw new Error(granted.error);
    // The durable switch-off never gets to run: only the epoch can refuse it.
    const listKeys = c.records.listKeys.bind(c.records);
    c.records.listKeys = async (collection, options) => (collection === GRANTS_COLLECTION ? new Promise<string[]>(() => {}) : listKeys(collection, options));
    w.mailPermissions.granted.delete("messagesTags");
    w.events.removed({ permissions: ["messagesTags"] });
    w.mailPermissions.granted.add("messagesTags");
    expect(await send(granted.grant.approvalId)).toBe("refused");
    expect(await ctx().background.grants.status("tagger")).toMatchObject({ active: false, reason: "permission_removed" });
    expect(w.fetchDouble.requests).toHaveLength(0);
  });

  it("the endpoint's host permission removed and granted again: the old grant is refused", async () => {
    const { w, spec, grant, send } = await arrange();
    const granted = await grant(spec, 0);
    if (!granted.ok) throw new Error(granted.error);
    w.events.removed({ origins: [ORIGIN] });
    expect(await send(granted.grant.approvalId)).toBe("refused");
    expect(w.fetchDouble.requests).toHaveLength(0);
  });

  it("a grant made after the removal is usable, and the removal handler does not switch it off", async () => {
    const { w, ctx, spec, grant, send } = await arrange();
    const first = await grant(spec, 0);
    if (!first.ok) throw new Error(first.error);
    w.events.removed({ permissions: ["messagesTags"] });
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(await ctx().background.grants.status("tagger")).toMatchObject({ active: false, reason: "permission_removed", revision: 1 });
    const second = await grant(spec, 1);
    if (!second.ok) throw new Error(second.error);
    expect(second.grant.approvalId).not.toBe(first.grant.approvalId);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(await send(second.grant.approvalId)).not.toBe("refused");
    expect(w.fetchDouble.requests).toHaveLength(1);
  });

  it("an unrelated removal leaves the grant active", async () => {
    const { w, spec, grant, send } = await arrange();
    const granted = await grant(spec, 0);
    if (!granted.ok) throw new Error(granted.error);
    w.events.removed({ origins: ["https://unrelated.example.test/*"], permissions: ["compose"] });
    expect(await send(granted.grant.approvalId)).not.toBe("refused");
  });

  it("a model saved after the grant: refused and switched off with the reason, also when the first model is saved back", async () => {
    const { w, ctx, spec, grant, send } = await arrange();
    const granted = await grant(spec, 0);
    if (!granted.ok) throw new Error(granted.error);
    const page = w.startPage();
    expect(await page.setup.saveModel("generative", { ...w.defaultGenerative, model: "other" })).toMatchObject({ status: "saved" });
    expect(await page.setup.saveModel("generative", w.defaultGenerative)).toMatchObject({ status: "saved" });
    expect(await send(granted.grant.approvalId)).toBe("refused");
    expect(await ctx().background.grants.status("tagger")).toMatchObject({ active: false, reason: "model_changed" });
  });
});

describe("the host's consent records", () => {
  it("are not a module's to read or write", async () => {
    const { ctx } = await arrange();
    await expect(ctx().records.put(GRANTS_COLLECTION, "tagger", { state: "active" })).rejects.toThrow();
    await expect(ctx().records.get(GRANTS_COLLECTION, "tagger")).rejects.toThrow();
    await expect(ctx().records.clear()).rejects.toThrow();
  });

  it("no host collection is a module's: every read, write, delete and list of one is refused, and the module's own collections still work", async () => {
    const { ctx, c } = await arrange();
    const records = ctx().records;
    const host = [...HOST_COLLECTIONS, EMBEDDING_DIMENSIONS_COLLECTION];
    expect(host).toEqual(expect.arrayContaining(["workflow-grants", "projection", "mcp-dedup", "execution-log", "index-selection", "index-scan", "embedding-dimensions"]));
    for (const collection of host) {
      await c.records.put(collection, "k", { host: true });
      await expect(records.get(collection, "k")).rejects.toThrow("belongs to the host");
      await expect(records.put(collection, "k", { forged: true })).rejects.toThrow("belongs to the host");
      await expect(records.putIfAbsent(collection, "new", 1)).rejects.toThrow("belongs to the host");
      await expect(records.update(collection, "k", () => ({ forged: true }))).rejects.toThrow("belongs to the host");
      await expect(records.delete(collection, "k")).rejects.toThrow("belongs to the host");
      await expect(records.deleteIf(collection, "k", () => false)).rejects.toThrow("belongs to the host");
      await expect(records.list(collection)).rejects.toThrow("belongs to the host");
      await expect(records.listKeys(collection)).rejects.toThrow("belongs to the host");
      await expect(records.clear(collection)).rejects.toThrow("belongs to the host");
      expect(await c.records.get(collection, "k")).toEqual({ host: true });
      expect(await c.records.get(collection, "new")).toBeUndefined();
    }
    await records.put("tagger-state", "k", 1);
    expect(await records.update("tagger-state", "k", (n) => Number(n) + 1)).toBe(2);
    expect(await records.listKeys("tagger-state")).toEqual(["k"]);
    await records.delete("tagger-state", "k");
    expect(await records.list("tagger-state")).toEqual([]);
  });

  it("are deleted by Clear all", async () => {
    const { w, c, spec, grant } = await arrange();
    expect((await grant(spec, 0)).ok).toBe(true);
    expect(await w.startPage().link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared" });
    expect(await c.records.listKeys(GRANTS_COLLECTION)).toEqual([]);
  });

  it("at start: a grant left pending by an earlier session and one whose permission went while the background was not running are inactive", async () => {
    const { w, c, spec, grant } = await arrange();
    const granted = await grant(spec, 0);
    if (!granted.ok) throw new Error(granted.error);
    await c.records.put(GRANTS_COLLECTION, "other", { ...JSON.parse(JSON.stringify(granted.grant)), workflowId: "other", state: "pending", pendingIn: "an earlier session" });
    w.mailPermissions.granted.delete("messagesTags");
    await c.workflowGrants.started();
    expect(await c.workflowGrants.read("tagger")).toMatchObject({ state: "inactive", reason: "permission_removed" });
    expect(await c.workflowGrants.read("other")).toMatchObject({ state: "inactive" });
  });
});

describe("only a trusted page request can grant (no background code grants itself consent)", () => {
  it("the module's background access has no grant: not in the type, not at run time, from a job, an arrival or a lifecycle hook", async () => {
    const w = world();
    w.configure(w.defaultGenerative);
    for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
    w.origins.granted.add(ORIGIN);
    const found: unknown[] = [];
    let ctx!: ModuleContext;
    const tryGrant = (context: ModuleContext) => {
      // @ts-expect-error -- BackgroundAccess.grants has no `grant`: consent comes only from a page request's capability.
      const grant: unknown = context.background.grants.grant;
      found.push(grant);
    };
    const c = w.startBackground({
      modules: [(context) => {
        ctx = context;
        return {
          id: "tagger",
          workflows: [{ id: "tagger", allowedActions: ["mail_tag"], run: async () => {} }],
          jobs: [{ workflowId: "tagger", handler: { runBatch: async () => (tryGrant(context), { checkpoint: 0, counts: {}, done: true }) } as never }],
          newMail: [{ monitorAllFolders: async () => false, arrive: () => undefined, eligible: async () => true, handle: async () => void tryGrant(context) }],
          lifecycle: { tagKeys: [TAG], started: async () => void tryGrant(context) },
        };
      }],
    });
    await ctx.background.submitJob("tagger", { id: "j", params: {} });
    w.newMail.emit({ folder: ARCHIVE, refs: await refsOf(w, [w.uids.archive[0]!]) });
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
    expect(found).toHaveLength(3);
    expect(found).toEqual([undefined, undefined, undefined]);
    expect(Object.keys(ctx.background.grants).sort()).toEqual(["revoke", "status"]);
    expect(await c.records.listKeys(GRANTS_COLLECTION)).toEqual([]);
  });

  it("a request's grant capability kept past its request is refused, and writes nothing", async () => {
    const w = world();
    w.configure(w.defaultGenerative);
    for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
    w.origins.granted.add(ORIGIN);
    let kept: import("../../src/application").ModuleRequestContext | undefined;
    const c = w.startBackground({
      modules: [() => ({
        id: "tagger",
        workflows: [{ id: "tagger", allowedActions: ["mail_tag"], run: async () => {} }],
        lifecycle: { tagKeys: [TAG] },
        requests: { handle: async (_r, context) => ((kept = context), { ok: true }) },
      })],
    });
    expect(await c.handleModuleMessage({ type: "tbas.module.tagger.keep", id: "k" }, true)).toEqual({ ok: true });
    const spec: GrantSpec = { folders: [ARCHIVE], destination: modelSignature(w.defaultGenerative), tagKey: TAG };
    await expect(kept!.grants.grant("tagger", spec, { expectedRevision: 0 })).rejects.toThrow(/no_authority/);
    expect(await c.records.listKeys(GRANTS_COLLECTION)).toEqual([]);
  });

  it("the host's grant capability refuses actions that are forged, not interactive, or no longer live, and writes nothing", async () => {
    const { c, spec } = await arrange();
    const revoked = c.guarded.interactiveScope();
    revoked.revoke();
    const live = new AbortController().signal;
    for (const actions of [{ ...c.guarded.interactive() }, c.guarded.workflowScope("tagger").actions, c.guarded.untagScope([TAG]).actions, revoked.actions]) {
      await expect(c.modules.requestGrants("tagger", actions, live).grant("tagger", spec, { expectedRevision: 0 })).rejects.toThrow(/no_authority/);
    }
    expect(await c.records.listKeys(GRANTS_COLLECTION)).toEqual([]);
    // The same call with a live interactive scope grants: the refusals above are the authority checks.
    const scope = c.guarded.interactiveScope();
    expect(await c.modules.requestGrants("tagger", scope.actions, live).grant("tagger", spec, { expectedRevision: 0 })).toMatchObject({ ok: true });
  });
});

describe("a model save is in the consent epoch before anything awaits after its commit", () => {
  it("a grant whose final write lands right after the save committed does not become active", async () => {
    const { c, spec, grant, w } = await arrange();
    const list = () => original(true);
    const original = w.mailbox.accounts.list;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atListing = new Promise<void>((r) => (reached = r));
    w.mailbox.accounts.list = async () => (reached(), await held, list());
    const granting = grant(spec, 0);
    await atListing;
    // The moment the save has committed, the held final step goes on: its write lands in whatever gap follows the commit.
    let committed = false;
    const set = c.models.settings.set.bind(c.models.settings);
    c.models.settings.set = async (role, config) => void (await set(role, config), (committed = true));
    const get = c.models.settings.get.bind(c.models.settings);
    c.models.settings.get = async (role) => {
      if (committed) {
        release();
        for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      }
      return get(role);
    };
    w.origins.granted.add("https://gen.example.test/*");
    const saved = w.startPage().setup.saveModel("generative", { ...w.defaultGenerative, model: "other" });
    expect(await saved).toMatchObject({ status: "saved" });
    release();
    expect(await granting).toEqual({ ok: false, error: "changed" });
    expect(await c.workflowGrants.read("tagger")).toMatchObject({ state: "inactive" });
  });
});

describe("a switch-off never writes a record that is not there", () => {
  it("a revoke of a workflow with no grant leaves the collection empty", async () => {
    const { c } = await arrange();
    expect(await c.workflowGrants.revoke("tagger", { expectedRevision: 0 })).toMatchObject({ ok: true, changed: false });
    expect(await c.records.listKeys(GRANTS_COLLECTION)).toEqual([]);
  });

  it("a switch-off pass whose listed grant was deleted meanwhile (Clear all) does not recreate it", async () => {
    const { c } = await arrange();
    const listKeys = c.records.listKeys.bind(c.records);
    c.records.listKeys = async (collection, options) => (collection === GRANTS_COLLECTION ? ["deleted-meanwhile"] : listKeys(collection, options));
    await c.workflowGrants.permissionsRemoved({ permissions: ["messagesTags"], origins: [] });
    await c.workflowGrants.started();
    c.records.listKeys = listKeys;
    expect(await c.records.listKeys(GRANTS_COLLECTION)).toEqual([]);
  });
});

describe("round 3: the epoch is re-checked after the last await, and a switch-off is durable", () => {
  it("status: a removal and a re-grant while the live checks are pending give a refusal", async () => {
    const { w, c, spec, grant } = await arrange();
    const granted = await grant(spec, 0);
    if (!granted.ok) throw new Error(granted.error);
    const has = w.origins.has.bind(w.origins);
    let armed = true;
    w.origins.has = async (origin) => {
      if (armed) {
        armed = false;
        // The removal is delivered while this live check waits, and the permission is granted again before it answers.
        w.mailPermissions.granted.delete("messagesTags");
        w.events.removed({ permissions: ["messagesTags"] });
        w.mailPermissions.granted.add("messagesTags");
      }
      return has(origin);
    };
    // The durable switch-off is kept from running, so only the epoch can refuse.
    const listKeys = c.records.listKeys.bind(c.records);
    c.records.listKeys = async (collection, options) => (collection === GRANTS_COLLECTION ? new Promise<string[]>(() => {}) : listKeys(collection, options));
    expect(await c.workflowGrants.status("tagger")).toMatchObject({ active: false, reason: "permission_removed" });
    expect(armed).toBe(false);
  });

  it("status: a user revoke committed while the live checks are pending answers inactive", async () => {
    const { w, c, spec, grant } = await arrange();
    const granted = await grant(spec, 0);
    if (!granted.ok) throw new Error(granted.error);
    const has = w.origins.has.bind(w.origins);
    let armed = true;
    w.origins.has = async (origin) => {
      if (armed) {
        armed = false;
        // Only the record changes: the epoch logs nothing, and every permission still holds.
        expect(await c.workflowGrants.revoke("tagger", { expectedRevision: 1 })).toMatchObject({ ok: true, changed: true, grant: { state: "inactive", revision: 2 } });
      }
      return has(origin);
    };
    expect(await c.workflowGrants.status("tagger")).toMatchObject({ active: false, grant: { approvalId: granted.grant.approvalId } });
    expect(armed).toBe(false);
  });

  // The send path's own re-check after its last await: tests/application/workflow-models-epoch.test.ts (every await of the pre-send check in turn).

  it("a removal during a clear that ends cleanup_incomplete stays switched off after a re-grant and a restart", async () => {
    const w = world();
    w.configure(w.defaultGenerative);
    for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
    w.origins.granted.add(ORIGIN);
    let removeDuringClear = false;
    const registration = () => ({
      id: "tagger",
      workflows: [{ id: "tagger", allowedActions: ["mail_tag"], run: async () => {} }],
      requests: { handle: async (r: Record<string, unknown>, context: import("../../src/application").ModuleRequestContext) => JSON.parse(JSON.stringify(await context.grants.grant("tagger", r.spec as never, { expectedRevision: 0 }))) },
      lifecycle: {
        tagKeys: [TAG],
        // A tag it could not remove: the clear ends cleanup_incomplete (nothing is deleted).
        clearMailEffects: async () => {
          if (removeDuringClear) {
            w.mailPermissions.granted.delete("messagesTags");
            w.events.removed({ permissions: ["messagesTags"] });
            for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
          }
          return { removed: 0, remaining: 1 };
        },
      },
    });
    const c = w.startBackground({ modules: [registration] });
    const spec: GrantSpec = { folders: [ARCHIVE], destination: modelSignature(w.defaultGenerative), tagKey: TAG };
    const granted = (await c.handleModuleMessage({ type: "tbas.module.tagger.grant", id: "g", spec: JSON.parse(JSON.stringify(spec)) }, true)) as GrantOutcome;
    if (!granted.ok) throw new Error(granted.error);
    removeDuringClear = true;
    expect(await w.startPage().link.clearAll({ confirmed: true })).toMatchObject({ status: "cleanup_incomplete" });
    removeDuringClear = false;
    w.mailPermissions.granted.add("messagesTags");
    // A restart: a new background over the same storage (the epoch of the old one is gone).
    const again = w.startBackground({ modules: [registration] });
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
    expect(await again.workflowGrants.status("tagger")).toMatchObject({ active: false, reason: "permission_removed" });
  });
});

describe("round 3: a grant activates only while its request is live", () => {
  it("the final atomic step checks the caller's live(): a grant whose request settled meanwhile stays inactive", async () => {
    const { c, spec, w } = await arrange();
    const list = () => original(true);
    const original = w.mailbox.accounts.list;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    w.mailbox.accounts.list = async () => (await held, list());
    let live = true;
    const granting = c.workflowGrants.grant("tagger", spec, { expectedRevision: 0, tagKeys: [TAG], live: () => live });
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    live = false;
    release();
    expect(await granting).toEqual({ ok: false, error: "cancelled" });
    expect(await c.workflowGrants.read("tagger")).toMatchObject({ state: "inactive" });
  });

  it("the request capability passes its liveness: a grant left un-awaited past its revoked request does not activate", async () => {
    const { c, spec, w } = await arrange();
    const list = () => original(true);
    const original = w.mailbox.accounts.list;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    w.mailbox.accounts.list = async () => (await held, list());
    const scope = c.guarded.interactiveScope();
    const granting = c.modules.requestGrants("tagger", scope.actions, new AbortController().signal).grant("tagger", spec, { expectedRevision: 0 });
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    scope.revoke();
    release();
    expect(await granting).toMatchObject({ ok: false });
    expect(await c.workflowGrants.read("tagger")).toMatchObject({ state: "inactive" });
  });
});

describe("MCP servers a grant names (AC-HARD-2)", () => {
  const entry = (server: unknown, fingerprint: unknown = "fp") => ({ server, fingerprint });
  it.each([
    ["an empty id", [entry("")]],
    ["a duplicate", [entry("files"), entry("files", "fp2")]],
    ["too many", Array.from({ length: GRANT_MAX_MCP_SERVERS + 1 }, (_, i) => entry(`s${i}`))],
    ["an id that is not a string", [entry(7)]],
    ["a list that is not one", entry("files")],
    // The fingerprint the user reviewed is the consent: a server named without it is no request at all.
    ["a bare id, without the reviewed fingerprint", ["files"]],
    ["an empty reviewed fingerprint", [entry("files", "")]],
    ["a reviewed fingerprint that is not a string", [entry("files", 7)]],
  ])("%s: invalid_request, nothing is written", async (_name, mcpServers) => {
    const { c, spec, grant } = await arrange();
    expect(await grant({ ...spec, mcpServers } as unknown as GrantSpec, 0)).toEqual({ ok: false, error: "invalid_request" });
    expect(await c.records.get(GRANTS_COLLECTION, "tagger")).toBeUndefined();
  });

  it("a server that is not configured keeps the grant inactive (mcp_unavailable); with none named the grant binds no server", async () => {
    const { c, spec, grant } = await arrange();
    expect(await grant({ ...spec, mcpServers: [{ server: "files", fingerprint: "fp" }] }, 0)).toEqual({ ok: false, error: "mcp_unavailable" });
    expect(await c.records.get(GRANTS_COLLECTION, "tagger")).toMatchObject({ state: "inactive" });
    const granted = await grant(spec, 1);
    expect(granted).toMatchObject({ ok: true });
    expect(granted.ok && granted.grant.mcp).toBeUndefined();
    expect(await c.workflowGrants.mcpApproval("tagger", "files", "any")).toBeUndefined();
  });

  it("a stored grant with a malformed MCP binding is no grant at all", async () => {
    const { c, spec, grant } = await arrange();
    expect(await grant(spec, 0)).toMatchObject({ ok: true });
    const stored = (await c.records.get(GRANTS_COLLECTION, "tagger")) as Record<string, unknown>;
    await c.records.put(GRANTS_COLLECTION, "tagger", { ...stored, mcp: [{ server: "files", fingerprint: "" }] } as never);
    expect(await c.workflowGrants.read("tagger")).toBeUndefined();
    expect((await c.workflowGrants.status("tagger")).active).toBe(false);
  });
});
