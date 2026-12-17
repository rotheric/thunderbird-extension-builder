// Build representative forks in disposable trees. Run from a full checkout with npm ci.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { copyTree, presentModules, removeModule } from "../check-removal.mjs";
const root = join(import.meta.dirname, "../..");
const variants = [
  ["Filter", ["filter"]],
  ["Search", ["semantic-search"]],
  ["Message companion", ["briefing"]],
  ["Automation", ["classification"]],
  ["Word count", []],
];
for (const [name, keep] of variants) {
  const dir = mkdtempSync(join(tmpdir(), "mail-ui-"));
  const write = (file, text) => writeFileSync(join(dir, file), text);
  const read = file => readFileSync(join(dir, file), "utf8");
  try {
    copyTree(root, dir);
    for (const id of presentModules(dir)) if (!keep.includes(id)) removeModule(dir, id);
    const manifest = JSON.parse(read("manifest.json"));
    manifest.name = name;
    if (!keep.includes("classification") && !keep.includes("briefing")) delete manifest.message_display_action;
    write("manifest.json", JSON.stringify(manifest));
    if (name === "Message companion") {
      write("src/ui/appearance.ts", read("src/ui/appearance.ts").replace("showSpace: true", "showSpace: false"));
    }
    if (name === "Word count") {
      mkdirSync(join(dir, "src/reference/word-count"));
      write("src/reference/word-count/index.ts", read("examples/word-count/index.ts").replaceAll('from "../../src/', 'from "../../'));
      write("src/composition.ts", read("src/composition.ts").replace("const moduleFactories: ModuleFactory[] = [];", `$&
// <module:word-count>
import { wordCountModule } from "./reference/word-count";
moduleFactories.push(wordCountModule);
// </module:word-count>`));
    }
    const run = (script, ...args) => execFileSync(process.execPath, [script, ...args], { cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
    run("node_modules/typescript/bin/tsc", "--noEmit");
    run("node_modules/vite/bin/vite.js", "build");
    run("scripts/package.mjs");
    assert.ok(read("build/ui/pages/space.html").includes(`<title>${name}</title>`));
    console.log("Built and checked", name);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
