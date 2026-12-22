import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "./config.js";
import { log } from "./logger.js";

const exec = promisify(execFile);

/** The PR's code did not install, start or answer. */
export class GameError extends Error {
  constructor(message: string, readonly output: string) {
    super(message);
    this.name = "GameError";
  }
}

export interface Game {
  url: string;
  /** Null while the server is running, else what happened to it. */
  crashed(): string | null;
  output(): string;
  stop(): Promise<void>;
}

const tail = (s: string, n = 3000) => (s.length > n ? `…${s.slice(-n)}` : s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Variables a game process may see when it is run without Docker. Never the API key or a token. */
export function cleanEnv(extra: Record<string, string> = {}, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keep = ["PATH", "HOME", "LANG", "TMPDIR", "SHELL", "USER"];
  return { ...Object.fromEntries(keep.flatMap((k) => (from[k] ? [[k, from[k]!]] : []))), ...extra };
}

/**
 * The game runs in a container that sees only its own checkout: no API key, no
 * token, no other processes, no extra privileges. Anything the PR's install
 * scripts or server do stays in there.
 */
export function dockerArgs(app: AppConfig, dir: string, name: string, command: string, publish: boolean): string[] {
  return [
    "run", "--rm", "--init", "--name", name,
    "--volume", `${path.resolve(dir)}:/app`, "--workdir", "/app",
    "--user", `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "3g", "--pids-limit", "1024",
    ...(publish ? ["--publish", `127.0.0.1:${app.port}:${app.port}`] : []),
    "--env", "HOME=/tmp", "--env", "CI=true",
    ...Object.entries(app.env).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
    ...(process.env.PLAYTESTER_DOCKER_ARGS?.split(/\s+/).filter(Boolean) ?? []),
    app.image, "sh", "-c", command,
  ];
}

export async function startGame(app: AppConfig, dir: string, useDocker: boolean): Promise<Game> {
  const id = `ai-playtester-${randomUUID().slice(0, 8)}`;
  if (useDocker) {
    // Fetched separately, so a registry problem is reported as ours and not as the game failing to install.
    try {
      await exec("docker", ["image", "inspect", app.image]).catch(() => exec("docker", ["pull", "--quiet", app.image], { timeout: 300_000 }));
    } catch (e) {
      throw new Error(`Could not get the container image ${app.image}: ${tail(String((e as any).stderr || (e as Error).message), 500)}`);
    }
  }
  const launch = (command: string, name: string, publish: boolean): ChildProcess =>
    useDocker
      ? spawn("docker", dockerArgs(app, dir, name, command, publish), { env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] })
      : spawn("sh", ["-c", command], { cwd: dir, env: cleanEnv(app.env), stdio: ["ignore", "pipe", "pipe"], detached: true });
  const kill = async (child: ChildProcess, name: string) => {
    if (useDocker) await exec("docker", ["rm", "--force", name]).catch(() => {});
    else if (child.pid && child.exitCode === null) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        /* already gone */
      }
    }
  };

  if (app.install) {
    log.info(`Installing: ${app.install}`);
    const child = launch(app.install, `${id}-install`, false);
    let out = "";
    child.stdout!.on("data", (d) => (out = tail(out + d, 20_000)));
    child.stderr!.on("data", (d) => (out = tail(out + d, 20_000)));
    const timer = setTimeout(() => void kill(child, `${id}-install`), 10 * 60_000);
    const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
    clearTimeout(timer);
    if (code !== 0) throw new GameError(`The install command (\`${app.install}\`) failed with exit code ${code}.`, tail(out));
  }

  const url = `http://127.0.0.1:${app.port}`;
  if (await fetch(url).then(() => true, () => false)) throw new Error(`Port ${app.port} is already in use on this machine.`);
  log.info(`Starting: ${app.start}`);
  const child = launch(app.start, id, true);
  let out = "";
  let exit: string | null = null;
  let stopping = false;
  child.stdout!.on("data", (d) => (out = tail(out + d, 20_000)));
  child.stderr!.on("data", (d) => (out = tail(out + d, 20_000)));
  child.on("error", (e) => (exit = e.message));
  child.on("close", (code) => {
    if (!stopping) exit ??= `it exited with code ${code}`;
  });
  const stop = async () => {
    stopping = true;
    await kill(child, id);
  };

  const until = Date.now() + app.ready_timeout_seconds * 1000;
  let last = "no response";
  while (Date.now() < until) {
    if (exit) throw new GameError(`The game server stopped right after starting: ${exit}.`, tail(out));
    try {
      const res = await fetch(url + app.path, { signal: AbortSignal.timeout(5000) });
      await res.body?.cancel();
      if (res.ok) return { url, crashed: () => exit, output: () => tail(out), stop };
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = (e as Error).message;
    }
    await sleep(300);
  }
  await stop();
  throw new GameError(`The game did not respond on port ${app.port} within ${app.ready_timeout_seconds}s (last try: ${last}).`, tail(out));
}
