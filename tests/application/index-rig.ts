// A rig for the S9 services: the fixture mailbox, in-memory stores, the real policy and GuardedActions, a controllable
// embedding provider, and `build()`, which makes a NEW runner and indexing service over the SAME stores (a fresh
// background start after the event page was suspended).
import { createIdentityResolver, createMailAccess } from "../../src/adapters/thunderbird";
import { AlarmScheduler, DefaultExecutionPolicy, INDEX_JOB_KIND, INDEX_WORKFLOW_ACTIONS, INDEX_WORKFLOW_ID, IndexingService, JobRunner, createExecutionLog, createGuardedActions, type ActionsScope } from "../../src/application";
import type { EmbeddingProvider, EmbeddingSpace, JobStore, Logger, MailRef, PermissionGate, RecordStore, VectorStore } from "../../src/domain";
import { FakeMailbox } from "../doubles/mailbox";
import { createInMemoryJobStore, type JobBacking } from "../doubles/job-store";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";
import { createInMemoryRecordStore, type RecordBacking } from "../doubles/record-store";
import { createInMemoryVectorStore, type VectorBacking } from "../doubles/vector-store";

export const BODY_SENTINEL = "BODY-SENTINEL-7f3a";

/** A deterministic 4-dimensional embedding of a text: equal texts give equal vectors, different texts (nearly always) different ones. */
export function fakeVector(text: string): number[] {
  let a = 1;
  let b = 2;
  let c = 3;
  for (let i = 0; i < text.length; i++) {
    const k = text.charCodeAt(i);
    a = (a * 31 + k) % 9973;
    b = (b * 17 + k * (i + 1)) % 8191;
    c = (c * 13 + k) % 7919;
  }
  return [a + 1, b + 1, c + 1, text.length + 1];
}

export class FakeEmbedder implements EmbeddingProvider {
  space: EmbeddingSpace = { providerId: "fake:embedder", modelId: "fake-1", dimensions: 4 };
  maxInputChars = 10_000;
  readonly calls: string[][] = [];
  /** Awaited inside every `embed` call (with the 1-based call number); a test uses it to hold or fail a batch. */
  hold: ((call: number, signal: AbortSignal | undefined) => Promise<void>) | undefined;
  /** Awaited BEFORE the call is recorded as sent (the request never leaves): a suspension here loses nothing that was sent. Its argument counts the sends so far plus one. */
  gate: ((call: number, signal: AbortSignal | undefined) => Promise<void>) | undefined;
  /** How many `embed` calls reached `gate`. */
  reached = 0;
  async embed(texts: string[], options: { signal?: AbortSignal } = {}): Promise<Float32Array[]> {
    this.reached++;
    await this.gate?.(this.calls.length + 1, options.signal);
    options.signal?.throwIfAborted();
    this.calls.push([...texts]);
    await this.hold?.(this.calls.length, options.signal);
    options.signal?.throwIfAborted();
    return texts.map((t) => Float32Array.from(fakeVector(t)));
  }
  get inputs(): string[] {
    return this.calls.flat();
  }
}

export const grantAll: PermissionGate = { has: async () => true, request: async () => true };

export interface RigOptions {
  mailbox?: FakeMailbox;
  batchSize?: number;
  permissions?: PermissionGate;
  /** Declare the index-job workflow with this allow-list (default: the real one). */
  allow?: readonly string[];
  /** The embedding provider the service resolves at each use (default: the controllable `embedder`). */
  provider?: (options?: { signal?: AbortSignal }) => Promise<EmbeddingProvider>;
  /** Wraps the job store of each `build()` (its 0-based number is given): a test injects a crash, a pause or a cancel at a chosen write. */
  wrapJobStore?: (inner: JobStore, build: number) => JobStore;
  /** Wraps the vector store and the record store of the SERVICE of each `build()`: a test counts or spies on the calls it makes. */
  wrapVectors?: (inner: VectorStore) => VectorStore;
  wrapRecords?: (inner: RecordStore) => RecordStore;
  /** The clearing latch (E4) the runner and the service share (default: none). */
  latch?: import("../../src/application").ClearLatch;
  /** The runner's logger (default: none). */
  logger?: Logger;
  /** The service's rate-limit wait and the keep-alive wrapped around it. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  keepAlive?: <T>(work: () => Promise<T>) => Promise<T>;
  /** The configuration's planned space (default: the embedder's, with its stated dimensions). */
  planned?: () => Promise<import("../../src/application/indexing-service").JobSpace>;
}

export function rig(options: RigOptions = {}) {
  const clock = new FakeClock();
  const mailbox = options.mailbox ?? new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
  const vectorBacking: VectorBacking = new Map();
  const jobBacking: JobBacking = new Map();
  const recordBacking: RecordBacking = new Map();
  const alarmStore = new Map<string, import("../../src/domain").AlarmInfo>();
  const embedder = new FakeEmbedder();
  const resolver = createIdentityResolver(mailbox);
  const mail = createMailAccess(mailbox, { resolver, clock });
  const policy = new DefaultExecutionPolicy();
  policy.allowWorkflow(INDEX_WORKFLOW_ID, options.allow ?? INDEX_WORKFLOW_ACTIONS);
  const confirmation = new ScriptedConfirmation(true);
  const guarded = createGuardedActions({ ...rawExtras(), resolver, policy, confirmation, mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
  const scopes: ActionsScope[] = [];
  const vectors = createInMemoryVectorStore(vectorBacking);
  const records = createInMemoryRecordStore(recordBacking);
  const log = createExecutionLog({ records, clock });
  let builds = 0;
  const store = () => {
    const inner = createInMemoryJobStore(jobBacking);
    return options.wrapJobStore ? options.wrapJobStore(inner, builds++) : inner;
  };

  /** A new runner and service over the same stores, with its own alarms listener, as after a suspension. */
  function build() {
    const alarms = new FakeAlarms(alarmStore, clock);
    const scheduler = new AlarmScheduler({ alarms, clock });
    const jobs = new JobRunner({
      store: store(),
      scheduler,
      clock,
      log,
      ...(options.logger ? { logger: options.logger } : {}),
      ...(options.latch ? { latch: options.latch } : {}),
      indexClearAffects: (kind) => kind === INDEX_JOB_KIND,
      authority: () => {
        const scope = guarded.workflowScope(INDEX_WORKFLOW_ID);
        scopes.push(scope);
        return scope;
      },
    });
    const serviceVectors = createInMemoryVectorStore(vectorBacking);
    const indexing = new IndexingService({ mail, resolver, vectors: options.wrapVectors ? options.wrapVectors(serviceVectors) : serviceVectors, provider: options.provider ?? (async () => embedder), plannedSpace: options.planned ?? (async () => embedder.space), permissions: options.permissions ?? grantAll, jobs, records: options.wrapRecords ? options.wrapRecords(records) : records, clock, ...(options.latch ? { latch: options.latch } : {}), ...(options.batchSize ? { batchSize: options.batchSize } : {}), ...(options.sleep ? { sleep: options.sleep } : {}), ...(options.keepAlive ? { keepAlive: options.keepAlive } : {}) });
    return { jobs, indexing, alarms, scheduler };
  }

  const first = build();
  const message = (n: number, extra: Partial<import("../doubles/mailbox").FixtureMessage> = {}) => ({
    headerMessageId: `m${n}@example.test`,
    date: Date.UTC(2026, 10, 1) + n * 3_600_000,
    author: "Alice <alice@example.test>",
    subject: `Subject ${n}`,
    size: 1000 + n,
    text: `Body of message ${n}. ${BODY_SENTINEL}`,
    ...extra,
  });
  /** Adds `count` distinct messages to a folder; returns their uids. */
  const addMessages = (count: number, path = "/Inbox", from = 1) => Array.from({ length: count }, (_, i) => mailbox.add("acct", path, message(from + i)));
  const scope = (folderPaths: string[] = ["/Inbox"]) => ({ accountIds: ["acct"], folderPaths });
  const interactive = () => guarded.interactive();
  const refsOf = async (): Promise<MailRef[]> => (await mail.search({}, undefined, undefined, { countCopies: false })).map((s) => s.ref);
  const flush = async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
  };
  return { clock, mailbox, embedder, vectors, vectorBacking, jobBacking, recordBacking, alarmStore, resolver, mail, policy, guarded, scopes, log, records, build, ...first, message, addMessages, scope, interactive, refsOf, flush };
}
