// The reference modules installed in this tree, in list order (spec Decision 10, AC-REL-1). A cross-cutting test iterates these, never
// a fixed list, so it stays true in a tree with a module removed (`npm run check:removal` runs the suite in each such tree).
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { REFERENCE_MODULES } from "../scripts/lib/reference-modules.mjs";

export const INSTALLED_MODULES: readonly string[] = REFERENCE_MODULES.filter((id: string) => existsSync(resolve(import.meta.dirname, "../src/reference", id)));
export const installed = (id: string): boolean => INSTALLED_MODULES.includes(id);
