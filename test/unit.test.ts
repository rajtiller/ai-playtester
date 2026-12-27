import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Budget, costOf } from "../src/budget.js";
import { loadDefaults, resolveConfig } from "../src/config.js";
import { FindingLog, type Finding, type NewFinding } from "../src/findings.js";
import { fixFindingsMarkdown, noticeBody, SUMMARY_MARKER, summaryBody } from "../src/format.js";
import { cleanEnv, dockerArgs } from "../src/game.js";
import { unsafeEvent } from "../src/index.js";
import { applyVerdicts, type Verdict } from "../src/judge.js";
import { reportHtml } from "../src/report.js";
import type { RunResult } from "../src/run.js";
import { fillIn, mentions, stringsIn } from "../src/steps.js";

const base = `app: { start: npm run dev, port: 8888 }\nabout: a game\n`;
const flow = `flows: [{ name: Play, goal: play it, players: [{ name: Ann }] }]\n`;
const cfg = (yaml: string, inputs = {}) => resolveConfig(loadDefaults(), yaml, inputs);
const nf = (o: Partial<NewFinding> = {}): NewFinding => ({
  source: "ai", severity: "high", confidence: 90, title: "Undo does nothing", actual: "Nothing happened.", expected: "The line goes away.",
  steps: ["Draw", "Tap Undo"], scene: "Practice", player: "Ann", viewport: "phone", trail: [], ...o,
});
const result = (findings: Finding[], o: Partial<RunResult> = {}): RunResult => ({
  findings, dismissed: [], hidden: [], notes: [], model: "claude-haiku-5-5", usage: "u", shots: [],
  scenes: [{ kind: "flow", name: "Practice", status: "played", note: "ok", seconds: 3 }], ...o,
});

describe("config", () => {
  it("merges defaults, the game's file and inputs", () => {
    const c = cfg(`${base}${flow}max_steps: 20\nignore_paths: [art/**]\n`, { model: "claude-sonnet-5-6", maxCostUsd: "0.1" });
    expect([c.model, c.max_cost_usd, c.max_steps, c.viewports.phone!.width]).toEqual(["claude-sonnet-5-6", 0.1, 20, 390]);
    expect(c.ignore_paths).toEqual(expect.arrayContaining(["**/*.md", "art/**"]));
  });
  it("defaults to Haiku with a 50 cent cap", () => expect(cfg(base + flow)).toMatchObject({ model: "claude-haiku-5-5", max_cost_usd: 0.5 }));
  it.each([
    ["an unknown key", `${base}${flow}max_step: 3\n`, /max_step/],
    ["an unknown viewport", `${base}flows: [{ name: A, goal: g, players: [{ name: Ann, viewport: tv }] }]`, /unknown viewport "tv"/],
    ["a step for an unknown player", `${base}checks: [{ name: A, players: [{ name: Ann }], steps: [{ tap: x, player: Bob }] }]`, /unknown player "Bob"/],
    ["a step with two actions", `${base}checks: [{ name: A, players: [{ name: Ann }], steps: [{ tap: x, press: Enter }] }]`, /exactly one action/],
    ["nothing to play", base, /at least one/],
    ["a missing start command", `app: { port: 1 }\nabout: x\n${flow}`, /start/],
  ])("rejects %s", (_, yaml, msg) => expect(() => cfg(yaml)).toThrow(msg));
});

describe("isolation", () => {
  it("never hands secrets to the game or the browser", () => {
    expect(cleanEnv({ PORT: "1" }, { PATH: "/bin", ANTHROPIC_API_KEY: "k", PLAYTESTER_TOKEN: "t", GITHUB_TOKEN: "g" })).toEqual({ PATH: "/bin", PORT: "1" });
  });
  it("starts the container without privileges or the caller's environment", () => {
    const a = dockerArgs(cfg(base + flow).app, "game", "n", "npm run dev", true).join(" ");
    expect(a).toContain("--cap-drop ALL --security-opt no-new-privileges");
    expect(a).toContain("--publish 127.0.0.1:8888:8888");
    expect(a).not.toMatch(/ANTHROPIC|TOKEN|docker\.sock|privileged/);
  });
  it("refuses forks and pull_request_target", () => {
    const ev = (full_name: string) => ({ pull_request: { head: { repo: { full_name } } } });
    expect(unsafeEvent("pull_request", ev("me/game"), "me/game")).toBeNull();
    expect(unsafeEvent("pull_request", ev("other/game"), "me/game")).toMatch(/fork/);
    expect(unsafeEvent("pull_request", { pull_request: { head: { repo: null } } }, "me/game")).toMatch(/fork/);
    expect(unsafeEvent("pull_request_target", ev("me/game"), "me/game")).toMatch(/refuses/);
  });
  it("never uses pull_request_target in our own workflows", () => {
    for (const f of [".github/workflows/playtest.yml", "examples/caller.yml", "examples/caller-with-review-and-fix.yml"]) {
      expect(readFileSync(f, "utf8").replace(/^\s*#.*$/gm, "")).not.toContain("pull_request_target");
    }
  });
});

describe("secrets and saved values", () => {
  it("matches whole words only", () => {
    expect([mentions("a key!", "key"), mentions("monkey", "key"), mentions("Ice  Cream", "ice cream"), mentions("x", "")]).toEqual([true, false, true, false]);
  });
  it("looks at JSON values, not property names", () => expect(stringsIn('{"star":["a",{"b":"moon"}],"n":1}')).toEqual(["a", "moon"]));
  it("fills in saved values", () => {
    const vars = { Ann: { code: "ABCD" }, Bob: { code2: 7 } };
    expect(fillIn("{{code}} {{ Bob.code2 }}", "Bob", vars)).toBe("ABCD 7");
    expect(() => fillIn("{{nope}}", "Ann", vars)).toThrow(/nope/);
  });
});

describe("budget", () => {
  const u = (input_tokens: number, output_tokens = 0, cache_read_input_tokens = 0) => ({ input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens: 0 });
  it("prices Haiku, including the higher rate above 100K tokens", () => {
    expect(costOf("claude-haiku-5-5", u(50_000, 1000, 50_000))).toBeCloseTo(0.005 + 0.0005 + 0.0005);
    expect(costOf("claude-haiku-5-5", u(200_000))).toBeCloseTo(0.1);
  });
  it("stops before the cap, at the step limit and at the deadline", () => {
    const b = new Budget("claude-haiku-5-5", 0.01, 5, 10);
    expect(b.exhausted()).toBeNull();
    b.record(u(95_000));
    expect(b.exhausted()).toMatch(/cost cap/);
    const s = new Budget("claude-haiku-5-5", 1, 1, 10);
    s.steps = 1;
    expect(s.exhausted()).toMatch(/step limit/);
    expect(new Budget("claude-haiku-5-5", 1, 1, 0).exhausted()).toMatch(/time/);
  });
});

describe("findings", () => {
  it("records the same problem once", () => {
    const l = new FindingLog();
    expect(l.add(nf())).not.toBeNull();
    expect(l.add(nf({ title: "Undo does nothing!" }))).toBeNull();
  });
  const v = (id: number, o: Partial<Verdict> = {}): Verdict => ({ id, keep: true, duplicate_of: null, severity: "low", confidence: 80, reason: "r", ...o });
  const fs = (n: number, o: Partial<NewFinding> = {}): Finding[] => Array.from({ length: n }, (_, i) => ({ ...nf(o), id: i + 1 }));
  it("applies the second look", () => {
    const r = applyVerdicts(fs(3), [v(1), v(2, { keep: false }), v(3, { duplicate_of: 1 })]);
    expect(r.kept.map((f) => [f.id, f.severity, f.confidence])).toEqual([[1, "low", 80]]);
    expect(r.dismissed.map((d) => d.finding.id)).toEqual([2, 3]);
  });
  it("keeps measured findings, unjudged ones, and one of two that name each other", () => {
    expect(applyVerdicts(fs(1, { source: "check" }), [v(1, { keep: false })]).kept).toHaveLength(1);
    expect(applyVerdicts(fs(1), []).kept).toHaveLength(1);
    expect(applyVerdicts(fs(2), [v(1, { duplicate_of: 2 }), v(2, { duplicate_of: 1 })]).kept.map((f) => f.id)).toEqual([1]);
    expect(applyVerdicts(fs(2), [v(1, { duplicate_of: 2 }), v(2, { keep: false })]).kept.map((f) => f.id)).toEqual([1]);
  });
});

describe("output", () => {
  const f: Finding = { ...nf({ title: "<!-- x --> @bob ![a](http://e)", screenshot: "QUJD" }), id: 1 };
  const args = { headSha: "abcdef1234", reportUrl: "https://r", runUrl: "https://run" };
  it("writes a comment that can be found again and can't ping, embed or hide things", () => {
    const b = summaryBody({ result: result([f]), ...args });
    expect(b.startsWith(SUMMARY_MARKER)).toBe(true);
    expect(b).toContain("https://r");
    expect(b.slice(SUMMARY_MARKER.length)).not.toMatch(/<!--|@bob|!\[/);
    expect(b).toContain("1. Draw");
  });
  it("doesn't claim a clean run when flows were cut short", () => {
    const r = result([], { scenes: [{ kind: "flow", name: "A", status: "incomplete", note: "cap", seconds: 1 }] });
    expect(summaryBody({ result: r, ...args })).toContain("some flows weren't finished");
    expect(summaryBody({ result: result([]), ...args })).toContain("**No obvious mistakes found.**");
  });
  it("lists less certain findings without counting them as findings", () => {
    const b = summaryBody({ result: result([], { hidden: [{ ...f, title: "Maybe odd" }] }), ...args });
    expect(b).toContain("**No obvious mistakes found.**");
    expect(b).toContain("Less certain (1)");
    expect(b).toContain("- Maybe odd");
  });
  it("keeps server output inside its code block", () => {
    const b = summaryBody({ result: result([{ ...f, actual: "It died.\n\nLast output:\n```\nboom" }]), ...args });
    expect(b).toContain("````");
  });
  it("stays under GitHub's comment limit", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ ...f, id: i, actual: "x".repeat(3000) }));
    expect(summaryBody({ result: result(many), ...args }).length).toBeLessThan(65_000);
    expect(noticeBody("t", "x".repeat(90_000)).length).toBeLessThan(65_000);
  });
  it("matches the reviewer's fix-findings shape", () => {
    const md = fixFindingsMarkdown([{ ...nf(), id: 1 }]);
    expect(md).toMatch(/^### 1\. \[high\] Undo does nothing\n- File: .*\n- Category: playtest; reviewer confidence: 90%\n\nNothing happened\./);
    expect(md).toContain("2. Tap Undo");
  });
  it("escapes the game's text in the report", () => {
    const h = reportHtml(result([{ ...f, title: "<script>x</script>" }]), "T");
    expect(h).not.toContain("<script");
    expect(h).toContain("data:image/jpeg;base64,QUJD");
  });
});
