// Properties of the chat over the real stack (recorded provider streams through the shipping Pi runtime):
// deltas render in stream order whatever the chunking, stop at any point leaves no later delta, and the newest question
// reaches the model whole in any conversation that is served at all.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ModelConfig } from "../../../src/domain";
import type { ChatUpdate } from "../../../src/reference/chat";
import { TASK_HEAD_FLOOR_CHARS } from "../../../src/adapters/pi/context-fit";
import { fitHistory } from "../../../src/reference/chat/remote";
import { sse, streamResponse } from "../../adapters/pi/recorded";
import type { Responder } from "../../adapters/models/fetch-double";
import { OLLAMA_CONFIG, chatWorld, deltasOf, settle, textTurn } from "./harness";

const chunk = fc.string({ minLength: 1, maxLength: 12, unit: "binary" });
const chunks = fc.array(chunk, { minLength: 1, maxLength: 12 });

/** The recorded body of one text answer as ONE byte stream cut at arbitrary byte offsets (inside SSE frames and UTF-8 sequences alike). */
function cutAt(parts: string[], cuts: number[]): Responder {
  return () => {
    const bytes = new TextEncoder().encode([sse.role(), ...parts.map((p) => sse.text(p)), sse.finish("stop"), sse.usage(), sse.done()].join(""));
    const at = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort((a, b) => a - b);
    const pieces: Uint8Array[] = [];
    let from = 0;
    for (const c of [...at, bytes.length]) {
      if (c > from) pieces.push(bytes.slice(from, c));
      from = Math.max(from, c);
    }
    let i = 0;
    return new Response(new ReadableStream<Uint8Array>({ pull: (controller) => (i < pieces.length ? void controller.enqueue(pieces[i++]!) : controller.close()) }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

describe("delta ordering", () => {
  it("property: the rendered deltas are exactly the streamed ones, in order, however the stream is chunked on the wire", async () => {
    await fc.assert(
      fc.asyncProperty(chunks, fc.array(fc.nat(2_000), { maxLength: 20 }), async (parts, cuts) => {
        const w = await chatWorld({ responses: [cutAt(parts, cuts)] });
        const session = w.session();
        const updates = w.updates(session);
        await session.send("go");
        expect(deltasOf(updates)).toEqual(parts);
        const end = updates.filter((u) => u.type === "assistant_end") as Extract<ChatUpdate, { type: "assistant_end" }>[];
        expect(end).toHaveLength(1);
        expect(end[0]!.text).toBe(parts.join(""));
        expect(session.status).toBe("done");
      }),
      { numRuns: 40 },
    );
  });

  it("property: frame by frame (one text frame per delta), the same", async () => {
    await fc.assert(
      fc.asyncProperty(chunks, async (parts) => {
        const w = await chatWorld({ responses: [textTurn(parts)] });
        const session = w.session();
        const updates = w.updates(session);
        await session.send("go");
        expect(deltasOf(updates)).toEqual(parts);
      }),
      { numRuns: 40 },
    );
  });
});

describe("stop", () => {
  it("property: stopping at any point (after k deltas, k from 0 to all) leaves no later update, however many are queued", async () => {
    await fc.assert(
      fc.asyncProperty(chunks, fc.nat(12), async (parts, k) => {
        const stopAfter = Math.min(k, parts.length);
        let signal: AbortSignal | undefined;
        const responder: Responder = (req, s) => {
          signal = s;
          void req;
          return streamResponse([sse.role(), ...parts.map((c) => sse.text(c)), sse.finish("stop"), sse.usage(), sse.done()]);
        };
        const w = await chatWorld({ responses: [responder] });
        const session = w.session();
        const updates = w.updates(session);
        let frozenAt: number | undefined;
        let seen = 0;
        const stopNow = () => {
          session.stop();
          frozenAt = updates.length; // everything stop() itself emits is already in
        };
        if (stopAfter === 0) {
          const turn = session.send("go");
          stopNow();
          await turn;
        } else {
          session.subscribe((u) => {
            if (u.type === "assistant_delta" && ++seen === stopAfter && frozenAt === undefined) stopNow();
          });
          await session.send("go");
        }
        await settle(10);
        expect(frozenAt).toBeDefined();
        expect(updates).toHaveLength(frozenAt!); // not one update after the stop
        expect(deltasOf(updates)).toEqual(parts.slice(0, stopAfter));
        expect(session.status).toBe("stopped");
        expect(updates.at(-1)).toMatchObject({ type: "status", status: "stopped" });
        if (stopAfter > 0) expect(signal?.aborted).toBe(true); // the model request was cancelled, not just ignored
        expect(session.history).toEqual([]);
      }),
      { numRuns: 40 },
    );
  });
});

describe("the newest question", () => {
  const turns = fc.array(fc.record({ q: fc.integer({ min: 1, max: 3_500 }), a: fc.integer({ min: 1, max: 5_000 }) }), { minLength: 1, maxLength: 4 });
  const marker = (i: number) => `<<Q${i}>>`;
  const question = (i: number, length: number) => marker(i).padEnd(length, "q");

  it("property: in any conversation the model is asked at all, the request carries the newest question with at least its head floor", async () => {
    await fc.assert(
      fc.asyncProperty(turns, fc.integer({ min: 500, max: 6_000 }), async (convo, budget) => {
        const config: ModelConfig = { ...OLLAMA_CONFIG, contextBudget: budget, capabilities: { maxOutputTokens: 100 } };
        const w = await chatWorld({ config, responses: convo.map((t) => textTurn(["A".repeat(t.a)])) });
        const session = w.session();
        let served = 0;
        for (const [i, t] of convo.entries()) {
          const q = question(i, t.q);
          await session.send(q);
          if (session.status !== "done") continue; // refused: context_exceeded, nothing was sent for this turn
          const sent = w.net.requests[served++]!.body.messages as Array<{ role: string; content: unknown }>;
          const users = sent.filter((m) => m.role === "user").map((m) => (typeof m.content === "string" ? m.content : (m.content as { text: string }[]).map((c) => c.text).join("")));
          // The newest user message is the last one, and keeps its head (the whole text when shorter than the floor).
          expect(users.at(-1)!.startsWith(q.slice(0, TASK_HEAD_FLOOR_CHARS)), `turn ${i}`).toBe(true);
        }
      }),
      { numRuns: 25 },
    );
  });
});

// AC-HARD-7: what a long conversation forwards. Small limits stand for the request's bounds (`MAX_HISTORY_MESSAGES`, `MAX_HISTORY_CHARS`).
describe("the history a turn forwards", () => {
  const message = fc.record({ role: fc.constantFrom("user" as const, "assistant" as const), text: fc.string({ maxLength: 20 }) });
  const limits = fc.record({ messages: fc.integer({ min: 0, max: 8 }), chars: fc.integer({ min: 0, max: 60 }) });
  const size = (messages: ReadonlyArray<{ text: string }>) => messages.reduce((n, m) => n + m.text.length, 0);

  it("is the longest run of the newest whole turns that fits: oldest dropped first, no message cut, starting at a question", () => {
    fc.assert(
      fc.property(fc.array(message, { maxLength: 16 }), limits, (history, bound) => {
        const kept = fitHistory(history, bound);
        const from = history.length - kept.length;
        expect(kept).toEqual(history.slice(from));
        expect(kept.length).toBeLessThanOrEqual(bound.messages);
        expect(size(kept)).toBeLessThanOrEqual(bound.chars);
        if (kept.length > 0) expect(kept[0]!.role).toBe("user");
        // Maximal: the next earlier question, with everything after it, would not fit.
        const earlier = history.slice(0, from).map((m) => m.role).lastIndexOf("user");
        if (earlier >= 0) {
          const longer = history.slice(earlier);
          expect(longer.length > bound.messages || size(longer) > bound.chars).toBe(true);
        }
      }),
    );
  });
});
