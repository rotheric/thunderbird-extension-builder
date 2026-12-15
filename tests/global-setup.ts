// One temporary root per test run: every `mkdtempSync(join(tmpdir(), ...))` in the suite lands under it, and it is
// removed when the run ends. Without this the build/check tests leaked tens of thousands of /tmp/tbas-* directories.
// Worker processes inherit TMPDIR because globalSetup runs before they are spawned.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function setup(): () => void {
  const previous = process.env.TMPDIR;
  const root = mkdtempSync(join(tmpdir(), "tbas-run-"));
  process.env.TMPDIR = root;
  return () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(root, { recursive: true, force: true });
  };
}
