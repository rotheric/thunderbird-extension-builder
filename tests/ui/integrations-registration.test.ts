// @vitest-environment jsdom
// AC-UI-1: the production background (src/background/index.ts -> compose()) against recording `browser` doubles creates a Space on the Space page,
// a `menus` entry on the `message_list` context for every module menu, and registers the message display script via `scripting.messageDisplay`
// once `scripting` and `messagesRead` are granted: at the runtime's start-up, on install or update, or when the permission is added. The manifest
// declares a `message_display_action`, and the Space page hosts the views of the registered modules (src/ui/space-shell.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { DISPLAY_SCRIPT, SPACE_PAGE } from "../../src/application";
import { installed } from "../installed-modules";
import { renderSpace } from "../../src/ui/space-shell";
import { readRepo } from "../build/helpers";
import { world } from "../application/onboarding-rig";
import { flush } from "./ui-rig";

const BASE = "moz-extension://test-uuid/";

/** A value that answers every property, call and `await` the way a working API would (undefined from promises, no-ops from listeners). */
const permissive = (): unknown => new Proxy(function () {}, { get: (_t, prop) => (prop === "then" ? undefined : permissive()), apply: () => Promise.resolve(undefined) });

/** A `browser` that records the UI namespaces (spaces, menus, scripting, runtime, permissions) and answers every other one permissively. */
function recordingBrowser(granted: Set<string>) {
  const calls: Array<{ api: string; args: unknown[] }> = [];
  const listeners = new Map<string, Array<(...args: any[]) => unknown>>();
  const event = (name: string) => ({ addListener: (l: (...args: any[]) => unknown) => void listeners.set(name, [...(listeners.get(name) ?? []), l]), removeListener: () => {}, hasListener: () => false });
  const record = (api: string, result: (...args: any[]) => unknown = () => undefined) => (...args: unknown[]) => (calls.push({ api, args: structuredClone(args.filter((a) => typeof a !== "function")) }), result(...args));
  const registered: string[] = [];
  const known = {
    spaces: { create: record("spaces.create", async () => ({})), query: record("spaces.query", async () => []) },
    menus: { create: record("menus.create", (_p: unknown, callback?: () => void) => void setTimeout(() => callback?.(), 0)), removeAll: record("menus.removeAll", async () => {}), onClicked: event("menus.onClicked") },
    scripting: {
      messageDisplay: {
        getRegisteredScripts: record("scripting.messageDisplay.getRegisteredScripts", async () => registered.map((id) => ({ id }))),
        registerScripts: record("scripting.messageDisplay.registerScripts", async (scripts: Array<{ id: string }>) => void registered.push(...scripts.map((s) => s.id))),
      },
    },
    runtime: {
      id: "tbas@test",
      getURL: (path: string) => `${BASE}${path}`,
      getManifest: () => JSON.parse(readRepo("manifest.json")),
      sendMessage: async () => undefined,
      onInstalled: event("runtime.onInstalled"),
      onStartup: event("runtime.onStartup"),
      onMessage: event("runtime.onMessage"),
    },
    permissions: {
      contains: async (p: { permissions?: string[] }) => (p.permissions ?? []).every((x) => granted.has(x)),
      request: async () => false,
      getAll: async () => ({ permissions: [...granted], origins: [] }),
      onAdded: event("permissions.onAdded"),
      onRemoved: event("permissions.onRemoved"),
    },
  };
  const browser = new Proxy(known as Record<string, unknown>, { get: (t, prop) => (typeof prop !== "string" ? undefined : prop in t ? t[prop] : permissive()) });
  const fire = async (name: string, ...args: unknown[]) => {
    for (const l of listeners.get(name) ?? []) await l(...args);
    await flush(20);
  };
  return { browser, calls, fire, of: (api: string) => calls.filter((c) => c.api === api).map((c) => c.args) };
}

async function startProductionBackground(granted: string[] = []) {
  const permissions = new Set(granted);
  const double = recordingBrowser(permissions);
  vi.resetModules();
  vi.stubGlobal("browser", double.browser);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await import("../../src/background/index");
  await flush(20);
  return { ...double, permissions };
}

/** One `registerScripts` call (its arguments) with the one panel script. */
const registration = [[[{ id: DISPLAY_SCRIPT.id, js: [DISPLAY_SCRIPT.file] }]]];

describe("AC-UI-1: the production background registers the UI integrations against browser doubles", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("creates a Space whose tab is the Space page", async () => {
    const { of } = await startProductionBackground();
    expect(of("spaces.create")).toEqual([["tbas", `${BASE}${SPACE_PAGE}`, { title: JSON.parse(readRepo("manifest.json")).name }]]);
    expect(SPACE_PAGE).toBe("ui/pages/space.html");
  });

  it("creates a menus entry on the message_list context for every module menu (the filter's, when it is installed)", async () => {
    const { of } = await startProductionBackground();
    const created = of("menus.create").map(([p]) => p as { id: string; contexts: string[] });
    expect(created.length > 0).toBe(installed("filter"));
    for (const entry of created) expect(entry.contexts).toEqual(["message_list"]);
    expect(of("menus.removeAll")).toHaveLength(1);
  });

  it("the manifest declares a message_display_action (the analysis popup)", () => {
    const manifest = JSON.parse(readRepo("manifest.json")) as { message_display_action?: { default_popup?: string } };
    expect(manifest.message_display_action?.default_popup).toBe("ui/pages/popup.html");
  });

  it("registers no display script at an ordinary start (no permission read while the event page starts)", async () => {
    const { of } = await startProductionBackground(["scripting", "messagesRead"]);
    expect(of("scripting.messageDisplay.registerScripts")).toEqual([]);
  });

  it("registers the display script via scripting.messageDisplay at the runtime's start-up when scripting and messagesRead are granted", async () => {
    const { of, fire } = await startProductionBackground(["scripting", "messagesRead"]);
    await fire("runtime.onStartup");
    expect(of("scripting.messageDisplay.registerScripts")).toEqual(registration);
    await fire("runtime.onStartup"); // registered already: not again
    expect(of("scripting.messageDisplay.registerScripts")).toEqual(registration);
  });

  it.each(["install", "update"])("registers it after onInstalled (%s) when permitted", async (reason) => {
    const { of, fire } = await startProductionBackground(["scripting", "messagesRead"]);
    await fire("runtime.onInstalled", { reason });
    expect(of("scripting.messageDisplay.registerScripts")).toEqual(registration);
  });

  it("without the permissions it is not registered; once permissions.onAdded reports both granted, it is", async () => {
    const { of, fire, permissions } = await startProductionBackground(["scripting"]);
    await fire("runtime.onStartup");
    expect(of("scripting.messageDisplay.registerScripts")).toEqual([]);
    permissions.add("messagesRead");
    await fire("permissions.onAdded", { permissions: ["messagesRead"], origins: [] });
    expect(of("scripting.messageDisplay.registerScripts")).toEqual(registration);
  });
});

describe("AC-UI-1: the Space page hosts the registered module views", () => {
  afterEach(() => document.body.replaceChildren());

  it("shows a switch for every registered view, mounts one at a time and unmounts the previous on a switch", async () => {
    const w = world();
    w.configure(w.defaultGenerative);
    const views = w.startPage().modules.views();
    expect(views.length).toBeGreaterThan(0);
    const root = document.createElement("main");
    document.body.append(root);
    const shell = renderSpace(document, root, views);
    await flush(10);
    const titles = [...root.querySelectorAll("nav button")].map((b) => b.textContent);
    expect(titles).toEqual(views.length === 1 ? [] : views.map((v) => v.navigationLabel ?? v.title));
    for (const view of views) {
      shell.show(view.id);
      await flush(5);
      expect(root.querySelector("section.view h2")?.textContent).toBe(view.title);
      expect(root.querySelectorAll("section.view > div[role=region]")).toHaveLength(1);
    }
    shell.unmount();
  });
});

it("a fork without Space views or setup requirements keeps the native mail UI clear", async () => {
  const w = world();
  const ensureSpace = vi.fn(async () => {});
  const app = w.startBackground({ modules: [() => ({ id: "simple" })], uiHost: {
    ensureSpace, setMenus: async () => {}, registerDisplayScript: async () => {},
    clickOf: () => undefined, clickedMessages: async () => [], displayedIn: async () => [], openPage: async () => {},
  } });
  expect(await app.handleInstalled({ reason: "install" })).toBe("ignored");
  expect(w.opener.tabs).toEqual([]);
  expect(ensureSpace).not.toHaveBeenCalled();
});
