// Invariant E1 at the type level: the places that build a transport have no default to the global `fetch` and no unchecked mode.
// These constants only compile while the option is REQUIRED (`npm run typecheck` is the assertion; the runtime check is a formality).
import { describe, expect, it } from "vitest";
import type { PiAgentRuntime, PiClientOptions } from "../../src/adapters/pi";
import type { McpClientOptions } from "../../src/adapters/mcp";
import type { BoundFetchOptions } from "../../src/adapters/mcp/bound-fetch";

type Required<T, K extends keyof T> = {} extends Pick<T, K> ? false : true;

const boundFetchNeedsOrigins: Required<BoundFetchOptions, "origins"> = true;
const mcpClientNeedsOrigins: Required<McpClientOptions, "origins"> = true;
const modelClientNeedsFetch: Required<PiClientOptions, "fetch"> = true;
const agentRuntimeNeedsFetch: Required<ConstructorParameters<typeof PiAgentRuntime>[1], "fetch"> = true;

describe("E1: origins and fetch are required options", () => {
  it("compiles only while they are required", () => {
    expect([boundFetchNeedsOrigins, mcpClientNeedsOrigins, modelClientNeedsFetch, agentRuntimeNeedsFetch]).toEqual([true, true, true, true]);
  });
});
