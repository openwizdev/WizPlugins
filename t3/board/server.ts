#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBoard, pickSpecs, readAgents, type Board, type FileRead } from "./board.ts";
import { parsePin, type Pin } from "./rail.ts";
import { renderBoard, renderPage } from "./render.ts";

export interface Options {
  home: string; port: number; repos: string[]; every: number; producer: string; producerArgs: string[];
  refresh: number; once: "html" | "json" | null; pins: Pin[];
}

const usage = `usage: node t3/board/server.ts --home <factory home> [--repo owner/name ...] [--every <minutes>]
  [--gh <path>] [--author <login> ...] [--run-map 'owner/name#<comment id>']
  [--pin 'Label=https://…' ...] [--port <n>] [--refresh <seconds>] [--once | --json]`;

export function parseArgs(argv: readonly string[]): Options {
  const o: Options = {
    home: "", port: 4317, repos: [], every: 10, producer: fileURLToPath(new URL("../../wizbar/tools/specs-producer/producer.ts", import.meta.url)),
    producerArgs: [], refresh: 15, once: null, pins: [],
  };
  const number = (flag: string, value: string | undefined, min: number) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min) throw new Error(`${flag} needs a whole number of at least ${min}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case "--home": o.home = resolve(value()); break;
      case "--repo": o.repos.push(value()); break;
      case "--every": o.every = number(flag, argv[++i], 1); break;
      case "--producer": o.producer = resolve(value()); break;
      case "--gh": case "--author": case "--run-map": o.producerArgs.push(flag, value()); break;
      case "--pin": o.pins.push(parsePin(value())); break;
      case "--port": o.port = number(flag, argv[++i], 0); break;
      case "--refresh": o.refresh = number(flag, argv[++i], 0); break;
      case "--once": o.once = "html"; break;
      case "--json": o.once = "json"; break;
      default: throw new Error(`unknown flag ${flag}`);
    }
  }
  if (!o.home) throw new Error("--home is required: the factory home the specs producer writes under");
  return o;
}

async function fileRead(path: string): Promise<FileRead> {
  try {
    return { kind: "content", text: await readFile(path, "utf8") };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
}

function runProducer(args: readonly string[]): Promise<boolean> {
  return new Promise((done) => {
    execFile(process.execPath, args, { timeout: 5 * 60_000 }, (error) => done(!error));
  });
}

const usageUnavailable = { status: "unavailable", reason: "probe-failed" };
const usageReasons = new Map<unknown, string>([
  ["no-usage-command", "the driver has no usage command"],
  ["no-meter", "this harness has no meter command"],
  ["probe-failed", "probe failed"],
  ["driver-off", "driver off"],
]);
const usageUnits = ["seconds", "credits", "dollars"];
const usagePrivateText = /[@\u0000-\u001f\u007f]|(?:^|[^A-Za-z0-9])(?:acct|org|usr|mch|prj|proj|thr|auto)_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_|glpat-|xox[abprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.|-----BEGIN|[A-Za-z0-9+=_-]{40,}/;

function usageObject(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

function usageText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !usagePrivateText.test(value);
}

function usageTime(value: unknown): boolean {
  return typeof value === "string" && value.length === 20
    && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\dZ$/.test(value);
}

function usageNumber(value: unknown, max = Infinity): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;
}

function usageLane(lane: unknown, seen: Set<string>): boolean {
  if (!usageObject(lane, ["lane", "label", "driver", "source", "status", "windows", "checked_at"],
    ["reason", "message", "left", "target", "margin", "pace"])) return false;
  const { lane: id, label, driver, source, status, windows, checked_at, reason, message, left, target, margin, pace } = lane;
  if (!usageText(id) || id.length > 120 || !/^[a-z0-9]+(?:-[a-z0-9]+)*:[A-Za-z0-9._-]+:[A-Za-z0-9_-]{1,32}$/.test(id)
    || !usageText(driver) || driver.length > 40 || id.split(":")[0] !== driver || seen.has(id)
    || !usageText(label) || !usageText(source) || !usageTime(checked_at)
    || !Array.isArray(windows) || typeof status !== "string" || !["signed-in", "signed-out", "unavailable"].includes(status)
    || (windows.length > 0) !== (status === "signed-in")) return false;

  const labels = new Set<string>();
  for (const window of windows as unknown[]) {
    if (!usageObject(window, ["label", "used_percent", "resets_at"]) || !usageText(window.label)
      || labels.has(window.label) || !usageNumber(window.used_percent, 100)
      || (window.resets_at !== null && !usageTime(window.resets_at))) return false;
    labels.add(window.label);
  }

  if (status === "unavailable") {
    if (!usageReasons.has(reason) || (message !== undefined && message !== usageReasons.get(reason))) return false;
  } else if (reason !== undefined || message !== undefined) return false;
  if (left !== undefined && (status !== "signed-in" || id.split(":")[1] !== "plan"
    || !usageObject(left, ["amount", "unit"]) || !usageNumber(left.amount)
    || typeof left.unit !== "string" || !usageUnits.includes(left.unit))) return false;
  if (target !== undefined) {
    if (!usageObject(target, ["amount", "unit", "by"]) || typeof target.unit !== "string"
      || !["percent", ...usageUnits].includes(target.unit)
      || !usageNumber(target.amount, target.unit === "percent" ? 100 : Infinity) || target.amount === 0
      || !usageTime(target.by) || !usageNumber(margin)) return false;
  } else if (margin !== undefined) return false;
  if (pace !== undefined && (status !== "signed-in" || target === undefined || typeof pace !== "string"
    || !["on pace", "ahead", "behind"].includes(pace))) return false;

  seen.add(id);
  return true;
}

function probeUsage(home: string): Promise<Record<string, unknown> | null> {
  return new Promise((done) => {
    execFile("openwiz", ["usage", "--json"], { cwd: home, timeout: 2000, killSignal: "SIGKILL" }, (error, stdout) => {
      if (error) return done(null);
      try {
        const answer: unknown = JSON.parse(stdout);
        const seen = new Set<string>();
        done(usageObject(answer, ["schema", "lanes"]) && answer.schema === "openwiz.usage.v1"
          && Array.isArray(answer.lanes) && answer.lanes.every((lane) => usageLane(lane, seen)) ? answer : null);
      } catch {
        done(null);
      }
    });
  });
}

export class BoardState {
  readonly options: Options;
  private timer?: NodeJS.Timeout;
  private producing = false;
  private usageProbe?: Promise<Record<string, unknown> | null>;
  private usageExpires = 0;
  lastProducer: { ok: boolean; at: number } | null = null;
  constructor(options: Options) {
    this.options = options;
  }

  async produce(): Promise<void> {
    if (this.options.repos.length === 0 || this.producing) return;
    this.producing = true;
    try {
      const args = [this.options.producer, "--home", this.options.home, ...this.options.repos.flatMap((r) => ["--repo", r]), ...this.options.producerArgs];
      const ok = await runProducer(args);
      this.lastProducer = { ok, at: Date.now() };
      if (!ok) process.stderr.write("WizBar: the specs producer failed.\n");
    } finally {
      this.producing = false;
    }
  }

  note(): string | null {
    return this.lastProducer && !this.lastProducer.ok ? "The specs producer failed. The board is using the last files it can read." : null;
  }

  readUsage(): Promise<Record<string, unknown> | null> {
    if (!this.usageProbe || performance.now() >= this.usageExpires) {
      this.usageExpires = Infinity;
      this.usageProbe = probeUsage(this.options.home).finally(() => {
        this.usageExpires = performance.now() + this.options.refresh * 1000;
      });
    }
    return this.usageProbe;
  }

  async board(now = Date.now()): Promise<Board> {
    const dir = join(this.options.home, ".openwiz");
    const [v2, v1, agents] = await Promise.all([
      fileRead(join(dir, "specs.v2.json")),
      fileRead(join(dir, "specs.v1.json")),
      fileRead(join(dir, "agents.v1.json")),
    ]);
    return buildBoard({ specs: pickSpecs(v2, v1, now), agents: readAgents(agents, now), t3: "off", now });
  }

  start(): void {
    if (this.options.repos.length === 0) return;
    void this.produce();
    this.timer = setInterval(() => void this.produce(), this.options.every * 60_000);
  }

  stop(): void {
    clearInterval(this.timer);
  }
}

const localHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

export function serve(state: BoardState): Server {
  return createServer(async (request, response) => {
    const send = (status: number, type: string, body: string, extra: Record<string, string> = {}) => {
      response.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra });
      response.end(body);
    };
    if (!localHost.test(request.headers.host ?? "")) return send(403, "text/plain", "WizBar answers only on 127.0.0.1 or localhost.\n");
    if (request.method !== "GET") return send(405, "text/plain", "GET only.\n", { allow: "GET" });
    try {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (path === "/") {
        const nonce = randomBytes(16).toString("base64");
        const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'`;
        const page = renderPage(await state.board(), { refreshSeconds: state.options.refresh, nonce, note: state.note(), pins: state.options.pins });
        return send(200, "text/html", page, { "content-security-policy": csp });
      }
      if (path === "/api/usage") {
        const reading = await state.readUsage();
        return send(reading ? 200 : 503, "application/json", JSON.stringify(reading ?? usageUnavailable) + "\n");
      }
      if (path === "/board") return send(200, "text/html", renderBoard(await state.board(), { note: state.note(), pins: state.options.pins }));
      if (path === "/board.json") return send(200, "application/json", `${JSON.stringify({ ...(await state.board()), producer: state.lastProducer }, null, 2)}\n`);
      return send(404, "text/plain", "Not found.\n");
    } catch {
      return send(500, "text/plain", "The board could not be read.\n");
    }
  });
}

async function isBoard(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/board.json`, { signal: AbortSignal.timeout(3000) });
    const body = (await response.json()) as Record<string, unknown>;
    return response.ok && typeof body.specs === "object" && "t3" in body;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  let options: Options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n${usage}\n`);
    process.exit(2);
  }
  const state = new BoardState(options);
  if (options.once) {
    await state.produce();
    const board = await state.board();
    process.stdout.write(options.once === "json" ? `${JSON.stringify(board, null, 2)}\n`
      : renderPage(board, { refreshSeconds: 0, note: state.note(), pins: options.pins }));
    return;
  }
  const server = serve(state);
  server.on("error", async (error) => {

    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE" && await isBoard(options.port)) {
      process.stdout.write(`WizBar board already running on http://localhost:${options.port}\n`);
      process.exit(0);
    }
    process.stderr.write(`WizBar board: ${(error as Error).message}\n`);
    process.exit(1);
  });
  server.listen(options.port, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : options.port;
    process.stdout.write(`WizBar board on http://localhost:${port}\n`);
    state.start();
  });
  const quit = () => { state.stop(); server.close(); process.exit(0); };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main();
