// Switching an account off stops its index jobs as `account_inactive` (not `aborted`), leaves other accounts' jobs running, and switching it
// back on resumes them from their checkpoint.
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { MODEL_SETTINGS_KEYS } from "../../src/application";
import { compose, type Composition } from "../../src/composition";
import type { ModelConfig } from "../../src/domain";
import { countingFetch } from "../adapters/models/fetch-double";
import { PROVIDERS } from "../adapters/models/providers";
import { allowAllOrigins } from "../doubles/origins";
import { FakeAlarms, FakeClock, ScriptedConfirmation } from "../doubles/ports";
import { FakeMailbox } from "../doubles/mailbox";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { BODY_SENTINEL, fakeVector, grantAll } from "./index-rig";

const generative: ModelConfig = { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "gen-1", apiKey: "sk-gen" };
const embedding: ModelConfig = { provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "emb-1", apiKey: "sk-emb", dimensions: 4 };

function world(opts: { failEmbeds?: boolean } = {}) {
  const mailbox = new FakeMailbox().addAccount("a").addFolder("a", "/Inbox").addAccount("b").addFolder("b", "/Inbox");
  for (const account of ["a", "b"]) {
    for (let i = 1; i <= 3; i++) mailbox.add(account, "/Inbox", { headerMessageId: `${account}${i}@x.test`, date: Date.UTC(2026, 10, i), author: "A <a@x.test>", subject: `${account} ${i}`, size: 100 + i, text: `Body ${account} ${i} ${BODY_SENTINEL}` });
  }
  const settingsStorage = new MemorySettingsStorage(["a", "b"]);
  settingsStorage.data.set(MODEL_SETTINGS_KEYS.generative, generative);
  settingsStorage.data.set(MODEL_SETTINGS_KEYS.embedding, embedding);
  // Embeds of account "a" wait for `release` (or their abort); the rest answer at once.
  let release: () => void = () => undefined;
  let held = new Promise<void>((resolve) => { release = resolve; });
  let holding = false;
  const reply = (texts: string[]) => new Response(JSON.stringify({ object: "list", data: texts.map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });
  const fetchDouble = countingFetch({
    "https://gen.example.test": () => PROVIDERS.find((p) => p.name === "openai-compatible")!.chat(),
    "https://emb.example.test": async (request, signal) => {
      const texts = request.body.input as string[];
      if (opts.failEmbeds) return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });
      if (holding && texts.some((t) => t.includes("Body a"))) {
        await new Promise<void>((resolve, reject) => {
          void held.then(resolve);
          signal?.addEventListener("abort", () => reject(signal.reason ?? new DOMException("aborted", "AbortError")), { once: true });
        });
      }
      return reply(texts);
    },
  });
  const c = compose({ alarms: new FakeAlarms(new Map(), new FakeClock()), clock: new FakeClock(), indexedDB: new IDBFactory(), keyRange: IDBKeyRange, mailApi: mailbox, settingsStorage, fetch: fetchDouble.fetch, origins: allowAllOrigins, permissions: grantAll, confirmation: new ScriptedConfirmation(true), sleep: async () => {}, indexBatchSize: 1 });
  return {
    c,
    hold: () => { holding = true; held = new Promise<void>((resolve) => { release = resolve; }); },
    release: () => { holding = false; release(); },
    toggle: (id: string, active: boolean) => c.handleSetupMessage({ type: "tbas.setup.account-active", id, active }, true),
    fetchDouble,
  };
}

const settle = async (c: Composition) => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  await c.jobs.idle();
};
const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 200 && !(await check()); i++) await new Promise((r) => setTimeout(r, 0));
};

describe("account activation and index jobs", () => {
  it("switching an account off stops its job resumably; switching it on resumes it, and the other account's job is untouched", async () => {
    const w = world();
    w.hold();
    const a = await w.c.indexing.start({ scope: { accountIds: ["a"] } }, w.c.guarded.interactive());
    const b = await w.c.indexing.start({ scope: { accountIds: ["b"] } }, w.c.guarded.interactive());
    if (a.status !== "started" || b.status !== "started") throw new Error(`not started: ${a.status} ${b.status}`);
    await until(async () => w.fetchDouble.requests.some((r) => (r.body.input as string[] | undefined)?.some((t) => t.includes("Body a")) ?? false));

    expect(await w.toggle("a", false)).toEqual({ ok: true });
    await settle(w.c);
    expect(await w.c.jobs.get(a.job.id)).toMatchObject({ status: "failed", failure: { kind: "account_inactive" } });
    expect(await w.c.jobs.get(b.job.id)).toMatchObject({ status: "done" });

    w.release();
    expect(await w.toggle("a", true)).toEqual({ ok: true });
    await until(async () => (await w.c.jobs.get(a.job.id))?.status === "done");
    await settle(w.c);
    expect(await w.c.jobs.get(a.job.id)).toMatchObject({ status: "done", counts: { processed: 3 } });
  });

  it("a job that failed for another reason is not resumed by reactivation", async () => {
    const w = world({ failEmbeds: true });
    const started = await w.c.indexing.start({ scope: { accountIds: ["a"] } }, w.c.guarded.interactive());
    if (started.status !== "started") throw new Error(started.status);
    await settle(w.c);
    const failed = await w.c.jobs.get(started.job.id);
    expect(failed?.status).toBe("failed");
    expect(failed?.failure?.kind).not.toBe("account_inactive");
    expect(await w.toggle("a", false)).toEqual({ ok: true });
    expect(await w.toggle("a", true)).toEqual({ ok: true });
    await settle(w.c);
    expect(await w.c.jobs.get(started.job.id)).toMatchObject({ status: "failed", failure: failed!.failure! });
  });

  it("a scope of folder paths only keeps running while an unrelated account is switched off", async () => {
    const w = world();
    w.hold();
    const started = await w.c.indexing.start({ scope: { folderPaths: ["/Inbox"] } }, w.c.guarded.interactive());
    if (started.status !== "started") throw new Error(started.status);
    await until(async () => w.fetchDouble.requests.some((r) => (r.body.input as string[] | undefined)?.some((t) => t.includes("Body a")) ?? false));
    expect(await w.toggle("b", false)).toEqual({ ok: true });
    w.release();
    await until(async () => (await w.c.jobs.get(started.job.id))?.status !== "running" && (await w.c.jobs.get(started.job.id))?.status !== "queued");
    await settle(w.c);
    expect(await w.c.jobs.get(started.job.id)).toMatchObject({ status: "done" });
  });
});
