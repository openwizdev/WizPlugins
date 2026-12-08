import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import * as boardModule from "./board.ts";
import { buildBoard, pickSpecs, readAgents, readT3, type Board, type FileRead, type Read, type T3Thread } from "./board.ts";
import { renderRail } from "./rail.ts";
import { renderBoard, renderPage, type Extras } from "./render.ts";
import { BoardState, parseArgs, serve, type Options } from "./server.ts";
import { syntheticAgents, syntheticSpecs, syntheticThreads, writeHome } from "./fixtures/synthetic.ts";

const now = Date.parse("2026-11-27T12:00:00Z");
const content = (value: unknown): FileRead => ({ kind: "content", text: JSON.stringify(value) });
const missing: FileRead = { kind: "missing" };
const stopped = "No running T3 Code server uses /home/synthetic/.t3. Start T3 Code, then retry.";
const board = (t3: Read<T3Thread[]> | "off" = readT3([JSON.stringify(syntheticThreads(now))]), agents: unknown = syntheticAgents(now)) =>
  buildBoard({ specs: pickSpecs(content(syntheticSpecs(now)), missing, now), agents: readAgents(content(agents), now), t3, now });
const opened = (b: Board, extras: Extras = {}) => renderBoard(b, { ...extras, agents: true });
const viewOf = (html: string, key: string) => {
  const start = html.indexOf(`<div class="view" id="view-${key}"`);
  assert.ok(start >= 0, `view ${key} is drawn`);
  const next = html.slice(start + 1).search(/<div class="view" |<template|<footer/);
  return html.slice(start, next < 0 ? undefined : start + 1 + next);
};

test("the rail lists Agents third, after Specs, on the live page only", () => {
  const labels = (html: string) => [...html.matchAll(/<span class="label">([^<]+)/g)].map((m) => m[1]);
  const rail = renderRail({ needsYouCount: 0, current: "needs-you", agents: true, usage: true });
  assert.deepEqual(labels(rail), ["Needs you", "Specs", "Agents", "Usage"]);
  assert.match(rail, /<a class="tab" href="#view-agents" data-view="agents">/, "Agents is never the current view of a fresh page");
  const live = renderPage(board(), { refreshSeconds: 15, nonce: "abc" });
  assert.deepEqual(labels(live.match(/<nav class="rail".*?<\/nav>/s)![0]), ["Needs you", "Specs", "Agents", "Usage"]);
  assert.match(live, /<body data-view="needs-you">/);
  const still = renderPage(board(), { refreshSeconds: 0 });
  assert.deepEqual(labels(still.match(/<nav class="rail".*?<\/nav>/s)![0]), ["Needs you", "Specs", "Usage"], "a still page can't open Agents, so it doesn't offer it");
});

test("no agent row is drawn until the Agents view is asked for; then it shows the agents file and T3's threads", () => {
  const closed = renderPage(board(), { refreshSeconds: 15, nonce: "abc" });
  assert.doesNotMatch(closed, /id="view-agents"|class="agent |Builder · RD3|Reviewer · RD4|Fleet #20/, "the live page carries no agent row");
  assert.doesNotMatch(renderPage(board(), { refreshSeconds: 0 }), /id="view-agents"|class="agent /, "nor does the still page");

  const view = viewOf(opened(board()), "agents");
  assert.match(view, /On specs 3.*The reader.*Reviewer · RD4: review the look.*Builder · RD3: the dots.*Search.*Builder · SR2: the query box/s);
  assert.match(view, /working · Codex · gpt-6\.1-sol · GitHub · 4m/);
  assert.match(view, /working · codex · gpt-6\.1-sol · T3 · 2m/);
  assert.match(view, /On GitHub 1.*Builder · example\/site#90.*needs you/s);
  assert.match(view, /Other T3 threads 1.*Fleet #20: Search/s);
  assert.match(view, /Waiting on you 2.*Plan the next release.*needs you.*Fix the flaky test.*failed/s);
  assert.match(view, /<a class="name" href="https:\/\/github\.com\/example\/site\/pull\/31" target="_blank" rel="noopener noreferrer">/);
});

test("the Agents view escapes every value and links only to GitHub", () => {
  const hostile = `<img src=x onerror=alert(1)>`;
  const agents = syntheticAgents(now);
  Object.assign(agents.agents[0]!, { harness: hostile, model: `"m"&'n'`, pr: "javascript:alert(1)" });
  Object.assign(agents.agents[3]!, { harness: "H<b>", model: "M<i>", pr: "https://evil.example/x" });
  const threads = syntheticThreads(now);
  Object.assign(threads[0]!, { title: `Fleet #20: ${hostile}`, model: hostile });
  Object.assign(threads[1]!, { providerInstanceId: hostile, model: hostile });
  const specs = syntheticSpecs(now);
  specs.specs[1]!.shortName = hostile;
  const b = buildBoard({ specs: pickSpecs(content(specs), missing, now), agents: readAgents(content(agents), now), t3: readT3([JSON.stringify(threads)]), now });
  const view = viewOf(opened(b), "agents");
  assert.equal(view.match(/&lt;img src=x onerror=alert\(1\)&gt;/g)?.length, 6, "the harness, the spec, both of the thread's names and both rows' models");
  assert.doesNotMatch(view, /<img|<b>|<i>|javascript:|evil\.example/);
  assert.match(view, /&quot;m&quot;&amp;&#39;n&#39;/);
});

test("a T3 read that failed shows T3's own error in the Agents view, never zero threads", () => {
  const down = board({ status: "unavailable", reason: stopped });
  const view = viewOf(opened(down), "agents");
  assert.match(view, /T3 threads unavailable: No running T3 Code server uses \/home\/synthetic\/\.t3\. Start T3 Code, then retry\./);
  assert.match(view, /Builder · RD3: the dots/, "the agents file's rows still show");
  assert.doesNotMatch(view, /Other T3 threads|Waiting on you|No live agents/);

  const nothing = buildBoard({ specs: pickSpecs(missing, missing, now), agents: readAgents(missing, now), t3: { status: "unavailable", reason: `<b>${stopped}` }, now });
  const empty = viewOf(opened(nothing), "agents");
  assert.match(empty, /T3 threads unavailable: &lt;b&gt;No running T3 Code server/);
  assert.match(empty, /GitHub notes unavailable: no file yet/);
  assert.doesNotMatch(empty, /No live agents|<b>/);

  const quiet = viewOf(opened(board("off", { ...syntheticAgents(now), agents: [] })), "agents");
  assert.match(quiet, /No live agents\./, "an empty read that worked may say so");
});

test("Needs you gains the home threads waiting on the owner, and the badge counts them", () => {
  const home = boardModule.t3View(readT3([JSON.stringify(syntheticThreads(now))]));
  const html = renderBoard(board("off"), { threads: home });
  const view = viewOf(html, "needs-you");
  assert.match(view, /Threads 2.*Plan the next release.*needs you.*Fix the flaky test.*failed/s);
  assert.doesNotMatch(view, /Settled and done|Pinned notes|Fleet #20|Read the logs|the query box|class="agent /, "settled, pinned, fleet and idle threads don't wait on the owner");
  assert.match(html, /<i hidden data-badges data-needs-you="3"><\/i>$/, "one spec ticket and two threads");
  assert.doesNotMatch(html, /id="view-agents"/);
  assert.match(renderPage(board("off"), { refreshSeconds: 15, nonce: "abc", threads: home }), /data-badge="needs-you"><b>3<\/b>/);

  const hostile = boardModule.t3View(readT3([JSON.stringify([{ ...syntheticThreads(now)[2]!, title: "<script>alert(1)</script>" }])]));
  assert.match(renderBoard(board("off"), { threads: hostile }), /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  const down = viewOf(renderBoard(board("off"), { threads: { status: "unavailable", reason: stopped } }), "needs-you");
  assert.match(down, /T3 threads unavailable: No running T3 Code server/);
  assert.doesNotMatch(down, /Threads 0|No thread is waiting/);
  assert.match(viewOf(renderBoard(board("off"), { threads: boardModule.t3View(readT3(["[]"])) }), "needs-you"), /No thread is waiting on you\./);
  assert.doesNotMatch(renderBoard(board("off")), /Threads|T3 threads/, "with T3 off the view is FD1's");
});

const folders: string[] = [];
const servers: ReturnType<typeof serve>[] = [];
after(() => {
  for (const server of servers) { server.close(); server.closeAllConnections(); }
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});
const fakeT3Source = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const here = (name) => new URL(name, import.meta.url);
const args = process.argv.slice(2);
appendFileSync(here("calls.log"), JSON.stringify(args) + "\\n");
const state = JSON.parse(readFileSync(here("state.json"), "utf8"));
const [group, command, flag, project, json] = args;
if (args.length !== 5 || group !== "thread" || command !== "list" || flag !== "--project" || json !== "--json") {
  process.stderr.write("fake t3: unexpected arguments\\n");
  process.exit(2);
}
if (state.fail === true || state.fail === project) {
  process.stderr.write("\\n" + (state.error ?? "${stopped}") + "\\nsecond line\\n");
  process.exit(1);
}
if (state.hang === project) setInterval(() => {}, 1000);
else process.stdout.write(typeof state.raw === "string" ? state.raw : JSON.stringify(state.threads[project] ?? []));
`;

interface FakeState { fail?: boolean | string; error?: string; hang?: string; raw?: string; threads: Record<string, unknown[]> }
async function fixture(extra: Partial<Options> = {}, flags: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), "wizbar-agents-"));
  const bin = mkdtempSync(join(tmpdir(), "wizbar-fake-t3-"));
  folders.push(home, bin);
  writeHome(home);
  const t3 = join(bin, "t3 fake's $HOME.mjs");
  writeFileSync(t3, fakeT3Source);
  chmodSync(t3, 0o755);
  const all = syntheticThreads(Date.now());
  const threads = { [home]: [all[2]!, all[5]!], "fleet a": [all[0]!, all[1]!, all[3]!], "fleet-b": [all[4]!, all[6]!, all[1]!] };
  const set = (state: Omit<FakeState, "threads">) => writeFileSync(join(bin, "state.json"), JSON.stringify({ threads, ...state }));
  set({});
  writeFileSync(join(bin, "calls.log"), "");
  const calls = () => readFileSync(join(bin, "calls.log"), "utf8").split("\n").filter(Boolean).map((line) => (JSON.parse(line) as string[])[3]!);
  const options = { ...parseArgs(["--home", home, "--refresh", "0", ...flags]), t3, t3Projects: ["fleet a", "fleet-b"], t3TimeoutMs: 5000, ...extra } as Options;
  const server = serve(new BoardState(options)).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string) => {
    const response = await fetch(url + path);
    assert.equal(response.status, 200, path);
    return response.text();
  };
  return { home, set, calls, get };
}

test("the server reads home threads for Needs you and the fleet's threads only when the Agents view is asked for", async () => {
  const { home, calls, get } = await fixture();
  for (const path of ["/", "/board", "/board?view=specs", "/board?view=Agents", "/board?view=", "/board?view=agents&view=specs", "/board?view=agents&view=agents", "/?view=agents"]) {
    const page = await get(path);
    assert.doesNotMatch(page, /id="view-agents"|class="agent |Builder · SR2|Fleet #20/, `${path} draws no agent row`);
    assert.match(viewOf(page, "needs-you"), /Threads 1.*Plan the next release/s, `${path} keeps Needs you's home threads`);
  }
  assert.deepEqual([...new Set(calls())], [home], "nothing but the home project is read before Agents opens");
  assert.equal(JSON.parse(await get("/board.json")).t3.status, "off", "the board's JSON is FD1's");

  const view = viewOf(await get("/board?view=agents"), "agents");
  assert.deepEqual(calls().slice(-3).sort(), ["fleet a", "fleet-b", home].sort(), "one call per project, each project one argument");
  assert.match(view, /On specs 3.*Builder · RD3: the dots.*Search.*Builder · SR2: the query box.*working · codex · gpt-6\.1-sol · T3/s);
  assert.match(view, /Waiting on you 2.*Plan the next release.*Fix the flaky test/s, "the home's and the fleet's threads together");
  assert.match(view, /Other T3 threads 1.*Fleet #20: Search/s);
  assert.doesNotMatch(view, /Read the logs|Settled and done/);
  assert.equal(view.match(/the query box/g)?.length, 1, "a thread two projects list is one row");
});

test("a stopped T3 shows T3's own error on both views, the next read recovers, and no file is written", async () => {
  const { home, set, get } = await fixture();
  const files = ["specs.v2.json", "agents.v1.json"].map((name) => join(home, ".openwiz", name));
  const before = files.map((file) => readFileSync(file, "utf8"));
  set({ fail: true });
  const down = await get("/board?view=agents");
  assert.match(viewOf(down, "agents"), /T3 threads unavailable: No running T3 Code server uses \/home\/synthetic\/\.t3\. Start T3 Code, then retry\.<\/p>/, "T3's first line, not all its output");
  assert.match(viewOf(down, "agents"), /Builder · RD3: the dots/);
  assert.doesNotMatch(viewOf(down, "agents"), /No live agents|Other T3 threads|second line/);
  assert.match(viewOf(await get("/board"), "needs-you"), /T3 threads unavailable: No running T3 Code server/);
  assert.doesNotMatch(await get("/board"), /No thread is waiting|Threads 0/);

  set({ fail: "fleet-b" });
  const partial = viewOf(await get("/board?view=agents"), "agents");
  assert.match(partial, /T3 threads unavailable: No running T3 Code server/, "one project that can't be read makes the whole read unavailable");
  assert.doesNotMatch(partial, /Other T3 threads|Builder · SR2/, "never the threads of the projects that did answer, as if they were all");
  assert.match(viewOf(await get("/board"), "needs-you"), /Threads 1.*Plan the next release/s, "Needs you reads only the home project, which answers");

  for (const raw of ["[{\"threadId\":", "{\"error\":\"T3 Code is starting\"}", ""]) {
    set({ raw });
    const unread = viewOf(await get("/board?view=agents"), "agents");
    assert.match(unread, /T3 threads unavailable: the answer of t3 thread list could not be read/, `a zero exit that answers ${JSON.stringify(raw)}`);
    assert.doesNotMatch(unread, /Other T3 threads|No live agents/);
  }

  for (const error of [`token ${["ghp", "0123456789abcdefghij"].join("_")} refused`, "bad \u001b[31mcolour", "x".repeat(40)]) {
    set({ fail: true, error });
    const guarded = await get("/board?view=agents");
    assert.match(viewOf(guarded, "agents"), /T3 threads unavailable: t3 thread list failed with exit code 1<\/p>/, "a line that could hold a secret is never shown");
    assert.doesNotMatch(guarded, /ghp_|colour|x{40}/);
  }

  set({});
  assert.match(viewOf(await get("/board?view=agents"), "agents"), /Other T3 threads 1.*Fleet #20: Search/s, "the next read works again");
  assert.match(viewOf(await get("/board"), "needs-you"), /Threads 1.*Plan the next release/s);
  assert.deepEqual(files.map((file) => readFileSync(file, "utf8")), before, "the board only reads the home's files");
});

test("a T3 that hangs or isn't there is unavailable within the time limit, with a reason", async () => {
  const hung = await fixture({ t3TimeoutMs: 400 });
  hung.set({ hang: "fleet a" });
  assert.match(viewOf(await hung.get("/board?view=agents"), "agents"), /T3 threads unavailable: t3 thread list took longer than 0\.4 seconds/);
  assert.deepEqual(hung.calls().sort(), ["fleet a", "fleet-b", hung.home].sort(), "every project was asked while one hung: they are read side by side");
  assert.match(viewOf(await hung.get("/board"), "needs-you"), /Threads 1/);

  const absent = await fixture({ t3: join(tmpdir(), "wizbar-no-such-t3") });
  assert.match(viewOf(await absent.get("/board?view=agents"), "agents"), /T3 threads unavailable: the t3 command could not be started/);
  assert.match(viewOf(await absent.get("/board"), "needs-you"), /T3 threads unavailable: the t3 command could not be started/);
});

test("with T3 off nothing runs t3, and the Agents view shows the agents file alone", async () => {
  const { calls, get } = await fixture({ t3: null, t3Projects: [] });
  assert.doesNotMatch(await get("/board"), /Threads|T3 threads|id="view-agents"/);
  const view = viewOf(await get("/board?view=agents"), "agents");
  assert.match(view, /On specs 2.*Builder · RD3: the dots/s);
  assert.doesNotMatch(view, /T3 threads/);
  assert.deepEqual(calls(), []);
});

test("flags: --t3 names the command, --t3-project a fleet project, and either turns the T3 read on", () => {
  const read = (argv: string[]) => parseArgs(["--home", "/x", ...argv]) as Options;
  assert.equal(read([]).t3, null, "off unless asked for");
  assert.deepEqual(read([]).t3Projects, []);
  assert.equal(read(["--t3", "/opt/t3 code/t3"]).t3, "/opt/t3 code/t3");
  const fleet = read(["--t3-project", "/work/fleet a", "--t3-project", "prj_syn1", "--t3-project", "/work/fleet a"]);
  assert.equal(fleet.t3, "t3");
  assert.deepEqual(fleet.t3Projects, ["/work/fleet a", "prj_syn1"], "a project named twice is read once");
  assert.equal(read(["--t3-project", "a", "--t3", "/opt/t3"]).t3, "/opt/t3", "in either order");
  assert.equal(read(["--t3", "/opt/t3", "--t3-project", "a"]).t3, "/opt/t3");
  assert.throws(() => read(["--t3"]), /--t3 needs a value/);
  assert.throws(() => read(["--t3-project", "--json"]), /--t3-project needs a value/);
  assert.throws(() => read(["--t3-project", "-x"]), /--t3-project can't start with a dash/);
  assert.throws(() => read(["--t3-project", ""]), /--t3-project needs a value/);
});
