// Chat may tokenize Markdown, but must never parse a string as HTML.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { strip } from "../../../scripts/check-deps.mjs";

const DIR = join(import.meta.dirname, "../../../src/reference/chat");
const FORBIDDEN = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|insertAdjacentElement|document\.write|createContextualFragment|DOMParser|srcdoc|setHTML|eval|Function)\b/;
const sources = readdirSync(DIR).filter((f) => f.endsWith(".ts")).map((f) => [f, strip(readFileSync(join(DIR, f), "utf8")).blank] as const);

describe("the chat never turns a string into markup", () => {
  it("has sources to check", () => {
    expect(sources.map(([f]) => f).sort()).toEqual(["errors.ts", "index.ts", "markdown.ts", "prompts.ts", "remote.ts", "requests.ts", "session.ts", "tools.ts", "view.ts"]);
  });

  it.each(sources)("%s uses no HTML-building API", (file, code) => {
    expect(FORBIDDEN.exec(code)?.[0], file).toBeUndefined();
  });

  it("only the reply renderer can import the Markdown lexer", () => {
    for (const [file] of sources) {
      const specs = [...readFileSync(join(DIR, file), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]!);
      if (file === "markdown.ts") {
        expect(readFileSync(join(DIR, file), "utf8")).toMatch(/import \{ Lexer(?:, type \w+)* \} from "marked"/);
      }
      for (const spec of specs.filter(spec => file !== "markdown.ts" || spec !== "marked")) expect(spec, file).toMatch(/^\.{1,2}\/|^\.\.\/\.\.\/(domain|application)$/);
    }
  });

  it("the detector is sensitive: markup-building code is caught", () => {
    for (const bad of ["el.innerHTML = text;", "el.insertAdjacentHTML('beforeend', x)", "new DOMParser()", "document.write(x)", "eval(x)"]) expect(FORBIDDEN.test(strip(bad).blank), bad).toBe(true);
    expect(FORBIDDEN.test(strip("// innerHTML is never used\nconst s = 'innerHTML';").blank)).toBe(false); // prose and strings are not code
  });
});
