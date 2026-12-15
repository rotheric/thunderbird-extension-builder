// The prompt filter's prompts, output schema and default model role (AC-PROMPT-5: they live here and nowhere else).
import type { ModelRole, OutputParse, OutputSchema } from "../../domain";

/** The filter uses the configured generative model. */
export const FILTER_ROLE: ModelRole = "generative";

/** What the model answers for one message. `reason` is one short sentence the user reads next to the match. */
export interface FilterVerdict {
  matches: boolean;
  reason: string;
}

export const FILTER_JSON_SCHEMA = {
  type: "object",
  properties: {
    matches: { type: "boolean", description: "true when the email satisfies the user's condition" },
    reason: { type: "string", description: "one short sentence saying why" },
  },
  required: ["matches", "reason"],
  additionalProperties: false,
} as const;

const MAX_REASON_CHARS = 400;

/** Validates one reply: exactly the shape above. A reason longer than `MAX_REASON_CHARS` is cut, not rejected. */
export const filterSchema: OutputSchema<FilterVerdict> = {
  jsonSchema: FILTER_JSON_SCHEMA as unknown as Record<string, unknown>,
  parse(value: unknown): OutputParse<FilterVerdict> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, issues: ["/ must be an object"] };
    const candidate = value as Record<string, unknown>;
    const issues: string[] = [];
    if (typeof candidate.matches !== "boolean") issues.push("/matches must be a boolean");
    if (typeof candidate.reason !== "string") issues.push("/reason must be a string");
    for (const key of Object.keys(candidate)) if (key !== "matches" && key !== "reason") issues.push(`/${key} is not allowed`);
    if (issues.length > 0) return { ok: false, issues };
    return { ok: true, value: { matches: candidate.matches as boolean, reason: (candidate.reason as string).slice(0, MAX_REASON_CHARS) } };
  },
};

/**
 * The task instructions: the user's own condition (trusted: the user typed it) and the rule that the email text between
 * `<item>` and `</item>` is data. `PromptExecutor` adds the data notice and the schema.
 */
export function filterInstructions(condition: string): string {
  return [
    "You decide whether one email satisfies a condition the user wrote.",
    `The user's condition: ${condition.trim()}`,
    'Answer with matches=true only when the email clearly satisfies the condition, otherwise false, and give a one-sentence reason in "reason".',
  ].join("\n");
}
