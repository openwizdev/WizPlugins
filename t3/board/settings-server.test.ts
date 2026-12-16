import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SETTINGS_SHOW_FIXTURE } from "./fake-settings-server.ts";
import { BoardState, BodyTooLargeError, parseArgs, readSettingsBody, serve } from "./server.ts";
import { SETTINGS_CLI_SCHEMA as schema, SETTINGS_PAGE_TOKEN_HEADER, SETTINGS_ROUTES as routes } from "./settings-api.ts";

const changed = { schema, kind: "changed", version: 2, changes: [{ path: "telemetry", old: false, new: true }] };
const refused = { schema, kind: "refused", reason: "The selected account is reserved." };
const threads = [
  { threadId: "thr_syn_wiz", title: "Wiz", pinned: true },
  { threadId: "thr_syn_other", title: "Wiz", pinned: false },
  { threadId: "thr_syn_label", title: "Other", pinned: true },
];

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "wiz-settings-"));
  const oldPath = process.env.PATH;
  const server = serve(new BoardState(parseArgs(["--home", home])));
  t.after(async () => {
    process.env.PATH = oldPath;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(join(home, ".openwiz"));
  const original = JSON.stringify(SETTINGS_SHOW_FIXTURE.settings);
  await writeFile(join(home, ".openwiz/settings.json"), original);
  await writeFile(join(home, "mode"), "ok");
  await writeFile(join(home, "threads"), JSON.stringify(threads));
  const prelude = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const log = (input) => appendFileSync("calls", JSON.stringify({ args, input }) + "\\n");
const json = (value) => process.stdout.write(JSON.stringify(value));
`;
  await writeFile(join(home, "openwiz"), prelude + `
log(null);
const file = ".openwiz/settings.json";
const mode = readFileSync("mode", "utf8");
if (mode === "missing") { json({schema:${JSON.stringify(schema)},kind:"missing"}); process.exit(3); }
if (mode === "broken") { process.stdout.write("{"); process.exit(1); }
if (mode === "refused") { json(${JSON.stringify(refused)}); process.exit(5); }
const settings = JSON.parse(readFileSync(file, "utf8"));
switch (args[1]) {
case "show":
  if (mode === "bad-keys") settings.keys.SYN_OPTIONAL_A.value = "synthetic-unexpected-value";
  json({schema:${JSON.stringify(schema)},kind:"show",settings});
  break;
case "set":
  settings.telemetry = JSON.parse(args[3]);
  settings.version++;
  writeFileSync(file, JSON.stringify(settings));
  json(${JSON.stringify(changed)});
  break;
case "undo":
  settings.telemetry = false;
  settings.version++;
  writeFileSync(file, JSON.stringify(settings));
  json({schema:${JSON.stringify(schema)},kind:"changed",version:3,changes:[{path:"telemetry",old:true,new:false}]});
  break;
default: process.exit(2);
}
`, { mode: 0o700 });
  await writeFile(join(home, "t3"), prelude + `
if (args[1] === "list") { log(null); process.stdout.write(readFileSync("threads")); }
else if (args[1] === "send") {
  log(readFileSync(0, "utf8"));
  if (readFileSync("mode", "utf8") === "send-failed") process.exit(1);
  json({threadId:args[2],messageId:"syn-message",runId:"syn-run",delivery:"queued",status:"queued"});
}
else process.exit(2);
`, { mode: 0o700 });
  process.env.PATH = `${home}:${oldPath ?? ""}`;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const call = (path: string, method = "GET", body?: unknown, token?: string, localAddress?: string,
    extraHeaders: Record<string, string> = {}) =>
    new Promise<{ status: number; text: string }>((ok, fail) => {
      const req = request({ port: address.port, host: "127.0.0.1", localAddress, path, method,
        headers: {
          ...(token === undefined ? {} : { [SETTINGS_PAGE_TOKEN_HEADER]: token }),
          "content-type": "application/json",
          ...extraHeaders,
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", fail);
        res.on("end", () => ok({ status: res.statusCode!, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", fail);
      req.end(typeof body === "string" || body === undefined ? body : JSON.stringify(body));
    });
  const pageToken = async () => {
    const page = await call("/");
    assert.equal(page.status, 200);
    const token = page.text.match(/<meta name="openwiz-page-token" content="([^"]+)">/)?.[1];
    assert.ok(token, "the rendered page carries its token");
    return token;
  };
  const calls = async () => {
    const text = await readFile(join(home, "calls"), "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return "";
      throw e;
    });
    return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  };
  return { home, original, address, call, pageToken, calls, saved: () => readFile(join(home, ".openwiz/settings.json"), "utf8") };
}

test("Settings routes preserve CLI answers and set and undo run in the home checkout", async (t) => {
  const f = await fixture(t);
  const before = await f.call(routes.read.path);
  assert.equal(before.status, 200, "the Settings read route answers");
  assert.deepEqual(JSON.parse(before.text), SETTINGS_SHOW_FIXTURE);
  const token = await f.pageToken();
  assert.notEqual(token, await f.pageToken());
  const set = await f.call(routes.set.path, "POST", { path: "telemetry", value: true }, token);
  assert.equal(set.status, 200);
  assert.deepEqual(JSON.parse(set.text), changed);
  assert.equal(JSON.parse(await f.saved()).telemetry, true);
  const undo = await f.call(routes.undo.path, "POST", { n: 1 }, token);
  assert.deepEqual(JSON.parse(undo.text), {
    schema, kind: "changed", version: 3, changes: [{ path: "telemetry", old: true, new: false }],
  });
  assert.equal(JSON.parse(await f.saved()).telemetry, false);
  assert.deepEqual((await f.calls()).map(({ args }) => args), [
    ["settings", "show", "--json"],
    ["settings", "set", "telemetry", "true", "--by", "settings tab", "--json"],
    ["settings", "undo", "1", "--by", "settings tab", "--json"],
  ]);
});

test("every write requires a valid page token and the loopback source before dispatch", async (t) => {
  const f = await fixture(t);
  const token = await f.pageToken();
  for (const [route, body] of [[routes.set, { path: "telemetry", value: true }],
    [routes.undo, {}], [routes.askWiz, { words: "Synthetic request." }]] as const) {
    for (const bad of [undefined, "", "synthetic-wrong-token"]) {
      const reply = await f.call(route.path, "POST", body, bad);
      assert.equal(reply.status, 403);
      assert.equal(JSON.parse(reply.text).kind, "refused");
    }
    if (process.platform === "linux") {
      const reply = await f.call(route.path, "POST", body, token, "127.0.0.2");
      assert.equal(reply.status, 403);
    }
    assert.equal((await f.call(route.path)).status, 405);
  }
  assert.equal((await f.call(routes.set.path, "POST", { path: "telemetry", value: true, by: "Wiz chat" }, token)).status, 400);
  const unrepresentable = '{"path":"hosts.max_agents","value":1e309}';
  assert.equal((await f.call(routes.set.path, "POST", unrepresentable, token)).status, 400);
  assert.equal(await f.saved(), f.original);
  assert.deepEqual(await f.calls(), []);
});

test("Ask sends exact words to the sole pinned Wiz thread and reports an unconfirmed send", async (t) => {
  const f = await fixture(t);
  const token = await f.pageToken();
  const words = "--synthetic option\n  keep the spaces  ";
  const sent = await f.call(routes.askWiz.path, "POST", { words }, token);
  assert.equal(sent.status, 200);
  assert.deepEqual(JSON.parse(sent.text), { kind: "sent", message: "Sent to Wiz" });
  assert.deepEqual(await f.calls(), [
    { args: ["thread", "list", "--project", f.home, "--json"], input: null },
    { args: ["thread", "send", "thr_syn_wiz", "-", "--json"], input: words },
  ]);
  await writeFile(join(f.home, "mode"), "send-failed");
  assert.equal((await f.call(routes.askWiz.path, "POST", { words }, token)).status, 503);
  await writeFile(join(f.home, "threads"), JSON.stringify([...threads, { ...threads[0], threadId: "thr_syn_second" }]));
  assert.equal((await f.call(routes.askWiz.path, "POST", { words }, token)).status, 503);
  assert.equal((await f.calls()).filter(({ args }) => args[1] === "send").length, 2);
  assert.equal(await f.saved(), f.original);
});

test("Ask delivers to colon-delimited T3 thread ids and refuses flag-like ids", async (t) => {
  const f = await fixture(t);
  const token = await f.pageToken();
  const colonId = "mcp:launch:syn-wiz";
  await writeFile(join(f.home, "threads"), JSON.stringify([{ threadId: colonId, title: "Wiz", pinned: true }]));
  const sent = await f.call(routes.askWiz.path, "POST", { words: "Synthetic check." }, token);
  assert.equal(sent.status, 200);
  assert.deepEqual(JSON.parse(sent.text), { kind: "sent", message: "Sent to Wiz" });
  assert.deepEqual(await f.calls(), [
    { args: ["thread", "list", "--project", f.home, "--json"], input: null },
    { args: ["thread", "send", colonId, "-", "--json"], input: "Synthetic check." },
  ]);
  for (const badId of ["-bad-flag", "mcp:bad id", "mcp:bad\nid"]) {
    await writeFile(join(f.home, "threads"), JSON.stringify([{ threadId: badId, title: "Wiz", pinned: true }]));
    assert.equal((await f.call(routes.askWiz.path, "POST", { words: "Synthetic check." }, token)).status, 503);
  }
  assert.equal((await f.calls()).filter(({ args }) => args[1] === "send").length, 1);
});

test("a failed read and a refused write keep the original settings for a safe retry", async (t) => {
  const f = await fixture(t);
  const token = await f.pageToken();
  for (const mode of ["broken", "missing", "bad-keys"]) {
    await writeFile(join(f.home, "mode"), mode);
    const unavailable = await f.call(routes.read.path);
    assert.equal(unavailable.status, 503);
    assert.equal(JSON.parse(unavailable.text).kind, "unavailable");
    assert.ok(!unavailable.text.includes("synthetic-unexpected-value"));
    assert.equal(await f.saved(), f.original);
  }
  await writeFile(join(f.home, "mode"), "refused");
  const reply = await f.call(routes.set.path, "POST", { path: "telemetry", value: true }, token);
  assert.equal(reply.status, 422);
  assert.deepEqual(JSON.parse(reply.text), refused);
  assert.equal(await f.saved(), f.original);
  await writeFile(join(f.home, "mode"), "ok");
  assert.deepEqual(JSON.parse((await f.call(routes.read.path)).text), SETTINGS_SHOW_FIXTURE);
  const retry = await f.call(routes.set.path, "POST", { path: "telemetry", value: true }, token);
  assert.deepEqual(JSON.parse(retry.text), changed);
  assert.equal(JSON.parse(await f.saved()).telemetry, true);
});

test("oversized settings write requests are refused with 413 before dispatch", async (t) => {
  const f = await fixture(t);
  const token = await f.pageToken();
  const oversized = JSON.stringify({ words: "x".repeat(70 * 1024) });
  const declared = await f.call(routes.askWiz.path, "POST", oversized, token, undefined,
    { "content-length": String(Buffer.byteLength(oversized)) });
  assert.equal(declared.status, 413);
  assert.equal(JSON.parse(declared.text).kind, "refused");

  const chunked = await f.call(routes.askWiz.path, "POST", oversized, token, undefined,
    { "transfer-encoding": "chunked" });
  assert.equal(chunked.status, 413);
  assert.equal(JSON.parse(chunked.text).kind, "refused");
  assert.equal(await f.saved(), f.original);
  assert.deepEqual(await f.calls(), []);
});

test("an unfinished oversized upload still gets the 413 refusal with Connection: close", async (t) => {
  const f = await fixture(t);
  const token = await f.pageToken();
  const address = f.address;
  // Write more than the limit, then never end the request: the server must answer before the upload finishes.
  const unfinished = (headers: Record<string, string>) =>
    new Promise<{ status: number; connection: string | undefined; text: string }>((ok, fail) => {
      const req = request({ port: address.port, host: "127.0.0.1", path: routes.askWiz.path, method: "POST",
        headers: { [SETTINGS_PAGE_TOKEN_HEADER]: token, "content-type": "application/json", ...headers },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", fail);
        res.on("end", () => {
          ok({ status: res.statusCode!, connection: res.headers.connection, text: Buffer.concat(chunks).toString("utf8") });
          req.destroy();
        });
      });
      req.on("error", fail);
      req.write("x".repeat(70 * 1024));
    });

  const chunked = await unfinished({ "transfer-encoding": "chunked" });
  assert.equal(chunked.status, 413);
  assert.equal(chunked.connection, "close");
  assert.equal(JSON.parse(chunked.text).kind, "refused");

  const declared = await unfinished({ "content-length": String(1024 * 1024) });
  assert.equal(declared.status, 413);
  assert.equal(declared.connection, "close");
  assert.equal(JSON.parse(declared.text).kind, "refused");

  assert.equal(await f.saved(), f.original);
  assert.deepEqual(await f.calls(), []);
});

test("the bounded reader refuses an oversized stream without destroying the request it must answer", async (t) => {
  const seen: { error: unknown; destroyed: boolean; aborted: boolean; attached: boolean }[] = [];
  const server = createServer(async (req, res) => {
    let aborted = false;
    req.on("aborted", () => { aborted = true; });
    const error = await readSettingsBody(req, 1024).then(() => null, (e: unknown) => e);
    seen.push({ error, destroyed: req.destroyed, aborted, attached: req.socket !== null });
    res.writeHead(413, { connection: "close" });
    res.end("{}");
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const status = await new Promise<number>((ok, fail) => {
    const req = request({ port: address.port, host: "127.0.0.1", method: "POST", headers: { "transfer-encoding": "chunked" } },
      (res) => { res.resume(); res.on("end", () => { ok(res.statusCode!); req.destroy(); }); });
    req.on("error", fail);
    req.write("x".repeat(4096));
  });
  assert.equal(status, 413);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].error instanceof BodyTooLargeError);
  assert.deepEqual({ destroyed: seen[0].destroyed, aborted: seen[0].aborted, attached: seen[0].attached },
    { destroyed: false, aborted: false, attached: true }, "the refused request keeps its socket for the 413 reply");
});
