// @vitest-environment jsdom
// The search destination binding end to end (docs/architecture.md, S11 "A search is bound to ONE embedding space"): a view that shows
// endpoint A, an endpoint save in another tab to endpoint B (which has an index of its own), and a query submitted afterwards. The query
// goes nowhere, the answer is `changed`, and the view then shows B's destination and coverage. Real background and page compositions.
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { MODEL_SETTINGS_KEYS, type ModuleContext } from "../../../src/application";
import { compose } from "../../../src/composition";
import type { ModelConfig } from "../../../src/domain";
import { renderSearchView } from "../../../src/reference/semantic-search/view";
import { countingFetch } from "../../adapters/models/fetch-double";
import { fakeVector, grantAll } from "../../application/index-rig";
import { FakeMailbox } from "../../doubles/mailbox";
import { allowAllOrigins } from "../../doubles/origins";
import { FakeAlarms, FakeClock, ScriptedConfirmation } from "../../doubles/ports";
import { MemorySettingsStorage } from "../../doubles/settings-storage";

const A: ModelConfig = { provider: "openai-compatible", baseUrl: "https://a.example.test/v1", model: "emb-1", apiKey: "sk-test-SENTINEL-A", dimensions: 4 };
const B: ModelConfig = { provider: "openai-compatible", baseUrl: "https://b.example.test/v1", model: "emb-1", apiKey: "sk-test-SENTINEL-B", dimensions: 4 };
const settle = async (n = 10) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
const embedReply = (request: { body: any }) => new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });

describe("search destination binding: an endpoint change in another tab", () => {
  it("a query from a view that shows A, after B was saved: zero requests to B (or anywhere), changed, and the view shows B", async () => {
    // A vector's id is the message's, not the space's: the two indexes cover different folders so that both exist side by side.
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    for (let i = 1; i <= 3; i++) mailbox.add("acct", i === 3 ? "/Inbox" : "/Archive", { headerMessageId: `m${i}@x.test`, date: Date.UTC(2026, 10, i), author: "A <a@x.test>", subject: `Subject ${i}`, size: 100 + i, text: `Body ${i}` });
    const settingsStorage = new MemorySettingsStorage(["acct"]);
    const fetchDouble = countingFetch({ "https://a.example.test": embedReply, "https://b.example.test": embedReply });
    const indexedDB = new IDBFactory();
    const clock = new FakeClock();
    const background = compose({ alarms: new FakeAlarms(new Map(), clock), clock, indexedDB, keyRange: IDBKeyRange, mailApi: mailbox, settingsStorage, fetch: fetchDouble.fetch, origins: allowAllOrigins, permissions: grantAll, confirmation: new ScriptedConfirmation(true), sleep: async () => {} });
    // Both endpoints have an index: B first (a full one), then A (the one the view will show).
    for (const [config, folder] of [[B, "/Archive"], [A, "/Inbox"]] as const) {
      settingsStorage.data.set(MODEL_SETTINGS_KEYS.embedding, config);
      const started = await background.indexing.start({ scope: { accountIds: ["acct"], folderPaths: [folder] } }, background.guarded.interactive());
      expect(started.status).toBe("started");
      await background.jobs.idle();
      await settle();
    }
    let seen: ModuleContext | undefined;
    compose({ role: "page", indexedDB, keyRange: IDBKeyRange, mailApi: mailbox, settingsStorage, origins: allowAllOrigins, permissions: grantAll, modules: [(ctx) => ((seen = ctx), { id: "probe" })], send: (m) => background.handleSearchMessage(m, true) });
    const target = document.createElement("div");
    document.body.append(target);
    const unmount = renderSearchView(target, { search: seen!.search }, {} as never);
    await settle();
    const destination = () => target.querySelector("#search-destination")!.textContent ?? "";
    expect(destination()).toContain("https://a.example.test");

    // Another tab saves endpoint B.
    settingsStorage.data.set(MODEL_SETTINGS_KEYS.embedding, B);
    const before = fetchDouble.requests.length;
    (target.querySelector("#search-query") as HTMLInputElement).value = "Subject 2";
    target.querySelector("#search-run")!.dispatchEvent(new Event("click", { bubbles: true }));
    await settle(30);

    expect(fetchDouble.requests.slice(before)).toEqual([]); // nothing to B, nothing to A
    expect(target.querySelector("#search-status")!.textContent).toMatch(/embedding settings changed/);
    expect(target.querySelectorAll("#search-results > li")).toHaveLength(0);
    expect(destination()).toContain("https://b.example.test");
    expect(destination()).not.toContain("https://a.example.test");
    expect(target.querySelector("#search-coverage")!.textContent).toBe(""); // B's own index is complete

    // The next query is bound to B and goes to B only.
    target.querySelector("#search-run")!.dispatchEvent(new Event("click", { bubbles: true }));
    await settle(30);
    const sent = fetchDouble.requests.slice(before);
    expect(sent).toHaveLength(1);
    expect(new URL(sent[0]!.url).origin).toBe("https://b.example.test");
    expect(target.querySelector("#search-status")!.textContent).toBe("2 results.");
    unmount();
  });
});
