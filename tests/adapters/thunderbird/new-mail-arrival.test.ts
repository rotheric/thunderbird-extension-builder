// E2' arrival seam: the consent a delivery is judged against is the one that held when Thunderbird FIRED the event, before the first
// `continueList`; pages fetched later belong to the same arrival.
import { describe, expect, it } from "vitest";
import { createBrowserNewMailSource } from "../../../src/adapters/thunderbird";
import { NewMailDispatcher, NewMailIndexer, OnboardingStore, type JobView } from "../../../src/application";
import type { MailRef } from "../../../src/domain";
import type { TbFolder, TbHeader, TbMessageList } from "../../../src/adapters/thunderbird/api";
import { MemorySettingsStorage } from "../../doubles/settings-storage";
import { FakeClock } from "../../doubles/ports";

const INBOX: TbFolder = { id: "f1", accountId: "acct", path: "/Inbox", name: "Inbox" };
const header = (id: number): TbHeader => ({ id, headerMessageId: `m${id}@x.test`, folder: INBOX, date: 1, author: "a", subject: `s${id}`, size: 1 });
const FOLDER = { accountId: "acct", path: "/Inbox" };
const tick = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

function rig() {
  let pages = 0;
  const store = new OnboardingStore(new MemorySettingsStorage());
  const submitted: MailRef[][] = [];
  const indexer = new NewMailIndexer({
    store,
    submit: async (refs) => {
      submitted.push(refs);
      return { id: "j", kind: "index", status: "queued" } as unknown as JobView;
    },
    authority: () => ({ actions: {} as never, revoke() {}, child: () => { throw new Error("unused"); } }) as never,
    destination: async () => "dest-1",
    clock: new FakeClock(),
  });
  let fire!: (folder: TbFolder, list: TbMessageList) => void;
  let releasePage!: () => void;
  const pageGate = new Promise<void>((resolve) => (releasePage = resolve));
  const api = {
    messages: {
      onNewMailReceived: { addListener: (l: typeof fire) => (fire = l) },
      continueList: async () => {
        pages++;
        await pageGate; // the host is slow to hand over the second page
        return { id: null, messages: [header(2)] } satisfies TbMessageList;
      },
    },
  };
  const source = createBrowserNewMailSource(api);
  const dispatcher = new NewMailDispatcher();
  dispatcher.add({
    monitorAllFolders: true,
    arrive: () => indexer.arrive(),
    eligible: (folder, arrival) => indexer.eligible(folder, arrival),
    handle: (event, arrival) => indexer.handle(event, arrival),
  });
  dispatcher.subscribe(source);
  const consent = (on: boolean) => store.complete({ at: 1, future: on ? { enabled: true, folders: [FOLDER], enabledAt: 1, destination: "dest-1" } : { enabled: false, folders: [] } });
  return { store, pages: () => pages, fire: (folder = INBOX) => fire(folder, { id: "list-1", messages: [header(1)] }), releasePage: () => releasePage(), submitted, consent };
}

describe("a paged delivery is judged against the consent it arrived under", () => {
  it("does not fetch another page before onboarding or outside the selected folder", async () => {
    const t = rig();
    t.fire();
    await tick();
    await t.consent(true);
    t.fire({ ...INBOX, path: "/Archive" });
    await tick();
    expect(t.pages()).toBe(0);
    expect(t.submitted).toEqual([]);
  });

  it("consent given after arrival cannot start pagination", async () => {
    const t = rig();
    await t.consent(false);
    t.fire(); // arrives with the opt-in off
    await tick();
    expect(t.pages()).toBe(0);
    await t.consent(true);
    t.releasePage();
    await tick();
    expect(t.submitted).toEqual([]);
  });

  it("consent withdrawn while the second page is being fetched: nothing is embedded either (the snapshot is the arrival's, the gate still re-checks)", async () => {
    const t = rig();
    await t.consent(true);
    t.fire();
    await tick();
    expect(t.pages()).toBe(1);
    await t.consent(false);
    t.releasePage();
    await tick();
    expect(t.submitted).toEqual([]);
  });

  it("consent unchanged during the pagination: every page is embedded as one job", async () => {
    const t = rig();
    await t.consent(true);
    t.fire();
    await tick();
    t.releasePage();
    await tick();
    expect(t.submitted).toHaveLength(1);
    expect(t.submitted[0]!.map((r) => r.messageId)).toEqual(["m1@x.test", "m2@x.test"]);
  });

  it("the arrival token is taken synchronously inside the raw listener, before the first continueList, and only for real folders", () => {
    const order: string[] = [];
    let fire!: (folder: TbFolder, list: TbMessageList) => void;
    const api = {
      messages: {
        onNewMailReceived: { addListener: (l: typeof fire) => (fire = l) },
        continueList: async () => {
          order.push("continueList");
          return { id: null, messages: [] } satisfies TbMessageList;
        },
      },
    };
    createBrowserNewMailSource(api).subscribe(() => undefined, { arrival: () => order.push("arrival") });
    fire(INBOX, { id: "l", messages: [header(1)] });
    expect(order).toEqual(["arrival", "continueList"]); // the snapshot comes first, ahead of any page fetch
    fire({ id: "v", accountId: "acct", path: "virtual", name: "v", isVirtual: true } as unknown as TbFolder, { id: null, messages: [header(3)] });
    expect(order.filter((o) => o === "arrival")).toHaveLength(1); // a folder that is not real takes no snapshot
  });
});

it("observes withdrawal while the pre-pagination onboarding read is pending", async () => {
  const t = rig();
  await t.consent(true);
  const state = t.store.state.bind(t.store);
  let reads = 0;
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  t.store.state = async () => {
    if (++reads === 2) await gate;
    return state();
  };
  t.fire();
  await tick();
  expect(reads).toBe(2);
  await t.consent(false);
  resume();
  await tick();
  expect(t.pages()).toBe(0);
  expect(t.submitted).toEqual([]);
});
