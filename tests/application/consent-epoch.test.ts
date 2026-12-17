// S25: the consent epoch is bounded (one entry per dependency kind, the model kind keeping two) and supersedes exactly what a full log of every
// change would: compared with that log over generated sequences of removals, model saves, grants and queries.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { ConsentEpoch, TAG_PERMISSIONS, patternCovers, sameModelSignature, type ConsentChange, type ModelSignature } from "../../src/application";
import { buildOriginPattern, isEndpointOriginPattern } from "../../src/domain";

const MODELS: ModelSignature[] = ["a", "b", "c"].map((model) => ({ provider: "openai-compatible", model, endpoint: "https://gen.example.test" }));
const ORIGINS = ["https://gen.example.test/*", "https://other.example.test/*", "https://*/*", "<all_urls>"];
const PERMISSIONS = ["messagesTags", "messagesUpdate", "compose", "accountsRead"];

/** The full log: every change kept, judged entry by entry. */
class FullLog {
  readonly entries: Array<{ generation: number; permissions: string[]; origins: string[]; model?: ModelSignature | null }> = [];
  generation = 0;
  changedSince(since: number, deps: { origin?: string; destination: ModelSignature }): ConsentChange[] {
    const found = new Set<ConsentChange>();
    for (const e of this.entries) {
      if (e.generation <= since) continue;
      if (e.permissions.some((p) => TAG_PERMISSIONS.includes(p))) found.add("permission_removed");
      if (deps.origin !== undefined && e.origins.some((o) => patternCovers(o, deps.origin!))) found.add("endpoint_permission_removed");
      if (e.model !== undefined && (e.model === null || !sameModelSignature(e.model, deps.destination))) found.add("model_changed");
    }
    return [...found];
  }
}

const op = fc.oneof(
  fc.record({ kind: fc.constant("removed" as const), permissions: fc.subarray(PERMISSIONS), origins: fc.subarray(ORIGINS) }),
  fc.record({ kind: fc.constant("model" as const), model: fc.option(fc.constantFrom(...MODELS), { nil: undefined }) }),
  fc.record({ kind: fc.constant("query" as const), back: fc.nat(12), origin: fc.option(fc.constantFrom(ORIGINS[0]!, ORIGINS[1]!), { nil: undefined }), destination: fc.constantFrom(...MODELS) }),
);

describe("ConsentEpoch", () => {
  it("supersedes exactly what the full log supersedes, with one of the reasons the log has", () => {
    fc.assert(fc.property(fc.array(op, { maxLength: 60 }), (ops) => {
      const epoch = new ConsentEpoch();
      const log = new FullLog();
      for (const o of ops) {
        if (o.kind === "removed") {
          epoch.permissionsRemoved(o.permissions, o.origins);
          log.entries.push({ generation: ++log.generation, permissions: o.permissions, origins: o.origins });
        } else if (o.kind === "model") {
          epoch.modelChanged(o.model);
          log.entries.push({ generation: ++log.generation, permissions: [], origins: [], model: o.model ?? null });
        } else {
          const since = Math.max(0, epoch.generation() - o.back);
          const deps = { ...(o.origin === undefined ? {} : { origin: o.origin }), destination: o.destination };
          const reasons = log.changedSince(since, deps);
          const got = epoch.changedSince(epoch.session, since, deps);
          if (reasons.length === 0) expect(got).toBeUndefined();
          else expect(reasons).toContain(got);
          // Another session's generation counts as before everything.
          expect(epoch.changedSince("an earlier session", epoch.generation(), deps) === undefined).toBe(log.changedSince(0, deps).length === 0);
        }
      }
    }), { numRuns: 500 });
  });

  it("stays bounded however many changes are logged", () => {
    const epoch = new ConsentEpoch();
    for (let i = 0; i < 10_000; i++) {
      epoch.permissionsRemoved(["messagesTags"], [ORIGINS[i % 2]!]);
      epoch.modelChanged(MODELS[i % 3]);
    }
    expect(epoch.size).toBeLessThanOrEqual(1 + ORIGINS.length + 2);
    expect(epoch.changedSince(epoch.session, epoch.generation() - 1, { destination: MODELS[(9_999) % 3]! })).toBeUndefined();
    expect(epoch.changedSince(epoch.session, epoch.generation() - 2, { destination: MODELS[0]! })).toBe("permission_removed");
    // Two more model changes: back to the grant's model after another one still supersedes it.
    const since = epoch.generation();
    epoch.modelChanged(MODELS[1]);
    epoch.modelChanged(MODELS[0]);
    expect(epoch.changedSince(epoch.session, since, { destination: MODELS[0]! })).toBe("model_changed");
    expect(epoch.changedSince(epoch.session, since + 1, { destination: MODELS[0]! })).toBeUndefined();
    expect(epoch.size).toBeLessThanOrEqual(1 + ORIGINS.length + 2);
  });
});

describe("a removed pattern covers every origin pattern a grant can depend on", () => {
  /** What the extension can hold: the manifest's optional host patterns, requested whole or as one literal origin of them. */
  const optional: string[] = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../manifest.json"), "utf8")).optional_host_permissions;
  /** WebExtension match-pattern semantics, for whole origins only: does `entry` match every URL of `origin` (`<scheme>://<host>/*`)? */
  const matches = (entry: string, origin: string): boolean => {
    if (entry === "<all_urls>") return true;
    const e = /^(\*|https?):\/\/([^/]+)\/\*$/.exec(entry);
    const o = /^(https?):\/\/([^/]+)\/\*$/.exec(origin)!;
    if (e === null) return false;
    return (e[1] === "*" || e[1] === o[1]) && (e[2] === "*" || e[2] === o[2] || (e[2]!.startsWith("*.") && o[2]!.endsWith(e[2]!.slice(1))));
  };
  const broad = (entry: string) => entry === "<all_urls>" || /^(\*|https?):\/\/\*\/\*$/.test(entry);
  const host = fc.domain().filter((h) => !h.includes("*"));
  const builtOrigin = fc.oneof(host.map((h) => buildOriginPattern("https:", h)), fc.constantFrom("localhost", "127.0.0.1", "[::1]").map((h) => buildOriginPattern("http:", h)));

  it("every optional host pattern is one literal origin (the shape `originPattern` builds) or a broad pattern `patternCovers` handles", () => {
    expect(optional.length).toBeGreaterThan(0);
    for (const entry of optional) expect({ entry, handled: isEndpointOriginPattern(entry) || broad(entry) }).toEqual({ entry, handled: true });
  });

  it("removing any of them supersedes every origin pattern the extension builds under it", () => {
    fc.assert(fc.property(fc.constantFrom(...optional), builtOrigin, (entry, origin) => {
      if (matches(entry, origin)) expect(patternCovers(entry, origin)).toBe(true);
      if (isEndpointOriginPattern(entry)) expect(patternCovers(entry, entry)).toBe(true);
    }), { numRuns: 500 });
  });
});
