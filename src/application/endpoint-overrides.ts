import type { ModelRole, ModelConfig } from "../domain";
import { refuseWhileClearing, type ClearGate } from "./clear-latch";
import { withoutStoredOverrides, type ModelSignature, type RemoveOutcome } from "./endpoint-setup";
import type { ModelSettingsStore } from "./model-settings";

// "Reset kept settings" (S10.1): the per-model settings a stored configuration keeps although the form does not show them (`keepStoredOverrides`)
// are dropped, for the configuration the page displayed only. `EndpointOps.resetModelOverrides` runs this under its exclusive lock (E2).

const STALE_RESET_MESSAGE = "This was changed after the page showed it (in another tab, perhaps), so nothing was reset. The page was refreshed; check it and try again.";

/**
 * Stores the displayed configuration without the kept settings, or answers `stale` (nothing written) when the stored one is not the displayed
 * signature or keeps other settings than `kept`. Refused while clearing, before the read and before the write (E4); `onConfigChanged` follows the
 * write as after a save.
 */
export async function resetKeptOverrides(
  deps: { models: ModelSettingsStore; latch?: ClearGate; onConfigChanged?: (role: ModelRole, committed: ModelConfig | undefined) => Promise<boolean> },
  role: ModelRole,
  expected: ModelSignature,
  kept: readonly string[],
): Promise<RemoveOutcome> {
  refuseWhileClearing(deps.latch, "resetting model settings");
  const stored = withoutStoredOverrides(await deps.models.get(role), expected, kept);
  if (stored === undefined) return { status: "stale", message: STALE_RESET_MESSAGE };
  refuseWhileClearing(deps.latch, "resetting model settings");
  await deps.models.set(role, stored);
  await deps.onConfigChanged?.(role, stored);
  return { status: "removed", message: "The kept settings were reset: the stored configuration is now what the form shows." };
}
