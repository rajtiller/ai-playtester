import Anthropic from "@anthropic-ai/sdk";
import type { Budget } from "./budget.js";
import type { PlaytestConfig } from "./config.js";

/** An error whose message is safe and useful to show on the PR. */
export class AiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiError";
  }
}

export type Create = (params: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message>;

export interface Ai {
  create: Create;
  cfg: PlaytestConfig;
  budget: Budget;
}

/** One request: same model and effort everywhere, usage always counted, errors always readable. */
export async function ask(
  ai: Ai,
  params: Pick<Anthropic.MessageCreateParamsNonStreaming, "system" | "messages" | "tools"> & { schema?: Record<string, unknown> },
): Promise<Anthropic.Message> {
  const { schema, ...rest } = params;
  let msg: Anthropic.Message;
  try {
    msg = await ai.create({
      model: ai.cfg.model,
      max_tokens: 16000,
      thinking: { type: "adaptive" },
      output_config: { effort: ai.cfg.effort, ...(schema ? { format: { type: "json_schema" as const, schema } } : {}) },
      // Caches everything up to the newest message, so each turn only pays full price for what's new.
      cache_control: { type: "ephemeral" },
      ...rest,
    });
  } catch (e) {
    throw toAiError(e);
  }
  ai.budget.record(msg.usage);
  if (msg.stop_reason === "refusal") throw new AiError("The model declined to continue.");
  return msg;
}

/** Map SDK errors (most specific first) to messages that are safe to post on a PR. */
export function toAiError(e: unknown): AiError {
  if (e instanceof AiError) return e;
  if (e instanceof Anthropic.AuthenticationError) return new AiError("Anthropic rejected the API key (401). Check the ANTHROPIC_API_KEY secret.");
  if (e instanceof Anthropic.PermissionDeniedError) return new AiError("The API key is not allowed to use this model or feature (403).");
  if (e instanceof Anthropic.NotFoundError) return new AiError("Model not found (404). Check `model` in the playtester config.");
  if (e instanceof Anthropic.BadRequestError) return new AiError(`The API rejected the request (400): ${e.message}`);
  if (e instanceof Anthropic.RateLimitError) return new AiError("Rate limited by the Anthropic API (429) after retries. Re-run the job later.");
  if (e instanceof Anthropic.InternalServerError) return new AiError(`The Anthropic API is temporarily unavailable (${e.status}). Re-run the job later.`);
  if (e instanceof Anthropic.APIConnectionError) return new AiError("Could not reach the Anthropic API (network error or timeout).");
  if (e instanceof Anthropic.APIError) return new AiError(`Anthropic API error${e.status ? ` (${e.status})` : ""}: ${e.message}`);
  return new AiError(`Unexpected error during the playtest: ${e instanceof Error ? e.message : String(e)}`);
}
