import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { produceFeed } from "./producer.mjs";

const FEED_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRODUCER = path.join(FEED_DIR, "producer.mjs");
const FAKE_GH = path.resolve(FEED_DIR, "../test-fixtures/feed/fake-gh.mjs");
const REPO = "syn-owner/syn-app";
const SHA = "1111111111111111111111111111111111111111";

function apiEntry(endpoint, body, status = 0, stderr = "", headers = null) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  return {
    args: ["api", "--method", "GET", "--include", endpoint],
    stdout: headers ? `HTTP/2.0 200 OK\r\n${headers}\r\n\r\n${payload}` : payload,
    stderr,
    status,
  };
}

function makeSandbox(t, responses, settings = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openwiz-feed-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, ".openwiz"), { recursive: true });
  if (settings !== null) {
    fs.writeFileSync(path.join(home, ".openwiz", "settings.json"), JSON.stringify(settings));
  }
  const responsesPath = path.join(dir, "responses.json");
  const logPath = path.join(dir, "invocations.jsonl");
  fs.writeFileSync(responsesPath, JSON.stringify(responses));
  return {
    dir,
    home,
    feedPath: path.join(home, ".openwiz", "feed.v1.json"),
    responsesPath,
    logPath,
    setResponses(next) {
      fs.writeFileSync(responsesPath, JSON.stringify(next));
    },
    setSettings(next) {
      fs.writeFileSync(path.join(home, ".openwiz", "settings.json"), JSON.stringify(next));
    },
    run(extra = []) {
      return spawnSync(
        process.execPath,
        [PRODUCER, "--once", "--home", home, "--repo", REPO, "--owner", "syn-owner",
          "--author", "openwiz[bot]", "--author", "syn-owner", "--gh", FAKE_GH,
          "--now", "2026-11-28T10:00:00Z", ...extra],
        {
          encoding: "utf8",
          env: {
            PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
            FAKE_GH_RESPONSES: responsesPath,
            FAKE_GH_LOG: logPath,
          },
        },
      );
    },
    invocations() {
      if (!fs.existsSync(logPath)) return [];
      return fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    },
    readFeed() {
      return JSON.parse(fs.readFileSync(path.join(home, ".openwiz", "feed.v1.json"), "utf8"));
    },
  };
}

function baseScenario() {
  const issues = [
    { number: 10, title: "0.2.0 spec: synthetic widget queue", state: "open", labels: [{ name: "spec" }], created_at: "2026-11-28T08:00:00Z" },
    { number: 20, title: "0.2.0 T1: build widget", state: "open", labels: [{ name: "ready-for-human" }], created_at: "2026-11-28T08:10:00Z" },
    { number: 21, title: "0.2.0 T2: waiting on agent", state: "open", labels: [{ name: "ready-for-agent" }], created_at: "2026-11-28T08:15:00Z", issue_dependencies_summary: { blocked_by: 1 } },
    { number: 22, title: "0.2.0 T3: not-planned blocker stays open", state: "open", labels: [{ name: "ready-for-agent" }], created_at: "2026-11-28T08:16:00Z", issue_dependencies_summary: { blocked_by: 1 } },
    { number: 30, title: "0.2.0 T4: comment forms host", state: "open", labels: [{ name: "ready-for-agent" }], created_at: "2026-11-28T08:20:00Z" },
  ];
  const pulls = [
    { number: 42, title: "#41: add synthetic widget queue", state: "open", draft: false, merged_at: null, head: { sha: SHA }, created_at: "2026-11-28T09:00:00Z", labels: [] },
  ];
  const comments = [
    {
      id: 2001,
      issue_url: `https://api.github.com/repos/${REPO}/issues/10`,
      user: { login: "openwiz[bot]" },
      created_at: "2026-11-28T09:00:00Z",
      body: '```json\n{"schema":"openwiz.decisions.v1","kind":"spec_confirmation","id":"req-1","status":"open","spec":10}\n```',
    },
    {
      id: 2002,
      issue_url: `https://api.github.com/repos/${REPO}/issues/42`,
      user: { login: "openwiz[bot]" },
      created_at: "2026-11-28T09:15:00Z",
      body: `Verdict: APPROVE\nHead: ${SHA}`,
    },
    {
      id: 2003,
      issue_url: `https://api.github.com/repos/${REPO}/issues/30`,
      user: { login: "openwiz[bot]" },
      created_at: "2026-11-28T09:20:00Z",
      body: "openwiz:key-needed v1\nkey: devin\n",
    },
    {
      id: 2004,
      issue_url: `https://api.github.com/repos/${REPO}/issues/30`,
      user: { login: "openwiz[bot]" },
      created_at: "2026-11-28T09:21:00Z",
      body: "openwiz:setting-proposal v1\npath: roles.builder.effort\ncurrent: medium\nproposed: high\nreason: Two builds stalled on medium effort.\nrole: orchestrator\n",
    },
    {
      id: 2005,
      issue_url: `https://api.github.com/repos/${REPO}/issues/30`,
      user: { login: "openwiz[bot]" },
      created_at: "2026-11-28T09:22:00Z",
      body: "openwiz:quota-switch v1\nrole: reviewer\nfrom: codex:gpt-6.2-sol:medium:codex-work\nto: codex:vendor/demo:medium:codex-work\nresets_at: 2026-11-28T16:00:00Z\n",
    },
    {
      id: 2006,
      issue_url: `https://api.github.com/repos/${REPO}/issues/30`,
      user: { login: "openwiz[bot]" },
      created_at: "2026-11-28T09:23:00Z",
      body: "openwiz:driver-suggestion v1\ndriver: boat\nreason: home full\nlisting: https://openwiz.dev/market/drivers/boat\n",
    },
    {
      id: 2007,
      issue_url: `https://api.github.com/repos/${REPO}/issues/30`,
      user: { login: "openwiz[bot]" },
      created_at: "2026-11-28T09:24:00Z",
      body: "<!-- openwiz:status v1 -->\nagent: builder\nstate: asking\nstep: Need confirmation\n",
    },
    {
      id: 2099,
      issue_url: `https://api.github.com/repos/${REPO}/issues/30`,
      user: { login: "untrusted-user" },
      created_at: "2026-11-28T09:25:00Z",
      body: "openwiz:key-needed v1\nkey: ignored\n",
    },
  ];
  return [
    apiEntry(`repos/${REPO}/issues?state=open&per_page=100`, issues),
    apiEntry(`repos/${REPO}/issues/comments?per_page=100`, comments),
    apiEntry(`repos/${REPO}/pulls?state=open&per_page=100`, pulls),
    apiEntry(`repos/${REPO}/rules/branches/main?per_page=100`, [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } }]),
    apiEntry(`repos/${REPO}/commits/${SHA}/check-runs?per_page=100`, { check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] }),
    apiEntry(`repos/${REPO}/issues/21/dependencies/blocked_by?per_page=100`, [{ number: 19, state: "open", state_reason: null, labels: [{ name: "ready-for-agent" }] }]),
    apiEntry(`repos/${REPO}/issues/22/dependencies/blocked_by?per_page=100`, [{ number: 18, state: "closed", state_reason: "not_planned", labels: [] }]),
  ];
}

test("produces all kinds, reports release unavailable in v1, stays read-only, and resolves cleanly across runs", (t) => {
  const sb = makeSandbox(t, baseScenario());
  const first = sb.run();
  assert.equal(first.status, 0, first.stderr);
  const feed1 = sb.readFeed();

  assert.equal(feed1.schema, "openwiz.feed.v1");
  assert.equal(feed1.read_at, "2026-11-28T10:00:00Z");
  assert.ok(feed1.budget.used > 0 && feed1.budget.used <= feed1.budget.allowed);
  assert.ok(feed1.unavailable.some((u) => u.source === `${REPO}:release`));

  const byId = new Map(feed1.cards.map((c) => [c.id, c]));
  assert.equal(byId.get(`spec:${REPO}#10:2001`)?.needs_owner, true);
  assert.equal(byId.get(`pr:${REPO}#42@${SHA}`)?.needs_owner, true);
  assert.equal(byId.get(`key:${REPO}#30:2003`)?.needs_owner, true);
  assert.equal(byId.get(`setting:${REPO}#30:2004`)?.needs_owner, true);
  assert.equal(byId.get(`quota:${REPO}#30:2005`)?.needs_owner, false);
  assert.equal(byId.get(`driver:${REPO}#30:2006`)?.needs_owner, false);
  assert.equal(byId.get(`blocker:${REPO}#30:2007`)?.needs_owner, true);
  assert.equal(byId.get(`blocker:${REPO}#20`)?.needs_owner, true);
  assert.equal(byId.get(`blocker:${REPO}#21`)?.needs_owner, false);
  assert.equal(byId.get(`blocker:${REPO}#22`)?.needs_owner, false);
  assert.equal(byId.has(`key:${REPO}#30:2099`), false);

  for (const args of sb.invocations()) {
    assert.deepEqual(args.slice(0, 3), ["api", "--method", "GET"]);
  }

  const repeat = sb.run();
  assert.equal(repeat.status, 0, repeat.stderr);
  const feed2 = sb.readFeed();
  assert.deepEqual(feed2.cards.map((c) => c.id), feed1.cards.map((c) => c.id));

  sb.setSettings({
    keys: { devin: { set_at: "2026-11-28T10:05:00Z" } },
    drivers: { boat: true },
  });
  const resolvedResponses = baseScenario().map((e) => {
    if (e.args[4] === `repos/${REPO}/issues/comments?per_page=100`) {
      const list = JSON.parse(e.stdout);
      list.push(
        { id: 3001, issue_url: `https://api.github.com/repos/${REPO}/issues/10`, user: { login: "syn-owner" }, created_at: "2026-11-28T10:10:00Z", body: "Approved." },
        { id: 3002, issue_url: `https://api.github.com/repos/${REPO}/issues/30`, user: { login: "syn-owner" }, created_at: "2026-11-28T10:11:00Z", body: "Yes" },
        { id: 3003, issue_url: `https://api.github.com/repos/${REPO}/issues/30`, user: { login: "openwiz[bot]" }, created_at: "2026-11-28T10:12:00Z", body: "<!-- openwiz:status v1 -->\nagent: builder\nstate: working\nstep: Resumed\n" },
      );
      return apiEntry(e.args[4], list);
    }
    if (e.args[4] === `repos/${REPO}/pulls?state=open&per_page=100`) return apiEntry(e.args[4], []);
    if (e.args[4] === `repos/${REPO}/issues/21/dependencies/blocked_by?per_page=100`) {
      return apiEntry(e.args[4], [{ number: 19, state: "closed", state_reason: "completed", labels: [] }]);
    }
    return e;
  });
  sb.setResponses(resolvedResponses);
  const third = sb.run(["--now", "2026-11-28T17:00:00Z"]);
  assert.equal(third.status, 0, third.stderr);
  const feed3 = sb.readFeed();
  const resById = new Map(feed3.cards.map((c) => [c.id, c]));
  for (const id of [
    `spec:${REPO}#10:2001`,
    `pr:${REPO}#42@${SHA}`,
    `key:${REPO}#30:2003`,
    `setting:${REPO}#30:2004`,
    `quota:${REPO}#30:2005`,
    `driver:${REPO}#30:2006`,
    `blocker:${REPO}#30:2007`,
    `blocker:${REPO}#21`,
  ]) {
    const card = resById.get(id);
    assert.ok(card, `missing resolved card ${id}`);
    assert.equal(card.needs_owner, false, id);
    assert.ok(typeof card.resolved_at === "string" && card.resolved_at >= card.since, id);
  }
  assert.equal(resById.get(`blocker:${REPO}#22`)?.resolved_at, null);
});

test("enforces request budget and lists unread sources under unavailable without silently dropping them", (t) => {
  const sb = makeSandbox(t, baseScenario());
  const res = sb.run(["--budget", "2"]);
  assert.equal(res.status, 0, res.stderr);
  const feed = sb.readFeed();
  assert.equal(feed.budget.used, 2);
  assert.equal(feed.budget.allowed, 2);
  assert.equal(sb.invocations().length, 2);
  assert.ok(feed.unavailable.some((u) => u.source === `${REPO}:pulls` && u.reason.includes("budget")));
});

test("withholds private titles, blocks invalid comment forms, and survives failed reads without leaking stderr", (t) => {
  const synKey = ["sk", "syn", "0".repeat(18)].join("-");
  const synAcct = ["acct", "syn", "99999"].join("_");
  const issues = [
    { number: 50, title: `Leak ${synKey} and user@example.com`, state: "open", labels: [{ name: "ready-for-human" }], created_at: "2026-11-28T09:00:00Z" },
    { number: 51, title: "Bump lodash@4.17.21 in /web", state: "open", labels: [{ name: "ready-for-human" }], created_at: "2026-11-28T09:01:00Z" },
    { number: 52, title: `Account ${synAcct} needs help`, state: "open", labels: [{ name: "ready-for-human" }], created_at: "2026-11-28T09:02:00Z" },
  ];
  const comments = [
    { id: 4001, issue_url: `https://api.github.com/repos/${REPO}/issues/50`, user: { login: "openwiz[bot]" }, created_at: "2026-11-28T09:05:00Z", body: `openwiz:key-needed v1\nkey: ${synKey}\n` },
    { id: 4002, issue_url: `https://api.github.com/repos/${REPO}/issues/50`, user: { login: "openwiz[bot]" }, created_at: "2026-11-28T09:06:00Z", body: "openwiz:setting-proposal v1\npath: schema\ncurrent: a\nproposed: b\nreason: bad\nrole: builder\n" },
    { id: 4003, issue_url: `https://api.github.com/repos/${REPO}/issues/50`, user: { login: "openwiz[bot]" }, created_at: "2026-11-28T09:07:00Z", body: "openwiz:unknown-form v1\nx: y\n" },
  ];
  const sb = makeSandbox(t, [
    apiEntry(`repos/${REPO}/issues?state=open&per_page=100`, issues),
    apiEntry(`repos/${REPO}/issues/comments?per_page=100`, comments),
    apiEntry(`repos/${REPO}/pulls?state=open&per_page=100`, "", 1, "SYNTHETIC_GH_ERR_TEXT"),
  ]);
  const res = sb.run();
  assert.equal(res.status, 0, res.stderr);
  const raw = fs.readFileSync(sb.feedPath, "utf8");
  assert.equal(raw.includes(synKey), false);
  assert.equal(raw.includes("user@example.com"), false);
  assert.equal(raw.includes(synAcct), false);
  assert.equal(raw.includes("SYNTHETIC_GH_ERR_TEXT"), false);

  const feed = JSON.parse(raw);
  const byId = new Map(feed.cards.map((c) => [c.id, c]));
  assert.equal(byId.get(`blocker:${REPO}#50`)?.title, "Title withheld by the privacy guard");
  assert.equal(byId.get(`blocker:${REPO}#51`)?.title, "Bump lodash@4.17.21 in /web");
  assert.equal(byId.get(`blocker:${REPO}#52`)?.title, "Title withheld by the privacy guard");
  assert.equal(byId.has(`key:${REPO}#50:4001`), false);
  assert.equal(byId.has(`setting:${REPO}#50:4002`), false);
  assert.ok(feed.unavailable.some((u) => u.source === `${REPO}:pulls`));
});

test("invalid CLI arguments exit 2 with zero gh calls and preserve existing feed file", (t) => {
  const sb = makeSandbox(t, []);
  const sentinel = '{"schema":"openwiz.feed.v1","keep":true}\n';
  fs.writeFileSync(sb.feedPath, sentinel);
  const res = spawnSync(process.execPath, [PRODUCER, "--once", "--home", sb.home, "--budget", "0", "--repo", REPO], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", FAKE_GH_RESPONSES: sb.responsesPath, FAKE_GH_LOG: sb.logPath },
  });
  assert.equal(res.status, 2);
  assert.equal(sb.invocations().length, 0);
  assert.equal(fs.readFileSync(sb.feedPath, "utf8"), sentinel);
});

async function runDirect(t, routes, { prior = null, budget = 40, now = "2026-12-08T19:00:00Z" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openwiz-feed-direct-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outputPath = path.join(dir, "feed.v1.json");
  if (prior) fs.writeFileSync(outputPath, JSON.stringify(prior));
  const seen = [];
  const feed = await produceFeed({
    home: dir, outputPath, repositories: [REPO], owner: "syn-owner",
    authors: ["openwiz[bot]", "syn-owner"], budget, now,
    request: async (ep) => { seen.push(ep); return routes[ep] ? { ok: true, ...routes[ep] } : { ok: false, reason: "GitHub read failed" }; },
  });
  return { feed, seen, byId: new Map(feed.cards.map((c) => [c.id, c])) };
}

test("R1: spec-to-approve and sibling guards reject negated, go/hold, and mid-body prose", async (t) => {
  const mkC = (id, num, login, body, at = "2026-12-08T12:00:00Z") => ({ id, issue_url: `https://api.github.com/repos/${REPO}/issues/${num}`, user: { login }, created_at: at, body });
  const reqC = mkC(1, 10, "openwiz[bot]", "## Approval request\n", "2026-12-08T10:00:00Z");
  const drvC = mkC(2, 11, "openwiz[bot]", "openwiz:driver-suggestion v1\ndriver: boat\nreason: home full\nlisting: https://openwiz.dev/market/drivers/boat\n", "2026-12-08T10:00:00Z");
  const issues = [{ number: 10, title: "0.2.0 spec: guarded approval", state: "open", labels: [{ name: "spec" }], created_at: "2026-12-08T09:00:00Z" }, { number: 11, title: "0.2.0 T1: driver host", state: "open", labels: [{ name: "ready-for-agent" }], created_at: "2026-12-08T09:00:00Z" }];
  const pulls = [{ number: 42, title: "#41: quoted verdict", state: "open", draft: false, merged_at: null, head: { sha: SHA }, base: { ref: "main" }, labels: [] }];
  for (const text of ["This is not approved yet.", "Not approved.", "go", "hold", "Approved?"]) {
    const { byId } = await runDirect(t, { [`repos/${REPO}/issues?state=open&per_page=100`]: { body: issues }, [`repos/${REPO}/issues/comments?per_page=100`]: { body: [reqC, mkC(3, 10, "syn-owner", text), drvC, mkC(4, 11, "syn-owner", "Not yet.\nNo rush."), mkC(5, 42, "openwiz[bot]", `Note: prior Verdict: APPROVE for ${SHA}`)] }, [`repos/${REPO}/pulls?state=open&per_page=100`]: { body: pulls }, [`repos/${REPO}/rules/branches/main?per_page=100`]: { body: [] }, [`repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: { body: { check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] } } });
    assert.deepEqual({ needs_owner: byId.get(`spec:${REPO}#10:1`)?.needs_owner, resolved_at: byId.get(`spec:${REPO}#10:1`)?.resolved_at }, { needs_owner: true, resolved_at: null }, text);
    assert.equal(byId.get(`driver:${REPO}#11:2`)?.resolved_at, null);
    assert.equal(byId.has(`pr:${REPO}#42@${SHA}`), false);
  }
  for (const text of ["Approved.", "Declined.", "**Spec confirmed by syn-owner, 2026-12-08:** confirmed."]) {
    const { byId } = await runDirect(t, { [`repos/${REPO}/issues?state=open&per_page=100`]: { body: [issues[0]] }, [`repos/${REPO}/issues/comments?per_page=100`]: { body: [reqC, mkC(6, 10, "syn-owner", text)] }, [`repos/${REPO}/pulls?state=open&per_page=100`]: { body: [] } });
    assert.deepEqual({ needs_owner: byId.get(`spec:${REPO}#10:1`)?.needs_owner, resolved_at: byId.get(`spec:${REPO}#10:1`)?.resolved_at }, { needs_owner: false, resolved_at: "2026-12-08T12:00:00Z" }, text);
  }
});

test("R2: paginates all GitHub lists in budget and leaves prior cards unresolved on unread pages", async (t) => {
  const page1Issues = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, title: `Issue ${i + 1}`, state: "open", labels: [], created_at: "2026-12-08T08:00:00Z" }));
  const prior = {
    schema: "openwiz.feed.v1", read_at: "2026-12-08T18:00:00Z", budget: { used: 3, allowed: 40 }, unavailable: [],
    cards: [{ id: `blocker:${REPO}#1000`, kind: "blocker", needs_owner: true, title: "Old page-2 blocker", link: `https://github.com/${REPO}/issues/1000`, record: { repository: REPO, number: 1000, comment_id: null }, since: "2026-12-08T08:00:00Z", resolved_at: null }],
  };
  const unread = await runDirect(t, {
    [`repos/${REPO}/issues?state=open&per_page=100`]: { body: page1Issues },
    [`repos/${REPO}/issues/comments?per_page=100`]: { body: [] },
    [`repos/${REPO}/pulls?state=open&per_page=100`]: { body: [] },
  }, { prior, budget: 3 });
  assert.ok(unread.feed.unavailable.some((u) => u.source === `${REPO}:issues`));
  assert.deepEqual({ needs_owner: unread.byId.get(`blocker:${REPO}#1000`)?.needs_owner, resolved_at: unread.byId.get(`blocker:${REPO}#1000`)?.resolved_at }, { needs_owner: true, resolved_at: null });

  const page1Comments = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, issue_url: `https://api.github.com/repos/${REPO}/issues/1`, user: { login: "openwiz[bot]" }, created_at: "2026-12-08T09:00:00Z", body: "note" }));
  const page1Pulls = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, title: `Draft ${i + 1}`, state: "open", draft: true, merged_at: null, head: { sha: SHA }, base: { ref: "main" }, labels: [] }));
  const page1Blockers = Array.from({ length: 100 }, (_, i) => ({ number: i + 200, state: "closed", state_reason: "completed", labels: [] }));
  const page1Runs = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `other-${i}`, status: "in_progress", conclusion: null }));
  const paged = await runDirect(t, {
    [`repos/${REPO}/issues?state=open&per_page=100`]: { body: page1Issues, next: `repos/${REPO}/issues?state=open&per_page=100&page=2` },
    [`repos/${REPO}/issues?state=open&per_page=100&page=2`]: { body: [{ number: 1000, title: "Page-2 blocker", state: "open", labels: [{ name: "ready-for-human" }], created_at: "2026-12-08T08:00:00Z" }, { number: 1001, title: "Blocked on p2", state: "open", labels: [], created_at: "2026-12-08T08:00:00Z", issue_dependencies_summary: { blocked_by: 101 } }], next: null },
    [`repos/${REPO}/issues/comments?per_page=100`]: { body: page1Comments, next: `repos/${REPO}/issues/comments?per_page=100&page=2` },
    [`repos/${REPO}/issues/comments?per_page=100&page=2`]: { body: [{ id: 500, issue_url: `https://api.github.com/repos/${REPO}/issues/1000`, user: { login: "openwiz[bot]" }, created_at: "2026-12-08T09:30:00Z", body: "openwiz:key-needed v1\nkey: devin\n" }, { id: 501, issue_url: `https://api.github.com/repos/${REPO}/issues/101`, user: { login: "openwiz[bot]" }, created_at: "2026-12-08T09:31:00Z", body: `VERDICT: APPROVE at ${SHA}` }], next: null },
    [`repos/${REPO}/pulls?state=open&per_page=100`]: { body: page1Pulls, next: `repos/${REPO}/pulls?state=open&per_page=100&page=2` },
    [`repos/${REPO}/pulls?state=open&per_page=100&page=2`]: { body: [{ number: 101, title: "#99: page-2 PR", state: "open", draft: false, merged_at: null, head: { sha: SHA }, base: { ref: "main" }, labels: [] }], next: null },
    [`repos/${REPO}/issues/1001/dependencies/blocked_by?per_page=100`]: { body: page1Blockers, next: `repos/${REPO}/issues/1001/dependencies/blocked_by?per_page=100&page=2` },
    [`repos/${REPO}/issues/1001/dependencies/blocked_by?per_page=100&page=2`]: { body: [{ number: 999, state: "open", state_reason: null, labels: [] }], next: null },
    [`repos/${REPO}/rules/branches/main?per_page=100`]: { body: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "wizbar-checks" }] } }], next: null },
    [`repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: { body: { total_count: 101, check_runs: page1Runs }, next: `repos/${REPO}/commits/${SHA}/check-runs?per_page=100&page=2` },
    [`repos/${REPO}/commits/${SHA}/check-runs?per_page=100&page=2`]: { body: { total_count: 101, check_runs: [{ id: 101, name: "wizbar-checks", status: "completed", conclusion: "success" }] }, next: null },
  }, { prior });
  assert.equal(paged.feed.budget.used, 11);
  assert.equal(paged.byId.get(`blocker:${REPO}#1000`)?.resolved_at, null);
  assert.equal(paged.byId.get(`blocker:${REPO}#1001`)?.needs_owner, false);
  assert.equal(paged.byId.get(`key:${REPO}#1000:500`)?.needs_owner, true);
  assert.equal(paged.byId.get(`pr:${REPO}#101@${SHA}`)?.needs_owner, true);
  const linkSb = makeSandbox(t, [
    apiEntry(`repos/${REPO}/issues?state=open&per_page=100`, [{ number: 1, title: "P1", state: "open", labels: [], created_at: "2026-11-28T08:00:00Z" }], 0, "", `Link: <https://api.github.com/repos/${REPO}/issues?state=open&per_page=100&after=syn&page=2>; rel="next"`),
    apiEntry(`repos/${REPO}/issues?state=open&per_page=100&after=syn&page=2`, [{ number: 2, title: "P2 blocker", state: "open", labels: [{ name: "ready-for-human" }], created_at: "2026-11-28T08:01:00Z" }], 0, "", 'ETag: "syn"'),
    apiEntry(`repos/${REPO}/issues/comments?per_page=100`, [], 0, "", 'ETag: "syn"'),
    apiEntry(`repos/${REPO}/pulls?state=open&per_page=100`, [], 0, "", 'ETag: "syn"'),
  ]);
  assert.equal(linkSb.run().status, 0);
  assert.equal(linkSb.readFeed().cards.some((c) => c.id === `blocker:${REPO}#2`), true);
});
test("R3: setting-proposal resolves only on owner answer or record-author owner answered: yes|no", async (t) => {
  const issue = { number: 30, title: "0.2.0 T4: proposal host", state: "open", labels: [{ name: "ready-for-agent" }], created_at: "2026-12-08T08:00:00Z" };
  const proposal = { id: 10, issue_url: `https://api.github.com/repos/${REPO}/issues/30`, user: { login: "openwiz[bot]" }, created_at: "2026-12-08T09:00:00Z", body: "openwiz:setting-proposal v1\npath: roles.builder.effort\ncurrent: medium\nproposed: high\nreason: Two builds stalled.\nrole: orchestrator\n" };
  for (const [login, body, resolved] of [
    ["openwiz[bot]", "Yes, I'll take the ticket.", false], ["openwiz[bot]", "Approved for next sprint.", false],
    ["syn-owner", "Wait a second.\nYes?", false], ["untrusted-user", "owner answered: yes", false],
    ["openwiz[bot]", "owner answered: yes", true], ["openwiz[bot]", "owner answered: no", true], ["syn-owner", "Yes", true],
  ]) {
    const { byId } = await runDirect(t, { [`repos/${REPO}/issues?state=open&per_page=100`]: { body: [issue] }, [`repos/${REPO}/issues/comments?per_page=100`]: { body: [proposal, { id: 11, issue_url: `https://api.github.com/repos/${REPO}/issues/30`, user: { login }, created_at: "2026-12-08T10:00:00Z", body }] }, [`repos/${REPO}/pulls?state=open&per_page=100`]: { body: [] } });
    assert.deepEqual({ needs_owner: byId.get(`setting:${REPO}#30:10`)?.needs_owner, resolved_at: byId.get(`setting:${REPO}#30:10`)?.resolved_at }, resolved ? { needs_owner: false, resolved_at: "2026-12-08T10:00:00Z" } : { needs_owner: true, resolved_at: null }, `${login}: ${body}`);
  }
});
test("R4: pr-ready-to-merge requires green ruleset checks and fails closed on missing or failed ruleset", async (t) => {
  const pr = { number: 42, title: "#41: ready PR", state: "open", draft: false, merged_at: null, head: { sha: SHA }, base: { ref: "main" }, labels: [] };
  const approve = { id: 20, issue_url: `https://api.github.com/repos/${REPO}/issues/42`, user: { login: "openwiz[bot]" }, created_at: "2026-12-08T09:15:00Z", body: `VERDICT: APPROVE at ${SHA}` };
  const base = { [`repos/${REPO}/issues?state=open&per_page=100`]: { body: [] }, [`repos/${REPO}/issues/comments?per_page=100`]: { body: [approve] }, [`repos/${REPO}/pulls?state=open&per_page=100`]: { body: [pr] } };
  const rule = (names) => [{ type: "required_status_checks", parameters: { required_status_checks: names.map((context) => ({ context })) } }];
  const green = await runDirect(t, { ...base, [`repos/${REPO}/rules/branches/main?per_page=100`]: { body: rule(["wizbar-checks"]) }, [`repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: { body: { check_runs: [{ id: 1, name: "wizbar-checks", status: "completed", conclusion: "failure", started_at: "2026-12-08T09:18:00Z" }, { id: 2, name: "wizbar-checks", status: "completed", conclusion: "success", started_at: "2026-12-08T09:20:00Z" }, { id: 3, name: "t3-checks", status: "in_progress", conclusion: null }] } } });
  assert.equal(green.byId.get(`pr:${REPO}#42@${SHA}`)?.needs_owner, true);
  const rerunFail = await runDirect(t, { ...base, [`repos/${REPO}/rules/branches/main?per_page=100`]: { body: rule(["wizbar-checks"]) }, [`repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: { body: { check_runs: [{ id: 1, name: "wizbar-checks", status: "completed", conclusion: "success", started_at: "2026-12-08T09:18:00Z" }, { id: 2, name: "wizbar-checks", status: "completed", conclusion: "failure", started_at: "2026-12-08T09:20:00Z" }] } } });
  assert.equal(rerunFail.byId.has(`pr:${REPO}#42@${SHA}`), false);
  const missingReq = await runDirect(t, { ...base, [`repos/${REPO}/rules/branches/main?per_page=100`]: { body: rule(["wizbar-checks", "privacy"]) }, [`repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: { body: { check_runs: [{ id: 1, name: "wizbar-checks", status: "completed", conclusion: "success" }, { id: 2, name: "privacy", status: "in_progress", conclusion: null }] } } });
  assert.equal(missingReq.byId.has(`pr:${REPO}#42@${SHA}`), false);
  const failedRules = await runDirect(t, { ...base, [`repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: { body: { check_runs: [{ id: 1, name: "wizbar-checks", status: "completed", conclusion: "success" }] } } });
  assert.equal(failedRules.byId.has(`pr:${REPO}#42@${SHA}`), false);
  assert.ok(failedRules.feed.unavailable.some((u) => u.source === `${REPO}:rules:main`));
});
