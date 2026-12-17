// @vitest-environment jsdom
import { expect, it } from "vitest";
import { world } from "../application/onboarding-rig";
import { organizeSettings } from "../../src/ui/settings-navigation";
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
  expect([...page.querySelectorAll("nav a")].map(link => link.textContent)).toEqual(["Automation", "Privacy & data"]);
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
    expect(visible("headerValue")).toBe(kind === "header");
    expect(visible("clientId")).toBe(kind === "oauth");
    expect(visible("bearer")).toBe(kind === "bearer");
  }
});
