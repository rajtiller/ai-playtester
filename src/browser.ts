import { chromium, type Browser, type BrowserContext, type CDPSession, type ElementHandle, type Page } from "playwright-core";
import type { PlayerConfig, PlaytestConfig, Viewport } from "./config.js";
import type { NewFinding } from "./findings.js";
import { cleanEnv } from "./game.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function launchBrowser(): Promise<Browser> {
  return chromium.launch({
    executablePath: process.env.PLAYTESTER_BROWSER_PATH || undefined,
    // The page runs the PR's code, so its browser never holds the API key or token.
    env: cleanEnv(),
  });
}

export interface PageEvent {
  kind: "crash" | "error" | "console" | "http" | "network" | "dialog";
  text: string;
}

export interface Control {
  ref: number;
  role: string;
  name: string;
  value?: string;
  options?: string[];
  disabled: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  place: "visible" | "above" | "below" | "off to the side";
}

export interface Snapshot {
  url: string;
  text: string;
  controls: Control[];
  scrollY: number;
  scrollMax: number;
  shot: string;
}

const CONTROLS =
  'a[href],button,input:not([type=hidden]),select,textarea,summary,canvas,[role=button],[role=application],[role=link],[role=checkbox],[role=tab],[onclick],[contenteditable=true]';

/** One player: their own browser context, so their own storage and session. */
export class Player {
  readonly events: PageEvent[] = [];
  readonly trail: string[] = [];
  /** Bodies of the fetch/XHR/WebSocket messages this player received. */
  readonly traffic: { url: string; body: string }[] = [];
  trafficMark = 0;
  private eventCursor = 0;
  private handles: ElementHandle[] = [];
  private cdp?: CDPSession;
  private pending = new Set<Promise<unknown>>();

  private constructor(
    readonly name: string,
    readonly viewportName: string,
    readonly viewport: Viewport,
    readonly origin: string,
    readonly context: BrowserContext,
    readonly page: Page,
  ) {}

  static async open(browser: Browser, p: PlayerConfig, cfg: PlaytestConfig, origin: string): Promise<Player> {
    const vp = cfg.viewports[p.viewport]!;
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.touch, isMobile: vp.touch });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    const me = new Player(p.name, p.viewport, vp, origin, context, page);
    me.listen(cfg.ignore_errors.map((r) => new RegExp(r)));
    await page.goto(origin + cfg.app.path, { waitUntil: "load" });
    return me;
  }

  private listen(ignore: RegExp[]): void {
    const push = (kind: PageEvent["kind"], text: string) => {
      if (!ignore.some((r) => r.test(text))) this.events.push({ kind, text: text.slice(0, 600) });
    };
    const local = (u: string) => u.startsWith(this.origin) ? u.slice(this.origin.length) || "/" : null;
    this.page.on("pageerror", (e) => push("error", e.stack?.split("\n").slice(0, 3).join(" ") || e.message));
    this.page.on("crash", () => push("crash", "The page crashed."));
    this.page.on("console", (m) => {
      // Chrome logs every failed request here too; those are reported from the response itself.
      if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) push("console", m.text());
    });
    this.page.on("requestfailed", (r) => {
      const p = local(r.url());
      const why = r.failure()?.errorText ?? "";
      if (p && !why.includes("ERR_ABORTED")) push("network", `${r.method()} ${p} failed: ${why}`);
    });
    this.page.on("response", (r) => {
      const p = local(r.url());
      if (!p) return;
      if (r.status() >= 400 && !p.startsWith("/favicon")) push("http", `${r.request().method()} ${p} returned HTTP ${r.status()}`);
      if (["fetch", "xhr"].includes(r.request().resourceType())) {
        const read = r.text().then((body) => void this.traffic.push({ url: p, body }), () => {});
        this.pending.add(read);
        void read.finally(() => this.pending.delete(read));
      }
    });
    this.page.on("websocket", (ws) => ws.on("framereceived", (f) => void this.traffic.push({ url: ws.url(), body: String(f.payload) })));
    this.page.on("dialog", (d) => {
      push("dialog", `${d.type()} dialog: "${d.message()}" (accepted)`);
      void d.accept().catch(() => {});
    });
    this.page.on("popup", (p) => void p.close().catch(() => {}));
    this.page.on("framenavigated", (f) => {
      if (f === this.page.mainFrame() && !f.url().startsWith(this.origin) && f.url() !== "about:blank") push("network", `The page left the game and went to ${f.url()}`);
    });
  }

  newEvents(): PageEvent[] {
    const out = this.events.slice(this.eventCursor);
    this.eventCursor = this.events.length;
    return out;
  }

  did(what: string): void {
    this.trail.push(what);
  }

  async screenshot(): Promise<string> {
    return (await this.page.screenshot({ type: "jpeg", quality: 75, scale: "css", animations: "disabled" })).toString("base64");
  }

  /** Let the last action's request and re-render finish. */
  async settle(): Promise<void> {
    await sleep(250);
    await Promise.race([Promise.allSettled([...this.pending]), sleep(1500)]);
    await sleep(100);
  }

  async snapshot(): Promise<Snapshot> {
    const js = await this.page.evaluateHandle((sel) => {
      const els: Element[] = [];
      const controls: any[] = [];
      const clean = (s: string | null | undefined, n: number) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
      for (const el of document.querySelectorAll<HTMLElement>(sel)) {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1 || !el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) continue;
        const input = el as HTMLInputElement;
        const label = el.getAttribute("aria-label") || input.labels?.[0]?.textContent || (el.tagName === "SELECT" ? "" : el.innerText) || el.getAttribute("placeholder") || el.id;
        const cx = r.x + r.width / 2;
        const cy = r.y + r.height / 2;
        controls.push({
          ref: els.length + 1,
          role: el.getAttribute("role") || (el.tagName === "INPUT" ? `input ${input.type}` : el.tagName.toLowerCase()),
          name: clean(label, 90),
          value: el.tagName === "SELECT" ? clean((el as unknown as HTMLSelectElement).selectedOptions[0]?.textContent, 60) : el.tagName === "INPUT" ? (["checkbox", "radio"].includes(input.type) ? String(input.checked) : input.value.slice(0, 80)) : undefined,
          options: el.tagName === "SELECT" ? [...(el as unknown as HTMLSelectElement).options].map((o) => clean(o.textContent, 40) + (o.disabled ? " (disabled)" : "")).slice(0, 40) : undefined,
          disabled: el.matches(":disabled,[aria-disabled=true]"),
          x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
          place: cx < 0 || cx > innerWidth ? "off to the side" : cy < 0 ? "above" : cy > innerHeight ? "below" : "visible",
        });
        els.push(el);
        if (els.length >= 80) break;
      }
      return { els, info: { controls, text: document.body.innerText.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim(), scrollY: Math.round(scrollY), scrollMax: Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)) } };
    }, CONTROLS);
    const info = (await (await js.getProperty("info")).jsonValue()) as Omit<Snapshot, "url" | "shot">;
    const list = await (await js.getProperty("els")).getProperties();
    this.handles = [...list.values()].map((h) => h.asElement()!).filter(Boolean) as ElementHandle[];
    return { ...info, url: this.page.url().replace(this.origin, ""), shot: await this.screenshot() };
  }

  byRef(ref: number): ElementHandle {
    const h = this.handles[ref - 1];
    if (!h) throw new Error(`There is no control [${ref}] in the latest state.`);
    return h;
  }

  async tapElement(el: ElementHandle, timeout = 3000): Promise<void> {
    if (this.viewport.touch) await el.tap({ timeout });
    else await el.click({ timeout });
  }

  async tapAt(x: number, y: number): Promise<void> {
    if (this.viewport.touch) await this.page.touchscreen.tap(x, y);
    else await this.page.mouse.click(x, y);
  }

  /** A real finger drag on touch players (so the page can scroll if the game lets it), a mouse drag otherwise. */
  async dragAlong(points: [number, number][]): Promise<void> {
    const path: [number, number][] = [points[0]!];
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1]!;
      const [bx, by] = points[i]!;
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 12));
      for (let k = 1; k <= n; k++) path.push([ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n]);
    }
    if (!this.viewport.touch) {
      await this.page.mouse.move(...path[0]!);
      await this.page.mouse.down();
      for (const p of path.slice(1)) await this.page.mouse.move(...p);
      await this.page.mouse.up();
      return;
    }
    this.cdp ??= await this.context.newCDPSession(this.page);
    const send = (type: "touchStart" | "touchMove" | "touchEnd", p?: [number, number]) =>
      this.cdp!.send("Input.dispatchTouchEvent", { type, touchPoints: p ? [{ x: p[0], y: p[1] }] : [] });
    await send("touchStart", path[0]);
    for (const p of path.slice(1)) await send("touchMove", p);
    await send("touchEnd");
  }

  /** Layout mistakes a rule can decide: sideways overflow, controls cut off, controls on top of each other. */
  async layoutProblems(): Promise<string[]> {
    return this.page.evaluate((sel) => {
      const out: string[] = [];
      const W = document.documentElement.clientWidth;
      const over = document.documentElement.scrollWidth - W;
      if (over > 2 && getComputedStyle(document.body).overflowX !== "clip") out.push(`The page is ${over}px wider than the screen, so it scrolls sideways.`);
      const els = [...document.querySelectorAll<HTMLElement>(sel)].filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && e.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
      });
      const name = (e: HTMLElement) => `"${(e.getAttribute("aria-label") || (e.tagName === "SELECT" ? "" : e.innerText) || e.getAttribute("placeholder") || e.id || e.tagName.toLowerCase()).replace(/\s+/g, " ").trim().slice(0, 40)}"`;
      const pinned = (e: Element | null): boolean => !!e && (["fixed", "sticky"].includes(getComputedStyle(e).position) || pinned(e.parentElement));
      const scrolls = (e: Element | null): boolean => !!e && e !== document.body && (["auto", "scroll"].includes(getComputedStyle(e).overflowX) || scrolls(e.parentElement));
      els.forEach((a, i) => {
        const r = a.getBoundingClientRect();
        if ((r.left < -4 || r.right > W + 4) && !scrolls(a.parentElement)) out.push(`${name(a)} is cut off at the ${r.left < -4 ? "left" : "right"} edge of the screen.`);
        for (const b of els.slice(i + 1)) {
          if (a.contains(b) || b.contains(a) || pinned(a) !== pinned(b)) continue;
          const s = b.getBoundingClientRect();
          const area = Math.max(0, Math.min(r.right, s.right) - Math.max(r.left, s.left)) * Math.max(0, Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top));
          if (area > 0.2 * Math.min(r.width * r.height, s.width * s.height)) out.push(`${name(a)} and ${name(b)} overlap.`);
        }
      });
      // Text and pictures cut off at the side. Pages that hide sideways overflow make these unreachable.
      const cut = [...document.body.querySelectorAll<HTMLElement>("*")].filter((e) => {
        const r = e.getBoundingClientRect();
        const content = e.matches("img,svg,canvas,video") || [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim());
        return content && !e.closest("svg *") && !els.includes(e) && r.width > 1 && r.height > 1 && (r.right > W + 8 || r.left < -8) && r.left < W * 3 && r.right > -W &&
          e.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }) && !scrolls(e.parentElement);
      });
      if (cut.length) {
        const what = cut.slice(0, 3).map((e) => `"${(e.innerText || e.getAttribute("aria-label") || e.tagName.toLowerCase()).replace(/\s+/g, " ").trim().slice(0, 40)}"`);
        out.push(`${what.join(", ")}${cut.length > 3 ? ` and ${cut.length - 3} more` : ""} ${cut.length === 1 ? "is" : "are"} cut off at the side of the screen.`);
      }
      return out.slice(0, 5);
    }, CONTROLS);
  }

  async close(): Promise<void> {
    await this.context.close().catch(() => {});
  }
}

/** Problems nobody has to judge: uncaught errors, console errors, server errors, dropped requests. */
export function monitorFindings(p: Player, scene: string, from = 0): Omit<NewFinding, "screenshot">[] {
  return p.events.slice(from).flatMap((e): Omit<NewFinding, "screenshot">[] => {
    const base = { source: "monitor" as const, scene, player: p.name, viewport: p.viewportName, trail: p.trail.slice(-12), steps: p.trail.slice(-8), confidence: 95 };
    const line = e.text.split(/\n|\s+at (?=\S+[:(])/)[0]!.slice(0, 140);
    switch (e.kind) {
      case "crash":
        return [{ ...base, severity: "critical" as const, title: "The page crashed", actual: e.text, expected: "The page keeps running." }];
      case "error":
        return [{ ...base, severity: "high" as const, title: `Uncaught error: ${line}`, actual: e.text, expected: "No uncaught JavaScript errors." }];
      case "console":
        return [{ ...base, severity: "medium" as const, title: `Console error: ${line}`, actual: e.text, expected: "No console errors in normal play." }];
      case "network":
        return [{ ...base, severity: "medium" as const, title: `Request failed: ${line}`, actual: e.text, expected: "Requests to the game's own server succeed." }];
      case "http":
        // 4xx is often the right answer (wrong game code), so only the AI and the checks judge those.
        return /HTTP 5\d\d$/.test(e.text)
          ? [{ ...base, severity: "high" as const, title: `Server error: ${line}`, actual: e.text, expected: "The server handles the request." }]
          : [];
      case "dialog":
        return [];
    }
  });
}
