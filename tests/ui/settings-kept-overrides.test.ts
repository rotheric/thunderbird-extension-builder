// @vitest-environment jsdom
// "Reset kept settings" (S14, deferred finding S10.1): the model section names the stored settings a save keeps without showing them (names only, never a
// value), and offers a reset bound to the displayed signature and kept names. Done or stale, the section is drawn again from storage with the outcome.
import { describe, expect, it } from "vitest";
import { MODEL_SETTINGS_KEYS, type ModelSectionModel } from "../../src/application";
import type { ModelConfig } from "../../src/domain";
import { keptText, renderModelSection, type RefreshNotice, type SettingsActions } from "../../src/ui/settings-view";
import { GEN_URL, world } from "../application/onboarding-rig";
import { buttonByText, click, createSettingsActions, flush } from "./ui-rig";

const stored: ModelConfig = { provider: "openai-compatible", baseUrl: GEN_URL, model: "gen-1", apiKey: "sk-kept-SENTINEL", maxRetries: 0, contextBudget: 4096, capabilities: { toolCalling: false } };
const hasButton = (root: ParentNode, text: string) => [...root.querySelectorAll("button")].some((b) => b.textContent === text);

describe("the model section names the kept settings and resets them through the background", () => {
  it("shows the names only; the reset stores the displayed configuration without them, and the redraw from storage has neither note nor button", async () => {
    const w = world();
    w.configure(stored);
    w.origins.granted.add("https://gen.example.test/*");
    const app = w.startPage();
    const refreshed: Array<{ affected: readonly string[] | undefined; notice: RefreshNotice | undefined }> = [];
    const actions = createSettingsActions(app, { openOnboarding: async () => {}, refresh: (affected, notice) => void refreshed.push({ affected, notice }) });
    const root = renderModelSection(document, (await app.loadSettings()).generative, actions);
    expect(root.textContent).toContain(keptText(["maxRetries", "contextBudget", "capabilities"]));
    expect(root.outerHTML).not.toContain("4096");
    expect(root.outerHTML).not.toContain("sk-kept-SENTINEL");

    click(buttonByText(root, "Reset kept settings"));
    await flush();

    expect(await w.storage.get(MODEL_SETTINGS_KEYS.generative)).toEqual({ provider: "openai-compatible", baseUrl: GEN_URL, model: "gen-1", apiKey: "sk-kept-SENTINEL" });
    expect(w.origins.requests).toEqual([]); // nothing new to grant: the endpoint is unchanged
    expect(refreshed).toEqual([{ affected: ["section-generative"], notice: { text: expect.stringMatching(/reset/), kind: "ok", section: "section-generative" } }]);
    const redrawn = renderModelSection(document, (await app.loadSettings()).generative, actions);
    expect(redrawn.textContent).not.toContain("Kept from the stored configuration");
    expect(hasButton(redrawn, "Reset kept settings")).toBe(false);
  });

  const displayed: ModelSectionModel = { role: "embedding", options: ["openai-compatible"], config: { provider: "openai-compatible", model: "emb-1", baseUrl: "https://emb.test/v1", hasApiKey: false, kept: ["contextBudget"] } };
  const actionsWith = (over: Partial<SettingsActions>) => ({ ...createSettingsActions(world().startPage(), { openOnboarding: async () => {}, refresh: () => {} }), ...over });

  it("carries the displayed signature and kept names; a stale answer redraws both affected sections and says why", async () => {
    const sent: unknown[] = [];
    const refreshed: Array<{ affected: readonly string[] | undefined; notice: RefreshNotice | undefined }> = [];
    const stale = { status: "stale" as const, message: "Changed meanwhile; nothing was reset." };
    const root = renderModelSection(document, displayed, actionsWith({ resetModelOverrides: async (...args) => (sent.push(args), stale), refresh: (affected, notice) => void refreshed.push({ affected, notice }) }));
    click(buttonByText(root, "Reset kept settings"));
    await flush();
    expect(sent).toEqual([["embedding", { provider: "openai-compatible", model: "emb-1", endpoint: "https://emb.test/v1" }, ["contextBudget"]]]);
    expect(refreshed).toEqual([{ affected: ["section-embedding", "section-indexing"], notice: { text: stale.message, kind: "error", section: "section-embedding" } }]);
  });

  it("a failed reset changes nothing on the page but its status line; a section with nothing kept has neither note nor button", async () => {
    const refreshed: unknown[] = [];
    const root = renderModelSection(document, displayed, actionsWith({ resetModelOverrides: async () => ({ status: "failed", message: "The background did not answer." }), refresh: (a) => void refreshed.push(a) }));
    click(buttonByText(root, "Reset kept settings"));
    await flush();
    expect(refreshed).toEqual([]);
    expect(root.querySelector(".status")!.textContent).toContain("The background did not answer.");
    const plain = renderModelSection(document, { ...displayed, config: { ...displayed.config!, kept: undefined } as never }, actionsWith({}));
    expect(hasButton(plain, "Reset kept settings")).toBe(false);
    expect(plain.textContent).not.toContain("Kept from the stored configuration");
  });
});
