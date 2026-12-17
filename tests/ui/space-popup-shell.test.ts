// @vitest-environment jsdom
// The Space shell (one registered view at a time, authority ending when the shell unmounts it) and the message toolbar popup (AC-UI-2: the
// per-message views for the one displayed message, the read-access offer when it cannot be read, and the offer of the inline panel).
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { DefaultExecutionPolicy, ModuleHost, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, type GuardedActions, type MessageViewSpec, type ModuleRegistration, type ViewSpec } from "../../src/application";
import type { MailRef } from "../../src/domain";
import { renderPopup, type PopupDeps } from "../../src/ui/popup-shell";
import { renderSpace } from "../../src/ui/space-shell";
import { hostDeps, ref } from "../doubles/ports";
import { buttonByText, flush } from "./ui-rig";

/** A module host with `registrations`, for views whose mount receives real interactive actions. */
function modules(registrations: ModuleRegistration[]) {
  const policy = new DefaultExecutionPolicy();
  const deps = hostDeps(policy);
  const host = new ModuleHost({ registry: new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS }), workflows: policy, guarded: deps.guarded, scheduler: deps.scheduler });
  for (const r of registrations) host.register(r);
  return host;
}

/** Views that record mounts and unmounts and keep the actions they were handed. */
function recordingViews(ids: string[]) {
  const log: string[] = [];
  const actions = new Map<string, GuardedActions>();
  const host = modules([{ id: "m", views: ids.map((id) => ({ id, title: `View ${id}`, mount: (target, a) => ((target.textContent = `content ${id}`), actions.set(id, a), log.push(`mount ${id}`), () => void log.push(`unmount ${id}`)) })) }]);
  return { views: host.views(), log, actions };
}

const root = () => {
  const el = document.createElement("main");
  document.body.append(el);
  return el;
};

describe("the Space shell", () => {
  afterEach(() => document.body.replaceChildren());

  it("shows the first view by default and a nav button per view, the shown one marked current", () => {
    const { views, log } = recordingViews(["a", "b"]);
    const el = root();
    renderSpace(document, el, views);
    expect([...el.querySelectorAll("nav button")].map((b) => [b.textContent, b.getAttribute("aria-current")])).toEqual([["View a", "page"], ["View b", null]]);
    expect(el.querySelector("section.view h2")?.textContent).toBe("View a");
    expect(el.querySelector("section.view [role=region]")?.getAttribute("aria-label")).toBe("View a");
    expect(log).toEqual(["mount a"]);
  });

  it("the initial view (the page's hash) is shown; an unknown one falls back to the first", () => {
    const first = recordingViews(["a", "b"]);
    renderSpace(document, root(), first.views, "b");
    expect(first.log).toEqual(["mount b"]);
    const unknown = recordingViews(["a", "b"]);
    renderSpace(document, root(), unknown.views, "zzz");
    expect(unknown.log).toEqual(["mount a"]);
  });

  it("switching unmounts the previous view first (its authority ends) and shows the next; the same view again is not remounted", () => {
    const { views, log, actions } = recordingViews(["a", "b"]);
    const el = root();
    const shell = renderSpace(document, el, views);
    const a = actions.get("a")!;
    expect(a.isLive()).toBe(true);
    buttonByText(el, "View b").click();
    expect(log).toEqual(["mount a", "unmount a", "mount b"]);
    expect(a.isLive()).toBe(false);
    expect(el.querySelector("section.view")?.textContent).toBe("View bcontent b");
    expect(el.querySelector('nav button[data-view="b"]')?.getAttribute("aria-current")).toBe("page");
    expect(el.querySelector('nav button[data-view="a"]')?.hasAttribute("aria-current")).toBe(false);
    shell.show("b");
    expect(log).toHaveLength(3);
    shell.unmount();
    expect(log.at(-1)).toBe("unmount b");
    expect(actions.get("b")!.isLive()).toBe(false);
    expect(el.querySelector("section.view")?.childElementCount).toBe(0);
  });

  it("with no registered view it says so", () => {
    const el = root();
    renderSpace(document, el, []);
    expect(el.querySelector("section.view")?.textContent).toBe("No module contributes a view.");
  });

  it("a view whose mount throws is reported in its place; the other views still switch", () => {
    const log: string[] = [];
    const views: ViewSpec[] = [
      { id: "bad", title: "Bad", mount: () => { throw new Error("view crashed"); } },
      { id: "good", title: "Good", mount: () => void log.push("mount good") },
    ];
    const el = root();
    const shell = renderSpace(document, el, views);
    expect(el.querySelector("section.view [role=region]")?.textContent).toBe("This view could not be shown.");
    shell.show("good");
    expect(log).toEqual(["mount good"]);
  });
});

/** Popup deps with recording defaults. */
function popupDeps(overrides: Partial<PopupDeps> = {}): PopupDeps {
  return { views: [], displayed: async () => [], requestReadAccess: async () => ({ granted: true, message: "" }), display: { has: async () => false, request: async () => false }, ...overrides };
}
const statusText = (el: Element) => [...el.querySelectorAll(".status")].map((s) => s.textContent);

describe("the message toolbar popup", () => {
  afterEach(() => document.body.replaceChildren());

  it("when the displayed message cannot be read it offers to allow reading mail; a grant shows the message's views", async () => {
    let allowed = false;
    const requests: number[] = [];
    const mounted: MailRef[] = [];
    const views: MessageViewSpec[] = [{ id: "v", title: "Summary", mount: (_t, d) => (mounted.push(d.ref), () => {}) }];
    const el = root();
    const popup = renderPopup(document, el, popupDeps({ views, displayed: async () => (allowed ? [ref(1)] : Promise.reject(new Error("no messagesRead"))), requestReadAccess: async () => (requests.push(1), (allowed = true), { granted: true, message: "" }) }));
    await popup.ready;
    expect(statusText(el)).toEqual(["The displayed message cannot be read: the extension may not read mail yet."]);
    buttonByText(el, "Allow reading mail").click();
    await flush(10);
    expect(requests).toEqual([1]);
    expect(mounted).toEqual([ref(1)]);
    expect(el.querySelector("section[aria-label=Summary] h2")?.textContent).toBe("Summary");
  });

  it("a denied read request keeps the offer and shows why", async () => {
    const el = root();
    const popup = renderPopup(document, el, popupDeps({ displayed: () => Promise.reject(new Error("no messagesRead")), requestReadAccess: async () => ({ granted: false, message: "Reading mail was not allowed." }) }));
    await popup.ready;
    buttonByText(el, "Allow reading mail").click();
    await flush(10);
    expect(statusText(el)).toEqual(["Reading mail was not allowed."]);
    expect(buttonByText(el, "Allow reading mail")).toBeDefined();
  });

  it.each<[string, MailRef[], string]>([
    ["no message", [], "No message is displayed in this tab."],
    ["several messages", [ref(1), ref(2)], "2 messages are displayed. Open one message to analyze it."],
  ])("with %s displayed it mounts no view and says so", async (_name, shown, text) => {
    let mounts = 0;
    const el = root();
    await renderPopup(document, el, popupDeps({ views: [{ id: "v", title: "V", mount: () => (mounts++, () => {}) }], displayed: async () => shown })).ready;
    expect(statusText(el)).toEqual([text]);
    expect(mounts).toBe(0);
  });

  it("with one message displayed it mounts every message view with its own copy of the ref, under authority that ends at unmount", async () => {
    const seen: Array<{ id: string; ref: MailRef; actions: GuardedActions }> = [];
    const log: string[] = [];
    const host = modules([
      { id: "a", messageViews: [{ id: "va", title: "Classification", mount: (_t, d, actions) => (seen.push({ id: "va", ref: d.ref, actions }), (d.ref.fingerprint = "mutated"), () => void log.push("unmount va")) }] },
      { id: "b", messageViews: [{ id: "vb", title: "Summary", mount: (_t, d, actions) => (seen.push({ id: "vb", ref: d.ref, actions }), () => void log.push("unmount vb")) }] },
    ]);
    const shown = [ref(1)];
    const el = root();
    const popup = renderPopup(document, el, popupDeps({ views: host.messageViews(), displayed: async () => shown }));
    await popup.ready;
    expect(seen.map((s) => [s.id, s.ref.messageId])).toEqual([["va", "m1@example.test"], ["vb", "m1@example.test"]]);
    expect(seen[1]!.ref.fingerprint).toBe("fp1");
    expect(shown[0]!.fingerprint).toBe("fp1");
    expect([...el.querySelectorAll("section.card h2")].map((h2) => h2.textContent)).toEqual(["Classification", "Summary"]);
    expect(seen.every((s) => s.actions.isLive())).toBe(true);
    popup.unmount();
    expect(log).toEqual(["unmount va", "unmount vb"]);
    expect(seen.some((s) => s.actions.isLive())).toBe(false);
    popup.unmount();
    expect(log).toHaveLength(2);
  });

  it("with one message and no message view registered it says so", async () => {
    const el = root();
    await renderPopup(document, el, popupDeps({ displayed: async () => [ref(1)] })).ready;
    expect(statusText(el)).toEqual(["No module contributes a view of a message."]);
  });

  it("a message view whose mount throws is reported in its place and the others still mount", async () => {
    const mounted: string[] = [];
    const views: MessageViewSpec[] = [
      { id: "bad", title: "Bad", mount: () => { throw new Error("view crashed"); } },
      { id: "good", title: "Good", mount: () => (mounted.push("good"), () => {}) },
    ];
    const el = root();
    await renderPopup(document, el, popupDeps({ views, displayed: async () => [ref(1)] })).ready;
    expect(el.querySelector("section[aria-label=Bad]")?.textContent).toContain("This view could not be shown.");
    expect(mounted).toEqual(["good"]);
  });

  describe("the inline panel offer", () => {
    const one = { displayed: async () => [ref(1)], views: [{ id: "v", title: "V", mount: () => () => {} }] as MessageViewSpec[] };

    it("when its permissions are granted, an info line and no button", async () => {
      const el = root();
      await renderPopup(document, el, popupDeps({ ...one, display: { has: async () => true, request: async () => true } })).ready;
      const section = el.querySelector('section[aria-label="Results above messages"]')!;
      expect(section.querySelector(".status")?.textContent).toBe("Cached results are shown above each message you open.");
      expect(section.querySelector("button")).toBeNull();
    });

    it.each<[string, () => Promise<boolean>, string, boolean]>([
      ["granted", async () => true, "Done. Cached results are shown above the next message you open.", false],
      ["denied", async () => false, "Not allowed: the results stay in this popup.", true],
      ["failing", () => Promise.reject(new Error("no permissions API")), "The permission could not be requested.", true],
    ])("a request that is %s says so", async (_name, request, text, buttonStays) => {
      let requests = 0;
      const el = root();
      await renderPopup(document, el, popupDeps({ ...one, display: { has: async () => false, request: () => (requests++, request()) } })).ready;
      buttonByText(el, "Show cached results above messages").click();
      await flush(5);
      expect(requests).toBe(1);
      const section = el.querySelector('section[aria-label="Results above messages"]')!;
      expect(section.querySelector(".status")?.textContent).toBe(text);
      expect(section.querySelector("button") !== null).toBe(buttonStays);
    });

    it("a popup unmounted while it looked the permission up adds no offer", async () => {
      let answer!: (value: boolean) => void;
      const el = root();
      const popup = renderPopup(document, el, popupDeps({ ...one, display: { has: () => new Promise((resolve) => (answer = resolve)), request: async () => true } }));
      await flush(5);
      popup.unmount();
      answer(false);
      await popup.ready;
      expect(el.querySelector('section[aria-label="Results above messages"]')).toBeNull();
    });
  });
});

describe("workspace navigation", () => {
  afterEach(() => {
    document.body.replaceChildren();
    history.replaceState(null, "", location.pathname);
  });

  it("uses the registered order and snapshots metadata independently of mutable contributions", () => {
    const features: ["generative"] = ["generative"];
    const first = { id: "first", title: "First", navigationLabel: "Short", order: 2, mount() {} };
    const host = modules([{ id: "a", features, views: [first, { ...first, order: 1, id: "other" }] }]);
    first.navigationLabel = "Changed";
    features.pop();
    expect(host.features()).toEqual(["generative"]);
    expect(host.views().map(v => v.id)).toEqual(["other", "first"]);
    expect(host.views()[1]?.navigationLabel).toBe("Short");
    const el = root();
    renderSpace(document, el, [first]);
    expect(el.querySelector("nav")).toBeNull();
  });

  it("declining a Back while busy restores the current entry without overwriting history", () => {
    const el = root();
    el.id = "space";
    const shell = renderSpace(document, el, recordingViews(["a", "b"]).views);
    buttonByText(el, "View b").click();
    el.querySelector("section")!.firstElementChild!.setAttribute("data-running", "true");
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const go = vi.spyOn(history, "go").mockImplementation(() => {});
    history.replaceState({ spaceIndex: 0 }, "", "#a");
    shell.show("a");
    expect(go).toHaveBeenCalledWith(1);
    expect(location.hash).toBe("#a");
    expect(el.querySelector("h2")?.textContent).toBe("View b");
    shell.show("a");
    expect(el.querySelector("h2")?.textContent).toBe("View a");
    go.mockRestore();
    confirm.mockRestore();
  });

  it("restores opted-in text across mounts, excludes credentials and records navigation", () => {
    const el = root();
    el.id = "space";
    const shell = renderSpace(document, el, [
      { id: "write", title: "Write", mount(t) { t.innerHTML = '<textarea id="draft" data-draft></textarea><input type="password" id="key" data-draft>'; } },
      { id: "look up", title: "Look up", mount() {} },
    ]);
    const input = () => el.querySelector("textarea")!;
    input().value = "remember";
    el.querySelector("input")!.value = "forget";
    buttonByText(el, "Look up").click();
    expect(location.hash).toBe("#look%20up");
    shell.show("write");
    expect(input().value).toBe("remember");
    expect(el.querySelector("input")!.value).toBe("");
    expect(document.activeElement).toBe(el.querySelector("h2"));
    shell.unmount();
    shell.show("write");
    expect(input().value).toBe("");
  });
});
