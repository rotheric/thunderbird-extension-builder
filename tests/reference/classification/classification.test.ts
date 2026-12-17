import { testAccounts } from "./rig";
import { describe, expect, it } from "vitest";
import { INDEX_EMBED, MAIL_OPEN, MAIL_READ, MAIL_SEARCH, MAIL_SELECTED, MAIL_SHOW_TAG_FOLDER, MAIL_TAG, MAIL_UNTAG, SEARCH_SEMANTIC, modelSignature } from "../../../src/application";
import { mcpAction } from "../../../src/domain";
import { CACHE_COLLECTION, CLASSIFIER_ALLOWED_ACTIONS, CLASSIFIER_PROMPT_VERSION, CLASSIFIER_TAG_KEY, CLASSIFIER_WORKFLOW_ID, TAGGED_COLLECTION, cacheKey } from "../../../src/reference/classification";
import { refsOf } from "../../application/onboarding-rig";
import { ARCHIVE, GEN_ORIGIN, INBOX, classifierWorld, deliver, enable, quiesce, start, status, tagsOf } from "./rig";
import { CACHE_MAX_AGE_MS } from "../../../src/reference/classification/classifier";

describe("AC-CLS-2: the classifier is off by default", () => {
  it("makes no model call and queues no job for new mail while it was never enabled", async () => {
    const w = classifierWorld();
    const c = start(w);
    await deliver(w, [...w.uids.inbox, ...w.uids.archive]);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
    expect((await c.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID)).toEqual([]);
    expect((await status(c)).settings.enabled).toBe(false);
  });

  it("makes no model call after it was turned off again", async () => {
    const w = classifierWorld();
    const c = start(w);
    expect((await enable(w, c, [ARCHIVE])).ok).toBe(true);
    const off = await c.handleModuleMessage({ type: "tbas.module.classification.disable", id: "d", revision: (await status(c)).settings.revision }, true);
    expect(off).toMatchObject({ ok: true, settings: { enabled: false } });
    await deliver(w, w.uids.archive);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });
});

describe("AC-CLS-1: an in-scope message whose validated answer is matches=true gets the example tag", () => {
  it("tags only the in-scope message the model judged true, in a folder that is not the inbox", async () => {
    const w = classifierWorld();
    const [urgent, plain, garbage] = w.uids.archive as [number, number, number];
    w.mailbox.setText(urgent, "URGENT: please reply today");
    w.mailbox.setText(garbage, "GARBAGE");
    const outOfScope = w.uids.inbox[0]!;
    w.mailbox.setText(outOfScope, "URGENT too, but in the inbox");
    const c = start(w);
    expect(await enable(w, c, [ARCHIVE])).toMatchObject({ ok: true, settings: { enabled: true, folders: [ARCHIVE] } });
    await deliver(w, [urgent, plain, garbage, outOfScope]);
    await quiesce(c);
    expect(tagsOf(w, urgent)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(tagsOf(w, plain)).toEqual([]);
    expect(tagsOf(w, garbage)).toEqual([]);
    expect(tagsOf(w, outOfScope)).toEqual([]);
    // The out-of-scope message was never sent; the invalid answer was asked again once (one re-ask) and then given up.
    expect(w.model.state.items.some((item) => item.includes("in the inbox"))).toBe(false);
    expect(w.model.state.items.filter((item) => item.includes("GARBAGE"))).toHaveLength(2);
  });

  it("asks nothing and tags nothing for a message that moved out of the approved folder before its turn", async () => {
    const w = classifierWorld();
    const urgent = w.uids.archive[0]!;
    w.mailbox.setText(urgent, "URGENT");
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    const [ref] = await deliver(w, [urgent]);
    expect(ref).toBeDefined();
    w.mailbox.moveUid(urgent, "acct", "/Inbox");
    await quiesce(c);
    expect(tagsOf(w, urgent)).toEqual([]);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });
});

describe("AC-CLS-3: results are cached by content hash, prompt version and model", () => {
  it("makes zero model calls for a repeated event of the same message, and still keeps its tag", async () => {
    const w = classifierWorld();
    const urgent = w.uids.archive[0]!;
    w.mailbox.setText(urgent, "URGENT");
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    await deliver(w, w.uids.archive);
    await quiesce(c);
    const first = w.fetchDouble.count(GEN_ORIGIN);
    expect(first).toBe(w.uids.archive.length);
    // Redelivered (the same job) and delivered again as part of another batch (another job): the cache answers both.
    await deliver(w, w.uids.archive);
    await deliver(w, [urgent]);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(first);
    expect(tagsOf(w, urgent)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(await c.records.listKeys(CACHE_COLLECTION)).toHaveLength(w.uids.archive.length);
  });

  it("asks again when the content changed", async () => {
    const w = classifierWorld();
    const uid = w.uids.archive[0]!;
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [uid]);
    await quiesce(c);
    w.mailbox.setText(uid, "URGENT now");
    await deliver(w, [uid, w.uids.archive[1]!]);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(3);
    expect(tagsOf(w, uid)).toEqual([CLASSIFIER_TAG_KEY]);
  });

  it("reuses a cached verdict only while it is younger than the cache's maximum age: an expired one is asked again, a fresh one tags without a call", async () => {
    for (const expired of [true, false]) {
      const w = classifierWorld();
      const [uid, other] = [w.uids.archive[0]!, w.uids.archive[1]!];
      const c = start(w);
      await enable(w, c, [ARCHIVE]);
      await deliver(w, [uid, other]);
      await quiesce(c);
      expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(2);
      // Every stored verdict now says "requires attention", at the time it was stored: only a verdict the job trusts can tag the message.
      for (const key of await c.records.listKeys(CACHE_COLLECTION)) {
        const stored = (await c.records.get(CACHE_COLLECTION, key)) as { at: number };
        await c.records.put(CACHE_COLLECTION, key, { matches: true, at: stored.at });
      }
      if (expired) w.clock.time += CACHE_MAX_AGE_MS + 1;
      await deliver(w, [uid]);
      await quiesce(c);
      // Expired: the model is asked again (it says "no attention") and its fresh verdict decides. Fresh: the cached verdict tags with no call.
      expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(expired ? 3 : 2);
      expect(tagsOf(w, uid)).toEqual(expired ? [] : [CLASSIFIER_TAG_KEY]);
    }
  });

  it("keys differ by content hash, prompt version and every part of the model signature, and carry no mail text", async () => {
    const base = { provider: "openai-compatible" as const, model: "gen-1", endpoint: "https://gen.example.test/v1/chat/completions" };
    const keys = await Promise.all([
      cacheKey("hash-a", base),
      cacheKey("hash-b", base),
      cacheKey("hash-a", { ...base, model: "gen-2" }),
      cacheKey("hash-a", { ...base, endpoint: "https://other.example.test/v1/chat/completions" }),
      cacheKey("hash-a", { ...base, provider: "ollama" }),
    ]);
    expect(new Set(keys).size).toBe(keys.length);
    expect(await cacheKey("hash-a", base)).toBe(keys[0]);
    expect(keys.every((k) => /^[0-9a-f]{64}$/.test(k))).toBe(true);
    expect(CLASSIFIER_PROMPT_VERSION).toMatch(/\S/);
  });
});

describe("AC-CLS-4: the classifier's allow-list holds only mail_tag for its example tag", () => {
  it("declares exactly mail_tag, and its workflow authority denies every other action", async () => {
    const w = classifierWorld();
    const c = start(w);
    expect([...CLASSIFIER_ALLOWED_ACTIONS]).toEqual([MAIL_TAG]);
    expect(c.modules.modules().find((m) => m.id === "classification")?.workflows).toEqual([{ id: CLASSIFIER_WORKFLOW_ID, allowedActions: [MAIL_TAG] }]);
    const actions = c.guarded.forWorkflow(CLASSIFIER_WORKFLOW_ID);
    for (const other of [MAIL_UNTAG, MAIL_READ, MAIL_SEARCH, MAIL_SELECTED, MAIL_OPEN, MAIL_SHOW_TAG_FOLDER, SEARCH_SEMANTIC, INDEX_EMBED, "mail_move", "mail_create_folder", mcpAction("server", "tool")]) {
      expect(actions.decide(other), other).toBe("deny");
    }
    // Tagging itself is allowed only under the restriction of one approved delivery (S21): its tag and its messages.
    expect(actions.decide(MAIL_TAG)).toBe("deny");
    const approved = c.guarded.workflowScope(CLASSIFIER_WORKFLOW_ID, { tagKey: CLASSIFIER_TAG_KEY, refs: [], current: async () => true }).actions;
    expect(approved.decide(MAIL_TAG)).toBe("allow");
    expect(approved.decide(MAIL_UNTAG)).toBe("deny");
  });

  it("lets the approved delivery add only the example tag to only the approved message", async () => {
    const w = classifierWorld();
    const [mine, other] = w.uids.archive as [number, number];
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    const { grant } = await c.workflowGrants.status(CLASSIFIER_WORKFLOW_ID);
    const refs = await (await import("../../application/onboarding-rig")).refsOf(w, [mine, other]);
    const outcomes = await c.workflowModels.run({ workflowId: CLASSIFIER_WORKFLOW_ID, approvalId: grant!.approvalId, refs: [refs[0]!], signal: new AbortController().signal }, async ({ actions }) => [
      await actions.mail.addTag([refs[0]!], "tbas_result"),
      await actions.mail.addTag([refs[1]!], CLASSIFIER_TAG_KEY),
      await actions.mail.removeTag([refs[0]!], CLASSIFIER_TAG_KEY),
      await actions.mail.showTagFolder(CLASSIFIER_TAG_KEY),
      await actions.mail.addTag([refs[0]!], CLASSIFIER_TAG_KEY),
    ]);
    expect(outcomes.map((o) => o.status)).toEqual(["denied", "denied", "denied", "denied", "ok"]);
    expect(tagsOf(w, mine)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(tagsOf(w, other)).toEqual([]);
  });
});

describe("approval binding", () => {
  it("refuses an Enable for a model other than the configured one, a stale revision and an unknown folder", async () => {
    const w = classifierWorld();
    const c = start(w);
    const revision = (await status(c)).settings.revision;
    const send = (extra: Record<string, unknown>) => c.handleModuleMessage({ type: "tbas.module.classification.enable", id: "e", accounts: testAccounts([ARCHIVE]), destination: modelSignature(w.defaultGenerative), revision, ...extra }, true);
    expect(await send({ destination: { ...modelSignature(w.defaultGenerative), model: "another" } })).toEqual({ ok: false, error: "changed" });
    expect(await send({ revision: revision + 5 })).toEqual({ ok: false, error: "stale" });
    expect(await send({ accounts: testAccounts([{ accountId: "acct", path: "/Nowhere" }]) })).toEqual({ ok: false, error: "unknown_folder" });
    expect(await send({ accounts: [] })).toEqual({ ok: false, error: "invalid_request" });
    expect(await c.handleModuleMessage({ type: "tbas.module.classification.enable", id: "x", accounts: testAccounts([ARCHIVE]) }, false)).toEqual({ ok: false, error: "forbidden" });
    expect((await status(c)).settings.enabled).toBe(false);
  });

  it("sends nothing for a delivery that arrived before the model changed", async () => {
    const w = classifierWorld();
    const c = start(w);
    await enable(w, c, [ARCHIVE, INBOX]);
    w.configure({ ...w.defaultGenerative, model: "gen-2" });
    await deliver(w, w.uids.archive);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });

  it("switches itself off with a reason when the tag permissions were removed", async () => {
    const w = classifierWorld();
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    w.mailPermissions.granted.delete("messagesUpdate");
    await deliver(w, w.uids.archive);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
    expect((await status(c)).settings).toMatchObject({ enabled: false, disabledReason: "permission_removed" });
  });
});

describe("the classifier's structured output exercises object allOf branches", () => {
  it("has no native Anthropic form, so it runs as prompt+validate; on these samples the parse accepts exactly what the schema accepts, and cuts a long reason", async () => {
    const { anthropicSchema } = await import("../../../src/adapters/pi/payload");
    const { createJsonSchemaValidator } = await import("../../../src/adapters/pi");
    const { CLASSIFIER_JSON_SCHEMA, classifierSchema } = await import("../../../src/reference/classification");
    expect(anthropicSchema(CLASSIFIER_JSON_SCHEMA as never)).toBeUndefined();
    const validator = createJsonSchemaValidator();
    const samples: unknown[] = [
      { matches: true, reason: "asks for a reply" },
      { matches: false, reason: "" },
      { matches: "yes", reason: "x" },
      { matches: true },
      { reason: "x" },
      { matches: true, reason: "x", extra: 1 },
      [],
      null,
    ];
    for (const sample of samples) {
      const schemaSays = validator.validate(CLASSIFIER_JSON_SCHEMA as never, sample).ok;
      expect(classifierSchema.parse(sample).ok, JSON.stringify(sample)).toBe(schemaSays);
    }
    // The schema does not limit the reason; the parse keeps 300 characters of it (a presentation bound, never a re-ask).
    const long = { matches: true, reason: "r".repeat(301) };
    expect(validator.validate(CLASSIFIER_JSON_SCHEMA as never, long).ok).toBe(true);
    expect(classifierSchema.parse(long)).toEqual({ ok: true, value: { matches: true, reason: "r".repeat(300) } });
  });
});

describe("approval binding: an automatic switch-off never undoes a newer approval", () => {
  it("a lost-permission switch-off of an older delivery leaves alone the approval the user gave again after re-granting", async () => {
    const w = classifierWorld();
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    const has = w.mailPermissions.has.bind(w.mailPermissions);
    let armed = true;
    // The job reads the tag permission as removed; before it writes the switch-off the user grants the permission again and re-enables.
    w.mailPermissions.has = async (p: string[]) => {
      if (!armed) return has(p);
      armed = false;
      expect((await enable(w, c, [ARCHIVE])).ok).toBe(true);
      return false;
    };
    await deliver(w, w.uids.archive);
    await quiesce(c);
    expect(armed).toBe(false);
    const after = (await status(c)).settings;
    expect(after.enabled).toBe(true);
    expect(after.disabledReason).toBeUndefined();
  });
});

describe("approval binding: a changed generative model switches the classifier off", () => {
  const gen2 = (w: ReturnType<typeof classifierWorld>) => ({ ...w.defaultGenerative, model: "gen-2" });

  it("a model save through the settings switches an approval for the old model off with model_changed, and status shows it off", async () => {
    const w = classifierWorld();
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    expect(await w.startPage().setup.saveModel("generative", gen2(w))).toMatchObject({ status: "saved" });
    const shown = await status(c);
    expect(shown.settings).toMatchObject({ enabled: false, disabledReason: "model_changed" });
    expect(shown.destination.signature).toEqual(modelSignature(gen2(w)));
    // Stored, not only shown: new mail is not even queued, and the listener no longer needs all folders.
    await deliver(w, w.uids.archive);
    await quiesce(c);
    expect((await c.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID)).toEqual([]);
    expect(w.newMail.registrations.at(-1)).toBe(false);
    // Enabling again for the model now configured works, and a save of that same model leaves the new approval alone.
    const again = await c.handleModuleMessage({ type: "tbas.module.classification.enable", id: "e2", accounts: testAccounts([ARCHIVE]), destination: modelSignature(gen2(w)), revision: shown.settings.revision }, true);
    expect(again).toMatchObject({ ok: true, settings: { enabled: true } });
    expect(await w.startPage().setup.saveModel("generative", gen2(w))).toMatchObject({ status: "saved" });
    expect((await status(c)).settings).toMatchObject({ enabled: true });
  });

  it("model changes logged before a grant (save B, save C, enable for C) leave that grant alone", async () => {
    const w = classifierWorld();
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    const genB = { ...w.defaultGenerative, model: "gen-b" };
    const genC = { ...w.defaultGenerative, model: "gen-c" };
    const page = w.startPage();
    expect(await page.setup.saveModel("generative", genB)).toMatchObject({ status: "saved" });
    expect(await page.setup.saveModel("generative", genC)).toMatchObject({ status: "saved" });
    const revision = (await status(c)).settings.revision;
    expect(await c.handleModuleMessage({ type: "tbas.module.classification.enable", id: "ec", accounts: testAccounts([ARCHIVE]), destination: modelSignature(genC), revision }, true)).toMatchObject({ ok: true });
    // A save of that same model C again is logged too, and leaves the grant for C alone.
    expect(await page.setup.saveModel("generative", genC)).toMatchObject({ status: "saved" });
    expect((await status(c)).settings).toMatchObject({ enabled: true, revision: revision + 1 });
    expect((await status(c)).settings.disabledReason).toBeUndefined();
  });

  it("a model removal switches it off too", async () => {
    const w = classifierWorld();
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    expect(await w.startPage().setup.removeModel("generative", modelSignature(w.defaultGenerative))).toMatchObject({ status: "removed" });
    expect((await status(c)).settings).toMatchObject({ enabled: false, disabledReason: "model_changed" });
  });

  it("status never presents a destination other than the approved one as active, even when the configuration changed outside the settings", async () => {
    const w = classifierWorld();
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    w.configure(gen2(w));
    expect((await status(c)).settings).toMatchObject({ enabled: false, disabledReason: "model_changed" });
  });
});

describe("one message's failure is that message's outcome", () => {
  it("a message that cannot be read is skipped and logged, and the others of its batch are classified and tagged", async () => {
    const w = classifierWorld();
    const [broken, urgent, plain] = w.uids.archive as [number, number, number];
    w.mailbox.setText(broken, "BROKEN");
    w.mailbox.setText(urgent, "URGENT");
    const messages = new Proxy(w.mailbox.messages, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver) as unknown;
        if (key !== "getFull") return value;
        return async (id: number) => {
          const full = await (value as (id: number) => Promise<unknown>)(id);
          if (JSON.stringify(full).includes("BROKEN")) throw new Error("the message store failed");
          return full;
        };
      },
    });
    const mailApi = new Proxy(w.mailbox, { get: (target, key, receiver) => (key === "messages" ? messages : Reflect.get(target, key, receiver)) });
    const c = start(w, { mailApi: mailApi as never });
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [broken, urgent, plain]);
    await quiesce(c);
    expect(tagsOf(w, urgent)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(tagsOf(w, broken)).toEqual([]);
    expect(w.model.state.calls).toBe(2);
    const [job] = (await c.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID);
    expect(job).toMatchObject({ status: "done", counts: { processed: 3, skipped: 1, embedded: 2 } });
    expect(w.log.lines.some((l) => JSON.parse(l).message === "a message was not classified")).toBe(true);
  });
});

describe("Enable and Turn off answer once the approval is committed", () => {
  it("answers ok when the new-mail listener is lost while its folder option is updated; it is registered again at once", async () => {
    const w = classifierWorld();
    const c = start(w);
    await quiesce(c);
    const update = w.newMail.update.bind(w.newMail);
    // As the adapter does when re-adding the listener fails and so does restoring it (AC-CONS-16): no registration is left, and it throws.
    const failing = () => {
      w.newMail.subscriptions.pop();
      throw new Error("the listener could not be re-registered");
    };
    w.newMail.update = failing;
    expect(await enable(w, c, [INBOX, ARCHIVE])).toMatchObject({ ok: true, settings: { enabled: true } });
    // C3: the dispatcher retries at once (a bounded number of times) and subscribes again, with the union of now (all folders: the archive is
    // not an inbox), with no wake, grant or approval change needed.
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    expect(w.newMail.subscriptions).toHaveLength(1);
    w.newMail.update = update;
    expect(w.newMail.registrations.at(-1)).toBe(true);
    w.newMail.update = failing;
    const off = await c.handleModuleMessage({ type: "tbas.module.classification.disable", id: "d", revision: (await status(c)).settings.revision }, true);
    expect(off).toMatchObject({ ok: true, settings: { enabled: false } });
    expect(w.log.lines.filter((l) => JSON.parse(l).message === "new mail listener lost while re-registering; subscribing again on the next refresh")).toHaveLength(2);
  });
});

describe("AC-SEC-5: Clear all local data removes the classifier's tags", () => {
  const tagged = async () => {
    const w = classifierWorld();
    const [urgent, plain] = w.uids.archive as [number, number];
    w.mailbox.setText(urgent, "URGENT");
    w.mailbox.setTags(plain, ["$label1"]);
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [urgent, plain]);
    await quiesce(c);
    expect(tagsOf(w, urgent)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(await c.records.listKeys(TAGGED_COLLECTION)).toHaveLength(1);
    return { w, c, urgent, plain };
  };

  it("removes the example tag from every message the classifier tagged, and touches no other tag", async () => {
    const { w, c, urgent, plain } = await tagged();
    expect(await w.startPage().link.clearAll({ confirmed: true })).toMatchObject({ status: "cleared", tagsLeft: 0 });
    expect(tagsOf(w, urgent)).toEqual([]);
    expect(tagsOf(w, plain)).toEqual(["$label1"]);
    expect(await c.records.listKeys(TAGGED_COLLECTION)).toEqual([]);
  });

  it("a tag it cannot remove stops the clear before anything is deleted; a forced clear goes on and says it was left", async () => {
    const { w, c, urgent } = await tagged();
    w.mailPermissions.granted.delete("messagesUpdate");
    const page = w.startPage();
    expect(await page.link.clearAll({ confirmed: true })).toMatchObject({ status: "cleanup_incomplete" });
    expect(await c.records.listKeys(TAGGED_COLLECTION)).toHaveLength(1);
    // Nothing was deleted: the approval is still stored (status shows it off while the tag permission is missing).
    expect(await c.workflowGrants.read("classification")).toMatchObject({ state: "active" });
    expect(await page.link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared", tagsLeft: 1 });
    expect(tagsOf(w, urgent)).toEqual([CLASSIFIER_TAG_KEY]);
  });
});

describe("AC-SEC-5: a tag write already on its way when Clear all starts is settled before the cleanup", () => {
  it("the cleanup runs after the in-flight addTag landed, so no classifier tag is left behind", async () => {
    const w = classifierWorld();
    const urgent = w.uids.archive[0]!;
    w.mailbox.setText(urgent, "URGENT");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const entered = new Promise<void>((r) => (reached = r));
    let holdNext = true;
    const messages = new Proxy(w.mailbox.messages, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver) as (...a: unknown[]) => Promise<unknown>;
        if (key !== "update") return value;
        return async (...args: unknown[]) => {
          if (holdNext) {
            // Only the classifier's own write is held: it has reached the mail API and cannot be called back.
            holdNext = false;
            reached();
            await gate;
          }
          return value(...args);
        };
      },
    });
    const c = start(w, { mailApi: new Proxy(w.mailbox, { get: (t, k, r) => (k === "messages" ? messages : Reflect.get(t, k, r)) }) as never });
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [urgent]);
    await entered;
    let settled = false;
    const clearing = w.startPage().link.clearAll({ confirmed: true }).finally(() => (settled = true));
    for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 1));
    // The clear waits for the write that is on its way rather than cleaning up before it lands.
    expect(settled).toBe(false);
    release();
    expect(await clearing).toMatchObject({ status: "cleared", tagsLeft: 0 });
    expect(tagsOf(w, urgent)).toEqual([]);
  });
});

describe("AC-SEC-5: the classifier's tag cleanup falls back to one message at a time when a chunk is refused", () => {
  it("drops the entry of a deleted message, keeps and counts an ambiguous one, and removes the rest", async () => {
    const w = classifierWorld();
    const [gone, twin, fine] = w.uids.archive as [number, number, number];
    for (const uid of [gone, twin, fine]) w.mailbox.setText(uid, `URGENT ${uid}`);
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [gone, twin, fine]);
    await quiesce(c);
    expect(await c.records.listKeys(TAGGED_COLLECTION)).toHaveLength(3);
    // Tagged concurrently in one batch, the very first time the tag is used: every one of them carries it.
    for (const uid of [gone, twin, fine]) expect(tagsOf(w, uid)).toEqual([CLASSIFIER_TAG_KEY]);
    w.mailbox.delete(gone);
    w.mailbox.copy(twin, "acct", "/Archive"); // the same Message-ID and fingerprint twice in one folder: ambiguous
    const page = w.startPage();
    const incomplete = await page.link.clearAll({ confirmed: true });
    expect(incomplete).toMatchObject({ status: "cleanup_incomplete" });
    expect((incomplete as { message: string }).message).toMatch(/^1 result tag/);
    const left = await Promise.all((await c.records.listKeys(TAGGED_COLLECTION)).map((k) => c.records.get(TAGGED_COLLECTION, k)));
    expect(left.map((e) => (e as { ref: { messageId: string } }).ref.messageId)).toEqual([(await refsOf(w, [twin]))[0]!.messageId]);
    expect(tagsOf(w, fine)).toEqual([]);
    expect(tagsOf(w, twin)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(await page.link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared", tagsLeft: 1 });
    expect(tagsOf(w, twin)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(await c.records.listKeys(TAGGED_COLLECTION)).toEqual([]);
  });
});
