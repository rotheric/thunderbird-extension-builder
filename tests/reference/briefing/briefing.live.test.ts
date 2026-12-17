// AC-BRF-5: live, NON-GATING. With a live model the briefing synthesizes across threads: in every run at least one item cites messages of two
// or more threads, and an LLM judge (the model named in tests/live/README.md) rates at least 3 of 5 runs as synthesis. Skipped without
// LIVE_OPENAI_KEY.  LIVE_OPENAI_KEY=sk-... [LIVE_OPENAI_MODEL=gpt-4.1-mini] [LIVE_JUDGE_MODEL=gpt-4.1-mini] npx vitest run tests/reference/briefing/briefing.live.test.ts
// It lives with the module's tests (tests/live/README.md indexes it) so that removing the briefing module removes it too (AC-REL-1).
import { describe, expect, it } from "vitest";
import { PiModelClient } from "../../../src/adapters/pi";
import type { ModelConfig } from "../../../src/domain";
import { NOW, brief, briefingWorld } from "./rig";

const env = process.env;
const RUNS = 5;
const MIN_SYNTHESIS = 3;
const liveFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init);
const config: ModelConfig | undefined = env.LIVE_OPENAI_KEY ? { provider: "openai", apiKey: env.LIVE_OPENAI_KEY, model: env.LIVE_OPENAI_MODEL ?? "gpt-4.1-mini" } : undefined;

/** Three threads that belong together: a budget cut, the hiring freeze it causes, and the offsite it moves. */
const FIXTURE = [
  { subject: "Q3 budget cut", text: "Finance cut our Q3 budget by 20%. We need to decide by Friday which projects pause." },
  { subject: "Re: Q3 budget cut", text: "Given the cut, I propose pausing the analytics rewrite. Objections by Thursday please." },
  { subject: "Hiring freeze", text: "Because of the Q3 budget cut, the two open engineering positions are frozen until October." },
  { subject: "Re: Hiring freeze", text: "Understood. The candidates in the final round will be told this week." },
  { subject: "Offsite in June", text: "With the budget cut the June offsite is now a one-day local event instead of three days abroad." },
  { subject: "Re: Offsite in June", text: "Venue booked for June 14, local. Agenda includes the project pause decision." },
];

const RUBRIC = "You judge an inbox briefing. Answer {\"synthesis\": true} if the briefing groups related emails into developments and connects information across several emails or threads (for example, ties a budget cut to its consequences); answer {\"synthesis\": false} if it is merely a list of one item per email. Answer with JSON only.";

describe.skipIf(!config)("live: AC-BRF-5 the briefing synthesizes across threads", () => {
  it(`cites two or more threads in one item every run, and is judged synthesis in at least ${MIN_SYNTHESIS} of ${RUNS} runs`, async () => {
    const judge = new PiModelClient({ ...config!, model: env.LIVE_JUDGE_MODEL ?? "gpt-4.1-mini" }, { fetch: liveFetch });
    let judgedSynthesis = 0;
    for (let run = 0; run < RUNS; run++) {
      const w = briefingWorld();
      // The live model is the configured one, and the destination every step carries (as the view shows it).
      w.defaultGenerative = { ...config! };
      w.configure(w.defaultGenerative);
      w.origins.granted.add("https://api.openai.com/*");
      FIXTURE.forEach((m, i) => w.add({ subject: m.subject, text: m.text, date: NOW - (i + 1) * 60_000 }));
      const c = w.startBackground({ fetch: liveFetch });
      const { answer } = await brief(w, c, { kind: "unread" }, {});
      expect(answer.ok).toBe(true);
      const thread = (index: number) => answer.briefing.messages[index].subject.replace(/^Re: /, "");
      const crossThread = answer.briefing.developments.some((d: any) => d.items.some((item: any) => new Set(item.sources.map(thread)).size >= 2));
      expect(crossThread).toBe(true);
      const verdict = await judge.complete({ messages: [{ role: "user", text: `${RUBRIC}\n\nBriefing:\n${JSON.stringify(answer.briefing.developments)}` }] });
      if (/"synthesis"\s*:\s*true/.test(verdict.text)) judgedSynthesis++;
    }
    expect(judgedSynthesis).toBeGreaterThanOrEqual(MIN_SYNTHESIS);
  }, 10 * 60_000);
});
