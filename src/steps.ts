import { stepAction, type Severity, type Step } from "./config.js";
import type { Player } from "./browser.js";

/** Values saved during a scene, per player: vars.Ann.code */
export type Vars = Record<string, Record<string, unknown>>;

export class StepError extends Error {
  constructor(message: string, readonly player: Player, readonly title: string, readonly severity?: Severity) {
    super(message);
    this.name = "StepError";
  }
}

/** {{code}} is the player's own value, else the first player's who saved it; {{Ann.code}} is explicit. */
export function fillIn(text: string, me: string, vars: Vars): string {
  return text.replace(/\{\{\s*(?:(\w+)\.)?(\w+)\s*\}\}/g, (_, who: string | undefined, key: string) => {
    const v = who ? vars[who]?.[key] : (vars[me]?.[key] ?? Object.values(vars).find((x) => key in x)?.[key]);
    if (v === undefined) throw new Error(`Nothing was saved as "${who ? `${who}.` : ""}${key}".`);
    return String(v);
  });
}

/** Every string inside a JSON body, or the body itself when it isn't JSON. */
export function stringsIn(body: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return [body];
  }
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(data);
  return out;
}

export function mentions(text: string, secret: string): boolean {
  const s = secret.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return s !== "" && new RegExp(`(?<![\\p{L}\\p{N}])${s}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

export function describeStep(s: Step): string {
  const a = stepAction(s);
  if (a === "expect_js") return s.problem ? `check for: "${s.problem}"` : "check the page's state";
  if (a === "save_js") return `note the current ${s.as}`;
  if (a === "save") return `read ${s.save} (the ${s.as})`;
  if (a === "no_leak") return `check that nobody else can see the ${s.no_leak}`;
  const target = s[a] === true ? "" : ` ${s[a]}`;
  return `${a.replace(/_/g, " ")}${target}${s.value !== undefined ? ` = ${s.value}` : ""}`;
}

/** Runs scripted steps; throws StepError at the first one that doesn't work. */
export async function runSteps(steps: Step[], players: Player[], vars: Vars, onShot?: (p: Player, name: string) => Promise<void>): Promise<void> {
  for (const step of steps) {
    const names = step.player === undefined ? null : [step.player].flat();
    const actors = names ? players.filter((p) => names.includes(p.name)) : players;
    for (const p of actors) {
      const label = describeStep(step);
      // Bookkeeping steps would only clutter the steps to reproduce.
      if (!["screenshot", "mark_traffic"].includes(stepAction(step))) p.did(label);
      try {
        await runStep(step, p, players, vars, onShot);
      } catch (e) {
        const msg = (e as Error).message.split("\n")[0]!;
        const failed = /^(expect_|no_leak|check_layout)/.test(stepAction(step));
        throw new StepError(
          failed ? msg : `The step "${label}" did not work: ${msg}`,
          p,
          step.problem ?? (failed ? msg.slice(0, 120) : `Could not ${label}`),
          step.severity,
        );
      }
    }
  }
}

async function runStep(s: Step, p: Player, all: Player[], vars: Vars, onShot?: (p: Player, name: string) => Promise<void>): Promise<void> {
  const { page } = p;
  const timeout = (s.timeout ?? 8) * 1000;
  const sub = (t: string) => fillIn(t, p.name, vars);
  const save = (v: unknown) => void ((vars[p.name] ??= {})[s.as!] = v);
  const value = s.value === undefined ? "" : sub(s.value);

  switch (stepAction(s)) {
    case "goto": await page.goto(p.origin + sub(s.goto!), { timeout }); return;
    case "reload": await page.reload({ timeout }); return;
    case "tap": {
      const el = page.locator(sub(s.tap!)).first();
      await (p.viewport.touch ? el.tap({ timeout }) : el.click({ timeout }));
      return;
    }
    case "fill": await page.locator(sub(s.fill!)).first().fill(value, { timeout }); return;
    case "select": {
      await page.locator(sub(s.select!)).first().selectOption(value, { timeout });
      await p.settle();
      return;
    }
    case "select_unused": {
      // Give each matching dropdown the first real option that is still free.
      const loc = page.locator(sub(s.select_unused!));
      await loc.first().waitFor({ timeout });
      for (const el of await loc.all()) {
        const v = await el.evaluate((n) => [...(n as HTMLSelectElement).options].find((o) => o.value && !o.disabled)?.value);
        if (v === undefined) throw new Error("a dropdown has no option left to choose");
        await el.selectOption(v, { timeout });
      }
      await p.settle();
      return;
    }
    case "press": await page.keyboard.press(s.press!); return;
    case "drag": {
      const el = page.locator(sub(s.drag!)).first();
      await el.scrollIntoViewIfNeeded({ timeout });
      const b = await el.boundingBox();
      if (!b) throw new Error("it is not on the screen");
      const h = Math.min(b.height, p.viewport.height - Math.max(0, b.y));
      await p.dragAlong([[b.x + b.width * 0.15, b.y + h * 0.2], [b.x + b.width * 0.6, b.y + h * 0.45], [b.x + b.width * 0.8, b.y + h * 0.75]]);
      await p.settle();
      return;
    }
    case "wait_for": await page.locator(sub(s.wait_for!)).first().waitFor({ timeout }); return;
    case "wait_gone": await page.locator(sub(s.wait_gone!)).first().waitFor({ state: "hidden", timeout }); return;
    case "wait": await page.waitForTimeout(s.wait! * 1000); return;
    case "expect_text": {
      const el = page.locator(sub(s.expect_text!)).first();
      const until = Date.now() + timeout;
      let got = "";
      do {
        got = (await el.innerText({ timeout: Math.max(1, until - Date.now()) })).trim();
        if (got.toLowerCase().includes(value.toLowerCase())) return;
        await page.waitForTimeout(150);
      } while (Date.now() < until);
      throw new Error(`Expected "${value}" in ${s.expect_text}, but it says "${got.slice(0, 200)}".`);
    }
    case "expect_js": {
      // Runs in the page, never in this process. Truthy passes; a string is the failure message.
      const r = await evalIn(p, s.expect_js!, vars);
      if (typeof r === "string") throw new Error(r);
      if (!r) throw new Error(s.problem ?? `This should be true but isn't: ${s.expect_js!.slice(0, 200)}`);
      return;
    }
    case "save": save((await page.locator(sub(s.save!)).first().innerText({ timeout })).trim()); return;
    case "save_js": save(await evalIn(p, s.save_js!, vars)); return;
    case "mark_traffic": p.trafficMark = p.traffic.length; return;
    case "no_leak": {
      await p.settle();
      const shown = await page.evaluate(() => document.body.innerText);
      const mine = vars[p.name]?.[s.no_leak!];
      const received = p.traffic.slice(p.trafficMark).map((t) => ({ url: t.url, strings: stringsIn(t.body) }));
      for (const other of all) {
        const secret = vars[other.name]?.[s.no_leak!];
        if (other === p || secret === undefined || secret === mine) continue;
        if (mentions(shown, String(secret))) throw new Error(`${p.name}'s screen shows ${other.name}'s ${s.no_leak} ("${secret}").`);
        const hit = received.find((r) => r.strings.some((x) => mentions(x, String(secret))));
        if (hit) throw new Error(`The server sent ${other.name}'s ${s.no_leak} ("${secret}") to ${p.name} in the response to ${hit.url}.`);
      }
      return;
    }
    case "check_layout": {
      await p.settle();
      const bad = await p.layoutProblems();
      if (bad.length) throw new Error(`On a ${p.viewport.width}x${p.viewport.height} screen: ${bad.join(" ")}`);
      return;
    }
    case "screenshot": await onShot?.(p, s.screenshot!); return;
  }
}

function evalIn(p: Player, code: string, vars: Vars): Promise<unknown> {
  // Sent as source text, so it works even on pages whose CSP forbids eval.
  return p.page.evaluate(`((vars, me) => (${code.trim()}))(${JSON.stringify(vars)}, ${JSON.stringify(p.name)})`);
}
