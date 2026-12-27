import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { ask, type Ai } from "./ai.js";
import type { Player, Snapshot } from "./browser.js";
import { promptTokens } from "./budget.js";
import { SEVERITIES, type Flow } from "./config.js";
import type { FindingLog } from "./findings.js";

const Action = z.object({
  type: z.enum(["tap", "type", "select", "drag", "scroll", "press", "wait", "reload", "back"]),
  ref: z.number().int().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  text: z.string().optional(),
  points: z.array(z.tuple([z.number(), z.number()])).min(2).max(60).optional(),
  dy: z.number().optional(),
  seconds: z.number().min(0).max(30).optional(),
});
type Action = z.infer<typeof Action>;

const Act = z.object({ player: z.string(), actions: z.array(Action).min(1).max(12) });
const Look = z.object({ player: z.string() });
const Report = z.object({
  player: z.string(),
  title: z.string().min(1),
  actual: z.string().min(1),
  expected: z.string().min(1),
  steps: z.array(z.string()).min(1),
  severity: z.enum(SEVERITIES),
  confidence: z.number().min(0).max(100),
});
const Finish = z.object({ not_covered: z.array(z.string()), summary: z.string().min(1) });

const player = { type: "string", description: "The player's name." };
export const TOOLS: Anthropic.Tool[] = [
  {
    name: "act",
    description: "Do one or more things as one player, in order, then see that player's screen. Stops at the first action that fails.",
    input_schema: {
      type: "object",
      required: ["player", "actions"],
      properties: {
        player,
        actions: {
          type: "array",
          items: {
            type: "object",
            required: ["type"],
            properties: {
              type: {
                type: "string",
                enum: ["tap", "type", "select", "drag", "scroll", "press", "wait", "reload", "back"],
                description:
                  "tap: ref, or x and y. type: ref and text (replaces what is there). select: ref and text (the option's label). drag: points. scroll: dy in pixels, positive is down. press: text is a key such as Enter. wait: seconds. back: the browser's back button.",
              },
              ref: { type: "integer", description: "Control number from the player's latest state." },
              x: { type: "number", description: "Pixels from the left of the screenshot." },
              y: { type: "number", description: "Pixels from the top of the screenshot." },
              text: { type: "string" },
              points: { type: "array", description: "Path to drag along, as [x, y] pixels in the screenshot.", items: { type: "array", items: { type: "number" } } },
              dy: { type: "number" },
              seconds: { type: "number", description: "At most 30." },
            },
          },
        },
      },
    },
  },
  {
    name: "look",
    description: "See a player's current screen without doing anything.",
    input_schema: { type: "object", required: ["player"], properties: { player } },
  },
  {
    name: "report_problem",
    description: "Report a confirmed mistake in the game. A screenshot of the player's screen is attached automatically, so call it while the problem is visible. Report each problem once.",
    input_schema: {
      type: "object",
      required: ["player", "title", "actual", "expected", "steps", "severity", "confidence"],
      properties: {
        player: { type: "string", description: "The player whose screen shows it." },
        title: { type: "string", description: "One specific line, e.g. \"Undo does nothing after Clear\"." },
        actual: { type: "string", description: "What happened, with the exact words or numbers on the screen." },
        expected: { type: "string", description: "What should have happened, and how you know." },
        steps: { type: "array", items: { type: "string" }, description: "Shortest steps to reproduce, from opening the game." },
        severity: { type: "string", enum: [...SEVERITIES] },
        confidence: { type: "integer", description: "0-100" },
      },
    },
  },
  {
    name: "finish",
    description: "End this flow.",
    input_schema: {
      type: "object",
      required: ["not_covered", "summary"],
      properties: {
        not_covered: { type: "array", items: { type: "string" }, description: "Parts of this flow's goal that were not played, a few words each. Never list things the goal does not mention. A part you tried and found broken counts as played. Empty if all of it was played." },
        summary: { type: "string", description: "One or two sentences: what was played and how it went." },
      },
    },
  },
];

const MAX_PROMPT_TOKENS = 90_000; // Haiku 5.5 costs five times as much above 100K.

export function describe(p: Player, s: Snapshot, layout: string[] = []): string {
  const controls = s.controls.map((c) => {
    const bits = [`[${c.ref}] ${c.role} "${c.name}"`];
    if (c.value !== undefined) bits.push(`= "${c.value}"`);
    if (c.options) bits.push(`options: ${c.options.join(" | ")}`);
    bits.push(`at ${c.x},${c.y} size ${c.w}x${c.h}`);
    if (c.disabled) bits.push("(disabled)");
    if (c.place !== "visible") bits.push(`(${c.place === "off to the side" ? c.place : `${c.place}, scroll to see it`})`);
    return bits.join(" ");
  });
  const text = s.text.length > 1800 ? `${s.text.slice(0, 1800)}\n[text cut]` : s.text;
  const events = p.newEvents().map((e) => `- ${e.text}`);
  return [
    `${p.name}'s ${p.viewportName} (${p.viewport.width}x${p.viewport.height}), at ${s.url || "/"}, scrolled ${s.scrollY} of ${s.scrollMax}px`,
    `Text on the page:\n${text || "(none)"}`,
    `Controls:\n${controls.join("\n") || "(none)"}`,
    ...(layout.length ? [`Measured layout problems (worth reporting if you can see them and they aren't passing):\n${layout.map((l) => `- ${l}`).join("\n")}`] : []),
    ...(events.length ? [`Browser events since you last saw this player:\n${events.join("\n")}`] : []),
  ].join("\n\n");
}

const fingerprint = (s: Snapshot) => `${s.url}|${s.text}|${s.scrollY}|${s.shot}`;

async function perform(p: Player, a: Action): Promise<string> {
  const { page } = p;
  const named = () => `[${a.ref}]`;
  switch (a.type) {
    case "tap":
      if (a.ref !== undefined) {
        const el = p.byRef(a.ref);
        const label = await el.evaluate((n) => ((n as HTMLElement).getAttribute("aria-label") || (n as HTMLElement).innerText || (n as HTMLElement).id || n.nodeName).trim().slice(0, 50)).catch(() => named());
        await p.tapElement(el);
        return `tap "${label}"`;
      }
      if (a.x === undefined || a.y === undefined) throw new Error("tap needs ref, or x and y");
      if (a.x < 0 || a.y < 0 || a.x > p.viewport.width || a.y > p.viewport.height) throw new Error("that point is outside the screen");
      await p.tapAt(a.x, a.y);
      return `tap at ${a.x},${a.y}`;
    case "type": {
      if (a.ref === undefined || a.text === undefined) throw new Error("type needs ref and text");
      const el = p.byRef(a.ref);
      // Key by key, like a person, so input handlers and maxlength behave as they really do.
      await p.tapElement(el);
      await el.fill("", { timeout: 3000 });
      await page.keyboard.type(a.text.slice(0, 500));
      return `type "${a.text.slice(0, 60)}"`;
    }
    case "select":
      if (a.ref === undefined || a.text === undefined) throw new Error("select needs ref and text");
      await p.byRef(a.ref).selectOption({ label: a.text }, { timeout: 3000 });
      return `choose "${a.text}"`;
    case "drag":
      if (!a.points) throw new Error("drag needs points");
      await p.dragAlong(a.points);
      return `drag from ${a.points[0]!.join(",")} to ${a.points.at(-1)!.join(",")}`;
    case "scroll":
      await page.evaluate((dy) => window.scrollBy({ top: dy, behavior: "instant" }), a.dy ?? 400);
      return `scroll ${a.dy ?? 400}px`;
    case "press":
      if (!a.text) throw new Error("press needs text");
      await page.keyboard.press(a.text);
      return `press ${a.text}`;
    case "wait":
      await page.waitForTimeout((a.seconds ?? 1) * 1000);
      return `wait ${a.seconds ?? 1}s`;
    case "reload":
      await page.reload();
      return "reload the page";
    case "back":
      if ((await page.goBack({ timeout: 5000 })) === null) throw new Error("there is no earlier page to go back to");
      return "press the browser's back button";
  }
}

export interface FlowResult {
  completed: boolean;
  summary: string;
}

/** Claude plays one flow until it finishes, or a limit is hit. The conversation is append-only. */
export async function playFlow(
  ai: Ai,
  flow: Flow,
  players: Player[],
  system: string,
  change: string,
  findings: FindingLog,
  crashed: () => string | null,
): Promise<FlowResult> {
  const who = (name: string) => {
    const p = players.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
    if (!p) throw new Error(`There is no player "${name}". Players: ${players.map((x) => x.name).join(", ")}.`);
    return p;
  };
  const last = new Map<Player, string>();
  type Content = Anthropic.TextBlockParam | Anthropic.ImageBlockParam;
  const see = async (p: Player, note?: string): Promise<Content[]> => {
    const s = await p.snapshot();
    const fp = fingerprint(s);
    const same = last.get(p) === fp;
    last.set(p, fp);
    // Kept in the trail too: one screenshot can't show that nothing happened.
    if (note && same) p.did("(nothing on the page changed)");
    const layout = await p.layoutProblems().catch(() => []);
    return [
      { type: "text", text: [note, note && same ? "Nothing on this player's page changed." : "", describe(p, s, layout)].filter(Boolean).join("\n\n") },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: s.shot } },
    ];
  };

  const first: Content[] = [
    { type: "text", text: `# Flow: ${flow.name}\n\n${flow.goal.trim()}\n\nPlayers: ${players.map((p) => `${p.name} (${p.viewportName})`).join(", ")}. You have ${flow.max_steps} turns.${flow.setup.length ? "\n\nThe game has already been set up for you as far as the screens below show. Go on from there." : ""}\n\n${change}\n\nEvery player's current screen:` },
  ];
  for (const p of players) first.push(...(await see(p)));
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: first }];

  let idle = 0;
  let sentBack = false;
  for (let turn = 1; turn <= flow.max_steps; turn++) {
    const stop = ai.budget.exhausted();
    if (stop) return { completed: false, summary: `Stopped after ${turn - 1} turns because ${stop}.` };
    ai.budget.steps++;
    const msg = await ask(ai, { system, tools: TOOLS, messages });
    messages.push({ role: "assistant", content: msg.content });

    if (msg.stop_reason === "max_tokens") return { completed: false, summary: "Stopped because one of the model's answers was too long." };
    const calls = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (!calls.length) {
      if (++idle > 2) return { completed: false, summary: "Stopped because the model no longer took actions." };
      messages.push({ role: "user", content: "Go on playing with the tools, or call `finish` if the flow is done." });
      continue;
    }

    idle = 0;
    const results: Anthropic.ToolResultBlockParam[] = [];
    let done: FlowResult | null = null;
    for (const call of calls) {
      let content: Content[];
      let is_error = false;
      try {
        switch (call.name) {
          case "act": {
            const { player: name, actions } = Act.parse(call.input);
            const p = who(name);
            const did: string[] = [];
            let failure = "";
            for (const a of actions) {
              try {
                const d = await perform(p, a);
                did.push(d);
                p.did(d);
                await p.settle();
              } catch (e) {
                // Playwright's log says what got in the way, e.g. which element covers the button.
                const lines = (e as Error).message.split("\n").map((l) => l.trim());
                const why = lines.find((l) => /intercepts pointer events|not enabled|not visible|outside of the viewport/.test(l));
                failure = `The ${a.type} action failed: ${why ?? lines[0]}`;
                p.did(`(failed) ${a.type}${a.ref ? ` [${a.ref}]` : ""}`);
                break;
              }
            }
            content = await see(p, [`Done: ${did.join("; ") || "nothing"}.`, failure].filter(Boolean).join(" "));
            break;
          }
          case "look":
            content = await see(who(Look.parse(call.input).player), "");
            break;
          case "report_problem": {
            const r = Report.parse(call.input);
            const p = who(r.player);
            const added = findings.add({
              source: "ai", severity: r.severity, confidence: Math.round(r.confidence), title: r.title, actual: r.actual, expected: r.expected,
              steps: r.steps, scene: flow.name, player: p.name, viewport: p.viewportName, screenshot: await p.screenshot(), trail: p.trail.slice(-12),
            });
            content = [{ type: "text", text: added ? "Recorded. Carry on with the flow." : "Already recorded. Carry on with the flow." }];
            break;
          }
          case "finish": {
            const { not_covered: missed, summary } = Finish.parse(call.input);
            if (missed.length && !sentBack && flow.max_steps - turn >= 5) {
              // Skipped parts are often just forgotten, so ask for them once.
              sentBack = true;
              content = [{ type: "text", text: `Not finished yet: you have ${flow.max_steps - turn} turns left. Play these parts now, starting a new game if you need to, then call \`finish\` again: ${missed.join("; ")}` }];
              break;
            }
            done = { completed: !missed.length, summary: missed.length ? `Not covered: ${missed.join("; ")}. ${summary}` : summary };
            content = [{ type: "text", text: "Done." }];
            break;
          }
          default:
            throw new Error(`Unknown tool ${call.name}.`);
        }
      } catch (e) {
        is_error = true;
        content = [{ type: "text", text: e instanceof z.ZodError ? `Invalid input: ${z.prettifyError(e)}` : (e as Error).message.split("\n")[0]! }];
      }
      results.push({ type: "tool_result", tool_use_id: call.id, content, ...(is_error ? { is_error } : {}) });
    }
    if (done) return done;
    const dead = crashed();
    if (dead) return { completed: false, summary: `Stopped because the game server died: ${dead}.` };
    if (promptTokens(msg.usage) > MAX_PROMPT_TOKENS) return { completed: false, summary: `Stopped after ${turn} turns because the flow got too long.` };

    const left = flow.max_steps - turn;
    messages.push({ role: "user", content: [...results, ...(left === 5 || left === 1 ? [{ type: "text" as const, text: `${left} turn${left === 1 ? "" : "s"} left in this flow.${left === 1 ? " Call `finish` now." : ""}` }] : [])] });
  }
  return { completed: false, summary: `Stopped at this flow's limit of ${flow.max_steps} turns.` };
}
