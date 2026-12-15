import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { computeEta, parseArgs, produceRequests } from "./producer.mjs";

// Synthetic records only: invented logins, repositories' numbers and commits.
const LOGIN = "synthetic-subscriber";
const BOT = "example-bot";
const MARK = "OpenWiz subscriber request operation 0123456789abcdef0123456789abcdef";
const HEAD = "a".repeat(40), MERGE = "b".repeat(40);
const R = "openwizdev/openwiz";

async function sandbox(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openwiz-requests-test-"));
  try { return await run(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function fakeTool(dir, name, table) {
  const resp = path.join(dir, `${name}.json`), log = path.join(dir, `${name}.log`), bin = path.join(dir, name);
  await fs.writeFile(resp, JSON.stringify(table));
  await fs.writeFile(log, "");
  await fs.writeFile(bin, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const write = args[0] !== "api" || args.some((a, i) => ["-f", "-F", "--field", "--raw-field", "--input"].includes(a) || ((a === "-X" || a === "--method") && (args[i + 1] || "").toUpperCase() !== "GET"));
if (${JSON.stringify(name)} === "gh" && write) { process.stderr.write("WRITE_FORBIDDEN\\n"); process.exit(99); }
const hit = JSON.parse(readFileSync(${JSON.stringify(resp)}, "utf8"))[args.at(-1)];
if (!hit) { process.stderr.write("UNEXPECTED " + args.at(-1) + "\\n"); process.exit(1); }
if (hit.sleep) await new Promise((r) => setTimeout(r, hit.sleep));
process.stdout.write(hit.raw ?? ("HTTP/1.1 200 OK\\r\\n\\r\\n" + JSON.stringify(hit.body)));
process.exit(hit.status ?? 0);
`, { mode: 0o700 });
  return { bin, calls: async () => (await fs.readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
}

const ok = (body) => ({ body });
const note = (id, agent, step, time, author = BOT) => ({ id, user: { login: author }, body: `<!-- openwiz:status v1 -->\nagent: ${agent}\nstate: working\nharness: Synthetic Harness\nmodel: synthetic\nskills: build-ticket@0.3.0\nstep: ${step}\ntime: ${time}` });
const triage = (id, verdict, author = BOT, ticket = { repo: R, number: 20 }) => ({ id, user: { login: author }, body: "Triage verdict:\n```json\n" + JSON.stringify({ schema: "openwiz.subscriber-requests.v1", record: "triage", verdict, size: "S", ticket }) + "\n```" });
const issue = (number, body = `Kind: docs\n\nShow the sample configuration.\n\n${MARK}`, created_at = "2026-12-01T00:00:00Z") => ({ number, title: `Synthetic request ${number}`, body, created_at, html_url: `https://github.com/${R}/issues/${number}`, user: { login: LOGIN } });

// One request through every stage: the full happy path, one record per stage.
function fullTable(extra = {}) {
  return {
    user: ok({ login: LOGIN }),
    [`repos/${R}/issues?creator=${LOGIN}&state=all&per_page=100`]: ok([issue(10)]),
    [`repos/${R}/issues/10/comments?per_page=100`]: ok([{ id: 1, user: { login: LOGIN }, body: "+1" }, triage(101, "approved")]),
    [`repos/${R}/issues/20/comments?per_page=100`]: ok([note(201, "builder", "Building the docs page.", "2026-12-02T10:00:00Z"), note(202, "reviewer", "Reviewing the exact head.", "2026-12-02T12:00:00Z")]),
    [`repos/${R}/issues/20/timeline?per_page=100`]: ok([{ event: "cross-referenced", source: { issue: { number: 30, pull_request: {}, repository: { full_name: R } } } }]),
    [`repos/${R}/pulls/30`]: ok({ number: 30, title: "#20: Show the sample configuration", body: "Closes #20", state: "closed", merged_at: "2026-12-03T00:00:00Z", merge_commit_sha: MERGE, head: { sha: HEAD }, changed_files: 3, additions: 40, deletions: 5 }),
    [`repos/${R}/pulls/30/files?per_page=100`]: ok([{ filename: "docs/a.md", changes: 3 }, { filename: "docs/b.md", changes: 30 }, { filename: "docs/c.md", changes: 12 }]),
    [`repos/${R}/issues/30/comments?per_page=100`]: ok([{ id: 301, user: { login: BOT }, body: `VERDICT: APPROVE at ${HEAD}\nAll good.` }]),
    [`repos/${R}/releases?per_page=100`]: ok([
      { tag_name: "v0.3.0", draft: false, prerelease: false, published_at: "2026-12-05T00:00:00Z" },
      { tag_name: "v0.2.0", draft: false, prerelease: false, published_at: "2026-12-04T00:00:00Z" },
      { tag_name: "v0.1.0", draft: false, prerelease: false, published_at: "2026-11-01T00:00:00Z" },
    ]),
    [`repos/${R}/compare/${MERGE}...v0.2.0`]: ok({ status: "ahead" }),
    ...extra,
  };
}

async function run(dir, table, { version = "openwiz 0.2.0\n", budget = 50, extraArgs = {} } = {}) {
  const gh = await fakeTool(dir, "gh", table);
  const ow = await fakeTool(dir, "openwiz", { "--version": { raw: version } });
  const home = path.join(dir, "home");
  let result, error;
  try { result = await produceRequests({ home, gh: gh.bin, openwiz: ow.bin, budget, repos: [R], recordAuthors: [BOT], now: () => "2026-12-08T00:00:00Z", ...extraArgs }); } catch (e) { error = e; }
  const file = path.join(home, ".openwiz", "requests.v1.json");
  const saved = await fs.readFile(file, "utf8").then(JSON.parse, () => null);
  return { result, error, saved, file, home, calls: await gh.calls() };
}

test("every stage is read from its record, through working on the install", async () => sandbox(async (dir) => {
  const { saved, calls } = await run(dir, fullTable());
  assert.equal(saved.requests.length, 1);
  const t = saved.requests[0].tracker, stages = saved.requests[0].stages;
  assert.equal(t.stage, "working-on-install");
  assert.deepEqual(t.evidence, { version: "0.2.0", installed_version: "0.2.0" });
  assert.deepEqual(stages.map((s) => s.stage), ["submitted", "triaged", "building", "pull-request", "reviewed", "merged", "released", "working-on-install"]);
  assert.deepEqual(stages[1].evidence, { verdict_comment: 101, verdict: "approved" });
  assert.deepEqual(stages[2].evidence, { ticket: { repo: R, number: 20 }, builder_status_comment: 201 });
  assert.deepEqual(stages[4].evidence, { pull_request: { repo: R, number: 30 }, head: HEAD, review_comment: 301 });
  assert.deepEqual(stages[6].evidence, { merge_commit: MERGE, version: "0.2.0" });
  assert.deepEqual(t.activity, { agent: "reviewer", harness: "Synthetic Harness", step: "Reviewing the exact head.", time: "2026-12-02T12:00:00Z" });
  assert.deepEqual(t.diff, { title: "#20: Show the sample configuration", files_changed: 3, additions: 40, deletions: 5, top_files: ["docs/b.md", "docs/c.md", "docs/a.md"] });
  assert.deepEqual(t.eta, { kind: "unavailable", reason: "unknown-position" });
  assert.equal(saved.installed_version, "0.2.0");
  assert.equal(saved.read_at, "2026-12-08T00:00:00Z");
  // The release that contains the merge is the oldest release published after it that compare proves contains it.
  assert.ok(!calls.some((c) => c.at(-1).includes("...v0.3.0")));
}));

test("an install below the containing release stops at released", async () => sandbox(async (dir) => {
  const { saved } = await run(dir, fullTable(), { version: "openwiz 0.2.0-rc.1\n" });
  assert.equal(saved.requests[0].tracker.stage, "released");
  assert.equal(saved.installed_version, "0.2.0-rc.1");
}));

test("a release that does not contain the merge is not released", async () => sandbox(async (dir) => {
  const { saved } = await run(dir, fullTable({ [`repos/${R}/compare/${MERGE}...v0.2.0`]: ok({ status: "behind" }), [`repos/${R}/compare/${MERGE}...v0.3.0`]: ok({ status: "diverged" }) }));
  assert.equal(saved.requests[0].tracker.stage, "merged");
}));

test("an approval at an older head does not count as reviewed", async () => sandbox(async (dir) => {
  const { saved } = await run(dir, fullTable({ [`repos/${R}/issues/30/comments?per_page=100`]: ok([{ id: 301, user: { login: BOT }, body: `VERDICT: APPROVE at ${"c".repeat(40)}` }]) }));
  assert.equal(saved.requests[0].tracker.stage, "pull-request");
  assert.equal(saved.requests[0].tracker.diff.files_changed, 3);
}));

test("untrusted verdicts and notes are ignored, and activity and diff are absent, never invented", async () => sandbox(async (dir) => {
  const { saved } = await run(dir, fullTable({
    [`repos/${R}/issues/10/comments?per_page=100`]: ok([triage(101, "approved", LOGIN)]),
    [`repos/${R}/issues/20/comments?per_page=100`]: ok([note(201, "builder", "Spoofed.", "2026-12-02T10:00:00Z", LOGIN)]),
  }));
  const t = saved.requests[0].tracker;
  assert.equal(t.stage, "submitted");
  assert.deepEqual(t.evidence, { issue: { repo: R, number: 10 } });
  assert.equal("activity" in t, false);
  assert.equal("diff" in t, false);
}));

test("a trusted ticket with no status note is triaged only, with no activity", async () => sandbox(async (dir) => {
  const { saved } = await run(dir, fullTable({ [`repos/${R}/issues/20/comments?per_page=100`]: ok([]) }));
  assert.equal(saved.requests[0].tracker.stage, "triaged");
  assert.equal("activity" in saved.requests[0].tracker, false);
}));

test("a retried filing with the same operation marker is one request, the oldest issue", async () => sandbox(async (dir) => {
  const { saved } = await run(dir, fullTable({ [`repos/${R}/issues?creator=${LOGIN}&state=all&per_page=100`]: ok([issue(11, undefined, "2026-12-01T00:05:00Z"), issue(10), issue(12, "Not a request"), { ...issue(13), pull_request: {} }]) }));
  assert.deepEqual(saved.requests.map((r) => r.tracker.request), [{ repo: R, number: 10 }]);
  assert.equal(saved.requests[0].tracker.stage, "working-on-install");
}));

test("the producer stays within its request budget and keeps the saved file on a short read", async () => sandbox(async (dir) => {
  const first = await run(dir, fullTable());
  await fs.writeFile(path.join(first.home, ".openwiz", "unrelated.json"), "{\"keep\":true}\n");
  const before = await fs.readFile(first.file, "utf8");
  const { error, calls, saved } = await run(dir, fullTable(), { budget: 4 });
  assert.match(String(error?.message), /request budget/);
  assert.equal(calls.length, 4);
  assert.equal(JSON.stringify(saved, null, 2) + "\n", before);
  assert.equal(await fs.readFile(path.join(first.home, ".openwiz", "unrelated.json"), "utf8"), "{\"keep\":true}\n");
  // A safe retry with room in the budget replaces the file.
  const retry = await run(dir, fullTable(), { budget: 50 });
  assert.equal(retry.saved.requests[0].tracker.stage, "working-on-install");
}));

test("a failed GitHub read writes nothing and reports why", async () => sandbox(async (dir) => {
  const { error, saved } = await run(dir, fullTable({ [`repos/${R}/pulls/30`]: { raw: "HTTP/1.1 502 Bad Gateway\r\n\r\n{}", status: 1 } }));
  assert.match(String(error?.message), /could not be read/);
  assert.equal(saved, null);
}));

test("the producer never writes to GitHub", async () => sandbox(async (dir) => {
  const { calls } = await run(dir, fullTable());
  assert.ok(calls.length > 0);
  for (const c of calls) assert.deepEqual(c.slice(0, 4), ["api", "-X", "GET", "--include"]);
}));

test("an unreadable installed version stops at released without failing the run", async () => sandbox(async (dir) => {
  const { saved, error } = await run(dir, fullTable(), { version: "not a version\n" });
  assert.equal(error, undefined);
  assert.equal(saved.requests[0].tracker.stage, "released");
  assert.equal(saved.installed_version, null);
}));

test("WizMarket requests stop at released: no install stream links them", async () => sandbox(async (dir) => {
  const M = "openwizdev/wizmarket";
  const t = fullTable();
  const moved = {};
  for (const [k, v] of Object.entries(t)) moved[k.replace(`repos/${R}/`, `repos/${M}/`)] = v;
  moved[`repos/${M}/issues/10/comments?per_page=100`] = ok([triage(101, "market-item", BOT, { repo: M, number: 20 })]);
  moved[`repos/${M}/issues/20/timeline?per_page=100`] = ok([{ event: "cross-referenced", source: { issue: { number: 30, pull_request: {}, repository: { full_name: M } } } }]);
  const { saved } = await run(dir, moved, { extraArgs: { repos: [M] } });
  assert.equal(saved.requests[0].tracker.stage, "released");
}));

test("the ETA is labelled an estimate, and unavailable, never zero, without throughput", () => {
  assert.deepEqual(computeEta({ position: 3, merged: 6, windowDays: 14 }), { kind: "estimate", position: 3, merged: 6, window_days: 14, days: 7 });
  assert.deepEqual(computeEta({ position: 3, merged: 0, windowDays: 14 }), { kind: "unavailable", reason: "no-throughput" });
  assert.deepEqual(computeEta({ position: 3, merged: null, windowDays: 14 }), { kind: "unavailable", reason: "unknown-throughput" });
  assert.deepEqual(computeEta({ position: null, merged: 6, windowDays: 14 }), { kind: "unavailable", reason: "unknown-position" });
});

test("arguments are checked before any read", () => {
  assert.throws(() => parseArgs(["--budget", "0"]), /--budget/);
  assert.throws(() => parseArgs(["--repo", "someone/else"]), /--repo/);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown argument/);
  assert.deepEqual(parseArgs(["--home", "/tmp/h", "--repo", R, "--budget", "9"]).repos, [R]);
});

test("a slow gh hits the run's time budget and writes nothing", async () => sandbox(async (dir) => {
  const table = fullTable();
  table[`repos/${R}/issues/10/comments?per_page=100`] = { body: [triage(101, "approved")], sleep: 1500 };
  const { error, saved } = await run(dir, table, { extraArgs: { deadlineMs: 1000 } });
  assert.match(String(error?.message), /could not be read|time budget/);
  assert.equal(saved, null);
}));

const M = "openwizdev/wizmarket";
const fleetMd = { body: { content: Buffer.from(`## GitHub identity\n\n| Role | Logins |\n| --- | --- |\n| Record authors | \`${BOT}\` |\n`).toString("base64") } };
const notFound = { raw: "HTTP/1.1 404 Not Found\r\n\r\n{\"message\":\"Not Found\"}", status: 1 };
const tree = (paths, truncated = false) => ok({ truncated, tree: paths.map((p) => ({ path: p, type: "blob" })) });
const scoped = (extra) => fullTable({
  [`repos/${R}/contents/docs/agents/fleet.md`]: fleetMd,
  [`repos/${M}/contents/docs/agents/fleet.md`]: notFound,
  [`repos/${M}/git/trees/HEAD?recursive=1`]: tree(["README.md", "docs/guide.md"]),
  ...extra,
});
const both = { extraArgs: { repos: [R, M], recordAuthors: null } };

test("a scope repository with no fleet settings file is skipped and the others are still written", async () => sandbox(async (dir) => {
  const { error, saved, calls } = await run(dir, scoped(), both);
  assert.equal(error, undefined);
  assert.deepEqual(saved.requests.map((r) => [r.tracker.request, r.tracker.stage]), [[{ repo: R, number: 10 }, "working-on-install"]]);
  assert.ok(!calls.some((c) => c.at(-1).startsWith(`repos/${M}/issues`)));
}));

for (const [name, extra, reason] of [
  ["a fleet settings file the tree still lists", { [`repos/${M}/git/trees/HEAD?recursive=1`]: tree(["docs/agents/fleet.md"]) }, /Fleet settings of openwizdev\/wizmarket could not be read/],
  ["a truncated tree", { [`repos/${M}/git/trees/HEAD?recursive=1`]: tree(["README.md"], true) }, /Fleet settings of openwizdev\/wizmarket could not be read/],
  ["an unreadable tree", { [`repos/${M}/git/trees/HEAD?recursive=1`]: { raw: "HTTP/1.1 502 Bad Gateway\r\n\r\n{}", status: 1 } }, /Fleet settings of openwizdev\/wizmarket could not be read/],
  ["a failed read of the first repository's fleet settings", { [`repos/${R}/contents/docs/agents/fleet.md`]: { raw: "HTTP/1.1 502 Bad Gateway\r\n\r\n{}", status: 1 }, [`repos/${R}/git/trees/HEAD?recursive=1`]: tree(["docs/agents/fleet.md"]) }, /Fleet settings of openwizdev\/openwiz could not be read/],
]) {
  test(`${name} keeps the saved file and every other file unchanged`, async () => sandbox(async (dir) => {
    const first = await run(dir, fullTable());
    await fs.writeFile(path.join(first.home, ".openwiz", "unrelated.json"), "{\"keep\":true}\n");
    const before = await fs.readFile(first.file, "utf8");
    const { error } = await run(dir, scoped(extra), both);
    assert.match(String(error?.message), reason);
    assert.equal(await fs.readFile(first.file, "utf8"), before);
    assert.equal(await fs.readFile(path.join(first.home, ".openwiz", "unrelated.json"), "utf8"), "{\"keep\":true}\n");
  }));
}

test("the check for a missing fleet settings file counts against the request budget", async () => sandbox(async (dir) => {
  const { error, saved, calls } = await run(dir, scoped(), { budget: 4, extraArgs: both.extraArgs });
  assert.match(String(error?.message), /request budget/);
  assert.equal(calls.length, 4);
  assert.equal(saved, null);
}));
