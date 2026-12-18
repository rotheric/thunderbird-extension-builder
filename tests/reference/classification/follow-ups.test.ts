import { testAccounts } from "./rig";
// S25 (AC-CONS-17): the S12 follow-ups of the classifier, each closed with its own test. Tag cleanup groups the ledger in linear time; the settings
// view enforces and explains the 50-folder limit; Enable re-checks after its commit that every chosen folder still exists; old cached verdicts are
// pruned when the background starts. S13 (S26 carry-over): Enable answers from the grant's outcome, not from what follows its commit.
import { describe, expect, it } from "vitest";
import { modelSignature, type BackgroundAccess, type GrantStatus, type ModuleRequestContext } from "../../../src/application";
import type { MailAccess } from "../../../src/domain";
import { CACHE_COLLECTION, CLASSIFIER_MAX_FOLDERS, CLASSIFIER_TAG_KEY, CLASSIFIER_WORKFLOW_ID, TAGGED_COLLECTION } from "../../../src/reference/classification";
import { FOLLOW_NEW_MAIL_WAIT_MS, classificationRequests } from "../../../src/reference/classification/requests";
import { capturingLogger } from "../../doubles/projection";
import { MAINTENANCE_COLLECTION, PRUNE_INTERVAL_MS, pruneVerdictCache } from "../../../src/reference/classification/maintenance";
import { CACHE_MAX_AGE_MS, groupByTag } from "../../../src/reference/classification/classifier";
import { ARCHIVE, GEN_ORIGIN, INBOX, classifierWorld, deliver, enable, quiesce, start, status, tagsOf } from "./rig";

describe("tag cleanup groups the ledger by tag in linear time", () => {
  it("groups 60 000 entries under one tag well within a second, keeping their order", () => {
    const entries = Array.from({ length: 60_000 }, (_, i) => ({ key: `k${i}`, tagKey: i % 1000 === 0 ? "tbas_other" : "tbas_attention" }));
    const started = performance.now();
    const groups = groupByTag(entries);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(1_000);
    expect(groups.get("tbas_other")).toHaveLength(60);
    expect(groups.get("tbas_attention")).toHaveLength(59_940);
    expect(groups.get("tbas_attention")![0]!.key).toBe("k1");
    expect(groups.get("tbas_attention")!.at(-1)!.key).toBe("k59999");
  });
});

describe("Enable with more folders than one approval may cover", () => {
  it("is answered too_many_folders (not the misleading invalid_request), and nothing is stored", async () => {
    const w = classifierWorld();
    for (let i = 0; i < CLASSIFIER_MAX_FOLDERS; i++) w.mailbox.addFolder("acct", `/Project ${i}`);
    const c = start(w);
    const folders = [ARCHIVE, ...Array.from({ length: CLASSIFIER_MAX_FOLDERS }, (_, i) => ({ accountId: "acct", path: `/Project ${i}` }))];
    expect(await enable(w, c, folders)).toEqual({ ok: false, error: "too_many_folders" });
    expect((await status(c)).settings.enabled).toBe(false);
  });
});

describe("Enable re-checks after its commit that every chosen folder still exists", () => {
  it("a folder deleted while Enable awaited: Enable answers unknown_folder, the approval is stored off, and a folder created again at that path is not covered", async () => {
    const w = classifierWorld();
    const shown = await status(start(w));
    // The folder is deleted right after Enable listed the folders (its pre-commit check saw it).
    let armed = true;
    const accounts = new Proxy(w.mailbox.accounts, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver) as (...a: unknown[]) => Promise<unknown>;
        return typeof value !== "function" ? value : async (...args: unknown[]) => {
          const result = await value.apply(target, args);
          if (armed) {
            armed = false;
            w.mailbox.removeFolder("acct", "/Archive");
          }
          return result;
        };
      },
    });
    const c = start(w, { mailApi: new Proxy(w.mailbox, { get: (t, k, r) => (k === "accounts" ? accounts : Reflect.get(t, k, r)) }) as never });
    const answer = await c.handleModuleMessage({ type: "tbas.module.classification.enable", id: "e", accounts: testAccounts([ARCHIVE]), destination: modelSignature(w.defaultGenerative), revision: shown.settings.revision }, true);
    expect(armed).toBe(false);
    expect(answer).toEqual({ ok: false, error: "unknown_folder" });
    // The host's final step lists the folders again: the grant never became active (and no reason: it was never on).
    expect(await c.workflowGrants.read("classification")).toMatchObject({ state: "inactive" });
    expect((await c.workflowGrants.read("classification")) as object).not.toHaveProperty("reason");
    expect((await status(c)).settings).toMatchObject({ enabled: false });
    // A folder created at the same path later is a new folder: new mail there is not classified.
    w.mailbox.addFolder("acct", "/Archive");
    const uid = w.mailbox.add("acct", "/Archive", { headerMessageId: "new@example.test", date: Date.UTC(2026, 11, 16), author: "a@example.test", subject: "URGENT", size: 1, text: "URGENT" });
    await deliver(w, [uid]);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });
});

describe("the result cache is pruned by age when the background starts", () => {
  it("drops verdicts older than the maximum age and damaged entries, and keeps recent ones", async () => {
    const w = classifierWorld();
    const first = start(w);
    await quiesce(first);
    // The first start pruned (an empty cache): the next pruning is due a day later.
    w.clock.time += PRUNE_INTERVAL_MS;
    const now = w.clock.now();
    await first.records.put(CACHE_COLLECTION, "old", { matches: true, at: now - CACHE_MAX_AGE_MS - 1 });
    await first.records.put(CACHE_COLLECTION, "edge", { matches: false, at: now - CACHE_MAX_AGE_MS });
    await first.records.put(CACHE_COLLECTION, "recent", { matches: true, at: now - 1_000 });
    await first.records.put(CACHE_COLLECTION, "damaged", { matches: true });
    const c = start(w);
    await quiesce(c);
    expect((await c.records.listKeys(CACHE_COLLECTION)).sort()).toEqual(["edge", "recent"]);
  });
});

describe("the cache is pruned at most once a day, each entry by an atomic compare-and-delete", () => {
  it("a start within a day of the last pruning deletes nothing; one a day later does", async () => {
    const w = classifierWorld();
    const c = start(w);
    await quiesce(c);
    expect(await c.records.get(MAINTENANCE_COLLECTION, "lastPrunedAt")).toEqual({ at: w.clock.now() });
    await c.records.put(CACHE_COLLECTION, "old", { matches: true, at: w.clock.now() - CACHE_MAX_AGE_MS - 1 });
    const deps = { records: c.records, clock: w.clock, logger: w.log.logger };
    w.clock.time += PRUNE_INTERVAL_MS - 1;
    expect(await pruneVerdictCache(deps)).toBe(0);
    expect(await c.records.listKeys(CACHE_COLLECTION)).toEqual(["old"]);
    w.clock.time += 1;
    expect(await pruneVerdictCache(deps)).toBe(1);
    expect(await c.records.listKeys(CACHE_COLLECTION)).toEqual([]);
  });

  it("keeps an entry stored again (fresh) between the listing and its deletion", async () => {
    const w = classifierWorld();
    const c = start(w);
    await quiesce(c);
    w.clock.time += PRUNE_INTERVAL_MS;
    await c.records.put(CACHE_COLLECTION, "k", { matches: true, at: w.clock.now() - CACHE_MAX_AGE_MS - 1 });
    const listKeys = c.records.listKeys.bind(c.records);
    const records = {
      ...c.records,
      get: c.records.get.bind(c.records),
      put: c.records.put.bind(c.records),
      deleteIf: c.records.deleteIf.bind(c.records),
      listKeys: async (collection: string) => {
        const keys = await listKeys(collection);
        // A classification stores a fresh verdict under the same key after the listing.
        await c.records.put(CACHE_COLLECTION, "k", { matches: false, at: w.clock.now() });
        return keys;
      },
    } as typeof c.records;
    expect(await pruneVerdictCache({ records, clock: w.clock, logger: w.log.logger })).toBe(0);
    expect(await c.records.get(CACHE_COLLECTION, "k")).toEqual({ matches: false, at: w.clock.now() });
  });
});

describe("Enable answers from the grant's outcome (S26 carry-over)", () => {
  const destination = { provider: "openai-compatible" as const, model: "gen-1", endpoint: "https://gen.example.test/v1" };
  const grant = { workflowId: CLASSIFIER_WORKFLOW_ID, approvalId: "a-1", revision: 1, state: "active" as const, folders: [ARCHIVE], destination, tagKey: CLASSIFIER_TAG_KEY };
  const never = <T>() => new Promise<T>(() => {});
  /** A classifier whose post-commit work never finishes: the listener refresh stalls, and so would any read of the grant after the commit. */
  function stalled() {
    const calls = { newMailChanged: 0, status: 0 };
    const background = {
      request: never, submitJob: never, runModels: never,
      modelDestination: async () => ({ signature: destination, text: "gen-1", permitted: true }),
      newMailChanged: () => (calls.newMailChanged++, never<void>()),
      grants: { status: () => (calls.status++, never<GrantStatus>()), revoke: async () => ({ ok: true as const, changed: true, grant: { ...grant, state: "inactive" as const, revision: 2 } }) },
    } as unknown as BackgroundAccess;
    const handler = classificationRequests({ mail: { listFolders: async () => [{ ...ARCHIVE, name: "Archive" }] } as unknown as MailAccess, projection: { isEnabled: async () => true }, background, logger: capturingLogger().logger });
    const context = { actions: { isLive: () => true }, signal: new AbortController().signal, grants: { grant: async () => ({ ok: true as const, grant }) } } as unknown as ModuleRequestContext;
    return { handler, context, calls };
  }

  it("a stalled newMailChanged still yields ok with the settings on, well within the request deadline, from the outcome alone", async () => {
    const { handler, context, calls } = stalled();
    const started = Date.now();
    const answer = await handler.handle({ type: "enable", accounts: testAccounts([ARCHIVE]), destination, revision: 0 }, context);
    expect(answer).toEqual({ ok: true, changed: true, settings: { approvalId: grant.approvalId, accounts: [], enabled: true, revision: 1, folders: [ARCHIVE], tagKey: CLASSIFIER_TAG_KEY } });
    expect(Date.now() - started).toBeLessThan(FOLLOW_NEW_MAIL_WAIT_MS + 1_000);
    // The refresh was asked for (and goes on by itself); no read of the grant after the commit decided the answer.
    expect(calls).toEqual({ newMailChanged: 1, status: 0 });
  });

  it("Disable likewise answers from the revoke outcome while the refresh and any read of the grant stall", async () => {
    const { handler, context, calls } = stalled();
    const started = Date.now();
    const answer = await handler.handle({ type: "disable", revision: 1 }, context);
    expect(answer).toEqual({ ok: true, changed: true, settings: { accounts: [], enabled: false, revision: 2, folders: [ARCHIVE], tagKey: CLASSIFIER_TAG_KEY } });
    expect(Date.now() - started).toBeLessThan(FOLLOW_NEW_MAIL_WAIT_MS + 1_000);
    expect(calls).toEqual({ newMailChanged: 1, status: 0 });
  });
});

describe("the tag ledger follows a tagged message the user moved", () => {
  it("tagged in the inbox, then archived: Clear all removes the tag where the message is now and completes", async () => {
    const w = classifierWorld();
    const urgent = w.uids.inbox[0]!;
    w.mailbox.setText(urgent, "URGENT");
    const c = start(w);
    await enable(w, c, [INBOX]);
    await deliver(w, [urgent]);
    await quiesce(c);
    expect(tagsOf(w, urgent)).toEqual([CLASSIFIER_TAG_KEY]);
    w.mailbox.moveUid(urgent, "acct", "/Archive");
    expect(await w.startPage().link.clearAll({ confirmed: true })).toMatchObject({ status: "cleared", tagsLeft: 0 });
    expect(tagsOf(w, urgent)).toEqual([]);
    expect(await c.records.listKeys(TAGGED_COLLECTION)).toEqual([]);
  });
});
