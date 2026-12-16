// @vitest-environment jsdom
// The Space and popup pages wire their shells to the page's lifecycle: the views are unmounted (their authority ends) when the page goes away, the
// Space follows its hash, the popup reads the displayed message through the page's selection, and both answer the background's confirmations of
// their own requests (and nothing else) through the page composition.
import { afterEach, describe, expect, it, vi } from "vitest";

/** A page composition stand-in: what the two pages use of `compose({ role: "page" })`. */
function fakeApp() {
  const answered: unknown[] = [];
  return {
    answered,
    app: {
      modules: { views: () => [{ id: "a", title: "A", mount: () => {} }], messageViews: () => [{ id: "m", title: "M", mount: () => () => {} }] },
      selection: { displayedMessages: vi.fn(async () => []) },
      requestReadAccess: vi.fn(async () => ({ granted: true, message: "" })),
      permissions: { has: vi.fn(async () => true), request: vi.fn(async () => true) },
      answerConfirmation: (message: unknown) => (answered.push(message), (message as { mine?: boolean }).mine ? Promise.resolve({ approved: false }) : undefined),
    },
  };
}

async function loadPage(page: "space" | "popup", hash = "") {
  const listeners: Array<(message: unknown) => unknown> = [];
  vi.stubGlobal("browser", { runtime: { onMessage: { addListener: (l: (message: unknown) => unknown) => void listeners.push(l) } } });
  const { app, answered } = fakeApp();
  const shell = { show: vi.fn(), unmount: vi.fn(), ready: Promise.resolve() };
  const rendered: unknown[][] = [];
  vi.resetModules();
  vi.doMock("../../src/composition", () => ({ compose: (overrides: { role?: string; confirmation?: unknown }) => (rendered.push(["compose", overrides.role, typeof overrides.confirmation]), app) }));
  vi.doMock("../../src/ui/space-shell", () => ({ renderSpace: (...args: unknown[]) => (rendered.push(["space", ...args.slice(2)]), shell) }));
  vi.doMock("../../src/ui/popup-shell", () => ({ renderPopup: (...args: unknown[]) => (rendered.push(["popup", args[2]]), shell) }));
  document.body.innerHTML = `<main id="${page}"></main>`;
  window.location.hash = hash;
  await import(`../../src/ui/pages/${page}.ts`);
  return { listeners, app, answered, shell, rendered };
}

describe("the page wiring of the Space and the popup", () => {
  afterEach(() => {
    vi.doUnmock("../../src/composition");
    vi.doUnmock("../../src/ui/space-shell");
    vi.doUnmock("../../src/ui/popup-shell");
    vi.unstubAllGlobals();
    vi.resetModules();
    window.location.hash = "";
  });

  it("the Space is a page composition with a dialog confirmation, opens the view its hash names, follows hash changes and unmounts on pagehide", async () => {
    const { rendered, shell } = await loadPage("space", "#filter%20view");
    expect(rendered[0]).toEqual(["compose", "page", "object"]);
    expect(rendered[1]).toEqual(["space", [{ id: "a", title: "A", mount: expect.any(Function) }], "filter view"]);
    window.location.hash = "#chat";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(shell.show).toHaveBeenLastCalledWith("chat");
    window.location.hash = "";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(shell.show).toHaveBeenLastCalledWith(undefined);
    window.dispatchEvent(new Event("pagehide"));
    expect(shell.unmount).toHaveBeenCalledTimes(1);
  });

  it("the popup reads the displayed message through the page's selection, asks the inline panel's two permissions, and unmounts on pagehide", async () => {
    const { rendered, shell, app } = await loadPage("popup");
    expect(rendered[0]).toEqual(["compose", "page", "object"]);
    const deps = rendered[1]![1] as { displayed: () => Promise<unknown>; display: { has: () => Promise<boolean>; request: () => Promise<boolean> }; requestReadAccess: () => Promise<unknown> };
    await deps.displayed();
    expect(app.selection.displayedMessages).toHaveBeenCalledTimes(1);
    await deps.display.has();
    await deps.display.request();
    expect(app.permissions.has).toHaveBeenCalledWith(["scripting", "messagesRead"]);
    expect(app.permissions.request).toHaveBeenCalledWith(["scripting", "messagesRead"]);
    window.dispatchEvent(new Event("pagehide"));
    expect(shell.unmount).toHaveBeenCalledTimes(1);
  });

  it.each(["space", "popup"] as const)("the %s page answers a confirmation of its own request and returns undefined (synchronously) for any other message", async (page) => {
    const { listeners, answered } = await loadPage(page);
    expect(listeners).toHaveLength(1);
    expect(listeners[0]!({ mine: false })).toBeUndefined();
    await expect(listeners[0]!({ mine: true })).resolves.toEqual({ approved: false });
    expect(answered).toEqual([{ mine: false }, { mine: true }]);
  });
});
