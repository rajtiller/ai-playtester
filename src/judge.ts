import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { ask, AiError, type Ai } from "./ai.js";
import { SEVERITIES } from "./config.js";
import type { Finding } from "./findings.js";

const Verdicts = z.object({
  verdicts: z.array(
    z.object({
      id: z.number().int(),
      keep: z.boolean(),
      duplicate_of: z.number().int().nullable(),
      severity: z.enum(SEVERITIES),
      confidence: z.number(),
      reason: z.string(),
    }),
  ),
});
export type Verdict = z.infer<typeof Verdicts>["verdicts"][number];

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "keep", "duplicate_of", "severity", "confidence", "reason"],
        properties: {
          id: { type: "integer" },
          keep: { type: "boolean" },
          duplicate_of: { type: ["integer", "null"] },
          severity: { type: "string", enum: [...SEVERITIES] },
          confidence: { type: "integer" },
          reason: { type: "string" },
        },
      },
    },
  },
};

export interface Dismissed {
  finding: Finding;
  reason: string;
}

/** Measured findings always stay. A report the judge says nothing about stays too. */
export function applyVerdicts(all: Finding[], verdicts: Verdict[]): { kept: Finding[]; dismissed: Dismissed[] } {
  const by = new Map(verdicts.map((v) => [v.id, v]));
  const kept: Finding[] = [];
  const dismissed: Dismissed[] = [];
  const stays = (f: Finding) => f.source !== "ai" || (by.get(f.id)?.keep ?? true);
  for (const f of all) {
    const v = by.get(f.id);
    if (f.source !== "ai" || !v) kept.push(f);
    else if (!v.keep) dismissed.push({ finding: f, reason: v.reason });
    else {
      const twin = all.find((o) => o.id === v.duplicate_of && o.id !== f.id);
      // Two reports naming each other must not both disappear.
      const mutual = twin && twin.source === "ai" && by.get(twin.id)?.duplicate_of === f.id && f.id < twin.id;
      if (twin && stays(twin) && !mutual) dismissed.push({ finding: f, reason: `Same problem as "${twin.title}".` });
      else {
        // The player saw it happen, the judge sees one picture: neither view alone should bury a report that was kept.
        const judged = Math.max(0, Math.min(100, v.confidence));
        kept.push({ ...f, severity: v.severity, confidence: Math.round((f.confidence + judged) / 2) });
      }
    }
  }
  return { kept, dismissed };
}

export async function doubleCheck(ai: Ai, system: string, all: Finding[]): Promise<{ kept: Finding[]; dismissed: Dismissed[] }> {
  if (!all.some((f) => f.source === "ai")) return { kept: all, dismissed: [] };
  const content: (Anthropic.TextBlockParam | Anthropic.ImageBlockParam)[] = [];
  for (const f of all) {
    content.push({
      type: "text",
      text: `<report id="${f.id}" kind="${f.source === "ai" ? "judgment" : "measured"}">\nFlow: ${f.scene}; player: ${f.player} (${f.viewport})\nTitle: ${f.title}\nSeverity: ${f.severity}, confidence: ${f.confidence}\nWhat happened: ${f.actual}\nExpected: ${f.expected}\nSteps given: ${f.steps.join(" > ")}\nActions the tool recorded for this player: ${f.trail.join(" > ")}\n</report>`,
    });
    if (f.source === "ai" && f.screenshot) content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: f.screenshot } });
  }
  content.push({ type: "text", text: "Give a verdict for every report." });
  const msg = await ask(ai, { system, messages: [{ role: "user", content }], schema: SCHEMA });
  const text = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new AiError("The double-check returned output that is not valid JSON.");
  }
  const parsed = Verdicts.safeParse(raw);
  if (!parsed.success) throw new AiError("The double-check returned output in the wrong shape.");
  return applyVerdicts(all, parsed.data.verdicts);
}
