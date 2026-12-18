// @vitest-environment jsdom
// The wizard in a DOM: AC-ONB-2 (configure, test, skip), AC-ONB-3 (an invalid N blocks), AC-ONB-5 (review before any job), AC-ONB-7, AC-PERM-1.
import { describe, expect, it } from "vitest";
import { mountWizard } from "../../src/ui/onboarding-view";
import { RECHECK_FAILED_NOTE } from "../../src/application/endpoint-ops";
import { EMB_KEY, EMB_URL, settle, world } from "../application/onboarding-rig";
import { buttonByText, click, createWizardActions, flush, gestureAtMailRequest, setValue, trackGesture } from "./ui-rig";

async function mount(w = world()) {
  trackGesture(document, w);
  const bg = w.startBackground();
  const page = w.startPage();
  const flow = page.createOnboarding();
  const container = document.createElement("div");
  document.body.replaceChildren(container);
  mountWizard(document, container, flow, createWizardActions(page, flow));
  await flush();
  return { w, bg, page, flow, container };
}
const next = async (c: HTMLElement, label = "Continue") => {
  click(buttonByText(c, label));
  await flush();
};
const title = (c: HTMLElement) => c.querySelector("h2")!.textContent;

describe("the wizard", () => {
  it("each endpoint can be configured and tested on its own, or skipped", async () => {
    const { w, container } = await mount();
    expect(title(container)).toBe("Welcome");
    await next(container, "Get started");
    expect(title(container)).toBe("Generative model");
    await next(container, "Skip for now");
    expect(title(container)).toBe("Embedding model");
    // the embedding provider list has no Anthropic
    expect([...container.querySelectorAll<HTMLOptionElement>("select[name=provider] option")].map((o) => o.value)).not.toContain("anthropic");
    setValue(container, "provider", "openai-compatible");
    setValue(container, "model", "emb-1");
    setValue(container, "baseUrl", EMB_URL);
    setValue(container, "apiKey", EMB_KEY);
    click(buttonByText(container, "Test connection"));
    await flush();
    expect(container.querySelector(".status")!.textContent).toContain("answered");
    expect(w.origins.requests).toEqual([{ origin: "https://emb.example.test/*", inGesture: true }]);
    expect(w.fetchDouble.requests).toHaveLength(1); // one request, and none to the generative origin
    expect(JSON.stringify([...w.storage.data])).not.toContain("emb-1"); // a test stores nothing
    click(buttonByText(container, "Save and continue"));
    await flush();
    expect(title(container)).toBe("Mail access");
    expect(w.origins.requests).toHaveLength(2);
    expect(JSON.stringify([...w.storage.data])).toContain("emb-1");
    expect(container.outerHTML).not.toContain(EMB_KEY);
  });

  it("a successful save that carries a warning shows it on the step the wizard moves to", async () => {
    const w = world();
    trackGesture(document, w);
    w.startBackground();
    const page = w.startPage();
    const flow = page.createOnboarding();
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const message = `Saved. Access to https://emb.example.test is allowed.${RECHECK_FAILED_NOTE}`;
    mountWizard(document, container, flow, { ...createWizardActions(page, flow), saveModel: async () => ({ status: "saved", origin: "https://emb.example.test", message }) });
    await flush();
    await next(container, "Get started");
    await next(container, "Skip for now");
    setValue(container, "provider", "openai-compatible");
    setValue(container, "model", "emb-1");
    setValue(container, "baseUrl", EMB_URL);
    await next(container, "Save and continue");
    expect(title(container)).toBe("Mail access");
    expect(container.querySelector(".status")!.textContent).toContain(RECHECK_FAILED_NOTE.trim());
    await next(container, "Back");
    expect(title(container)).toBe("Embedding model");
    expect(container.textContent).not.toContain(RECHECK_FAILED_NOTE.trim()); // shown once, on the step the save moved to
  });

  it("an Ollama failure shows the OLLAMA_ORIGINS hint", async () => {
    const w = world({ fetchRoutes: { "http://localhost:11434": () => new Response("no", { status: 403 }) } });
    const { container } = await mount(w);
    await next(container, "Get started");
    await next(container, "Skip for now");
    setValue(container, "provider", "ollama");
    setValue(container, "model", "nomic-embed-text");
    click(buttonByText(container, "Test connection"));
    await flush();
    expect(container.querySelector(".status")!.textContent).toContain("OLLAMA_ORIGINS=moz-extension://*");
  });

  it("walks to the review, blocks an invalid N, and starts nothing until the review is confirmed", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.origins.granted.add("https://emb.example.test/*");
    const { container, bg, flow } = await mount(w);
    await next(container, "Get started");
    await next(container, "Skip for now");
    await next(container, "Skip for now");
    expect(title(container)).toBe("Mail access");
    // AC-PERM-3 / ONB-7: nothing was requested by arriving here; the click asks
    expect(w.mailPermissions.requests).toEqual([]);
    expect(container.textContent).toContain("needs permission");
    click(buttonByText(container, "Allow reading mail"));
    await flush();
    expect(w.mailPermissions.requests).toHaveLength(1);
    expect(gestureAtMailRequest.at(-1)).toBe(true); // asked inside the click
    expect(container.querySelector("legend")!.textContent).toBe("acct");
    const boxes = [...container.querySelectorAll<HTMLInputElement>("input[name=folder]")];
    expect(boxes.map((b) => JSON.parse(b.value)[1])).toEqual(["/Archive", "/Inbox", "/Inbox"]);
    const inbox = boxes.find((b) => b.value === JSON.stringify(["acct", "/Inbox"]))!;
    inbox.checked = true;
    inbox.dispatchEvent(new Event("change"));
    await next(container);
    expect(title(container)).toBe("What to index");
    container.querySelector<HTMLInputElement>("input[name=initial][value=recent]")!.click();
    setValue(container, "recent", "0");
    await next(container);
    expect(title(container)).toBe("What to index"); // blocked
    expect(container.querySelector(".status")!.textContent).toMatch(/1 to 100000/);
    setValue(container, "recent", "2");
    await next(container);
    expect(title(container)).toBe("Review");
    expect(container.querySelector("#review-initial")!.textContent).toContain("2 newest");
    expect(container.querySelector(".review ul")!.textContent).toContain("acct: /Inbox");
    expect(container.querySelector("#review-egress")!.textContent).toContain("not on this computer");
    // nothing has run
    await settle(bg);
    expect(w.fetchDouble.requests).toEqual([]);
    expect(await bg.jobStore.list()).toEqual([]);
    expect(flow.step).toBe("review");
    click(buttonByText(container, "Confirm and finish"));
    await flush(30);
    await settle(bg);
    expect(container.querySelector(".status")!.textContent).toMatch(/Indexing started/);
    expect(await bg.jobStore.list()).toHaveLength(1);
    expect((await bg.onboarding.state()).completed).toBe(true);
  });

  it("re-entering the folder step re-reads the mail access: a permission revoked after the listing brings the button back (S10.3)", async () => {
    const w = world();
    w.mailPermissions.grantRead();
    const { container } = await mount(w);
    await next(container, "Get started");
    await next(container, "Skip for now");
    await next(container, "Skip for now");
    expect(container.querySelectorAll("input[name=folder]").length).toBeGreaterThan(0);
    await next(container); // to "What to index"
    w.mailPermissions.granted.clear(); // revoked in the add-on manager meanwhile
    await next(container, "Back");
    expect(title(container)).toBe("Mail access");
    expect(container.querySelectorAll("input[name=folder]")).toHaveLength(0);
    expect(buttonByText(container, "Allow reading mail")).toBeTruthy();
    // Allowing it again lists the folders once more, from the click's own listing.
    click(buttonByText(container, "Allow reading mail"));
    await flush();
    expect(container.querySelectorAll("input[name=folder]").length).toBeGreaterThan(0);
  });

  it("with no mail permission the folder step says so and offers the button", async () => {
    const { container } = await mount();
    await next(container, "Get started");
    await next(container, "Skip for now");
    await next(container, "Skip for now");
    expect(buttonByText(container, "Allow reading mail")).toBeTruthy();
  });
});

describe("the review step while a confirmation is pending (E2')", () => {
  it("Back and Confirm are disabled, the wizard refuses edits, and the confirmation carries the snapshot of the review on screen", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.origins.granted.add("https://emb.example.test/*");
    w.mailPermissions.grantRead();
    const bg = w.startBackground();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // The page reaches the background by message; the completion's message is held, so the confirmation stays pending in the flow.
    const page = w.startPage({ send: async (message) => ((message as { type?: string }).type === "tbas.setup.onboarding-complete" ? await held : undefined, (await bg.handleJobMessage(message, true)) ?? (await bg.handleSetupMessage(message, true))) });
    const flow = page.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([{ accountId: "acct", path: "/Inbox" }]);
    flow.setInitial({ kind: "recent", n: "2" });
    flow.goto("review");
    const base = createWizardActions(page, flow);
    const seen: unknown[] = [];
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    mountWizard(document, container, flow, { ...base, confirm: (snapshot) => (seen.push(snapshot), base.confirm(snapshot)) });
    await flush();

    click(buttonByText(container, "Confirm and finish"));
    await flush();
    expect(buttonByText(container, "Back").disabled).toBe(true);
    expect(buttonByText(container, "Confirm and finish").disabled).toBe(true);
    expect(seen).toEqual([expect.objectContaining({ folders: [{ accountId: "acct", path: "/Inbox" }], initial: { kind: "recent", limit: 2 }, future: false })]);

    // While it is pending the choices are fixed, whoever tries to change them.
    flow.selectFolders([{ accountId: "acct", path: "/Archive" }]);
    expect(flow.folders).toEqual([{ accountId: "acct", path: "/Inbox" }]);
    release();
    await flush(30);
    await settle(bg);
    expect(buttonByText(container, "Back").disabled).toBe(false);
    const jobs = await bg.jobStore.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.params).toMatchObject({ scope: { folders: [{ accountId: "acct", path: "/Inbox" }] }, limit: 2 });
  });

  it("the review says a message is indexed where it is when it is embedded", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    const bg = w.startBackground();
    void bg;
    const flow = w.startPage().createOnboarding();
    flow.setInitial({ kind: "all" });
    flow.setFuture(true);
    const review = await flow.review();
    expect(review.initial.text).toMatch(/still in one of these folders when it is embedded/);
    expect(review.future.text).toMatch(/still in one of these folders when it is embedded/);
  });
});

describe("renders that finish late never replace a newer state (E2' UI: stale async render)", () => {
  /** A wizard whose mail listing answers only when `release()` is called. */
  async function gatedMail() {
    const w = world();
    trackGesture(document, w);
    w.mailPermissions.grantRead();
    const bg = w.startBackground();
    const page = w.startPage();
    const flow = page.createOnboarding();
    const base = createWizardActions(page, flow);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let listings = 0;
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    mountWizard(document, container, flow, { ...base, loadMail: async () => (listings++, await gate, base.loadMail()) });
    await flush();
    return { w, bg, flow, container, release, listings: () => listings };
  }

  it("a double Continue while the mail listing is pending leaves the step and the DOM consistent: the step it moved to is the one on screen, no step is skipped", async () => {
    const { flow, container, release, listings } = await gatedMail();
    await next(container, "Get started");
    await next(container, "Skip for now");
    expect(title(container)).toBe("Embedding model");
    const proceed = buttonByText(container, "Skip for now");
    click(proceed);
    click(proceed); // the second click arrives while the mail step is still being built
    click(buttonByText(container, "Skip for now")); // and a third, on whatever is on screen
    await flush();
    expect(flow.step).toBe("mail"); // moved once
    release();
    await flush(20);
    expect(listings()).toBe(1);
    expect(flow.step).toBe("mail");
    expect(title(container)).toBe("Mail access");
    expect(container.querySelectorAll("h2")).toHaveLength(1);
    expect(container.querySelector(".progress")!.textContent).toBe("Step 4 of 6");
    expect([...container.querySelectorAll("button")].every((b) => !b.disabled)).toBe(true);
  });

  it("a render that finishes after a newer one was drawn is discarded: the screen shows the step the flow is on", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.origins.granted.add("https://emb.example.test/*");
    w.mailPermissions.grantRead();
    w.startBackground();
    const page = w.startPage();
    const flow = page.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([{ accountId: "acct", path: "/Inbox" }]);
    flow.setInitial({ kind: "all" });
    flow.goto("indexing");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const realReview = flow.review.bind(flow);
    let reviews = 0;
    flow.review = async () => (reviews++ === 0 ? (await gate, realReview()) : realReview());
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    mountWizard(document, container, flow, createWizardActions(page, flow));
    await flush();
    expect(title(container)).toBe("What to index");

    await next(container); // Continue: the review is being built (its first render is held)
    expect(flow.step).toBe("review");
    expect(title(container)).toBe("What to index"); // still the old content, its controls off
    // A control that was left enabled (or a late completion) sends the user back before the review is ready.
    const back = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Back")!;
    back.disabled = false;
    click(back);
    await flush();
    expect(flow.step).toBe("indexing");
    expect(title(container)).toBe("What to index");
    release(); // the held review render finishes now: it must not replace the indexing step
    await flush(20);
    expect(flow.step).toBe("indexing");
    expect(title(container)).toBe("What to index");
    expect(container.querySelector(".review")).toBeNull();
    expect(container.querySelectorAll("h2")).toHaveLength(1);
  });
});

it("selects nested folders independently or together within one account", async () => {
  const w = world();
  w.mailPermissions.grantRead();
  w.mailbox.addFolder("acct", "/Inbox/Team").addFolder("acct", "/Inbox/Team/A")
    .addFolder("acct", "/Inbox-old").addFolder("other", "/Inbox/Team");
  const { container, flow } = await mount(w);
  await next(container, "Get started");
  await next(container, "Skip for now");
  await next(container, "Skip for now");
  const box = (path: string, account = "acct") => [...container.querySelectorAll<HTMLInputElement>("input[name=folder]")]
    .find(input => input.value === JSON.stringify([account, path]))!;
  const inbox = box("/Inbox");
  const team = box("/Inbox/Team");
  const arrow = (input: HTMLInputElement, key: string) => input.dispatchEvent(new KeyboardEvent("keydown", { key }));
  const toggle = container.querySelector<HTMLButtonElement>(".folder-toggle")!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  arrow(inbox, "ArrowRight");
  arrow(inbox, "ArrowRight");
  expect(document.activeElement).toBe(team);
  team.click();
  arrow(team, "ArrowLeft");
  expect(document.activeElement).toBe(inbox);
  arrow(inbox, "ArrowLeft");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  arrow(inbox, "ArrowDown");
  expect(document.activeElement).toBe(box("/Inbox-old"));
  arrow(box("/Inbox-old"), "ArrowUp");
  expect(document.activeElement).toBe(inbox);
  expect(flow.folders).toEqual([{ accountId: "acct", path: "/Inbox/Team" }]);
  box("/Inbox", "other").click();
  const branch = container.querySelector<HTMLButtonElement>(".folder-branch")!;
  branch.click();
  expect(flow.folders).toHaveLength(4);
  expect(box("/Inbox/Team/A").checked).toBe(true);
  expect(box("/Inbox-old").checked).toBe(false);
  expect(box("/Inbox/Team", "other").checked).toBe(false);
  branch.click();
  expect(flow.folders).toEqual([{ accountId: "other", path: "/Inbox" }]);
  toggle.click();
  team.click();
  await next(container, "Refresh folders");
  expect(box("/Inbox/Team").closest("ul")!.hidden).toBe(false);
  expect(box("/Inbox/Team").checked).toBe(true);
  expect(box("/Inbox").checked).toBe(false);
});
