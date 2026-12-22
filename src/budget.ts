import type Anthropic from "@anthropic-ai/sdk";
import { log } from "./logger.js";

interface Price { in: number; out: number; read: number }
// USD per million tokens. Cache writes (5 minutes) cost 1.25x input.
const PRICES: [RegExp, Price][] = [
  [/^claude-haiku-5-5/, { in: 0.1, out: 0.5, read: 0.01 }],
  [/^claude-sonnet-5-[56]/, { in: 2, out: 10, read: 0.1 }],
  [/^claude-opus-5-[56]/, { in: 4, out: 20, read: 0.2 }],
  [/^claude-fable-5-2/, { in: 8, out: 40, read: 0.2 }],
  [/^claude-haiku-4-5/, { in: 1, out: 5, read: 0.1 }],
];
/** For models we have no price for: assume an expensive one, so the cap errs on the safe side. */
const UNKNOWN: Price = { in: 10, out: 50, read: 1 };

export type Usage = Pick<Anthropic.Usage, "input_tokens" | "output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens">;

export const promptTokens = (u: Usage) => u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);

export function costOf(model: string, u: Usage): number {
  const p = PRICES.find(([re]) => re.test(model))?.[1] ?? UNKNOWN;
  // Haiku 5.5 costs 5x for prompts above 100K tokens.
  const k = /^claude-haiku-5-5/.test(model) && promptTokens(u) > 100_000 ? 5 : 1;
  return (
    (k * (u.input_tokens * p.in + (u.cache_creation_input_tokens ?? 0) * p.in * 1.25 + (u.cache_read_input_tokens ?? 0) * p.read + u.output_tokens * p.out)) / 1e6
  );
}

export class Budget {
  spent = 0;
  requests = 0;
  steps = 0;
  readonly tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  readonly deadline: number;

  constructor(readonly model: string, readonly maxCost: number, readonly maxSteps: number, maxMinutes: number) {
    this.deadline = Date.now() + maxMinutes * 60_000;
    if (!PRICES.some(([re]) => re.test(model))) log.warn(`No price known for ${model}; the cost cap assumes $${UNKNOWN.in}/$${UNKNOWN.out} per million tokens.`);
  }

  record(u: Usage): void {
    this.spent += costOf(this.model, u);
    this.requests++;
    this.tokens.input += u.input_tokens;
    this.tokens.cacheRead += u.cache_read_input_tokens ?? 0;
    this.tokens.cacheWrite += u.cache_creation_input_tokens ?? 0;
    this.tokens.output += u.output_tokens;
  }

  /** Why play has to stop now, or null. A tenth of the money is kept back for double-checking findings. */
  exhausted(): string | null {
    if (this.spent >= this.maxCost * 0.9) return `the cost cap ($${this.maxCost.toFixed(2)}) was reached`;
    if (this.steps >= this.maxSteps) return `the step limit (${this.maxSteps}) was reached`;
    if (Date.now() >= this.deadline) return "the time limit was reached";
    return null;
  }

  describe(): string {
    const t = this.tokens;
    return `${this.requests} requests, ${t.input} in (+${t.cacheRead} cached, +${t.cacheWrite} cache write), ${t.output} out, about $${this.spent.toFixed(3)}`;
  }
}
