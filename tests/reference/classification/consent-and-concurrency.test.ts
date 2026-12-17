import { testAccounts } from "./rig";
// The classifier's approval under permission changes, and its work under concurrency: a permission removed while idle switches it off for
// good (AC-PERM-2), a cancel or Clear all waits for every in-flight tag write of a batch, a write whose outcome is unknown keeps its ledger entry
// and stops Clear all (AC-SEC-5), concurrent identical messages share one model call (AC-CLS-3), and a redelivery in another order or with refreshed
// numeric ids is the same job.
import { describe, expect, it } from "vitest";
import { modelSignature } from "../../../src/application";
import { TagAuthorizationError, type NewMailEvent } from "../../../src/domain";
import { CLASSIFIER_TAG_KEY, CLASSIFIER_WORKFLOW_ID, TAGGED_COLLECTION } from "../../../src/reference/classification";
import { SHARED_WAIT_LOG } from "../../../src/reference/classification/classifier";
import type { RecordedRequest } from "../../adapters/pi/recorded";
import { refsOf } from "../../application/onboarding-rig";
import { ARCHIVE, GEN_ORIGIN, classifierWorld, deliver, enable, itemOf, quiesce, start, status, tagsOf, textReply, type ClassifierWorld } from "./rig";

const tick = (ms = 1) => new Promise((r) => setTimeout(r, ms));

/** The mail API with `messages.<method>` replaced by `wrap(original)`. */
function wrapped(w: ClassifierWorld, method: "update" | "getFull" | "query", wrap: (original: (...a: unknown[]) => Promise<unknown>) => (...a: unknown[]) => Promise<unknown>) {
  const messages = new Proxy(w.mailbox.messages, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as (...a: unknown[]) => Promise<unknown>;
      return key === method ? wrap(value.bind(target)) : value;
    },
  });
  return new Proxy(w.mailbox, { get: (t, k, r) => (k === "messages" ? messages : Reflect.get(t, k, r)) }) as never;
}

/** Holds the first `messages.update` (the classifier's tag write) until `release()`; `never` holds it for good. */
function holdFirstUpdate(w: ClassifierWorld) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const entered = new Promise<void>((r) => (reached = r));
  let first = true;
  const mailApi = wrapped(w, "update", (original) => async (...args) => {
    if (first) {
      first = false;
      reached();
      await gate;
    }
    return original(...args);
  });
  return { mailApi, entered, release };
}

describe("AC-PERM-2: a permission removed while the classifier is idle switches it off until the user enables it again", () => {
  it("the tag permission: revoked and granted again before the next delivery, nothing is sent and it stays off", async () => {
    const w = classifierWorld();
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    w.mailPermissions.granted.delete("messagesUpdate");
    // While it is missing, status already shows it off.
    expect((await status(c)).settings).toMatchObject({ enabled: false, disabledReason: "permission_removed" });
    w.events.removed({ permissions: ["messagesUpdate"] });
    await quiesce(c);
    w.mailPermissions.granted.add("messagesUpdate");
    await deliver(w, w.uids.archive);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
    expect((await status(c)).settings).toMatchObject({ enabled: false, disabledReason: "permission_removed" });
    expect((await enable(w, c, [ARCHIVE])).ok).toBe(true);
    await deliver(w, w.uids.archive);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(w.uids.archive.length);
  });

  it("the generative endpoint's host permission: revoked and granted again, nothing is sent and it stays off", async () => {
    const w = classifierWorld();
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    w.origins.granted.delete(`${GEN_ORIGIN}/*`);
    w.events.removed({ origins: [`${GEN_ORIGIN}/*`] });
    await quiesce(c);
    w.origins.granted.add(`${GEN_ORIGIN}/*`);
    await deliver(w, w.uids.archive);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
    expect((await status(c)).settings).toMatchObject({ enabled: false, disabledReason: "permission_removed" });
  });

  it("an unrelated removal leaves it on", async () => {
    const w = classifierWorld();
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    w.events.removed({ origins: ["https://elsewhere.example.test/*"] });
    await quiesce(c);
    expect((await status(c)).settings.enabled).toBe(true);
  });
});

describe("AC-SEC-5: a batch settles every tag write before a cancel or Clear all goes on", () => {
  it("one message cancelled at its model call does not let the batch end while a sibling's tag write is still on its way", async () => {
    // "SLOW" mail waits at the model until it is aborted; everything else is answered at once as requiring attention.
    const responder = async (request: RecordedRequest, signal: AbortSignal | undefined): Promise<Response> => {
      if ((itemOf(request) ?? "").includes("SLOW")) await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
      return textReply(JSON.stringify({ matches: true, reason: "asks for a reply" }));
    };
    const w = classifierWorld({ responder });
    const [slow, fast] = w.uids.archive as [number, number];
    w.mailbox.setText(slow, "SLOW");
    w.mailbox.setText(fast, "URGENT");
    const held = holdFirstUpdate(w);
    const c = start(w, { mailApi: held.mailApi });
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [slow, fast]);
    await held.entered;
    const [job] = (await c.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID);
    // The user cancels the job: the slow message's call is aborted at once, the fast one's tag write is already at the mail API.
    await c.jobs.cancel(job!.id);
    let settled = false;
    const idle = c.jobs.idle().finally(() => (settled = true));
    for (let i = 0; i < 50; i++) await tick();
    expect(settled).toBe(false);
    held.release();
    await idle;
    expect(tagsOf(w, fast)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(await c.records.listKeys(TAGGED_COLLECTION)).toHaveLength(1);
  });

  it("a tag write that never settles keeps its ledger entry and stops Clear all; a forced clear says the tag may be left", async () => {
    const w = classifierWorld();
    const urgent = w.uids.archive[0]!;
    w.mailbox.setText(urgent, "URGENT");
    const held = holdFirstUpdate(w);
    const c = start(w, { mailApi: held.mailApi, workSettleGraceMs: 20, mutationSettleMs: 20 });
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [urgent]);
    await held.entered;
    const page = w.startPage();
    expect(await page.link.clearAll({ confirmed: true })).toMatchObject({ status: "cleanup_incomplete" });
    expect(await c.records.listKeys(TAGGED_COLLECTION)).toHaveLength(1);
    expect(await page.link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared", tagsLeft: 1 });
  });
});

describe("AC-CLS-3: concurrent cache misses for the same content share one model call", () => {
  it("two messages with the same content in one delivery are asked about once, and both tagged", async () => {
    const w = classifierWorld({ delayMs: 20 });
    const same = { date: Date.UTC(2026, 10, 20), author: "A <a@x.test>", subject: "Same", size: 100, text: "URGENT, please reply" };
    const one = w.mailbox.add("acct", "/Archive", { ...same, headerMessageId: "one@x.test" });
    const two = w.mailbox.add("acct", "/Archive", { ...same, headerMessageId: "two@x.test" });
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [one, two]);
    await quiesce(c);
    expect(w.model.state.calls).toBe(1);
    expect(tagsOf(w, one)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(tagsOf(w, two)).toEqual([CLASSIFIER_TAG_KEY]);
  });
});

describe("a redelivery is the same job whatever its order or numeric ids", () => {
  it("resumes a paused job from a redelivery in another order with refreshed numeric ids", async () => {
    const w = classifierWorld();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const c = start(w, { mailApi: wrapped(w, "getFull", (original) => async (...args) => (await gate, original(...args))) });
    await enable(w, c, [ARCHIVE]);
    const [a, b] = w.uids.archive as [number, number];
    await deliver(w, [a, b]);
    await c.newMailDispatcher.drain();
    const [job] = (await c.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID);
    await c.jobs.pause(job!.id);
    release();
    await quiesce(c);
    expect((await c.jobs.get(job!.id))?.status).toBe("paused");
    const refs = await refsOf(w, [b, a]);
    const event: NewMailEvent = { folder: { accountId: ARCHIVE.accountId, path: ARCHIVE.path }, refs: refs.map(({ copies: _c, ...r }) => ({ ...r, lastNumericId: r.lastNumericId + 1000 })) };
    w.newMail.emit(event);
    await quiesce(c);
    const jobs = (await c.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID);
    expect(jobs.map((j) => [j.id, j.status])).toEqual([[job!.id, "done"]]);
    expect(w.model.state.calls).toBe(2);
    expect(modelSignature(w.defaultGenerative)).toBeDefined();
  });
});

const same = { date: Date.UTC(2026, 10, 20), author: "A <a@x.test>", subject: "Same", size: 100, text: "URGENT, please reply" };
const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await tick(5);
  expect(check()).toBe(true);
};

describe("AC-PERM-2: the generative endpoint's host permission is read live", () => {
  it("removed without an event: status shows it off with permission_removed, and Enable refuses", async () => {
    const w = classifierWorld();
    const c = start(w);
    expect((await enable(w, c, [ARCHIVE])).ok).toBe(true);
    w.origins.granted.delete(`${GEN_ORIGIN}/*`);
    expect((await status(c)).settings).toMatchObject({ enabled: false, disabledReason: "permission_removed" });
    expect(await enable(w, c, [ARCHIVE])).toEqual({ ok: false, error: "endpoint_permission_denied" });
  });

  it("a removal that happened while the background was not running is applied when it starts", async () => {
    const w = classifierWorld();
    const first = start(w);
    expect((await enable(w, first, [ARCHIVE])).ok).toBe(true);
    await quiesce(first);
    w.origins.granted.delete(`${GEN_ORIGIN}/*`);
    const c = start(w);
    await quiesce(c);
    // Granted again: the switch-off was stored at the start, so it stays off until the user enables it again.
    w.origins.granted.add(`${GEN_ORIGIN}/*`);
    expect((await status(c)).settings).toMatchObject({ enabled: false, disabledReason: "permission_removed" });
    await deliver(w, w.uids.archive);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });

  it("a model changed while the background was not running is applied when it starts", async () => {
    const w = classifierWorld();
    const first = start(w);
    expect((await enable(w, first, [ARCHIVE])).ok).toBe(true);
    await quiesce(first);
    const original = w.defaultGenerative;
    w.configure({ ...original, model: "gen-2" });
    const c = start(w);
    await quiesce(c);
    // The original model again: the switch-off was stored at the start, so it stays off until the user enables it again.
    w.configure(original);
    expect((await status(c)).settings).toMatchObject({ enabled: false, disabledReason: "model_changed" });
  });

  it("a removal event handled after everything was granted again: the earlier approval stays off, and a new Enable is on (S25: no revival)", async () => {
    const w = classifierWorld();
    const c = start(w);
    expect((await enable(w, c, [ARCHIVE])).ok).toBe(true);
    // The event arrives late: the user has granted the permission again before it is handled. That re-grant is not consent to the old approval.
    w.events.removed({ permissions: ["messagesUpdate"] });
    await quiesce(c);
    expect((await status(c)).settings).toMatchObject({ enabled: false, disabledReason: "permission_removed" });
    expect((await enable(w, c, [ARCHIVE])).ok).toBe(true);
    await quiesce(c);
    expect((await status(c)).settings).toMatchObject({ enabled: true });
    expect((await status(c)).settings.disabledReason).toBeUndefined();
  });
});

describe("E2: Enable binds the model that is configured when it commits", () => {
  it("a model saved while Enable lists the folders: Enable answers changed and nothing stays enabled for the old model", async () => {
    const w = classifierWorld();
    const c = start(w);
    const shown = await status(c);
    let armed = true;
    const accounts = new Proxy(w.mailbox.accounts, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver) as (...a: unknown[]) => Promise<unknown>;
        return typeof value !== "function" ? value : async (...args: unknown[]) => {
          if (armed) {
            armed = false;
            expect(await w.startPage().setup.saveModel("generative", { ...w.defaultGenerative, model: "gen-2" })).toMatchObject({ status: "saved" });
          }
          return value.apply(target, args);
        };
      },
    });
    const racing = classifierWorldWith(w, { accounts });
    const c2 = start(w, { mailApi: racing });
    const answer = await c2.handleModuleMessage({ type: "tbas.module.classification.enable", id: "e", accounts: testAccounts([ARCHIVE]), destination: modelSignature(w.defaultGenerative), revision: shown.settings.revision }, true);
    expect(armed).toBe(false);
    expect(answer).toEqual({ ok: false, error: "changed" });
    expect((await c2.workflowGrants.read("classification"))?.state).not.toBe("active");
    expect((await status(c2)).settings.enabled).toBe(false);
    void c;
  });
});

describe("AC-PERM-2: Enable binds the tag permissions that are granted when it commits", () => {
  it("the tag permission removed while Enable lists the folders: Enable answers permission_denied and the approval is stored off", async () => {
    const w = classifierWorld();
    const c = start(w);
    const shown = await status(c);
    let armed = true;
    const accounts = new Proxy(w.mailbox.accounts, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver) as (...a: unknown[]) => Promise<unknown>;
        return typeof value !== "function" ? value : async (...args: unknown[]) => {
          if (armed) {
            armed = false;
            // The removal hook runs now and finds nothing enabled to switch off.
            w.mailPermissions.granted.delete("messagesUpdate");
            w.events.removed({ permissions: ["messagesUpdate"] });
            for (let i = 0; i < 20; i++) await tick();
          }
          return value.apply(target, args);
        };
      },
    });
    const c2 = start(w, { mailApi: classifierWorldWith(w, { accounts }) });
    const answer = await c2.handleModuleMessage({ type: "tbas.module.classification.enable", id: "e", accounts: testAccounts([ARCHIVE]), destination: modelSignature(w.defaultGenerative), revision: shown.settings.revision }, true);
    expect(armed).toBe(false);
    expect(answer).toEqual({ ok: false, error: "permission_denied" });
    // The host's final step found the permission missing: the grant never became active.
    expect(await c2.workflowGrants.read("classification")).toMatchObject({ state: "inactive" });
    expect((await status(c2)).settings.enabled).toBe(false);
    w.mailPermissions.granted.add("messagesUpdate");
    const urgent = w.uids.archive[0]!;
    w.mailbox.setText(urgent, "URGENT");
    await deliver(w, w.uids.archive);
    await quiesce(c2);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
    expect(tagsOf(w, urgent)).toEqual([]);
    void c;
  });
});

describe("AC-CLS-3: a verdict is asked for once per content, also across an await gap", () => {
  it("a miss read before the first answer was stored, that looks for a shared call after it finished, uses the stored answer", async () => {
    const w = classifierWorld({ delayMs: 20 });
    const one = w.mailbox.add("acct", "/Archive", { ...same, headerMessageId: "one@x.test" });
    const two = w.mailbox.add("acct", "/Archive", { ...same, headerMessageId: "two@x.test" });
    // Message two is held at its authorization check (its header lookup after it was read) until message one is tagged.
    let read = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const getFull = wrapped(w, "getFull", (original) => async (...args) => {
      const result = await original(...args);
      if (args[0] === w.mailbox.numericId(two)) read = true;
      return result;
    });
    const mailApi = new Proxy(getFull as object, {
      get: (t, k, r) => {
        if (k !== "messages") return Reflect.get(t, k, r);
        const messages = Reflect.get(t, k, r) as Record<string, unknown>;
        return new Proxy(messages, {
          get: (mt, mk, mr) => {
            const value = Reflect.get(mt, mk, mr) as (...a: unknown[]) => Promise<unknown>;
            if (mk !== "query") return value;
            return async (...args: unknown[]) => {
              if (read && JSON.stringify(args).includes("two@x.test")) await gate;
              return value.apply(mt, args);
            };
          },
        });
      },
    }) as never;
    const c = start(w, { mailApi });
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [one, two]);
    await until(() => tagsOf(w, one).includes(CLASSIFIER_TAG_KEY));
    for (let i = 0; i < 20; i++) await tick();
    release();
    await quiesce(c);
    expect(w.model.state.calls).toBe(1);
    expect(tagsOf(w, two)).toEqual([CLASSIFIER_TAG_KEY]);
  });

  it("a waiter whose shared call brought no verdict (that message moved away) asks again and is classified", async () => {
    let calls = 0;
    let answerFirst!: () => void;
    const first = new Promise<void>((r) => (answerFirst = r));
    const responder = async (request: RecordedRequest): Promise<Response> => {
      calls++;
      if (calls === 1) {
        await first;
        return new Response("unavailable", { status: 503 });
      }
      const attention = (itemOf(request) ?? "").includes("URGENT");
      return textReply(JSON.stringify({ matches: attention, reason: "asks for a reply" }));
    };
    const w = classifierWorld({ responder });
    const one = w.mailbox.add("acct", "/Archive", { ...same, headerMessageId: "one@x.test" });
    const two = w.mailbox.add("acct", "/Archive", { ...same, headerMessageId: "two@x.test" });
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [one, two]);
    await until(() => calls === 1);
    // Observed, not timed: the other message is waiting on the shared call (the classifier logs it as it starts to wait).
    await until(() => w.log.lines.some((line) => line.includes(SHARED_WAIT_LOG)));
    // The message whose call is in flight moves out of the chosen folders: its retry is refused, so the shared call brings no verdict.
    w.mailbox.moveUid(one, "acct", "/Inbox");
    answerFirst();
    await quiesce(c);
    expect(tagsOf(w, one)).toEqual([]);
    expect(tagsOf(w, two)).toEqual([CLASSIFIER_TAG_KEY]);
  });
});

describe("AC-CLS-1: a tag that could not be applied is retried within the delivery, from the cached verdict", () => {
  /** Ten messages (more than one batch); the first is URGENT, the others too, so each is tagged. `failures` update calls of the first one throw. */
  async function delivery(failures: number) {
    const w = classifierWorld({ archive: 10 });
    for (const uid of w.uids.archive) w.mailbox.setText(uid, `URGENT ${uid}`);
    const [first] = w.uids.archive as [number];
    let failing = failures;
    let attempts = 0;
    const mailApi = wrapped(w, "update", (original) => async (...args) => {
      if (args[0] === w.mailbox.numericId(first)) {
        attempts++;
        if (failing-- > 0) throw new Error("the mail store is busy");
      }
      return original(...args);
    });
    const c = start(w, { mailApi });
    await enable(w, c, [ARCHIVE]);
    await deliver(w, w.uids.archive);
    await quiesce(c);
    const [job] = (await c.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID);
    return { w, c, first, job, attempts: () => attempts };
  }

  it("a transient failure followed by success tags the message, asks no model again, and the delivery finishes", async () => {
    const { w, first, job, attempts } = await delivery(1);
    expect(attempts()).toBe(2);
    expect(tagsOf(w, first)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(w.model.state.calls).toBe(w.uids.archive.length);
    for (const uid of w.uids.archive) expect(tagsOf(w, uid)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(job?.status).toBe("done");
  });

  it("a persistent failure skips that message; the others are classified and the job is done", async () => {
    const { w, first, job, attempts } = await delivery(Number.POSITIVE_INFINITY);
    expect(attempts()).toBeGreaterThan(1);
    expect(tagsOf(w, first)).toEqual([]);
    for (const uid of w.uids.archive.slice(1)) expect(tagsOf(w, uid)).toEqual([CLASSIFIER_TAG_KEY]);
    expect(w.model.state.calls).toBe(w.uids.archive.length);
    expect(job?.status).toBe("done");
  });

  it("a policy refusal is not retried", async () => {
    const w = classifierWorld();
    const urgent = w.uids.archive[0]!;
    w.mailbox.setText(urgent, "URGENT");
    const c = start(w);
    let tagDecisions = 0;
    const decide = c.policy.decide.bind(c.policy);
    c.policy.decide = (request) => (request.action === "mail_tag" ? (tagDecisions++, "deny") : decide(request));
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [urgent]);
    await quiesce(c);
    expect(tagDecisions).toBe(1);
    expect(tagsOf(w, urgent)).toEqual([]);
    const [job] = (await c.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID);
    expect(job?.status).toBe("done");
  });
});

describe("a tag authorization that no longer applies is final", () => {
  it("a thrown TagAuthorizationError skips the message with no retry", async () => {
    const { classificationJob, classifierInflight } = await import("../../../src/reference/classification/classifier");
    const w = classifierWorld();
    const urgent = w.uids.archive[0]!;
    w.mailbox.setText(urgent, "URGENT");
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    const { approvalId } = (await c.workflowGrants.read("classification"))!;
    let tagCalls = 0;
    const actions = { mail: { addTag: async () => (tagCalls++, Promise.reject(new TagAuthorizationError())) } };
    const promptExecutor = { runOne: async () => ({ status: "ok", value: { matches: true, reason: "asks for a reply" } }) };
    const real = c.modules.contexts().get("classification")!.background;
    const background = { ...real, runModels: (_request: unknown, work: (services: never) => Promise<unknown>) => work({ actions, promptExecutor } as never) } as never;
    const job = classificationJob({ inflight: classifierInflight(), mail: c.context.mail, records: c.records, projection: c.projection, background, logger: w.log.logger, clock: { now: () => 0 } } as never);
    const refs = await refsOf(w, [urgent]);
    const result = await job.handler.runBatch({ job: { params: JSON.parse(JSON.stringify({ approvalId, refs })), checkpoint: 0, counts: {} }, signal: new AbortController().signal } as never);
    expect(tagCalls).toBe(1);
    expect(result).toMatchObject({ done: true, counts: { skipped: 1 } });
  });
});

describe("AC-CLS-5: Clear all narrows the new-mail listener", () => {
  it("after the approval and the future-indexing choice are deleted, the listener no longer asks for all folders", async () => {
    const w = classifierWorld();
    const c = start(w);
    await quiesce(c);
    await enable(w, c, [ARCHIVE]);
    expect(w.newMail.registrations.at(-1)).toBe(true);
    expect(await w.startPage().link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared" });
    await until(() => w.newMail.registrations.at(-1) === false);
  });
});

/** The world's mail API with some of its namespaces replaced. */
function classifierWorldWith(w: ClassifierWorld, replaced: Record<string, unknown>) {
  return new Proxy(w.mailbox, { get: (t, k, r) => (typeof k === "string" && k in replaced ? replaced[k] : Reflect.get(t, k, r)) }) as never;
}
