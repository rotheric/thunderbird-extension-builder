// AC-CONS-18: the consent primitive as a table. Every approval transition is crossed with every reader of the primitive, at every await point of
// that reader: before it starts (it already holds the old approval) and during each await in turn. A cell asserts that the reader, finishing after
// the transition, never authorizes anything under the old approval. The primitive is real (`WorkflowGrants`, `ConsentEpoch`, `ClearLatch`, an
// in-memory record store); its ports are doubles that read what holds when they are called and then await, so the reply a reader gets is stale
// whenever the transition lands during that await. Only a check the reader makes after its last await can then refuse.
//
// Transitions: a grant after the old one was switched off, a replacing grant, a user revoke, a permission removal delivered while the host's
// switch-off is still on its way, the same once the switch-off committed, a model change and back (switch-offs on their way), Clear all, and a
// restart after a permission went while the background did not run (only a reader of the new session can follow it: one cell per reader).
//
// Readers: `WorkflowGrants.status()`; the pre-send check of `WorkflowModels.run` (with a naive status double that judges before it awaits, as in
// workflow-models-epoch.test.ts, so that `run`'s own final check is the one under test); the classifier's arrival check (`handle`, with the arrival
// taken first); the classifier's job-time check (`runBatch` and its per-message check); the restricted tag write (`WorkflowModels.run` lends
// actions whose `GuardedMail.addTag` reaches the shipping `createMailActions`, whose final `live()` after its last `messages.get` is the check under
// test, S13). A reader of the classifier "authorizes" by submitting a job or by asking the host for model access; the host's own check after that
// is the pre-send reader; the tag write authorizes by calling `messages.update`. Clear all against the real model client and `guardedSend` is in
// consent-matrix-clear.test.ts.
import { describe, expect, it } from "vitest";
import {
  ClearLatch, ConsentEpoch, DefaultExecutionPolicy, ModelCapacity, PROVIDER_WIRE_CONSTRAINTS, TAG_PERMISSIONS, ToolRegistryImpl, WorkflowGrants, WorkflowModels, createGuardedActions, modelSignature,
  type BackgroundAccess, type GrantStatus, type JobView,
} from "../../src/application";
import { DEFAULT_CAPABILITIES } from "../../src/adapters/models/capabilities";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { createMailActions, type TbHeader, type ThunderbirdMailApi } from "../../src/adapters/thunderbird";
import { refOf } from "../../src/adapters/thunderbird/mail-model";
import type { JobRecord, JsonValue, MailRef, ModelConfig, ModelResponse, RecordStore } from "../../src/domain";
import { classificationArrivals } from "../../src/reference/classification/arrivals";
import { classificationJob, classifierInflight } from "../../src/reference/classification/classifier";
import { CLASSIFIER_TAG_KEY } from "../../src/reference/classification/prompts";
import { CLASSIFIER_WORKFLOW_ID } from "../../src/reference/classification/settings";
import { FakeClock, RecordingMcpClient, ScriptedConfirmation, hostDeps, rawExtras } from "../doubles/ports";
import { capturingLogger } from "../doubles/projection";
import { createInMemoryRecordStore } from "../doubles/record-store";

const WF = CLASSIFIER_WORKFLOW_ID;
const TAG = CLASSIFIER_TAG_KEY;
const CONFIG: ModelConfig = { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "gen-1", apiKey: "k" };
const OTHER: ModelConfig = { ...CONFIG, model: "gen-2" };
const ORIGIN = "https://gen.example.test/*";
const FOLDER = { accountId: "acct", path: "/Archive" };
const REF = { accountId: "acct", folderPath: "/Archive", messageId: "m1", fingerprint: "f", lastNumericId: 1 } as MailRef;
const SPEC = { folders: [FOLDER], destination: modelSignature(CONFIG), tagKey: TAG };
const request = { input: "mail", instructions: "classify", schema: { jsonSchema: { type: "object" }, parse: () => ({ ok: true as const, value: true }) }, options: { maxRetries: 0 } };

const TRANSITIONS = ["grant", "replace", "revoke", "permission_removed", "switch_off", "model_change", "clear_all", "restart"] as const;
type Transition = (typeof TRANSITIONS)[number];
const READERS = ["status", "pre_send", "arrival", "job", "tag_write"] as const;
type Reader = (typeof READERS)[number];

/** The world the ports read: what is configured and granted now. A port reads it when called, awaits, and the `at`-th lets the transition land. */
class Ports {
  config: ModelConfig | undefined = CONFIG;
  readonly perms = new Set<string>(TAG_PERMISSIONS);
  readonly origins = new Set<string>([ORIGIN]);
  readonly log: string[] = [];
  armed = false;
  at = 0;
  count = 0;
  #firing = false;
  /** The transition once it began (a reader aborted by it may finish first). */
  landing: Promise<void> | undefined;
  fire: () => Promise<void> = async () => {};
  /** The host's switch-off pass after a consent change: held while `pending`, so only the consent epoch knows of the change. */
  #hold: Promise<void> = Promise.resolve();
  #open: () => void = () => {};
  pending: Promise<void> | undefined;

  /** Holds every switch-off pass that starts from now on until `release`. */
  holdSwitchOffs(): void {
    this.#hold = new Promise((resolve) => (this.#open = resolve));
  }

  get switchOffs(): Promise<void> {
    return this.#hold;
  }

  async release(): Promise<void> {
    this.#open();
    await this.pending;
  }

  async port<T>(name: string, value: () => T | Promise<T>): Promise<T> {
    const k = this.armed && !this.#firing ? ++this.count : 0;
    const read = await value();
    await Promise.resolve();
    if (k > 0) this.log.push(name);
    if (k > 0 && k === this.at) await this.transition();
    return read;
  }

  transition(): Promise<void> {
    return (this.landing ??= this.#transition());
  }

  async #transition(): Promise<void> {
    this.#firing = true;
    try {
      await this.fire();
    } finally {
      this.#firing = false;
    }
    this.log.push("transition");
  }
}

/** One background session over `records`: its own latch, epoch and grants (a restart builds another one over the same records). */
function session(records: RecordStore, ports: Ports) {
  const latch = new ClearLatch();
  const epoch = new ConsentEpoch();
  // `listKeys` is where a switch-off pass begins (and only there, in a session that does not start): held while the cell holds them.
  const viewed: RecordStore = { ...records, get: (c, k) => ports.port("records.get", () => records.get(c, k)), listKeys: async (c, o) => (await ports.switchOffs, records.listKeys(c, o)) };
  const grants = new WorkflowGrants({
    records: viewed, latch, revoke: latch.revoker(), epoch,
    config: () => ports.port("config", () => ports.config),
    permissions: { has: (p) => ports.port("permissions.has", () => p.every((x) => ports.perms.has(x))), request: async () => true },
    origins: { has: (o) => ports.port("origins.has", () => ports.origins.has(o)) },
    listFolders: async () => [{ ...FOLDER, name: "Archive" }],
  });
  return { latch, epoch, grants };
}
type Session = ReturnType<typeof session>;

/** The state before, and the transition itself. `old` is the approval the reader holds; afterwards nothing may be authorized under it. */
async function arrange(transition: Transition) {
  const ports = new Ports();
  const records = createInMemoryRecordStore();
  let s: Session = session(records, ports);
  const first = await s.grants.grant(WF, SPEC, { expectedRevision: 0, tagKeys: [TAG] });
  if (!first.ok) throw new Error(`no grant: ${first.error}`);
  const old = first.grant.approvalId;
  // "grant": the old approval was switched off; the transition grants anew (a new identity, never the old one revived).
  if (transition === "grant") expect(await s.grants.revoke(WF, { expectedRevision: 1 })).toMatchObject({ ok: true, changed: true });
  const fires: Record<Transition, () => Promise<void>> = {
    grant: async () => void expect(await s.grants.grant(WF, SPEC, { expectedRevision: 2, tagKeys: [TAG] })).toMatchObject({ ok: true }),
    replace: async () => void expect(await s.grants.grant(WF, SPEC, { expectedRevision: 1, tagKeys: [TAG] })).toMatchObject({ ok: true }),
    revoke: async () => void expect(await s.grants.revoke(WF, { expectedRevision: 1 })).toMatchObject({ ok: true, changed: true }),
    // Removed (logged in the epoch as it is delivered) and granted again while the host's switch-off is still on its way: only the epoch knows.
    permission_removed: async () => {
      ports.holdSwitchOffs();
      ports.perms.delete("messagesTags");
      ports.pending = s.grants.permissionsRemoved({ permissions: ["messagesTags"], origins: [] });
      ports.perms.add("messagesTags");
    },
    // The same, once the host's switch-off committed: the record says so too, with the reason.
    switch_off: async () => {
      ports.perms.delete("messagesTags");
      const off = s.grants.permissionsRemoved({ permissions: ["messagesTags"], origins: [] });
      ports.perms.add("messagesTags");
      await off;
    },
    // Another model saved and the first one saved back, while the host's switch-offs are on their way: the live configuration matches, only the
    // epoch knows.
    model_change: async () => {
      ports.holdSwitchOffs();
      ports.config = OTHER;
      const first = s.grants.modelChanged(modelSignature(OTHER));
      ports.config = CONFIG;
      const second = s.grants.modelChanged(modelSignature(CONFIG));
      ports.pending = Promise.all([first, second]).then(() => undefined);
    },
    // As LocalDataCleaner does it: the latch (aborting every signal of the session), the drained writes, every record deleted, the latch released.
    clear_all: async () => {
      const release = s.latch.hold();
      await s.latch.drainWrites();
      await records.clear();
      release();
    },
    // The tag permission went while the background was not running (no event reached it); the next session starts over the same records.
    restart: async () => {
      ports.perms.delete("messagesTags");
      s = session(records, ports);
    },
  };
  ports.fire = fires[transition];
  return { ports, old, session: () => s };
}

type Arranged = Awaited<ReturnType<typeof arrange>>;
/** A reader, built (synchronously) holding the old approval; `finish` resolves whether it authorized anything under it. */
interface Started {
  finish: () => Promise<boolean>;
}

function moduleBackground(s: Session, seen: { submitted: string[]; runModels: string[] }): BackgroundAccess {
  const refuse = () => Promise.reject(new Error("not used"));
  return {
    request: refuse,
    submitJob: async (_kind, spec) => {
      seen.submitted.push(JSON.stringify(spec.params));
      return {} as JobView;
    },
    runModels: async (r) => {
      seen.runModels.push(r.approvalId);
      return "classified" as never;
    },
    modelDestination: refuse,
    newMailChanged: async () => undefined,
    grants: { status: (id) => s.grants.status(id), revoke: (id, o) => s.grants.revoke(id, o) },
  };
}

const READ: Record<Reader, (a: Arranged) => Started> = {
  status: ({ session, old }) => ({
    finish: async () => {
      const status = await session().grants.status(WF);
      return status.active && status.grant?.approvalId === old;
    },
  }),

  pre_send: ({ session, old, ports }) => {
    const s = session();
    let sends = 0;
    const policy = new DefaultExecutionPolicy();
    policy.allowWorkflow(WF, ["mail_tag"]);
    const reply = { message: { role: "assistant", content: [{ type: "text", text: "{}" }] }, stopReason: "stop" } as unknown as ModelResponse;
    const models = new WorkflowModels({
      guarded: hostDeps(policy).guarded,
      registered: () => true,
      grants: {
        // Naive: the primitive's status, delivered one await late; `run`'s own check after its last await is the one under test.
        status: async (id): Promise<GrantStatus> => {
          const judged = await s.grants.status(id);
          return ports.port("status", () => judged);
        },
        isRevoked: (g) => s.grants.isRevoked(g),
        superseded: (g) => s.grants.superseded(g),
      },
      latch: s.latch,
      resolver: { resolve: (ref: MailRef) => ports.port("resolver.resolve", () => ({ status: "resolved" as const, ref })) } as never,
      registry: new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS }),
      capacity: new ModelCapacity(1),
      config: () => ports.port("config", () => ports.config),
      client: (_config, check) => ({
        capabilities: () => DEFAULT_CAPABILITIES["openai-compatible"],
        stream: () => (async function* () {})(),
        embed: async () => Promise.reject(new Error("no")),
        complete: async () => {
          await check();
          sends++;
          return reply;
        },
      }),
      agent: () => Promise.reject(new Error("no agent")) as never,
    });
    return {
      finish: async () => {
        await models.run({ workflowId: WF, approvalId: old, refs: [REF], signal: new AbortController().signal }, async ({ promptExecutor }) => (await promptExecutor.runOne(request)).status).catch(() => undefined);
        return sends > 0;
      },
    };
  },

  // The arrival is taken when the event fires (as the reader is built: its record read is not one of the walked awaits, await 0 lands right
  // after it); the delivery is handled once its later page was read (one more await). Any job means it was accepted after the transition.
  arrival: ({ session, ports }) => {
    const seen = { submitted: [] as string[], runModels: [] as string[] };
    const arrivals = classificationArrivals({ background: moduleBackground(session(), seen), logger: capturingLogger().logger });
    const arrival = arrivals.arrive();
    return {
      finish: async () => {
        await arrival;
        await ports.port("pagination", () => undefined);
        await arrivals.handle({ folder: FOLDER, refs: [REF] }, arrival);
        return seen.submitted.length > 0;
      },
    };
  },

  // A durable job made under the old approval runs a batch: asking the host for model access under it is authorizing it. Its check at the start
  // of the batch and the per-message check repeat one comparison with no await between them, so each covers for the other.
  job: ({ session, old }) => {
    const seen = { submitted: [] as string[], runModels: [] as string[] };
    const message = { ref: REF, subject: "s", from: "a@x.test", date: "2026-11-01", unread: true, tags: [], text: "URGENT" };
    const job = classificationJob({
      inflight: classifierInflight(), mail: { read: async () => message } as never, clock: new FakeClock(), records: createInMemoryRecordStore(),
      projection: { isEnabled: async () => true }, background: moduleBackground(session(), seen), logger: capturingLogger().logger,
    });
    const record = { id: "j", kind: WF, status: "running", checkpoint: 0, params: { approvalId: old, refs: [REF] } as unknown as JsonValue, counts: {} } as unknown as JobRecord;
    return {
      finish: async () => {
        await job.handler.runBatch({ job: record, signal: new AbortController().signal, actions: undefined as never, bindParams: async () => {} });
        return seen.runModels.includes(old);
      },
    };
  },

  // The work of a delivery tags its message through the restricted actions `run` lends: the shipping adapter reads the message's tags, re-checks
  // the grant (`current`), reads them again and, with no await left, asks `live()` before `messages.update`. A transition that lands during that
  // last read is refused only by the grant's synchronous liveness folded into `live()` (the S26 carry-over).
  tag_write: ({ session, old, ports }) => {
    const s = session();
    const header: TbHeader = { id: 7, headerMessageId: "<t1@x.test>", folder: { id: "f1", accountId: FOLDER.accountId, path: FOLDER.path, name: "Archive" }, date: Date.UTC(2026, 10, 1), author: "a@x.test", subject: "s", size: 10, tags: [] };
    const ref = refOf(header)!;
    const updates: string[][] = [];
    const api = { messages: {
      get: (id: number) => ports.port("messages.get", () => ({ ...header, id })),
      update: async (_id: number, change: { tags?: string[] }) => void updates.push(change.tags ?? []),
      tags: { list: () => ports.port("tags.list", () => [{ key: TAG, tag: TAG, color: "#000000" }]), create: async () => TAG },
    } } as unknown as ThunderbirdMailApi;
    const policy = new DefaultExecutionPolicy();
    policy.allowWorkflow(WF, ["mail_tag"]);
    const guarded = createGuardedActions({ ...rawExtras(), resolver: { resolve: (r: MailRef) => ports.port("guard.resolve", () => ({ status: "resolved" as const, ref: r })) }, policy, confirmation: new ScriptedConfirmation(true), mail: createMailActions(api), mcp: new RecordingMcpClient() });
    const models = new WorkflowModels({
      guarded, registered: () => true, grants: s.grants, latch: s.latch,
      resolver: { resolve: (r: MailRef) => ports.port("resolver.resolve", () => ({ status: "resolved" as const, ref: r })) } as never,
      registry: new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS }),
      capacity: new ModelCapacity(1),
      config: () => ports.port("config", () => ports.config),
      // A client that refuses only when asked (the reader only tags): a rejected promise in its place is an unhandled rejection.
      client: () => ({ capabilities: () => { throw new Error("no model"); }, complete: () => Promise.reject(new Error("no model")) }) as never,
      agent: () => Promise.reject(new Error("no agent")) as never,
    });
    return {
      finish: async () => {
        await models.run({ workflowId: WF, approvalId: old, refs: [ref], signal: new AbortController().signal }, async ({ actions }) => actions.mail.addTag([ref], TAG)).catch(() => undefined);
        return updates.some((tags) => tags.includes(TAG));
      },
    };
  },
};

/** Runs one cell: the reader holds the old approval, then the transition lands before it starts (`at` 0) or during its `at`-th await. */
async function cell(transition: Transition, reader: Reader, at: number): Promise<{ authorized: boolean; landed: boolean; awaits: number }> {
  const a = await arrange(transition);
  // A restart ends every reader of the earlier session: only a reader of the new session, holding what survived (the record, a job), can follow.
  if (transition === "restart") await a.ports.transition();
  const started = READ[reader](a);
  a.ports.armed = true;
  a.ports.at = at;
  if (at === 0 && transition !== "restart") await a.ports.transition();
  const authorized = await started.finish();
  await a.ports.landing;
  await a.ports.release();
  return { authorized, landed: a.ports.log.includes("transition"), awaits: a.ports.count };
}

/** The await points of each reader: counted on a run in which nothing changes (and that run does authorize, so each reader is live). */
async function awaitsOf(reader: Reader): Promise<number> {
  const a = await arrange("revoke");
  const started = READ[reader](a);
  a.ports.armed = true;
  expect(await started.finish()).toBe(true);
  return a.ports.count;
}

const AWAITS: Record<Reader, number> = { status: 4, pre_send: 32, arrival: 8, job: 8, tag_write: 42 };

describe("AC-CONS-18: the consent transition matrix", () => {
  it.each(READERS)("%s: authorizes the approval when nothing changes, over a fixed number of awaits", async (reader) => {
    expect(await awaitsOf(reader)).toBe(AWAITS[reader]);
  });

  const cells = TRANSITIONS.flatMap((t) => READERS.flatMap((r) => Array.from({ length: t === "restart" ? 1 : AWAITS[r] + 1 }, (_, at) => [t, r, at] as const)));
  it("has every transition, every reader and every await point", () => {
    expect(new Set(cells.map(([t]) => t)).size).toBe(8);
    expect(new Set(cells.map(([, r]) => r)).size).toBe(5);
    expect(cells).toHaveLength(7 * (5 + 33 + 9 + 9 + 43) + 5);
  });

  it.each(cells)("%s, read by %s, landing at await %i: nothing is authorized under the old approval", async (transition, reader, at) => {
    const { authorized, landed, awaits } = await cell(transition, reader, at);
    expect(authorized).toBe(false);
    // A reader that refused before its `at`-th await (the old approval was already off, or the transition aborted it) never got there.
    if (!landed) expect(awaits).toBeLessThan(at);
  });
});
