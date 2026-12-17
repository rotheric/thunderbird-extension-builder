// @vitest-environment jsdom
import { expect, it } from "vitest";
import { appearance } from "../../src/ui/appearance";
import { world } from "../application/onboarding-rig";
import { organizeSettings } from "../../src/ui/settings-navigation";
import { captureFormState, markBaseline, restoreFormState } from "../../src/ui/settings-shared";
import { createSettingsActions } from "../../src/ui/page-actions";
import { mountModuleSections, renderSettings } from "../../src/ui/settings-view";

async function setup(features: string[]) {
  const app = world().startPage();
  const model = await app.loadSettings();
  const page = renderSettings(document, model, createSettingsActions(app, { openOnboarding: async () => {}, refresh: () => {} }));
  const specs = [{ id: "test", title: "Test", category: "automation", mount() {} }];
  mountModuleSections(document, page, specs);
  const show = organizeSettings(page, model, features, specs, false);
  return { page, show };
}

it("deep links to contributed preferences, keeping drafts through category changes", async () => {
  const { page, show } = await setup(["generative", "search"]);
  show("#models");
  const field = page.querySelector<HTMLInputElement>("[name=model]")!;
  field.value = "draft";
  show("#automation");
  expect(field.closest(".preferences-group")!.hasAttribute("hidden")).toBe(true);
  expect(page.querySelector("[aria-current]")!.textContent).toBe("Automation");
  expect(page.querySelector(".preferences-group:not([hidden]) h2")!.textContent).toBe("Test");
  show("#models");
  expect(page.querySelector<HTMLInputElement>("[name=model]")!.value).toBe("draft");
  show("#unknown");
  expect(page.querySelector("[aria-current]")!.textContent).toBe("General");
});

it("omits unused setup, models, indexing and tools for a custom module", async () => {
  const { page, show } = await setup([]);
  show("#privacy");
  expect([...page.querySelectorAll("nav a")].map(link => link.textContent)).toEqual(["General", "Automation", "Privacy & data"]);
  expect(page.querySelector(".preferences-group:not([hidden]) #section-clear-all")).toBeTruthy();
  expect(page.querySelector(".preferences-group:not([hidden])")!.textContent).toContain("Read mail");
});

it("summarizes saved models and discloses optional fields for local connections", async () => {
  const app = world();
  app.configure(app.defaultGenerative);
  const pageApp = app.startPage();
  const model = await pageApp.loadSettings();
  const page = renderSettings(document, model, createSettingsActions(pageApp, { openOnboarding: async () => {}, refresh: () => {} }));
  const section = page.querySelector("#section-generative")!;
  expect(section.querySelector("strong")!.textContent).toContain(model.generative.config!.model);
  expect(section.querySelector("details")!.open).toBe(false);
  const provider = section.querySelector("select")!;
  const base = section.querySelector("[name=baseUrl]")!;
  provider.value = "openai-compatible";
  provider.dispatchEvent(new Event("change"));
  expect(base.closest("details")).toBe(section.querySelector(".editor"));
  provider.value = "ollama";
  (base as HTMLInputElement).value = "";
  provider.dispatchEvent(new Event("change"));
  expect(base.closest("details")).not.toBe(section.querySelector(".editor"));
});

it("only shows credentials for the selected authentication method", async () => {
  const { page, show } = await setup(["tools"]);
  show("#tools");
  const server = page.querySelector<HTMLDetailsElement>(".mcp-server")!;
  expect(server.open).toBe(false);
  const auth = server.querySelector("select")!;
  const visible = (name: string) => !server.querySelector(`[name=${name}]`)!.closest<HTMLElement>(".field")!.hidden;
  for (const kind of ["none", "header", "oauth", "bearer"]) {
    auth.value = kind;
    auth.dispatchEvent(new Event("change"));
    expect([...server.querySelectorAll("button")].find(b => b.textContent === "Sign in")!.hidden).toBe(kind !== "oauth");
    expect(visible("headerValue")).toBe(kind === "header");
    expect(visible("clientId")).toBe(kind === "oauth");
    expect(visible("bearer")).toBe(kind === "bearer");
  }
});

it("restores OAuth sign-in affordances from the Add server draft", async () => {
  const { page } = await setup(["tools"]);
  markBaseline(page);
  page.querySelector<HTMLSelectElement>('[name="auth"]')!.value = "oauth";
  const { page: restored } = await setup(["tools"]);
  restoreFormState(restored, captureFormState(page), new Set(["section-generative"]));
  const editor = restored.querySelector<HTMLDetailsElement>(".mcp-server")!;
  expect(editor.open).toBe(true);
  expect([...editor.querySelectorAll("button")].find(b => b.textContent === "Sign in")!.hidden).toBe(false);
});

it.each(["openai", "anthropic"] as const)("shows a saved custom %s address in the editor and summary", async provider => {
  const app = world().startPage();
  const model = await app.loadSettings();
  const address = "https://custom.example.test/v1";
  model.generative = { ...model.generative, address, origin: "https://custom.example.test/*", config: { provider, model: "test", baseUrl: address, hasApiKey: false } };
  const page = renderSettings(document, model, createSettingsActions(app, { openOnboarding: async () => {}, refresh: () => {} }));
  const section = page.querySelector("#section-generative")!;
  expect(section.textContent).toContain(address);
  const control = section.querySelector<HTMLInputElement>('[name="baseUrl"]')!;
  expect(control.value).toBe(address);
  expect(control.closest("details")).toBe(section.querySelector(".editor"));
});

it("keeps explicit search setup available when the welcome wizard is disabled", async () => {
  const original = appearance.showOnboarding;
  try {
    appearance.showOnboarding = false;
    const { page, show } = await setup(["search"]);
    show("#search");
    expect(page.querySelector("#section-onboarding")).toBeNull();
    expect(page.querySelector('.preferences-group:not([hidden]) a[href="./onboarding.html#search"]')).toBeTruthy();
  } finally {
    appearance.showOnboarding = original;
  }
});
