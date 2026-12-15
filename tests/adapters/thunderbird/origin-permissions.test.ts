// The narrowest point before `browser.permissions`: only the exact single-host patterns `originPattern` builds are asked for, probed or dropped.
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserOriginPermissions } from "../../../src/adapters/thunderbird";
import { isEndpointOriginPattern, originPattern } from "../../../src/domain";

const calls: string[] = [];
const install = () => {
  const record = (kind: string) => async (p: { origins?: string[] }) => (calls.push(`${kind}:${p.origins?.join(",")}`), true);
  (globalThis as unknown as { browser?: unknown }).browser = { permissions: { contains: record("has"), request: record("request"), remove: record("remove") } };
};
afterEach(() => {
  calls.length = 0;
  delete (globalThis as unknown as { browser?: unknown }).browser;
});

const WIDE = ["https://*/*", "*://*/*", "<all_urls>", "https://*.example.com/*", "https://a*b.com/*", "https://example.com/v1/*", "https://example.com./*", "http://example.com/*", "https:///*", "https://[fe80::1%25eth0]/*", ""];

describe("origin permissions reach the platform only as single-host patterns", () => {
  it.each(WIDE)("%j is refused by request, has and remove, and never reaches browser.permissions", async (pattern) => {
    install();
    const origins = createBrowserOriginPermissions();
    await expect(origins.request(pattern)).rejects.toThrow(/refused/);
    await expect(origins.has(pattern)).rejects.toThrow(/refused/);
    await expect(origins.remove(pattern)).rejects.toThrow(/refused/);
    expect(calls).toEqual([]);
    expect(isEndpointOriginPattern(pattern)).toBe(false);
  });

  it.each(["https://api.example.com/*", "https://192.168.1.20/*", "http://localhost/*", "http://127.0.0.1/*", "http://[::1]/*"])("%s passes through unchanged", async (pattern) => {
    install();
    const origins = createBrowserOriginPermissions();
    await origins.request(pattern);
    await origins.has(pattern);
    await origins.remove(pattern);
    expect(calls).toEqual([`request:${pattern}`, `has:${pattern}`, `remove:${pattern}`]);
    expect(isEndpointOriginPattern(pattern)).toBe(true);
  });

  it("every pattern originPattern builds is accepted", () => {
    for (const url of ["https://example.org/v1", "http://localhost:11434/v1", "http://[::1]:8080", "https://bücher.example/"]) expect(isEndpointOriginPattern(originPattern(url)!)).toBe(true);
  });
});
