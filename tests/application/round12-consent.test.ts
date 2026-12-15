// (xvii) A consent, confirmation or review surface shows at least what the authorisation binds, and never a credential. The wizard's review shows the embedding
// destination the consent key covers (provider, model, origin with port, path, query), the settings label of future indexing names it, and an MCP confirmation shows the
// whole address and the authentication its approval is bound to.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { consentKey, describeConfirmation, describeDestination, describeFutureIndexing, summarizeDestination, type FutureIndexing } from "../../src/application";
import { embeddingProviderId } from "../../src/adapters/embeddings";
import { describeAddress, type ModelConfig } from "../../src/domain";
import { TEST_KEY } from "../doubles/install-key";
import { EMB_URL, folder, world } from "./onboarding-rig";

const SECRET = "Zx9Qp7Lm3VbN5tRk2WsD8aYc"; // looks like a credential: long, opaque

const keyOf = async (config: ModelConfig) => consentKey(await embeddingProviderId(config, TEST_KEY), config.model);
const urlOf = (config: ModelConfig) => config.baseUrl!;

const hosts = fc.constantFrom("emb.example.test", "api.example.test", "localhost");
const ports = fc.constantFrom("", ":8443", ":9000", ":11434");
const paths = fc.constantFrom("", "/v1", "/v2", "/openai/deployments/a", "/openai/deployments/b");
const queryNames = fc.constantFrom("api-version", "deployment", "key", "api_key", "token", "region");
const queryValue = fc.constantFrom("1", "2", "2024-02-01", SECRET, `${SECRET}x`);
const queries = fc.array(fc.tuple(queryNames, queryValue), { maxLength: 3 });
const providers = fc.constantFrom("openai-compatible", "ollama", "openai" as const) as fc.Arbitrary<ModelConfig["provider"]>;
const models = fc.constantFrom("emb-1", "emb-2", "text-embedding-3-small", 'quote"d');
const configs: fc.Arbitrary<ModelConfig> = fc.record({ provider: providers, host: hosts, port: ports, path: paths, query: queries, model: models }).map((r) => {
  const scheme = r.host === "localhost" ? "http" : "https";
  const search = r.query.length === 0 ? "" : `?${new URLSearchParams(r.query).toString()}`;
  return { provider: r.provider, model: r.model, baseUrl: `${scheme}://${r.host}${r.port}${r.path}${search}`, apiKey: "k" };
});

describe("the review shows what the consent key binds (invariant xvii)", () => {
  it("property: two embedding configurations with different consent keys are shown differently, and no line carries a credential", async () => {
    await fc.assert(
      fc.asyncProperty(configs, configs, async (a, b) => {
        const [ka, kb] = [await keyOf(a), await keyOf(b)];
        const [la, lb] = [describeDestination(ka, urlOf(a)), describeDestination(kb, urlOf(b))];
        if (ka !== kb) expect(la).not.toEqual(lb);
        // The summary line used by the settings label tells them apart too.
        if (ka !== kb) expect(summarizeDestination(ka)).not.toBe(summarizeDestination(kb));
        for (const line of [...la, ...lb]) expect(line).not.toContain(SECRET);
      }),
      { numRuns: 400 },
    );
  });

  it("a port, a path, a model and a redacted query value each change the text; the query shows its fingerprint and hides credential-like values", async () => {
    const base: ModelConfig = { provider: "openai-compatible", model: "emb-1", baseUrl: "https://emb.example.test/v1?api-version=1&key=AAAA" };
    const text = async (c: ModelConfig) => describeDestination(await keyOf(c), urlOf(c)).join("\n");
    const shown = await text(base);
    expect(shown).toContain("OpenAI-compatible endpoint (openai-compatible)");
    expect(shown).toContain('Model: "emb-1"');
    expect(shown).toContain("Server: https://emb.example.test");
    expect(shown).toContain("Path: /v1");
    expect(shown).toContain("api-version=1&key=[redacted]");
    for (const other of [{ ...base, baseUrl: "https://emb.example.test:8443/v1?api-version=1&key=AAAA" }, { ...base, baseUrl: "https://emb.example.test/v2?api-version=1&key=AAAA" }, { ...base, model: "emb-2" }, { ...base, baseUrl: "https://emb.example.test/v1?api-version=1&key=BBBB" }, { ...base, baseUrl: "https://emb.example.test/v1?api-version=2&key=AAAA" }]) {
      expect(await text(other)).not.toBe(shown);
    }
  });

  it("the wizard's review lists the destination (full origin with port, path, model, redacted query) and says where mail goes by origin", async () => {
    const w = world();
    const embedding: ModelConfig = { provider: "openai-compatible", baseUrl: `https://emb.example.test:8443/v1?api-version=3&api_key=${SECRET}`, model: "emb-1", apiKey: "sk-x", dimensions: 4 };
    w.configure(w.defaultGenerative, embedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add("https://emb.example.test/*");
    const page = w.startPage();
    const flow = page.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    const review = await flow.review();
    const lines = review.embedding.destinationLines.join("\n");
    expect(lines).toContain("Server: https://emb.example.test:8443");
    expect(lines).toContain("Path: /v1");
    expect(lines).toContain('Model: "emb-1"');
    expect(lines).toContain("api-version=3&api_key=[redacted]");
    expect(review.egress).toContain("https://emb.example.test:8443");
    expect(JSON.stringify(review)).not.toContain(SECRET);
    // A different port, same host: a different review.
    w.configure(undefined, { ...embedding, baseUrl: `https://emb.example.test:9443/v1?api-version=3&api_key=${SECRET}` });
    const other = await page.createOnboarding().review();
    expect(other.embedding.destinationLines).not.toEqual(review.embedding.destinationLines);
  });
});

describe("the settings label of future indexing names the destination the opt-in is bound to (invariant xvii)", () => {
  it("two opt-ins for different destinations are labelled differently", async () => {
    const [k1, k2] = [await keyOf({ provider: "openai-compatible", model: "emb-1", baseUrl: EMB_URL }), await keyOf({ provider: "openai-compatible", model: "emb-1", baseUrl: "https://emb.example.test:8443/v1" })];
    const on = (destination: string): FutureIndexing => ({ enabled: true, epoch: 1, folders: [folder("acct", "/Inbox")], destination } as FutureIndexing);
    const [l1, l2] = [describeFutureIndexing(on(k1), true, true), describeFutureIndexing(on(k2), true, true)];
    expect(l1).toContain("https://emb.example.test/v1");
    expect(l2).toContain("https://emb.example.test:8443/v1");
    expect(l1).not.toBe(l2);
  });
});

describe("an MCP confirmation shows the address and authentication its approval is bound to (invariant xvii)", () => {
  const request = (address: string, auth: string, fingerprint: string) => ({ kind: "mcp" as const, server: "crm", tool: "send", args: {}, origin: "https://crm.example.test", address, auth, fingerprint });
  it("shows the path and query (credential-like values redacted), the authentication and a fingerprint; two bound configurations are shown differently", () => {
    const a = describeConfirmation(request(describeAddress(`https://crm.example.test/mcp/a?token=${SECRET}`), "none", "aaaa")).lines.join("\n");
    const b = describeConfirmation(request(describeAddress(`https://crm.example.test/mcp/b?token=${SECRET}`), "none", "bbbb")).lines.join("\n");
    const c = describeConfirmation(request(describeAddress(`https://crm.example.test/mcp/a?token=${SECRET}`), 'header ("X-Api-Key")', "cccc")).lines.join("\n");
    expect(a).toContain("Address: https://crm.example.test/mcp/a?token=[redacted]");
    expect(a).toContain("Authentication: none");
    expect(a).not.toContain(SECRET);
    expect(new Set([a, b, c]).size).toBe(3);
  });
});
