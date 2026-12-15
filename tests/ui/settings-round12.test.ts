// @vitest-environment jsdom
// (xvii, xviii) The settings page carries the server revision it displays with every tool selection and, when the background says the server is another by now,
// puts the checkbox back, says so and redraws the MCP section; it shows the whole address requests go to, never a credential; the wizard's review lists the destination.
import { describe, expect, it } from "vitest";
import type { ReviewModel, SettingsModel } from "../../src/application";
import { renderReview } from "../../src/ui/onboarding-view";
import { renderMcpSection, renderSettings, type SettingsActions } from "../../src/ui/settings-view";
import { flush } from "./ui-rig";
/** The server state the fixture forms display (xxiii): a saved selection or a Retry carrying it is bound to the form. */
const SHOWN = { name: "S", url: "https://m.test/mcp", auth: { kind: "none" as const }, credentials: 0 };

const noop = async () => {};
/** A job control the background applied. */
const applied = async () => "applied" as const;
const actionsWith = (over: Partial<SettingsActions> = {}): SettingsActions => ({
  saveModel: async () => ({ status: "saved", origin: "o", message: "Saved." }),
  testModel: async () => ({ status: "ok", origin: "o", message: "ok" }),
  removeModel: async () => ({ status: "removed", message: "Removed." }),
  saveMcp: async () => ({ status: "saved", origin: "o", message: "Saved." }),
  testMcp: async () => ({ status: "ok", origin: "o", message: "ok" }),
  discoverMcp: async () => ({ status: "ok", origin: "o", message: "ok" }),
  authorizeMcp: async () => ({ status: "ok", origin: "o", message: "ok" }),
  setMcpTools: async () => ({ status: "saved", message: "Saved.", enabled: [], revision: "rev-next", shown: SHOWN }),
  disconnectMcp: async () => ({ status: "removed", message: "Disconnected." }),
  removeMcp: async () => ({ status: "removed", message: "Removed." }),
  pauseJob: applied,
  resumeJob: applied,
  cancelJob: applied,
  rebuildJob: applied,
  clearIndex: noop,
  removeOldIndex: async () => 0,
  clearAll: async () => {
    throw new Error("unused");
  },
  rerunOnboarding: noop,
  loadMcpTools: async () => undefined,
  allowMail: async () => ({ granted: true, message: "ok" }),
  refresh: () => {},
  ...over,
});
const server = { id: "s1", name: "S", url: "https://m.test/mcp?token=SECRETSECRETSECRETSECRET", origin: "https://m.test/*", address: "https://m.test/mcp?token=[redacted]", revision: "rev-1", originGranted: true, auth: { kind: "none" as const }, tools: [{ name: "a", enabled: false }] };

describe("an MCP tool selection carries the revision it was made for", () => {
  it("sends the displayed revision; a stale answer puts the checkbox back, says why and redraws the MCP section", async () => {
    const calls: Array<{ enable: readonly string[]; disable: readonly string[]; revision: string | undefined }> = [];
    const refreshed: Array<readonly string[] | undefined> = [];
    const root = renderMcpSection(document, [server], actionsWith({
      setMcpTools: async (_id, change, revision) => {
        calls.push({ ...change, revision });
        return { status: "stale", message: "This server changed after its tools were shown." };
      },
      refresh: (affected) => void refreshed.push(affected),
    }));
    const box = root.querySelector<HTMLInputElement>('input[name="tool"][value="a"]')!;
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(calls).toEqual([{ enable: ["a"], disable: [], revision: "rev-1" }]);
    expect(box.checked).toBe(false); // nothing was stored
    expect(root.textContent).toContain("This server changed after its tools were shown.");
    expect(refreshed.length).toBe(1);
  });

  it("shows the address with credential-like query values redacted, never the stored one", () => {
    const root = renderMcpSection(document, [server], actionsWith());
    expect(root.textContent).toContain("Calls go to https://m.test/mcp?token=[redacted].");
    expect(root.textContent).not.toContain("Calls go to https://m.test/*");
  });
});

describe("the model sections say where requests go, with port and path", () => {
  it("shows the whole address, not the host-permission pattern", () => {
    const model: SettingsModel = {
      generative: { role: "generative", options: ["openai-compatible"] },
      embedding: { role: "embedding", options: ["openai-compatible"], config: { provider: "openai-compatible", model: "m", baseUrl: "https://e.test:8443/v1", hasApiKey: false }, origin: "https://e.test/*", address: "https://e.test:8443/v1", originGranted: true },
      mcp: [],
      indexing: { jobs: [], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true },
      onboarding: { completed: true },
      tags: { granted: true },
      watched: [],
    };
    expect(renderSettings(document, model, actionsWith()).textContent).toContain("Requests go to https://e.test:8443/v1.");
  });
});

describe("the review step lists the embedding destination", () => {
  it("renders every destination line", () => {
    const review = {
      scope: [],
      initial: { kind: "all", text: "Index all." },
      future: { enabled: false, text: "No." },
      embedding: { configured: true, local: false, destinationLines: ["Provider: OpenAI (openai)", 'Model: "m"', "Server: https://e.test:8443", "Path: /v1", "Query: none"] },
      emailLeavesComputer: true,
      egress: "sent",
      problems: [],
    } as unknown as ReviewModel;
    const root = renderReview(document, review);
    expect([...root.querySelectorAll("#review-destination li")].map((li) => li.textContent)).toEqual(review.embedding.destinationLines);
  });
});
