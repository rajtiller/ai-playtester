import Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import picomatch from "picomatch";
import type { Create } from "./ai.js";
import { loadDefaults, resolveConfig, SEVERITIES, type PlaytestConfig, type Severity } from "./config.js";
import { fixFindingsMarkdown, noticeBody, selectFixable, SUMMARY_MARKER, summaryBody } from "./format.js";
import { log, setOutput } from "./logger.js";
import { createPlatform, detectPlatformKind } from "./platform/detect.js";
import type { Platform } from "./platform/types.js";
import { reportHtml } from "./report.js";
import { playtest, type RunResult } from "./run.js";

const env = process.env;
const DEFAULT_CONFIG_PATH = ".ai-playtester.yml";

/** What `play` hands to `comment`, which runs later so it can link the uploaded report. */
type Outcome =
  | { kind: "skipped"; why: string }
  | { kind: "notice"; title: string; message: string; headSha?: string }
  | { kind: "done"; headSha: string; result: RunResult };

const outDir = () => env.PLAYTESTER_OUT_DIR || path.join(env.RUNNER_TEMP || "/tmp", "ai-playtester");
const outcomeFile = () => path.join(outDir(), "outcome.json");
const reportFile = () => path.join(outDir(), "playtest-report.html");
const runUrl = () => `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;

const makeCreate = (apiKey?: string): Create => {
  const client = new Anthropic({ ...(apiKey ? { apiKey } : {}), maxRetries: 4, timeout: 5 * 60_000 });
  return (params) => client.messages.create(params);
};

function event(): any {
  try {
    return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
  } catch {
    return null;
  }
}

function prNumber(): number | null {
  const n = Number(env.PLAYTESTER_PR_NUMBER?.trim() || event()?.pull_request?.number);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function platform(): Platform {
  const token = env.PLAYTESTER_TOKEN?.trim() ?? "";
  log.mask(token);
  if (!token) throw new Error("No token to talk to the code host. Pass `token` (defaults to github.token).");
  return createPlatform(detectPlatformKind("auto"), token);
}

/** Why this event must not be played at all, or null. The workflow checks this too; this is the backstop. */
export function unsafeEvent(name: string | undefined, ev: any, repo: string | undefined): string | null {
  if (name === "pull_request_target") return "pull_request_target gives PR code access to secrets, so ai-playtester refuses to run on it. Use pull_request.";
  const head = ev?.pull_request?.head?.repo?.full_name;
  if (ev?.pull_request && head !== repo) return "The PR comes from a fork.";
  return null;
}

function publishOutputs(r: RunResult, min: Severity): void {
  const fixable = selectFixable(r.findings, min);
  setOutput("findings-count", String(r.findings.length));
  setOutput("highest-severity", r.findings[0]?.severity ?? "none");
  setOutput("fix-count", String(fixable.length));
  setOutput("fix-findings", fixFindingsMarkdown(fixable));
}

/** Step 1: play the PR's code and save the outcome. Holds the API key; the game itself runs in a container without it. */
async function play(): Promise<Outcome> {
  const apiKey = env.ANTHROPIC_API_KEY?.trim() ?? "";
  log.mask(apiKey);
  setOutput("findings-count", "0");
  setOutput("highest-severity", "none");
  setOutput("fix-count", "0");
  setOutput("fix-findings", "");

  const unsafe = unsafeEvent(env.GITHUB_EVENT_NAME, event(), env.GITHUB_REPOSITORY);
  if (unsafe) return { kind: "skipped", why: unsafe };
  const n = prNumber();
  if (!n) return { kind: "skipped", why: "No pull request number found. Run this on pull_request events." };
  const fixMin = (env.PLAYTESTER_FIX_MIN_SEVERITY?.trim().toLowerCase() || "high") as Severity;
  if (!SEVERITIES.includes(fixMin)) return { kind: "notice", title: "Playtester configuration error", message: `fix-min-severity must be one of ${SEVERITIES.join(", ")}.` };

  const host = platform();
  const pr = await host.getPullRequest(n);
  const headSha = event()?.pull_request?.head?.sha ?? pr.headSha;
  log.info(`PR #${n} at ${headSha.slice(0, 7)}`);
  const notice = (title: string, message: string): Outcome => ({ kind: "notice", title, message, headSha });

  const configPath = env.PLAYTESTER_CONFIG_PATH?.trim() || DEFAULT_CONFIG_PATH;
  let cfg: PlaytestConfig;
  let fromHead = false;
  try {
    // The base commit's file wins, so a PR can't quietly weaken its own playtest.
    // Only when there is none yet (the PR that adds it) is the PR's own used.
    let yaml = await host.getFileContent(configPath, pr.baseSha);
    if (yaml === null) {
      yaml = await host.getFileContent(configPath, headSha);
      fromHead = yaml !== null;
    }
    if (yaml === null) return notice("Playtest not set up", `Add a \`${configPath}\` file that says how to start the game and what to play.`);
    cfg = resolveConfig(loadDefaults(), yaml, { model: env.PLAYTESTER_MODEL, maxCostUsd: env.PLAYTESTER_MAX_COST_USD, maxSteps: env.PLAYTESTER_MAX_STEPS });
  } catch (e) {
    return notice("Playtester configuration error", (e as Error).message);
  }

  if (pr.draft && !cfg.play_drafts) return { kind: "skipped", why: "Draft PR (set play_drafts: true to play drafts)." };
  const changed = await host.listChangedFiles(n);
  const ignored = picomatch(cfg.ignore_paths, { dot: true });
  if (changed.length && changed.every((f) => ignored(f))) return { kind: "skipped", why: "Every changed file matches ignore_paths." };
  if (!apiKey && cfg.flows.length) return notice("Playtest not run", "ANTHROPIC_API_KEY is empty. Add it as a repository secret.");

  const change = `This pull request is titled "${pr.title.slice(0, 200)}" and changes: ${changed.slice(0, 40).join(", ")}. Pay extra attention to whatever it is likely to affect in the game. Configuration, workflows and other files players never see are not yours to test or mention.`;
  const result = await playtest({ cfg, gameDir: env.PLAYTESTER_GAME_DIR || "game", docker: true, create: cfg.flows.length ? makeCreate(apiKey) : null, change });
  if (fromHead) result.notes.push(`There is no ${configPath} on the base branch yet, so this PR's own copy was used.`);
  writeFileSync(reportFile(), reportHtml(result, `AI playtest of PR #${n} at ${headSha.slice(0, 7)}`));
  setOutput("report", reportFile());
  publishOutputs(result, fixMin);
  log.info(`${result.findings.length} finding(s). Usage: ${result.usage}`);
  return { kind: "done", headSha, result };
}

/** Step 2: post the one comment. Holds the token but runs no PR code. */
async function comment(): Promise<number> {
  const failOnError = env.PLAYTESTER_FAIL_ON_ERROR?.trim().toLowerCase() === "true";
  const outcome: Outcome = existsSync(outcomeFile())
    ? JSON.parse(readFileSync(outcomeFile(), "utf8"))
    : { kind: "notice", title: "Playtest did not finish", message: "The playtester stopped before it had a result. The run log says why.", headSha: event()?.pull_request?.head?.sha };
  if (outcome.kind === "skipped") {
    log.info(`Skipped: ${outcome.why}`);
    return 0;
  }
  const n = prNumber();
  if (!n) throw new Error("No pull request to comment on.");
  const host = platform();
  const body =
    outcome.kind === "notice"
      ? noticeBody(outcome.title, outcome.message, outcome.headSha, runUrl())
      : summaryBody({ result: outcome.result, headSha: outcome.headSha, reportUrl: env.PLAYTESTER_REPORT_URL?.trim() ?? "", runUrl: runUrl() });
  const mine = (await host.listIssueComments(n)).find((c) => c.body.startsWith(SUMMARY_MARKER));
  if (mine) await host.updateIssueComment(mine.id, body);
  else await host.createIssueComment(n, body);
  log.info("Comment posted.");
  if (outcome.kind === "notice") {
    log.warn(`${outcome.title}: ${outcome.message}`);
    return failOnError ? 1 : 0;
  }
  return 0;
}

/** Play a folder on this machine; nothing is posted anywhere. */
async function local(args: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args,
    options: {
      game: { type: "string" }, config: { type: "string" }, out: { type: "string", default: "playtest-report.html" },
      "no-ai": { type: "boolean", default: false }, "no-docker": { type: "boolean", default: false },
      model: { type: "string" }, "max-cost": { type: "string" },
    },
  });
  if (!v.game) {
    console.error("Usage: node dist/index.cjs local --game <folder> [--config file] [--out report.html] [--no-ai] [--no-docker] [--model id] [--max-cost usd]");
    return 2;
  }
  const cfg = resolveConfig(loadDefaults(), readFileSync(v.config ?? path.join(v.game, DEFAULT_CONFIG_PATH), "utf8"), { model: v.model, maxCostUsd: v["max-cost"] });
  const result = await playtest({ cfg, gameDir: v.game, docker: !v["no-docker"], create: v["no-ai"] ? null : makeCreate(), change: "Play the whole game; no particular change is under test." });
  writeFileSync(v.out!, reportHtml(result, "AI playtest"));
  for (const s of result.scenes) console.log(`${s.status.padEnd(10)} ${s.kind} "${s.name}" ${s.seconds}s ${s.note}`);
  for (const f of result.findings) console.log(`\n[${f.severity}] ${f.title} (${f.confidence}%, ${f.scene}, ${f.player})\n  ${f.actual.split("\n")[0]}`);
  for (const n of result.notes) console.log(`\nNote: ${n}`);
  console.log(`\n${result.findings.length} finding(s). Usage: ${result.usage}. Report: ${path.resolve(v.out!)}`);
  return 0;
}

async function main(): Promise<number> {
  const mode = process.argv[2];
  if (mode === "local") return local(process.argv.slice(3));
  if (mode === "comment") return comment();
  if (mode !== "play") {
    console.error("Usage: node dist/index.cjs <play|comment|local>");
    return 2;
  }
  mkdirSync(outDir(), { recursive: true });
  let outcome: Outcome;
  try {
    outcome = await play();
  } catch (e) {
    log.error(`ai-playtester failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    outcome = { kind: "notice", title: "Playtest failed", message: (e as Error).message, headSha: event()?.pull_request?.head?.sha };
  }
  writeFileSync(outcomeFile(), JSON.stringify(outcome));
  return 0;
}

if (!env.VITEST) {
  main()
    .then((code) => process.exit(code))
    .catch((e) => {
      log.error(`ai-playtester crashed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      process.exit(1);
    });
}
