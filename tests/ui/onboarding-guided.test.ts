// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { mountWizard } from "../../src/ui/onboarding-view";
import { world } from "../application/onboarding-rig";
import { buttonByText, click, createWizardActions, flush, setValue } from "./ui-rig";

async function wizard(features: ("generative" | "search" | "automation")[], searchOnly = false, steps: { title: string; mount(target: Element): () => void }[] = []) {
  const w = world();
  const background = w.startBackground();
  const app = w.startPage();
  const flow = app.createOnboarding();
  const root = document.createElement("main");
  document.body.replaceChildren(root);
  mountWizard(document, root, flow, createWizardActions(app, flow), {
    features, searchOnly, steps, settings: () => app.loadSettings(),
    finishWithoutIndexing: async () => {
      await app.link.completeOnboarding({ keepIndexing: true });
      return { status: "completed", message: "Finished" };
    },
  });
  const next = async (label: string) => {
    click(buttonByText(root, label));
    await flush(16);
    return root.querySelector("h2")?.textContent;
  };
  return { root, next, w, background };
}

describe("setup follows capabilities and the user's goals", () => {
  it("omits indexing by default and restores non-secret drafts across Back", async () => {
    const { root, next, background, w } = await wizard(["generative", "search"]);
    expect(await next("Get started")).toBe("Generative model");
    setValue(root, "model", "local-model");
    setValue(root, "apiKey", "private");
    await next("Back");
    await next("Get started");
    expect(root.querySelector<HTMLInputElement>("[name=model]")?.value).toBe("local-model");
    expect(root.querySelector<HTMLInputElement>("[name=apiKey]")?.value).toBe("");
    expect(await next("Save and continue")).toBe("Review");
    expect(root.textContent).toContain("local-model");
    await next("Confirm and finish");
    expect((await background.onboarding.state()).completed).toBe(true);
    expect(w.mailPermissions.requests).toEqual([]);
  });

  it("keeps a private endpoint editable and requires re-entry across repeated Back navigation", async () => {
    const { root, next } = await wizard(["search"]);
    await next("Get started");
    setValue(root, "provider", "openai");
    setValue(root, "baseUrl", "https://example.org/v1?private=1");
    setValue(root, "model", "embed");
    for (let i = 0; i < 2; i++) {
      await next("Back");
      await next("Get started");
      const field = root.querySelector<HTMLInputElement>("[name=baseUrl]")!;
      expect(field.closest("[hidden]")).toBeNull();
      expect(field.value).toBe("");
      expect(await next("Save and continue")).toBe("Embedding model");
      expect(root.textContent).toContain("Re-enter the connection URL");
    }
  });

  it("a dropped URL is asked for once; a second click with the field empty uses the provider's default", async () => {
    const { root, next } = await wizard(["search"]);
    await next("Get started");
    setValue(root, "provider", "openai");
    setValue(root, "baseUrl", "https://user:secret@example.org/v1");
    setValue(root, "model", "embed");
    await next("Back");
    await next("Get started");
    expect(root.querySelector<HTMLInputElement>("[name=baseUrl]")!.value).toBe("");
    expect(await next("Save and continue")).toBe("Embedding model");
    expect(root.textContent).toContain("Re-enter the connection URL");
    expect(await next("Save and continue")).toBe("Mail access");
  });

  it("keeps half-typed text that is not a URL yet across Back, without asking to re-enter it", async () => {
    const { root, next } = await wizard(["search"]);
    await next("Get started");
    setValue(root, "provider", "openai-compatible");
    setValue(root, "baseUrl", "http://local host");
    await next("Back");
    await next("Get started");
    expect(root.querySelector<HTMLInputElement>("[name=baseUrl]")!.value).toBe("http://local host");
    setValue(root, "baseUrl", "");
    await next("Save and continue");
    expect(root.textContent).not.toContain("Re-enter the connection URL");
  });

  it("opens a search-only path from a search setup link", async () => {
    const { root, next } = await wizard(["generative", "search"], true);
    expect(root.querySelectorAll("input")).toHaveLength(1);
    expect(await next("Get started")).toBe("Embedding model");
    expect(await next("Skip for now")).toBe("Mail access");
  });

  it("routes automation to separate approval without asking for mail or tag permissions", async () => {
    const { root, next, w } = await wizard(["generative", "automation"]);
    click(root.querySelector("[value=automation]"));
    await next("Get started");
    expect(await next("Skip for now")).toBe("Review");
    await next("Confirm and finish");
    expect(root.querySelector("a")?.hash).toBe("#automation");
    expect(w.mailPermissions.requests).toEqual([]);
  });

  it("shows a registered step without models and ends its authority on leave", async () => {
    const off = vi.fn();
    const { root, next } = await wizard([], false, [{ title: "Choose theme", mount: () => off }]);
    expect(await next("Get started")).toBe("Choose theme");
    expect(off).not.toHaveBeenCalled();
    expect(await next("Continue")).toBe("Review");
    expect(off).toHaveBeenCalledOnce();
    await next("Back");
    window.dispatchEvent(new Event("pagehide"));
    expect(off).toHaveBeenCalledTimes(2);
    expect(root.querySelector("input")).toBeNull();
  });
});
