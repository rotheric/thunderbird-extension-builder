// @vitest-environment jsdom
import { folderTree } from "../../src/presentation/folder-tree";
// AC-UI-4: an axe-core scan (jsdom) of every rendered view reports zero critical violations (`color-contrast` is off in jsdom: MV-3 covers contrast),
// and every page stylesheet (the pages' and the inline panel's) has a `prefers-color-scheme: dark` rule and a `:focus-visible` rule.
// "Every view" is read from the registrations, so a module view added later is scanned without a change here: the Space's views, the popup's message
// views, the settings page with its module sections, the onboarding wizard, the popup shell and the inline panel.
import axe from "axe-core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountModuleSections, renderSettings } from "../../src/ui/settings-view";
import { mountWizard } from "../../src/ui/onboarding-view";
import { renderSpace } from "../../src/ui/space-shell";
import { renderPopup } from "../../src/ui/popup-shell";
import { createSettingsActions, createWizardActions } from "../../src/ui/page-actions";
import { world } from "../application/onboarding-rig";
import { flush } from "./ui-rig";

const ROOT = resolve(__dirname, "../..");
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");

async function critical(root: Element): Promise<string[]> {
  const result = await axe.run(root, { rules: { "color-contrast": { enabled: false } }, resultTypes: ["violations"] });
  return result.violations.filter((v) => v.impact === "critical").map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

/** A fresh document body that is a whole page (lang, title, main landmark), so the scan judges the view, not the harness. */
function page(title: string): HTMLElement {
  document.documentElement.lang = "en";
  document.title = title;
  const main = document.createElement("main");
  const h1 = document.createElement("h1");
  h1.textContent = title;
  main.append(h1);
  document.body.replaceChildren(main);
  return main;
}

describe("AC-UI-4: every rendered view passes an axe scan with no critical violation", () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it("each Space view (every registered module view)", async () => {
    const w = world();
    w.configure(w.defaultGenerative);
    const app = w.startPage();
    const views = app.modules.views();
    expect(views.length).toBeGreaterThan(0);
    for (const view of views) {
      const main = page("Thunderbird Agent Skeleton");
      const host = document.createElement("div");
      main.append(host);
      const shell = renderSpace(document, host, views, view.id);
      await flush(20);
      expect(await critical(document.body), view.id).toEqual([]);
      shell.unmount();
    }
  });

  it("the toolbar popup with every message view, and its states without a message", async () => {
    const w = world();
    w.configure(w.defaultGenerative);
    const app = w.startPage();
    const ref = { accountId: "a1", folderPath: "/INBOX", fingerprint: "f", lastNumericId: 1 };
    for (const displayed of [[ref], [], [ref, ref]] as const) {
      const main = page("This message");
      const host = document.createElement("div");
      main.append(host);
      const popup = renderPopup(document, host, { views: app.modules.messageViews(), displayed: async () => [...displayed], requestReadAccess: async () => ({ granted: true, message: "" }), display: { has: async () => false, request: async () => false } });
      await popup.ready;
      await flush(20);
      expect(await critical(document.body), `${displayed.length} displayed`).toEqual([]);
      popup.unmount();
    }
    const main = page("This message");
    const host = document.createElement("div");
    main.append(host);
    const denied = renderPopup(document, host, { views: [], displayed: () => Promise.reject(new Error("no permission")), requestReadAccess: async () => ({ granted: false, message: "" }), display: { has: async () => false, request: async () => false } });
    await denied.ready;
    expect(await critical(document.body), "no read access").toEqual([]);
  });

  it("the settings page with every module settings section", async () => {
    const w = world();
    w.configure(w.defaultGenerative);
    const app = w.startPage();
    const main = page("Settings");
    const model = await app.loadSettings();
    const actions = createSettingsActions(app, { openOnboarding: async () => {}, refresh: () => {} });
    const settings = renderSettings(document, model, actions);
    main.append(settings);
    const unmount = mountModuleSections(document, settings, app.modules.settingsSections());
    await flush(20);
    expect(await critical(document.body)).toEqual([]);
    unmount();
  });

  it("the expanded folder tree", async () => {
    const folders = ["/Inbox", "/Inbox/Team"].map(path => ({ accountId: "a", path, name: path.split("/").at(-1)! }));
    page("Choose folders").append(folderTree(document, folders, [folders[1]!], () => {}));
    expect(await critical(document.body)).toEqual([]);
  });

  it("the onboarding wizard", async () => {
    const w = world();
    const app = w.startPage();
    const main = page("Set up Thunderbird Agent Skeleton");
    const host = document.createElement("div");
    main.append(host);
    const flow = app.createOnboarding();
    mountWizard(document, host, flow, createWizardActions(app, flow));
    await flush(20);
    expect(await critical(document.body)).toEqual([]);
  });

  it("the inline panel (rendered in its shadow root)", async () => {
    let shadow: ShadowRoot | undefined;
    const attach = Element.prototype.attachShadow;
    vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, init: ShadowRootInit) {
      shadow = attach.call(this, { ...init, mode: "open" });
      return shadow;
    });
    page("A message");
    vi.stubGlobal("browser", { runtime: { getManifest: () => ({ name: "Thunderbird Agent Skeleton" }), sendMessage: async () => ({ ok: true, insights: [{ title: "Summary", text: "A short summary." }] }) } });
    vi.resetModules();
    // A classic script (no module exports), so the type checker does not resolve it: it is loaded by path.
    const panelScript: string = "../../src/ui/message-display/panel";
    await import(/* @vite-ignore */ panelScript);
    await vi.waitFor(() => expect(shadow).toBeDefined());
    const panel = shadow!.querySelector("aside")!;
    expect(await critical(panel)).toEqual([]);
    vi.restoreAllMocks();
  });
});

describe("AC-UI-4: every page stylesheet has a dark-scheme rule and a :focus-visible rule", () => {
  const pages = ["space", "popup", "settings", "onboarding"];
  it.each(pages)("ui/pages/%s.html links a stylesheet that has both rules", (name) => {
    const html = read(`src/ui/pages/${name}.html`);
    const links = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)].map((m) => m[1]!);
    expect(links.length, name).toBeGreaterThan(0);
    for (const href of links) {
      const css = read(`src/ui/pages/${href}`);
      expect(css, href).toMatch(/@media\s*\(\s*prefers-color-scheme:\s*dark\s*\)/);
      expect(css, href).toContain(":focus-visible");
    }
  });

  it("the inline panel's own stylesheet (inside its shadow root) has both rules", () => {
    const source = read("src/ui/message-display/panel.ts");
    expect(source).toMatch(/@media \(prefers-color-scheme: dark\)/);
    expect(source).toContain(":focus-visible");
  });
});
