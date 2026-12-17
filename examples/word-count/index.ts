// A minimal module to copy: one view in the Space and one background request. Copy this directory to `src/reference/<id>/`, remove "src/"
// from both imports below, add its block to `src/composition.ts` (docs/customization.md) and name it in AGENTS.md. It exports only its
// factory, the one thing the composition block consumes, so the copy passes check:exports. It reads no mail and calls no model, so it needs no
// permission, workflow or grant. tests/build/docs-example.test.ts keeps it compiling and runs the copy through check:exports and check:deps.
import { field, h, actionBar } from "../../src/presentation/dom";
import type { ModuleContext, ModuleRegistration } from "../../src/application";

/** The longest text the module counts. The view refuses more before sending; the handler validates every page payload anyway. */
const MAX_TEXT_CHARS = 100_000;

/** The request's answer: a count, or a reason the view can tell apart from "0 words". */
type CountAnswer = { ok: true; words: number } | { ok: false; error: "too_long" | "invalid" };

function countWords(text: string): number {
  return text.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}

export function wordCountModule(context: ModuleContext): ModuleRegistration {
  const { background } = context;
  return {
    id: "word-count",
    // The view runs in an extension page. It renders with plain DOM and asks the background, which owns all work (invariant E3').
    views: [{
      id: "word-count",
      title: "Word count",
      description: "Count words locally without accessing mail.",
      mount(target) {
        const doc = target.ownerDocument;
        // Validate pasted text explicitly, without the silent truncation of maxLength.
        const input = h(doc, "textarea", { id: "word-count-text", attrs: { rows: "5", "data-draft": true } });
        const button = h(doc, "button", { class: "primary", text: "Count", attrs: { type: "button" } });
        const output = h(doc, "p", { attrs: { role: "status" } });
        const controller = new AbortController();
        // Every click starts a new generation; a reply from an older one is dropped, so a slow answer never overwrites a newer result.
        let generation = 0;
        const show = (mine: number, text: string) => {
          if (mine === generation) output.textContent = text;
        };
        button.addEventListener("click", () => {
          const mine = ++generation;
          if (input.value.length > MAX_TEXT_CHARS) {
            show(mine, `The text is too long: at most ${MAX_TEXT_CHARS} characters.`);
            return;
          }
          void background.request("count", { text: input.value }, { signal: controller.signal }).then(
            (answer) => {
              const result = answer as CountAnswer;
              show(mine, result.ok ? `${result.words} words` : result.error === "too_long" ? "The text is too long." : "The count failed.");
            },
            () => show(mine, "The count failed."),
          );
        });
        target.append(field(doc, "Text", input), actionBar(doc, button), output);
        // The unmount function: cancel what is in flight and remove the view.
        return () => {
          controller.abort();
          target.replaceChildren();
        };
      },
    }],
    // The background side of `background.request`: `tbas.module.word-count.count` from a trusted extension page only.
    requests: {
      async handle(request) {
        const text = request.text;
        const answer: CountAnswer =
          typeof text !== "string" ? { ok: false, error: "invalid" } : text.length > MAX_TEXT_CHARS ? { ok: false, error: "too_long" } : { ok: true, words: countWords(text) };
        return answer;
      },
    },
  };
}
