import { readFileSync } from "node:fs";
import path from "node:path";
import type { Browser } from "playwright-core";
import { playFlow } from "./agent.js";
import { AiError, type Ai, type Create } from "./ai.js";
import { launchBrowser, monitorFindings, Player } from "./browser.js";
import { Budget } from "./budget.js";
import { assetDir, severityRank, type PlaytestConfig } from "./config.js";
import { bySeverity, FindingLog, type Finding } from "./findings.js";
import { GameError, startGame, type Game } from "./game.js";
import { doubleCheck, type Dismissed } from "./judge.js";
import { log } from "./logger.js";
import { runSteps, StepError, type Vars } from "./steps.js";

export interface SceneResult {
  kind: "check" | "flow";
  name: string;
  status: "passed" | "problem" | "played" | "incomplete";
  note: string;
  seconds: number;
}

export interface RunResult {
  findings: Finding[];
  dismissed: Dismissed[];
  /** Below the confidence or severity limit: listed briefly, never sent to the fixer. */
  hidden: Finding[];
  scenes: SceneResult[];
  /** Things the reader should know about the run itself. */
  notes: string[];
  model: string;
  usage: string;
  shots: { name: string; data: string }[];
}

export interface RunOptions {
  cfg: PlaytestConfig;
  gameDir: string;
  docker: boolean;
  /** Null plays the scripted checks only. */
  create: Create | null;
  /** What the PR changed, for the players to focus on. */
  change: string;
}

export async function playtest(o: RunOptions): Promise<RunResult> {
  const { cfg } = o;
  const findings = new FindingLog();
  const res: RunResult = { findings: [], dismissed: [], hidden: [], scenes: [], notes: [], model: cfg.model, usage: "no AI used", shots: [] };
  const budget = new Budget(cfg.model, cfg.max_cost_usd, cfg.max_steps, cfg.max_minutes);
  const ai: Ai | null = o.create && { create: o.create, cfg, budget };

  let game: Game;
  try {
    game = await startGame(cfg.app, o.gameDir, o.docker);
  } catch (e) {
    if (!(e instanceof GameError)) throw e;
    // The PR's own code is what failed, so this is a finding rather than a playtester error.
    findings.add({
      source: "check", severity: "critical", confidence: 95, title: "The game doesn't start", scene: "Startup", player: "-", viewport: "-",
      actual: `${e.message}\n\nLast output:\n${e.output.slice(-1500) || "(none)"}`, expected: "The game installs and starts.",
      steps: [cfg.app.install, cfg.app.start].filter(Boolean).map((c) => `Run \`${c}\``), trail: [],
    });
    res.findings = findings.all;
    res.scenes.push({ kind: "check", name: "Startup", status: "problem", note: e.message, seconds: 0 });
    return res;
  }

  let browser: Browser | undefined;
  try {
    browser = await launchBrowser();

    const b = browser;
    const checks = cfg.checks.map((check, i) => ({ check, i }));
    const checked: SceneResult[] = [];
    await parallel(cfg.parallel_flows, checks, async ({ check, i }) => {
      const t = Date.now();
      const { status, note } = game.crashed()
        ? { status: "incomplete" as const, note: "Not run because the game server died." }
        : await runCheck(b, game, cfg, check, findings, res);
      checked[i] = { kind: "check", name: check.name, status, note, seconds: Math.round((Date.now() - t) / 1000) };
      log.info(`Check "${check.name}" ${status} in ${checked[i]!.seconds}s${note ? `: ${note}` : ""}`);
    });
    res.scenes.push(...checked);

    if (ai && !game.crashed()) {
      const system = [
        readFileSync(path.join(assetDir(), "prompts", "player.md"), "utf8").trim(),
        `# The game\n\n${cfg.about.trim()}`,
        ...(cfg.extra_instructions.trim() ? [`# Extra instructions from the developer\n\n${cfg.extra_instructions.trim()}`] : []),
      ].join("\n\n");
      const results: SceneResult[] = [];
      let fatal: AiError | null = null;
      await parallel(cfg.parallel_flows, cfg.flows.map((flow, i) => ({ flow, i })), async ({ flow, i }) => {
        const t = Date.now();
        const done = (status: SceneResult["status"], note: string) => {
          results[i] = { kind: "flow", name: flow.name, status, note, seconds: Math.round((Date.now() - t) / 1000) };
          log.info(`Flow "${flow.name}" ${status} after ${results[i]!.seconds}s: ${note} (run total: $${budget.spent.toFixed(3)})`);
        };
        const stop = fatal ? "of an AI error" : game.crashed() ? "the game server died" : budget.exhausted();
        if (stop) {
          done("incomplete", `Not played because ${stop}.`);
          return;
        }
        const players: Player[] = [];
        try {
          for (const p of flow.players) players.push(await Player.open(b, p, cfg, game.url));
          await runSteps(flow.setup, players, {});
          const r = await playFlow(ai, flow, players, system, o.change, findings, game.crashed);
          done(r.completed ? "played" : "incomplete", r.summary);
        } catch (e) {
          if (e instanceof AiError) fatal ??= e;
          done("incomplete", e instanceof AiError || e instanceof StepError ? e.message : `Stopped by an error: ${(e as Error).message.split("\n")[0]}`);
        } finally {
          // Server errors caused by the server dying are covered by the crash finding.
          if (!game.crashed()) for (const p of players) await addMonitored(p, flow.name, findings);
          await Promise.all(players.map((p) => p.close()));
        }
      });
      res.scenes.push(...results);
      if (fatal) res.notes.push(`AI play stopped early: ${(fatal as AiError).message}`);
    }

    const dead = game.crashed();
    if (dead) {
      findings.add({
        source: "monitor", severity: "critical", confidence: 95, title: "The game server crashed during play", scene: "Server", player: "-", viewport: "-",
        actual: `The server stopped: ${dead}.\n\nLast output:\n${game.output().slice(-1500) || "(none)"}`, expected: "The server keeps running whatever players do.", steps: ["See the last output for the cause"], trail: [],
      });
    }
  } finally {
    await browser?.close().catch(() => {});
    await game.stop();
  }

  let kept = findings.all;
  if (ai && cfg.double_check && !res.notes.length) {
    try {
      const r = await doubleCheck(ai, `${readFileSync(path.join(assetDir(), "prompts", "judge.md"), "utf8").trim()}\n\n# The game\n\n${cfg.about.trim()}`, findings.all);
      kept = r.kept;
      res.dismissed = r.dismissed;
    } catch (e) {
      res.notes.push(`The findings below were not double-checked: ${(e as Error).message}`);
    }
  }
  const shown = kept.filter((f) => f.confidence >= cfg.confidence_threshold && severityRank(f.severity) >= severityRank(cfg.min_severity));
  res.hidden = kept.filter((f) => !shown.includes(f)).sort(bySeverity);
  for (const f of res.hidden) log.info(`Less certain: [${f.severity}, ${f.confidence}%] ${f.title}`);
  for (const d of res.dismissed) log.info(`Dismissed: ${d.finding.title}: ${d.reason}`);
  res.findings = shown.sort(bySeverity);
  if (budget.requests) res.usage = budget.describe();
  return res;
}

async function parallel<T>(n: number, jobs: T[], run: (job: T) => Promise<void>): Promise<void> {
  const queue = [...jobs];
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, async () => {
    for (let job = queue.shift(); job !== undefined; job = queue.shift()) await run(job);
  }));
}

/** True if this player ran into anything, even if another check already reported it. */
async function addMonitored(p: Player, scene: string, findings: FindingLog): Promise<boolean> {
  const found = monitorFindings(p, scene);
  if (!found.length) return false;
  const screenshot = await p.screenshot().catch(() => undefined);
  for (const f of found) findings.add({ ...f, screenshot });
  return true;
}

async function runCheck(
  browser: Browser, game: Game, cfg: PlaytestConfig, check: PlaytestConfig["checks"][number], findings: FindingLog, res: RunResult,
): Promise<Pick<SceneResult, "status" | "note">> {
  const players: Player[] = [];
  const vars: Vars = {};
  let note = "";
  try {
    for (const p of check.players) players.push(await Player.open(browser, p, cfg, game.url));
    await runSteps(check.steps, players, vars, async (p, name) => void res.shots.push({ name: `${check.name}: ${name} (${p.name})`, data: await p.screenshot() }));
  } catch (e) {
    note = (e as Error).message.split("\n")[0]!;
    const p = e instanceof StepError ? e.player : players.at(-1);
    findings.add({
      source: "check", severity: (e instanceof StepError && e.severity) || check.severity, confidence: 90,
      title: e instanceof StepError ? e.title : "A page could not be opened", actual: note,
      expected: `The "${check.name}" check passes. (If this PR changed the screen on purpose, update that check in the playtester config.)`,
      steps: p?.trail.slice(-12) ?? [], scene: check.name, player: p?.name ?? "-", viewport: p?.viewportName ?? "-",
      screenshot: await p?.screenshot().catch(() => undefined), trail: p?.trail.slice(-12) ?? [],
    });
  }
  if (!game.crashed()) {
    for (const p of players) if (await addMonitored(p, check.name, findings)) note ||= "The browser reported errors.";
  }
  await Promise.all(players.map((p) => p.close()));
  return { status: note ? "problem" : "passed", note };
}
