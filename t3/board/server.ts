#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBoard, pickSpecs, readAgents, readRequests, readT3, t3View, type Board, type FileRead, type Read, type Requests, type T3Thread } from "./board.ts";
import { parsePin, type Pin } from "./rail.ts";
import { renderBoard, renderPage } from "./render.ts";
import {
  SETTINGS_CLI_SCHEMA, SETTINGS_PAGE_TOKEN_HEADER, SETTINGS_ROUTES,
  type SettingsAskAnswer, type SettingsReadAnswer, type SettingsRoute, type SettingsWriteAnswer,
  type SettingsChangedAnswer, type SettingsKey, type SettingsRefusedAnswer, type SettingsShowAnswer,
} from "./settings-api.ts";

export interface Options {
  home: string; port: number; repos: string[]; every: number; producer: string; producerArgs: string[];
  refresh: number; once: "html" | "json" | null; pins: Pin[];
  t3: string | null; t3Projects: string[]; t3TimeoutMs: number;
}

const usage = `usage: node t3/board/server.ts --home <factory home> [--repo owner/name ...] [--every <minutes>]
  [--gh <path>] [--author <login> ...] [--run-map 'owner/name#<comment id>']
  [--t3 <path to t3>] [--t3-project <path or id> ...]
  [--pin 'Label=https://…' ...] [--port <n>] [--refresh <seconds>] [--once | --json]`;

export function parseArgs(argv: readonly string[]): Options {
  const o: Options = {
    home: "", port: 4317, repos: [], every: 10, producer: fileURLToPath(new URL("../../wizbar/tools/specs-producer/producer.ts", import.meta.url)),
    producerArgs: [], refresh: 15, once: null, pins: [], t3: null, t3Projects: [], t3TimeoutMs: 10_000,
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
    const t3Value = () => {
      const v = value();
      if (!v.trim()) throw new Error(`${flag} needs a value`);
      if (v.startsWith("-")) throw new Error(`${flag} can't start with a dash`);
      return v;
    };
    switch (flag) {
      case "--home": o.home = resolve(value()); break;
      case "--repo": o.repos.push(value()); break;
      case "--every": o.every = number(flag, argv[++i], 1); break;
      case "--producer": o.producer = resolve(value()); break;
      case "--gh": case "--author": case "--run-map": o.producerArgs.push(flag, value()); break;
      case "--t3": o.t3 = t3Value(); break;
      case "--t3-project": o.t3Projects = [...new Set([...o.t3Projects, t3Value()])]; break;
      case "--pin": o.pins.push(parsePin(value())); break;
      case "--port": o.port = number(flag, argv[++i], 0); break;
      case "--refresh": o.refresh = number(flag, argv[++i], 0); break;
      case "--once": o.once = "html"; break;
      case "--json": o.once = "json"; break;
      default: throw new Error(`unknown flag ${flag}`);
    }
  }
  if (!o.home) throw new Error("--home is required: the factory home the specs producer writes under");
  if (o.t3Projects.length > 0) o.t3 ??= "t3";
  return o;
}

async function fileRead(path: string): Promise<FileRead> {
  try {
    return { kind: "content", text: await readFile(path, "utf8") };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
}

function runProducer(args: readonly string[]): Promise<string | null> {
  return new Promise((done) => {
    execFile(process.execPath, args, { timeout: 5 * 60_000 }, (error, stdout) => done(error ? null : stdout));
  });
}

const t3PrivateText = /[\u0000-\u001f\u007f]|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_|glpat-|xox[abprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.|-----BEGIN|[A-Za-z0-9+=_-]{40,}/;

function listThreads(t3: string, project: string, cwd: string, timeout: number): Promise<Read<string>> {
  return new Promise((done) => {
    const fail = (reason: string) => done({ status: "unavailable", reason });
    try {
      const child = execFile(t3, ["thread", "list", "--project", project, "--json"], { cwd, timeout, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (!error) return done({ status: "ready", value: stdout });
        if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return fail("t3 thread list answered more than 16 MB");
        if (error.killed) return fail(`t3 thread list took longer than ${timeout / 1000} seconds`);
        if (typeof error.code !== "number") return fail(error.signal ? "t3 thread list was stopped" : "the t3 command could not be started");
        const line = (stderr.split("\n").find((text) => text.trim()) ?? "").trim().slice(0, 200);
        fail(line && !t3PrivateText.test(line) ? line : `t3 thread list failed with exit code ${error.code}`);
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end();
    } catch {
      fail("the t3 command could not be started");
    }
  });
}

function threadsOf(reads: readonly Read<string>[]): Read<T3Thread[]> {
  const texts: string[] = [];
  for (const read of reads) {
    if (read.status === "unavailable") return read;
    texts.push(read.value);
  }
  const threads = readT3(texts);
  return threads.status === "ready" ? threads : { status: "unavailable", reason: "the answer of t3 thread list could not be read" };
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
  private requests?: Read<Requests>;
  private listing = new Map<string, Promise<Read<string>>>();
  constructor(options: Options) {
    this.options = options;
  }

  async produce(): Promise<void> {
    if (this.options.repos.length === 0 || this.producing) return;
    this.producing = true;
    try {
      const args = [this.options.producer, "--home", this.options.home, ...this.options.repos.flatMap((r) => ["--repo", r]), ...this.options.producerArgs];
      const stdout = await runProducer(args);
      const at = Date.now();
      const requests = stdout === null ? null : readRequests(stdout, at);
      this.lastProducer = { ok: stdout !== null, at };
      this.requests = requests ? { status: "ready", value: requests }
        : { status: "unavailable", reason: stdout === null ? "producer failed" : "malformed" };
      if (stdout === null) process.stderr.write("WizBar: the specs producer failed.\n");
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

  private list(t3: string, project: string): Promise<Read<string>> {
    let read = this.listing.get(project);
    if (!read) {
      read = listThreads(t3, project, this.options.home, this.options.t3TimeoutMs).finally(() => this.listing.delete(project));
      this.listing.set(project, read);
    }
    return read;
  }

  async threads(agents: boolean): Promise<{ home: Board["t3"]; all: Read<T3Thread[]> | "off" }> {
    const { t3, home, t3Projects } = this.options;
    if (t3 === null) return { home: { status: "off" }, all: "off" };
    const projects = [home, ...(agents ? t3Projects.filter((project) => project !== home) : [])];
    const reads = await Promise.all(projects.map((project) => this.list(t3, project)));
    return { home: t3View(threadsOf(reads.slice(0, 1))), all: agents ? threadsOf(reads) : "off" };
  }

  async board(now = Date.now(), t3: Read<T3Thread[]> | "off" = "off"): Promise<Board> {
    const dir = join(this.options.home, ".openwiz");
    const [v2, v1, agents] = await Promise.all([
      fileRead(join(dir, "specs.v2.json")),
      fileRead(join(dir, "specs.v1.json")),
      fileRead(join(dir, "agents.v1.json")),
    ]);
    return buildBoard({ specs: pickSpecs(v2, v1, now), agents: readAgents(agents, now), t3, now, requests: this.requests });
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

type SettingsReply = { status: number; answer: SettingsReadAnswer | SettingsWriteAnswer | SettingsAskAnswer };

function unavailableSettings(reason: string, status = 503): SettingsReply {
  return { status, answer: { kind: "unavailable", reason } };
}

function refuseSettings(reason: string, status: number): SettingsReply {
  return { status, answer: { schema: SETTINGS_CLI_SCHEMA, kind: "refused", reason } };
}

function pageTag(key: Buffer, pageId: string): Buffer {
  return createHmac("sha256", key).update(pageId).digest();
}

function hasPageToken(key: Buffer, token: unknown): boolean {
  return typeof token === "string" && token.length === 97 && /^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(token)
    && timingSafeEqual(Buffer.from(token.slice(33), "hex"), pageTag(key, token.slice(0, 32)));
}

function commandAnswer(executable: "openwiz" | "t3", args: string[], cwd: string, input?: string):
  Promise<{ code: number | null; body: unknown }> {
  return new Promise((done) => {
    const child = execFile(executable, args, { cwd, timeout: 10_000, killSignal: "SIGKILL" }, (error, stdout) => {
      const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
      try {
        done({ code, body: JSON.parse(stdout) });
      } catch {
        done({ code, body: null });
      }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const keyFields = ["store", "entry", "opt_in", "on", "set_at"];
const keyStores: ReadonlySet<string> = new Set<SettingsKey["store"]>([
  "token-service-key", "boat-env", "macos-keychain", "linux-secret-service", "env-file", "cloudroom-secret",
]);

function keyMetadata(keys: unknown, projected: boolean): boolean {
  if (!record(keys)) return false;
  const fields = projected ? [...keyFields, "last_used_at"] : keyFields;
  return Object.values(keys).every((key) => usageObject(key, fields)
    && typeof key.store === "string" && keyStores.has(key.store) && typeof key.entry === "string"
    && typeof key.opt_in === "boolean" && typeof key.on === "boolean"
    && (key.set_at === null || typeof key.set_at === "string")
    && (!projected || typeof key.last_used_at === "string"));
}

function showAnswer(value: unknown): value is SettingsShowAnswer {
  if (!usageObject(value, ["schema", "kind", "settings"]) || value.schema !== SETTINGS_CLI_SCHEMA
    || value.kind !== "show" || !record(value.settings) || !keyMetadata(value.settings.keys, true)) return false;
  const history = value.settings.history;
  return history === undefined || (Array.isArray(history) && history.every((prior: unknown) =>
    record(prior) && keyMetadata(prior.keys, false)));
}

function changedAnswer(value: unknown): value is SettingsChangedAnswer {
  return usageObject(value, ["schema", "kind", "version", "changes"]) && value.schema === SETTINGS_CLI_SCHEMA
    && value.kind === "changed" && typeof value.version === "number" && Number.isSafeInteger(value.version)
    && value.version > 0 && Array.isArray(value.changes)
    && value.changes.every((entry: unknown) => usageObject(entry, ["path", "old", "new"]) && usageText(entry.path));
}

function refusedAnswer(value: unknown): value is SettingsRefusedAnswer {
  return usageObject(value, ["schema", "kind", "reason"]) && value.schema === SETTINGS_CLI_SCHEMA
    && value.kind === "refused" && usageText(value.reason) && !/[\u0085\u2028\u2029]/.test(value.reason);
}

async function runSettings(home: string, args: string[]): Promise<SettingsReply> {
  const { code, body } = await commandAnswer("openwiz", ["settings", ...args, "--json"], home);
  if (args[0] === "show") {
    if (code === 0 && showAnswer(body)) return { status: 200, answer: body };
  } else {
    if (code === 0 && changedAnswer(body)) return { status: 200, answer: body };
    if (code === 5 && refusedAnswer(body)) return { status: 422, answer: body };
  }
  if (code === 3 && usageObject(body, ["schema", "kind"]) && body.schema === SETTINGS_CLI_SCHEMA
    && body.kind === "missing") return unavailableSettings("Settings file is missing.");
  return unavailableSettings(args[0] === "show" ? "Settings file could not be read." : "Settings change could not be confirmed.");
}

async function sendToWiz(home: string, words: string): Promise<SettingsReply> {
  const list = await commandAnswer("t3", ["thread", "list", "--project", home, "--json"], home);
  const candidates = list.code === 0 && Array.isArray(list.body)
    ? list.body.filter((row: unknown) => record(row) && row.title === "Wiz" && row.pinned === true) : [];
  const thread = candidates.length === 1 ? candidates[0].threadId : null;
  if (typeof thread !== "string" || !/^[a-z0-9][a-z0-9_.:%-]*$/i.test(thread)) {
    return unavailableSettings("The home project needs one pinned Wiz thread.");
  }
  const sent = await commandAnswer("t3", ["thread", "send", thread, "-", "--json"], home, words);
  if (sent.code !== 0 || !record(sent.body) || sent.body.threadId !== thread
    || typeof sent.body.messageId !== "string" || !sent.body.messageId
    || typeof sent.body.runId !== "string" || !sent.body.runId
    || typeof sent.body.delivery !== "string" || !["started", "queued", "steered", "restarted"].includes(sent.body.delivery)) {
    return unavailableSettings("Message delivery to Wiz could not be confirmed.");
  }
  return { status: 200, answer: { kind: "sent", message: "Sent to Wiz" } };
}

function representableJson(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  if (Array.isArray(value)) return value.every(representableJson);
  return !record(value) || Object.values(value).every(representableJson);
}

const MAX_SETTINGS_BODY_BYTES = 64 * 1024;
const BOARD_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export class BodyTooLargeError extends Error {}

export async function readSettingsBody(request: IncomingMessage, limit = MAX_SETTINGS_BODY_BYTES): Promise<string> {
  const header = request.headers["content-length"];
  if (typeof header === "string") {
    const declared = Number(header);
    if (Number.isFinite(declared) && declared > limit) {
      request.resume();
      throw new BodyTooLargeError();
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  // Leaving the default iterator early destroys and detaches the request; keep it so the route can still send its 413.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > limit) {
      request.resume();
      throw new BodyTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function settingsRoute(route: SettingsRoute, request: IncomingMessage, home: string, tokenKey: Buffer): Promise<SettingsReply> {
  if (request.method !== route.method) return unavailableSettings("Settings route method not allowed.", 405);
  if (request.socket.remoteAddress !== "127.0.0.1"
    || (route.needsPageToken && !hasPageToken(tokenKey, request.headers[SETTINGS_PAGE_TOKEN_HEADER]))) {
    return refuseSettings("A valid page token from 127.0.0.1 is required.", 403);
  }
  if (route === SETTINGS_ROUTES.read) return runSettings(home, ["show"]);
  let body: unknown;
  try {
    const input = await readSettingsBody(request);
    body = input === "" ? {} : JSON.parse(input);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return refuseSettings("Settings request is too large.", 413);
    return refuseSettings("Invalid Settings request.", 400);
  }
  const by = ["--by", "settings tab"];
  if (route === SETTINGS_ROUTES.set && usageObject(body, ["path", "value"])
    && typeof body.path === "string" && body.path.trim() && !body.path.startsWith("-")
    && !body.path.includes("\0") && representableJson(body.value)) {
    return runSettings(home, ["set", body.path, JSON.stringify(body.value), ...by]);
  }
  if (route === SETTINGS_ROUTES.undo && usageObject(body, [], ["n"])) {
    if (!Object.hasOwn(body, "n")) return runSettings(home, ["undo", ...by]);
    if (typeof body.n === "number" && Number.isSafeInteger(body.n) && body.n > 0) {
      return runSettings(home, ["undo", String(body.n), ...by]);
    }
  }
  if (route === SETTINGS_ROUTES.askWiz && usageObject(body, ["words"])
    && typeof body.words === "string" && body.words.trim()) return sendToWiz(home, body.words);
  return refuseSettings("Invalid Settings request.", 400);
}

const localHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

export function serve(state: BoardState): Server {
  const tokenKey = randomBytes(32);
  return createServer(async (request, response) => {
    const send = (status: number, type: string, body: string, extra: Record<string, string> = {}) => {
      response.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra });
      response.end(body);
    };
    if (!localHost.test(request.headers.host ?? "")) return send(403, "text/plain", "WizBar answers only on 127.0.0.1 or localhost.\n");
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const path = url.pathname;
      const route = Object.values(SETTINGS_ROUTES).find((candidate) => candidate.path === path);
      if (route) {
        const reply = await settingsRoute(route, request, state.options.home, tokenKey);
        const extra: Record<string, string> = reply.status === 405 ? { allow: route.method }
          : reply.status === 413 ? { connection: "close" } : {};
        return send(reply.status, "application/json", JSON.stringify(reply.answer) + "\n", extra);
      }
      if (request.method !== "GET") return send(405, "text/plain", "GET only.\n", { allow: "GET" });
      if (path === "/") {
        const nonce = randomBytes(16).toString("base64");
        const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'`;
        const page = renderPage(await state.board(), { refreshSeconds: state.options.refresh, nonce, note: state.note(), pins: state.options.pins,
          threads: (await state.threads(false)).home });
        const pageId = randomBytes(16).toString("hex");
        const token = `${pageId}.${pageTag(tokenKey, pageId).toString("hex")}`;
        return send(200, "text/html", page.replace("</head>", `<meta name="openwiz-page-token" content="${token}"></head>`),
          { "content-security-policy": csp });
      }
      if (path === "/api/usage") {
        const reading = await state.readUsage();
        return send(reading ? 200 : 503, "application/json", JSON.stringify(reading ?? usageUnavailable) + "\n");
      }
      if (path === "/board") {
        const asked = url.searchParams.getAll("view");
        const agents = asked.length === 1 && asked[0] === "agents";
        const threads = await state.threads(agents);
        return send(200, "text/html", renderBoard(await state.board(Date.now(), threads.all),
          { note: state.note(), pins: state.options.pins, agents, threads: threads.home }),
          { "content-security-policy": BOARD_CSP });
      }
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
      : renderPage(board, { refreshSeconds: 0, note: state.note(), pins: options.pins, threads: (await state.threads(false)).home }));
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
