import type { McpDiscovery, McpService } from "../../src/application";

type Selecting = Pick<McpService, "snapshot" | "setEnabledTools">;

/**
 * Enables tools the one way the enabled set can change (MCP selection authority): the revision of ONE snapshot, then `setEnabledTools` with it.
 * `"all"`: every tool the snapshot shows.
 */
export async function selectTools(service: Selecting, id: string, enable: "all" | readonly string[]): Promise<McpDiscovery> {
  const snap = await service.snapshot(id);
  if (!snap) throw new Error(`no MCP server "${id}" to select tools for`);
  // The selection as a whole set, expressed as the one form the service takes: a per-tool delta against what the snapshot shows (names it does not show are named
  // anyway, so a test of an unknown name still meets the service's refusal).
  const names = snap.tools.map((t) => t.name);
  const wanted = new Set(enable === "all" ? names : enable);
  return service.setEnabledTools(id, { enable: [...wanted], disable: names.filter((n) => !wanted.has(n)) }, snap.revision);
}

/** A discovery followed by a selection (what the settings page does with two clicks). */
export async function discoverAndSelect(service: Selecting & Pick<McpService, "discover">, id: string, enable: "all" | readonly string[], options?: { signal?: AbortSignal }): Promise<McpDiscovery> {
  await service.discover(id, options);
  return selectTools(service, id, enable);
}
