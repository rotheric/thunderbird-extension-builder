// Endpoint URL policy: https anywhere; plain http only on loopback (docs/compatibility.md permission table).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { embeddingsUrl } from "../../src/adapters/models/embeddings";
import { bindModel } from "../../src/adapters/pi/models";
import { ModelSettingsError, ModelSettingsStore } from "../../src/application";
import fc from "fast-check";
import { buildOriginPattern, endpointUrlProblem, isAllowedEndpointUrl, originPattern, type ModelConfig } from "../../src/domain";
import { resolveCapabilities } from "../../src/adapters/models";
import { MemorySettingsStorage } from "../doubles/settings-storage";

const ACCEPTED = ["http://localhost:11434", "http://localhost:11434/v1", "http://127.0.0.1", "http://127.0.0.1:9000/v1", "http://[::1]", "http://[::1]:8080/v1", "https://example.org", "https://api.anything.example/v1", "https://192.168.1.20:11434/v1", "HTTP://LOCALHOST:1"];
const REJECTED = [
  "http://example.org",
  "http://192.168.1.20:11434",
  "http://10.0.0.1",
  "http://0.0.0.0",
  "http://localhost@evil.org",
  "http://127.0.0.1@evil.org",
  "http://127.0.0.1.evil.org",
  "http://localhost.evil.org",
  "http://evil.org/127.0.0.1",
  "http://evil.org#@localhost",
  "http://[::ffff:8.8.8.8]",
  "http://128.0.0.1",
  "http://127.0.0.2",
  "http://127.1.2.3",
  "http://127.255.255.254:8080",
  "http://[::2]",
  "http://[0:0:0:0:0:0:0:2]",
  "https://user:pw@example.org",
  "http://user:pw@localhost",
  "https://*/v1",
  "https://*.example.com/",
  "https://a*b.com/",
  "https://a%2Ab.com/",
  "https://example.com./v1",
  "https://[fe80::1%25eth0]/",
  "http://[::1%25lo]/",
  "https://exa%6Dple.com%2A/",
  "ftp://localhost",
  "file:///etc/passwd",
  "localhost:11434",
  "",
];

describe("endpoint URL policy", () => {
  it.each(ACCEPTED)("accepts %s", (url) => {
    expect(endpointUrlProblem(url)).toBeUndefined();
    expect(isAllowedEndpointUrl(url)).toBe(true);
  });
  it.each(REJECTED)("rejects %s with a reason", (url) => {
    expect(isAllowedEndpointUrl(url)).toBe(false);
    expect(endpointUrlProblem(url)).toEqual(expect.stringMatching(/baseUrl/));
  });
  it("names https and the loopback hosts in the reason for plain http to another host", () => {
    expect(endpointUrlProblem("http://example.org")).toMatch(/https.*localhost.*127\.0\.0\.1.*\[::1\]/);
  });
});

describe("the plain-http hosts are exactly the documented permission origins", () => {
  it("docs/compatibility.md lists http://localhost/*, http://127.0.0.1/* and http://[::1]/* in the optional host permission row", () => {
    const row = readFileSync(resolve(import.meta.dirname, "../../docs/compatibility.md"), "utf8").split("\n").find((l) => l.startsWith("| `optional_host_permissions`"));
    expect(row).toBeDefined();
    for (const pattern of ["https://*/*", "http://localhost/*", "http://127.0.0.1/*", "http://[::1]/*"]) expect(row).toContain(`\`${pattern}\``);
  });
});

describe("every place an endpoint is accepted applies the policy", () => {
  const store = () => new ModelSettingsStore({ storage: new MemorySettingsStorage(), capabilitiesOf: resolveCapabilities });

  it.each(["generative", "embedding"] as const)("settings store (%s): refuses plain http to a remote host with a ModelSettingsError carrying the reason, and stores nothing", async (role) => {
    const settings = store();
    for (const baseUrl of REJECTED.filter((u) => u !== "")) {
      const refused = await settings.set(role, { provider: "openai-compatible", model: "m", baseUrl }).then(() => undefined, (e: unknown) => e);
      expect(refused, baseUrl).toBeInstanceOf(ModelSettingsError);
      expect((refused as Error).message).toMatch(/baseUrl/);
    }
    expect(await settings.get(role)).toBeUndefined();
  });

  it.each(ACCEPTED)("settings store: accepts %s", async (baseUrl) => {
    const settings = store();
    await expect(settings.set("generative", { provider: "openai-compatible", model: "m", baseUrl })).resolves.toBeUndefined();
    expect((await settings.get("generative"))?.baseUrl).toBe(baseUrl);
  });

  it("a stored record with a remote plain-http endpoint (written before this rule) reads as not configured", async () => {
    const storage = new MemorySettingsStorage();
    await storage.set("tbas.model.generative", { provider: "openai-compatible", model: "m", baseUrl: "http://example.org/v1" });
    const settings = new ModelSettingsStore({ storage, capabilitiesOf: resolveCapabilities });
    expect(await settings.get("generative")).toBeUndefined();
  });

  it("embeddings adapter: refuses plain http to a remote host before any request URL is built", () => {
    const config: ModelConfig = { provider: "openai-compatible", model: "e", baseUrl: "http://example.org/v1" };
    expect(() => embeddingsUrl(config)).toThrow(/baseUrl must use https/);
    expect(embeddingsUrl({ ...config, baseUrl: "http://localhost:11434/v1" })).toBe("http://localhost:11434/v1/embeddings");
    expect(embeddingsUrl({ ...config, baseUrl: "https://example.org/v1" })).toBe("https://example.org/v1/embeddings");
    // the path gets `/embeddings`; the query stays after it and the fragment (never sent) goes
    expect(embeddingsUrl({ ...config, baseUrl: "https://example.org/v1?api-version=1" })).toBe("https://example.org/v1/embeddings?api-version=1");
    expect(embeddingsUrl({ ...config, baseUrl: "https://example.org/v1/?api-version=1#frag" })).toBe("https://example.org/v1/embeddings?api-version=1");
    expect(embeddingsUrl({ ...config, baseUrl: "https://example.org?x=1" })).toBe("https://example.org/embeddings?x=1");
  });

  it.each(["ollama", "openai-compatible", "openai", "anthropic"] as const)("provider config (%s): bindModel refuses plain http to a remote host", (provider) => {
    const model = provider === "openai" ? "gpt-4o" : provider === "anthropic" ? "claude-sonnet-4-5" : "m";
    expect(() => bindModel({ provider, model, baseUrl: "http://example.org/v1" })).toThrow(/baseUrl must use https/);
    expect(() => bindModel({ provider, model, baseUrl: "https://example.org/v1" })).not.toThrow(/baseUrl/);
  });
});

describe("a host-permission pattern is never a wildcard", () => {
  it.each(["https://*/v1", "https://*.example.com/", "https://a*b.com/", "https://a%2Ab.com/", "https://example.com./", "https://[fe80::1%25eth0]/"])("%s yields no pattern and no permission request", (url) => {
    expect(originPattern(url)).toBeUndefined();
  });
  it("originPattern never returns a pattern with `*` in its host, for any URL at all", () => {
    const hostChars = fc.constantFrom(..."ab1-._*%:[]@".split(""));
    fc.assert(
      fc.property(fc.constantFrom("https", "http"), fc.array(hostChars, { minLength: 0, maxLength: 12 }).map((c) => c.join("")), (scheme, host) => {
        const pattern = originPattern(`${scheme}://${host}/v1`);
        if (pattern === undefined) return true;
        const hostPart = pattern.slice(pattern.indexOf("//") + 2, -2);
        return !hostPart.includes("*") && hostPart !== "" && pattern.endsWith("/*") && !pattern.slice(0, -1).includes("*");
      }),
      { numRuns: 3000 },
    );
  });
  it("the assembler itself throws for a host that is not one literal host (defence in depth)", () => {
    for (const host of ["*", "*.example.com", "a*b.com", "", "example.com.", "a%2Ab"]) expect(() => buildOriginPattern("https:", host), host).toThrow();
    expect(buildOriginPattern("https:", "api.example.com")).toBe("https://api.example.com/*");
    expect(buildOriginPattern("http:", "[::1]")).toBe("http://[::1]/*");
  });
  it("an IDN host is accepted in its punycode form", () => {
    expect(originPattern("https://bücher.example/")).toBe("https://xn--bcher-kva.example/*");
  });
});
