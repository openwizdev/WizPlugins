import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const FEED_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRODUCER = path.join(FEED_DIR, "producer.mjs");
const FAKE_GH = path.resolve(FEED_DIR, "../test-fixtures/feed/fake-gh.mjs");
const REPO = "syn-owner/syn-app";
const SHA = "1111111111111111111111111111111111111111";

function apiEntry(endpoint, body, status = 0, stderr = "") {
  return {
    args: ["api", "--method", "GET", endpoint],
    stdout: typeof body === "string" ? body : JSON.stringify(body),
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
    if (e.args[3] === `repos/${REPO}/issues/comments?per_page=100`) {
      const list = JSON.parse(e.stdout);
      list.push(
        { id: 3001, issue_url: `https://api.github.com/repos/${REPO}/issues/10`, user: { login: "syn-owner" }, created_at: "2026-11-28T10:10:00Z", body: "Approved." },
        { id: 3002, issue_url: `https://api.github.com/repos/${REPO}/issues/30`, user: { login: "syn-owner" }, created_at: "2026-11-28T10:11:00Z", body: "Yes" },
        { id: 3003, issue_url: `https://api.github.com/repos/${REPO}/issues/30`, user: { login: "openwiz[bot]" }, created_at: "2026-11-28T10:12:00Z", body: "<!-- openwiz:status v1 -->\nagent: builder\nstate: working\nstep: Resumed\n" },
      );
      return apiEntry(e.args[3], list);
    }
    if (e.args[3] === `repos/${REPO}/pulls?state=open&per_page=100`) return apiEntry(e.args[3], []);
    if (e.args[3] === `repos/${REPO}/issues/21/dependencies/blocked_by?per_page=100`) {
      return apiEntry(e.args[3], [{ number: 19, state: "closed", state_reason: "completed", labels: [] }]);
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
