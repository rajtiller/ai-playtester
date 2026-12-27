// Real browser, real local server; only the model's answers are scripted.
import type Anthropic from "@anthropic-ai/sdk";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Create } from "../src/ai.js";
import { loadDefaults, resolveConfig } from "../src/config.js";
import { playtest } from "../src/run.js";

const gameDir = path.resolve("test/fixtures");
let port = 9100 + (process.pid % 400);
const conf = (rest: string, start = "node game.mjs") => {
  port++;
  return resolveConfig(loadDefaults(), `app: { start: "${start}", port: ${port}, env: { PORT: ${port} }, ready_timeout_seconds: 10 }\nabout: A counter.\n${rest}`);
};
const run = (rest: string, create: Create | null = null, start?: string) => playtest({ cfg: conf(rest, start), gameDir, docker: false, create, change: "c" });

type Call = [string, unknown];
/** A stand-in model that plays back one list of tool calls per turn, then `finish`; the judge keeps everything. */
function script(turns: Call[][], over: (n: number) => Partial<Anthropic.Message> = () => ({})) {
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: Create = async (p) => {
    requests.push(structuredClone(p));
    const n = requests.length;
    const calls: Call[] = turns[n - 1] ?? [["finish", { not_covered: [], summary: "Played." }]];
    const content = p.tools
      ? calls.map(([name, input], i) => ({ type: "tool_use", id: `t${n}_${i}`, name, input }))
      : [{ type: "text", text: '{"verdicts":[]}' }];
    return { content, stop_reason: p.tools ? "tool_use" : "end_turn", usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, ...over(n) } as unknown as Anthropic.Message;
  };
  return { create, requests };
}
const flow = (n = 10) => `flows: [{ name: Play, goal: g, max_steps: ${n}, players: [{ name: Ann }, { name: Bob, viewport: desktop }] }]`;
const act = (player: string, ...actions: object[]): Call => ["act", { player, actions }];
const texts = (r: Anthropic.MessageCreateParamsNonStreaming) => JSON.stringify(r.messages.at(-1)!.content);

describe("scripted checks", () => {
  it("passes a working path and fails a broken one, with a screenshot", async () => {
    const r = await run(`checks:
  - { name: Good, players: [{ name: Ann }, { name: Bob, viewport: desktop }], steps: [{ tap: "#up" }, { expect_text: "#n", value: "1" }, { drag: "#pad" }, { expect_js: "+document.querySelector('#moves').textContent > 3" }, { select_unused: "#s" }, { expect_js: "s.value === 'red'" }] }
  - { name: Bad, players: [{ name: Ann }], steps: [{ tap: "#dead" }, { expect_text: "#n", value: "1", timeout: 0.5, problem: "Broken does nothing" }] }`);
    expect(r.scenes.map((s) => s.status)).toEqual(["passed", "problem"]);
    expect(r.findings).toMatchObject([{ title: "Broken does nothing", source: "check", severity: "high" }]);
    expect(r.findings[0]!.screenshot).toBeTruthy();
  });

  it("catches a secret the server sends to the wrong player", async () => {
    const r = await run(`checks:
  - { name: Leak, players: [{ name: Ann }, { name: Bob }], steps: [{ wait_for: "#secret:not(:empty)" }, { save: "#secret", as: word }, { wait: 0.6 }, { no_leak: word, severity: critical }] }`);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.severity).toBe("critical");
    expect(r.findings[0]!.actual).toMatch(/The server sent \w+'s word \("(ice cream|tooth)"\) to \w+ in the response to \/api\/state/);
  });

  it("reports a game that doesn't start as a critical finding", async () => {
    const r = await run(`checks: [{ name: A, players: [{ name: Ann }], steps: [{ reload: true }] }]`, null, "echo oh no; exit 3");
    expect(r.findings).toMatchObject([{ severity: "critical", title: "The game doesn't start" }]);
    expect(r.findings[0]!.actual).toContain("oh no");
  });

  it("reports a server that dies during play", async () => {
    const r = await run(`checks: [{ name: A, players: [{ name: Ann }], steps: [{ wait: 3 }] }]`, null, "timeout 2 node game.mjs");
    expect(r.findings.map((f) => f.title)).toContain("The game server crashed during play");
  });
});

describe("AI play", () => {
  it("acts as each player, sees the result, and records findings and errors", async () => {
    const { create, requests } = script([
      [act("Ann", { type: "tap", ref: 1 }, { type: "type", ref: 4, text: "Zoe" }, { type: "select", ref: 5, text: "blue" }), act("bob", { type: "drag", points: [[20, 160], [200, 220]] })],
      [act("Ann", { type: "tap", ref: 3 })],
      [["report_problem", { player: "Ann", title: "Broken button", actual: "a", expected: "e", steps: ["s"], severity: "medium", confidence: 90 }]],
    ]);
    const r = await run(flow(), create);
    expect(texts(requests[1]!)).toContain('[4] input text \\"Name\\" = \\"Zoe\\"');
    expect(texts(requests[1]!)).toContain('[5] select \\"s\\" = \\"blue\\"');
    expect(texts(requests[2]!)).toMatch(/kaboom.*HTTP 500|HTTP 500.*kaboom/);
    expect(r.scenes).toMatchObject([{ status: "played", note: "Played." }]);
    expect(r.findings.map((f) => f.source).sort()).toEqual(["ai", "monitor", "monitor"]);
    expect(r.findings.find((f) => f.source === "ai")!.screenshot).toBeTruthy();
    // The conversation only ever grows, which prompt caching and replayed thinking rely on.
    requests.slice(1, 4).forEach((q, i) => expect(q.messages.slice(0, requests[i]!.messages.length)).toEqual(requests[i]!.messages));
  });

  it("answers bad calls with an error instead of stopping", async () => {
    const { create, requests } = script([
      [act("Ann", { type: "tap", ref: 99 }), act("Nobody", { type: "tap", ref: 1 }), ["act", { player: "Ann" }], act("Ann", { type: "tap", x: 5000, y: 5 })],
      [act("Ann", { type: "tap", ref: 2 })],
    ]);
    const r = await run(flow(), create);
    const t = texts(requests[1]!);
    for (const s of ["no control [99]", "no player", "Invalid input", "outside the screen"]) expect(t).toContain(s);
    expect(texts(requests[2]!)).toContain("Nothing on this player's page changed");
    expect(r.scenes[0]!.status).toBe("played");
  });

  it("sends the player back once for skipped parts, then reports what is still missing", async () => {
    const quit: Call[] = [["finish", { not_covered: ["the second round"], summary: "One round." }]];
    const { create, requests } = script([quit, quit]);
    const r = await run(flow(), create);
    expect(texts(requests[1]!)).toContain("Play these parts now");
    expect(r.scenes[0]).toMatchObject({ status: "incomplete", note: "Not covered: the second round. One round." });
  });

  it("stops at the step and cost limits and says so", async () => {
    const forever = Array.from({ length: 50 }, (): Call[] => [["look", { player: "Ann" }]]);
    expect((await run(flow(3), script(forever).create)).scenes[0]).toMatchObject({ status: "incomplete", note: expect.stringContaining("limit of 3 turns") });
    const pricey = script(forever, () => ({ usage: { input_tokens: 50_000, output_tokens: 0 } as Anthropic.Usage }));
    const r = await run(`max_cost_usd: 0.02\n${flow()}`, pricey.create);
    expect(r.scenes[0]!.note).toContain("cost cap");
    expect(pricey.requests).toHaveLength(4);
  });

  it("keeps the findings and tells the reader when the API fails", async () => {
    const r = await run(flow(), async () => { throw new Error("socket hang up"); });
    expect(r.notes[0]).toContain("socket hang up");
    expect(r.scenes[0]!.status).toBe("incomplete");
  });
});

describe("on a pull request", () => {
  it("posts one comment, updates it, and never goes silent", async () => {
    const comments: { id: number; body: string }[] = [{ id: 1, body: "hi" }];
    const other: string[] = [];
    const api = http.createServer(async (q, r) => {
      let b = "";
      for await (const c of q) b += c;
      const send = (x: unknown) => r.setHeader("content-type", "application/json").end(JSON.stringify(x));
      const u = q.url!.split("?")[0]!;
      if (u === "/repos/me/game/pulls/7") return send({ number: 7, title: "T", head: { sha: "headsha1", ref: "h" }, base: { sha: "basesha1", ref: "main" } });
      if (u.endsWith("/files")) return send([{ filename: "index.html" }]);
      if (u.includes("/contents/")) return r.writeHead(404).end();
      if (u.endsWith("/issues/7/comments")) return q.method === "GET" ? send(comments) : (comments.push({ id: 2, body: JSON.parse(b).body }), send({}));
      if (u.endsWith("/issues/comments/2") && q.method === "PATCH") return (comments[1]!.body = JSON.parse(b).body), send({});
      other.push(`${q.method} ${u}`);
      r.writeHead(500).end();
    });
    await new Promise<void>((ok) => api.listen(0, ok));
    const dir = mkdtempSync(path.join(tmpdir(), "pt-"));
    const event = path.join(dir, "event.json");
    writeFileSync(event, JSON.stringify({ pull_request: { number: 7, head: { sha: "headsha1", repo: { full_name: "me/game" } } } }));
    const cli = (mode: string) =>
      new Promise<number>((ok) =>
        spawn("node", ["dist/index.cjs", mode], {
          env: { PATH: process.env.PATH, PLAYTESTER_OUT_DIR: path.join(dir, "out"), GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "me/game", GITHUB_RUN_ID: "5", PLAYTESTER_TOKEN: "t", GITHUB_API_URL: `http://127.0.0.1:${(api.address() as any).port}` },
        }).on("close", (c) => ok(c!)),
      );
    try {
      expect(await cli("comment")).toBe(0); // nothing was played: the play step crashed
      expect(comments[1]!.body).toContain("Playtest did not finish");
      expect(await cli("play")).toBe(0);
      expect(await cli("comment")).toBe(0);
      expect(comments).toHaveLength(2);
      expect(comments[1]!.body).toContain("Playtest not set up");
      expect(other).toEqual([]);
    } finally {
      api.close();
    }
  });
});
