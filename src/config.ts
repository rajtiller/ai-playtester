import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const severityRank = (s: Severity): number => SEVERITIES.length - SEVERITIES.indexOf(s);

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** Step keys that do something. Every step has exactly one of these. */
export const STEP_ACTIONS = [
  "goto", "reload", "tap", "fill", "select", "select_unused", "press", "drag", "wait_for", "wait_gone", "wait",
  "expect_text", "expect_js", "save", "save_js", "mark_traffic", "no_leak", "check_layout", "screenshot",
] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];

const selector = z.string().min(1);
const StepSchema = z
  .object({
    /** Who does it: a player name, a list, or omitted for every player in turn. */
    player: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
    goto: z.string().optional(),
    reload: z.literal(true).optional(),
    tap: selector.optional(),
    fill: selector.optional(),
    select: selector.optional(),
    select_unused: selector.optional(),
    press: z.string().optional(),
    drag: selector.optional(),
    wait_for: selector.optional(),
    wait_gone: selector.optional(),
    wait: z.number().min(0).max(120).optional(),
    expect_text: selector.optional(),
    expect_js: z.string().optional(),
    save: selector.optional(),
    save_js: z.string().optional(),
    mark_traffic: z.literal(true).optional(),
    no_leak: z.string().optional(),
    check_layout: z.literal(true).optional(),
    screenshot: z.string().optional(),
    // Modifiers
    value: z.union([z.string(), z.number()]).transform(String).optional(),
    as: z.string().regex(/^\w+$/).optional(),
    timeout: z.number().min(0.1).max(300).optional(),
    severity: z.enum(SEVERITIES).optional(),
    problem: z.string().optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const used = STEP_ACTIONS.filter((a) => s[a] !== undefined);
    if (used.length !== 1) {
      ctx.addIssue({ code: "custom", message: `a step needs exactly one action, got ${used.length ? used.join(" + ") : "none"}` });
      return;
    }
    const a = used[0]!;
    if (["fill", "select", "expect_text"].includes(a) && s.value === undefined) ctx.addIssue({ code: "custom", message: `"${a}" needs "value"` });
    if (["save", "save_js"].includes(a) && !s.as) ctx.addIssue({ code: "custom", message: `"${a}" needs "as"` });
  });
export type Step = z.infer<typeof StepSchema>;
export const stepAction = (s: Step): StepAction => STEP_ACTIONS.find((a) => s[a] !== undefined)!;

const PlayerSchema = z.object({ name: z.string().regex(/^[A-Za-z][\w-]{0,15}$/), viewport: z.string().default("phone") }).strict();
export type PlayerConfig = z.infer<typeof PlayerSchema>;

const players = z
  .array(PlayerSchema)
  .min(1)
  .max(8)
  .refine((ps) => new Set(ps.map((p) => p.name)).size === ps.length, "player names must be unique");

const CheckSchema = z
  .object({ name: z.string().min(1), players, severity: z.enum(SEVERITIES).default("high"), steps: z.array(StepSchema).min(1) })
  .strict();
export type Check = z.infer<typeof CheckSchema>;

const FlowSchema = z
  .object({
    name: z.string().min(1),
    players,
    goal: z.string().min(1),
    max_steps: z.number().int().min(1).max(200).default(30),
    setup: z.array(StepSchema).default([]),
  })
  .strict();
export type Flow = z.infer<typeof FlowSchema>;

const ViewportSchema = z
  .object({ width: z.number().int().min(200).max(2000), height: z.number().int().min(200).max(2000), touch: z.boolean() })
  .strict();
export type Viewport = z.infer<typeof ViewportSchema>;

const regex = z.string().refine((s) => {
  try {
    new RegExp(s);
    return true;
  } catch {
    return false;
  }
}, "not a valid regular expression");

const AppSchema = z
  .object({
    /** Container image the game runs in. ECR's mirror of Docker Hub has no anonymous pull limit problems in CI. */
    image: z.string().default("public.ecr.aws/docker/library/node:24-slim"),
    install: z.string().default(""),
    start: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    path: z.string().startsWith("/").default("/"),
    env: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]).transform(String)).default({}),
    ready_timeout_seconds: z.number().min(1).max(600).default(90),
  })
  .strict();
export type AppConfig = z.infer<typeof AppSchema>;

const Tunables = z
  .object({
    model: z.string().min(1),
    effort: z.enum(EFFORTS),
    max_cost_usd: z.number().positive().max(50),
    max_steps: z.number().int().min(0).max(2000),
    max_minutes: z.number().min(1).max(120),
    parallel_flows: z.number().int().min(1).max(8),
    double_check: z.boolean(),
    confidence_threshold: z.number().int().min(0).max(100),
    min_severity: z.enum(SEVERITIES),
    extra_instructions: z.string(),
    play_drafts: z.boolean(),
    ignore_paths: z.array(z.string()),
    viewports: z.record(z.string(), ViewportSchema),
    ignore_errors: z.array(regex),
  })
  .strict();

const GameFields = z.object({
  app: AppSchema,
  about: z.string().min(1),
  checks: z.array(CheckSchema).default([]),
  flows: z.array(FlowSchema).default([]),
});

const RepoSchema = Tunables.partial().extend(GameFields.shape).strict();
export type PlaytestConfig = z.infer<typeof Tunables> & z.infer<typeof GameFields>;

/** Directory holding config/ and prompts/ (the action's checkout). */
export const assetDir = (): string => process.env.PLAYTESTER_ACTION_PATH || process.cwd();

export function loadDefaults(): z.infer<typeof Tunables> {
  return Tunables.parse(parseYaml(readFileSync(path.join(assetDir(), "config", "default-config.yml"), "utf8")));
}

export interface InputOverrides {
  model?: string;
  maxCostUsd?: string;
  maxSteps?: string;
}

/** Built-in defaults -> the game's file -> action inputs. Unknown keys are errors, so typos don't pass silently. */
export function resolveConfig(defaults: z.infer<typeof Tunables>, yaml: string, inputs: InputOverrides = {}): PlaytestConfig {
  let raw: unknown;
  try {
    raw = parseYaml(yaml);
  } catch (e) {
    throw new Error(`Could not parse the config file's YAML: ${(e as Error).message}`);
  }
  const parsed = RepoSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new Error(`Invalid config file:\n${z.prettifyError(parsed.error)}`);
  const repo = parsed.data;
  const cfg: PlaytestConfig = {
    ...defaults,
    ...(Object.fromEntries(Object.entries(repo).filter(([, v]) => v !== undefined)) as typeof repo),
    viewports: { ...defaults.viewports, ...repo.viewports },
    ignore_paths: [...new Set([...defaults.ignore_paths, ...(repo.ignore_paths ?? [])])],
  } as PlaytestConfig;

  if (inputs.model?.trim()) cfg.model = inputs.model.trim();
  if (inputs.maxCostUsd?.trim()) cfg.max_cost_usd = Tunables.shape.max_cost_usd.parse(Number(inputs.maxCostUsd));
  if (inputs.maxSteps?.trim()) cfg.max_steps = Tunables.shape.max_steps.parse(Number(inputs.maxSteps));

  for (const scene of [...cfg.checks.map((c) => ({ ...c, all: c.steps })), ...cfg.flows.map((f) => ({ ...f, all: f.setup }))]) {
    const names = new Set(scene.players.map((p) => p.name));
    for (const p of scene.players) {
      if (!cfg.viewports[p.viewport]) throw new Error(`Invalid config file: "${scene.name}": unknown viewport "${p.viewport}"`);
    }
    for (const s of scene.all) {
      for (const who of [s.player ?? []].flat()) {
        if (!names.has(who)) throw new Error(`Invalid config file: "${scene.name}": step uses unknown player "${who}"`);
      }
    }
  }
  if (!cfg.checks.length && !cfg.flows.length) throw new Error("Invalid config file: add at least one entry under `checks` or `flows`.");
  return cfg;
}
