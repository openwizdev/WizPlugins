#!/usr/bin/env node
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { publishFeed } from "./publish.mjs";
import {
  REPO_RE,
  isSingleLine,
  normalizeUtc,
  parseCommentForm,
  parseStatusNote,
  sanitizeCard,
  validateFeed,
} from "./schema.mjs";

export const DEFAULT_BUDGET = 40;
const PER_CALL_TIMEOUT_MS = 15_000;
const MAX_BUFFER = 16 * 1024 * 1024;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const SHA_RE = /^[0-9a-f]{40}$/;

function ghGet(ghPath, endpoint) {
  return new Promise((resolve) => {
    execFile(
      ghPath,
      ["api", "--method", "GET", endpoint],
      { timeout: PER_CALL_TIMEOUT_MS, maxBuffer: MAX_BUFFER },
      (error, stdout) => {
        if (error) {
          const reason = error.killed ? "request timed out" : error.code === "ENOENT" ? "gh CLI not found" : "GitHub read failed";
          resolve({ ok: false, reason });
          return;
        }
        try {
          resolve({ ok: true, body: JSON.parse(stdout) });
        } catch {
          resolve({ ok: false, reason: "invalid JSON response from GitHub" });
        }
      },
    );
  });
}

function issueNumberFromUrl(url) {
  const m = /\/issues\/([1-9][0-9]*)$/.exec(String(url ?? ""));
  return m ? Number(m[1]) : null;
}

function labelNames(issue) {
  return new Set((Array.isArray(issue?.labels) ? issue.labels : []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean));
}

function isSpecApprovalRequest(body) {
  if (typeof body !== "string") return false;
  const fence = /```json\r?\n([\s\S]*?)\r?\n```/.exec(body);
  if (fence) {
    try {
      const parsed = JSON.parse(fence[1]);
      if (parsed?.schema === "openwiz.decisions.v1" && ["spec_confirmation", "plan_approval", "grill_confirmation", "grill_round"].includes(parsed?.kind)) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return /^##\s+Approval request\b/im.test(body);
}

function isOwnerDecision(body) {
  if (typeof body !== "string") return false;
  return /\b(?:approved|declined|rejected|hold|go)\b/i.test(body);
}

function isProposalAnswer(body) {
  if (typeof body !== "string") return false;
  return /^(?:yes|no|approved|declined|owner answered:\s*(?:yes|no))\b/im.test(body.trim());
}

function isDriverDismissal(body) {
  if (typeof body !== "string") return false;
  return /^(?:dismiss|dismissed|no|decline|declined)\b/im.test(body.trim());
}

function latestApproveForHead(comments, sha, authors) {
  let approvedAt = null;
  for (const c of comments) {
    const login = String(c?.user?.login ?? "").toLowerCase();
    if (!authors.has(login) || typeof c?.body !== "string") continue;
    const text = c.body;
    const hasApprove = /\bVerdict:\s*APPROVE\b/i.test(text) || /^APPROVE\b/im.test(text);
    const hasChanges = /\bVerdict:\s*CHANGES\b/i.test(text) || /^CHANGES\b/im.test(text);
    if (!text.includes(sha)) continue;
    if (hasApprove && !hasChanges) approvedAt = normalizeUtc(c.created_at) ?? approvedAt;
    else if (hasChanges) approvedAt = null;
  }
  return approvedAt;
}

async function readOptionalJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

function clampSince(candidate, readAt) {
  const ts = normalizeUtc(candidate);
  if (!ts) return readAt;
  return ts <= readAt ? ts : readAt;
}

function clampResolved(candidate, since, readAt) {
  const ts = normalizeUtc(candidate) ?? readAt;
  if (ts < since) return since;
  return ts > readAt ? readAt : ts;
}

export async function produceFeed(options) {
  const readAt = normalizeUtc(options.now ?? new Date().toISOString()) ?? new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const allowed = options.budget ?? DEFAULT_BUDGET;
  const ghPath = options.gh ?? "gh";
  const request = options.request ?? ((endpoint) => ghGet(ghPath, endpoint));
  const settings = await readOptionalJson(options.settingsPath ?? path.join(options.home, ".openwiz", "settings.json"));
  const priorFeed = await readOptionalJson(options.outputPath);

  let used = 0;
  const unavailable = [];
  const rawCards = [];
  const seenCardIds = new Set();

  function addUnavailable(source, reason) {
    const cleanSource = isSingleLine(source, 240) ? source : "source";
    const cleanReason = isSingleLine(reason, 240) ? reason : "source unavailable";
    if (!unavailable.some((u) => u.source === cleanSource && u.reason === cleanReason)) {
      unavailable.push({ source: cleanSource, reason: cleanReason });
    }
  }

  async function budgetedGet(source, endpoint) {
    if (used >= allowed) {
      addUnavailable(source, "request budget exhausted");
      return null;
    }
    used += 1;
    const res = await request(endpoint);
    if (!res.ok) {
      addUnavailable(source, res.reason);
      return null;
    }
    return res.body;
  }

  function pushCard(card) {
    if (seenCardIds.has(card.id)) return;
    const { card: clean, unavailable: dropReason } = sanitizeCard(card, readAt);
    if (clean) {
      seenCardIds.add(clean.id);
      rawCards.push(clean);
    } else if (dropReason) {
      addUnavailable(dropReason.source, dropReason.reason);
    }
  }

  const readRepos = new Set();
  const repoHadFailure = new Set();

  for (const repo of options.repositories) {
    readRepos.add(repo);
    const defaultOwner = repo.split("/")[0].toLowerCase();
    const owner = (options.owner ?? defaultOwner).toLowerCase();
    const authors = new Set(
      (options.authors && options.authors.length > 0 ? options.authors : [owner, "openwiz[bot]"]).map((a) => a.toLowerCase()),
    );
    addUnavailable(`${repo}:release`, "release feed source unavailable in v1");

    const issuesRaw = await budgetedGet(`${repo}:issues`, `repos/${repo}/issues?state=open&per_page=100`);
    const commentsRaw = await budgetedGet(`${repo}:comments`, `repos/${repo}/issues/comments?per_page=100`);
    const pullsRaw = await budgetedGet(`${repo}:pulls`, `repos/${repo}/pulls?state=open&per_page=100`);
    if (issuesRaw === null || commentsRaw === null || pullsRaw === null) repoHadFailure.add(repo);

    const openIssues = Array.isArray(issuesRaw) ? issuesRaw.filter((i) => !i?.pull_request) : [];
    const openPulls = Array.isArray(pullsRaw) ? pullsRaw : [];
    const issueByNumber = new Map(openIssues.map((i) => [Number(i.number), i]));
    const pullByNumber = new Map(openPulls.map((p) => [Number(p.number), p]));

    const commentsByIssue = new Map();
    if (Array.isArray(commentsRaw)) {
      const sorted = [...commentsRaw].sort((a, b) => Number(a?.id ?? 0) - Number(b?.id ?? 0));
      for (const c of sorted) {
        const num = issueNumberFromUrl(c?.issue_url);
        if (!num || !Number.isInteger(c?.id) || c.id < 1) continue;
        if (!commentsByIssue.has(num)) commentsByIssue.set(num, []);
        commentsByIssue.get(num).push(c);
      }
    }

    for (const issue of openIssues) {
      const num = Number(issue.number);
      const labels = labelNames(issue);
      const comments = commentsByIssue.get(num) ?? [];
      const title = typeof issue.title === "string" && issue.title.trim() ? issue.title : `#${num}`;
      const isSpec = labels.has("spec") || /\bspec:/i.test(title);

      if (isSpec) {
        let latestReq = null;
        for (const c of comments) {
          if (authors.has(String(c?.user?.login ?? "").toLowerCase()) && isSpecApprovalRequest(c.body)) latestReq = c;
        }
        if (latestReq) {
          const since = clampSince(latestReq.created_at, readAt);
          const decision = comments.find(
            (c) => Number(c.id) > Number(latestReq.id) && String(c?.user?.login ?? "").toLowerCase() === owner && isOwnerDecision(c.body),
          );
          pushCard({
            id: `spec:${repo}#${num}:${latestReq.id}`,
            kind: "spec-to-approve",
            needs_owner: !decision,
            title,
            link: `https://github.com/${repo}/issues/${num}#issuecomment-${latestReq.id}`,
            record: { repository: repo, number: num, comment_id: Number(latestReq.id) },
            since,
            resolved_at: decision ? clampResolved(decision.created_at, since, readAt) : null,
          });
        }
      } else {
        const hasOwnerLabel = labels.has("ready-for-human") || labels.has("needs-info");
        const depCount = Number(issue?.issue_dependencies_summary?.blocked_by ?? 0);
        let hasUncompletedBlocker = false;
        let blockerWaitsOnOwner = false;
        if (depCount > 0) {
          const blockers = await budgetedGet(`${repo}:blockers#${num}`, `repos/${repo}/issues/${num}/dependencies/blocked_by?per_page=100`);
          if (blockers === null) {
            repoHadFailure.add(repo);
          } else if (Array.isArray(blockers)) {
            for (const b of blockers) {
              const completed = b?.state === "closed" && b?.state_reason === "completed";
              if (!completed) {
                hasUncompletedBlocker = true;
                if (b?.state === "open" && labelNames(b).has("ready-for-human")) blockerWaitsOnOwner = true;
              }
            }
          }
        }
        if (hasOwnerLabel || hasUncompletedBlocker) {
          pushCard({
            id: `blocker:${repo}#${num}`,
            kind: "blocker",
            needs_owner: hasOwnerLabel || blockerWaitsOnOwner,
            title,
            link: `https://github.com/${repo}/issues/${num}`,
            record: { repository: repo, number: num, comment_id: null },
            since: clampSince(issue.created_at, readAt),
            resolved_at: null,
          });
        }
      }
    }

    for (const [num, comments] of commentsByIssue.entries()) {
      const issue = issueByNumber.get(num);
      const pull = pullByNumber.get(num);
      const subject = issue ?? pull;
      if (!subject) continue;
      const isPull = !issue && Boolean(pull);
      const title = typeof subject.title === "string" && subject.title.trim() ? subject.title : `#${num}`;
      const baseLink = `https://github.com/${repo}/${isPull ? "pull" : "issues"}/${num}`;

      const statusByAgent = new Map();
      for (const c of comments) {
        const login = String(c?.user?.login ?? "").toLowerCase();
        if (!authors.has(login)) continue;
        const since = clampSince(c.created_at, readAt);
        const link = `${baseLink}#issuecomment-${c.id}`;
        const statusNote = parseStatusNote(c.body);
        if (statusNote) {
          const prev = statusByAgent.get(statusNote.agent);
          if (statusNote.state === "asking") {
            statusByAgent.set(statusNote.agent, { comment: c, resolvedAt: null });
          } else if (prev && prev.resolvedAt === null) {
            prev.resolvedAt = clampResolved(c.created_at, clampSince(prev.comment.created_at, readAt), readAt);
          }
          continue;
        }
        const form = parseCommentForm(c.body);
        if (!form) continue;
        if (form.kind === "key-needed") {
          const setAt = normalizeUtc(settings?.keys?.[form.fields.key]?.set_at);
          const resolvedAt = setAt && setAt >= since ? clampResolved(setAt, since, readAt) : null;
          pushCard({
            id: `key:${repo}#${num}:${c.id}`,
            kind: "key-needed",
            needs_owner: resolvedAt === null,
            title,
            link,
            record: { repository: repo, number: num, comment_id: Number(c.id) },
            since,
            resolved_at: resolvedAt,
          });
        } else if (form.kind === "setting-proposal") {
          const answer = comments.find(
            (r) => Number(r.id) > Number(c.id)
              && (String(r?.user?.login ?? "").toLowerCase() === owner || authors.has(String(r?.user?.login ?? "").toLowerCase()))
              && isProposalAnswer(r.body),
          );
          const resolvedAt = answer ? clampResolved(answer.created_at, since, readAt) : null;
          pushCard({
            id: `setting:${repo}#${num}:${c.id}`,
            kind: "setting-proposal",
            needs_owner: resolvedAt === null,
            title,
            link,
            record: { repository: repo, number: num, comment_id: Number(c.id) },
            since,
            resolved_at: resolvedAt,
          });
        } else if (form.kind === "quota-switch") {
          const resetsAt = form.fields.resets_at;
          const resolvedAt = readAt >= resetsAt ? clampResolved(resetsAt, since, readAt) : null;
          pushCard({
            id: `quota:${repo}#${num}:${c.id}`,
            kind: "quota-switch",
            needs_owner: false,
            title,
            link,
            record: { repository: repo, number: num, comment_id: Number(c.id) },
            since,
            resolved_at: resolvedAt,
          });
        } else if (form.kind === "driver-suggestion") {
          const enabled = settings?.drivers?.[form.fields.driver] === true;
          const dismissed = comments.find(
            (r) => Number(r.id) > Number(c.id) && String(r?.user?.login ?? "").toLowerCase() === owner && isDriverDismissal(r.body),
          );
          const resolvedAt = enabled ? readAt : dismissed ? clampResolved(dismissed.created_at, since, readAt) : null;
          pushCard({
            id: `driver:${repo}#${num}:${c.id}`,
            kind: "driver-suggestion",
            needs_owner: false,
            title,
            link,
            record: { repository: repo, number: num, comment_id: Number(c.id) },
            since,
            resolved_at: resolvedAt,
          });
        }
      }
      for (const entry of statusByAgent.values()) {
        const c = entry.comment;
        pushCard({
          id: `blocker:${repo}#${num}:${c.id}`,
          kind: "blocker",
          needs_owner: entry.resolvedAt === null,
          title,
          link: `${baseLink}#issuecomment-${c.id}`,
          record: { repository: repo, number: num, comment_id: Number(c.id) },
          since: clampSince(c.created_at, readAt),
          resolved_at: entry.resolvedAt,
        });
      }
    }

    for (const pr of openPulls) {
      const num = Number(pr.number);
      const sha = String(pr?.head?.sha ?? "");
      if (pr.draft || pr.merged_at || !SHA_RE.test(sha)) continue;
      if (labelNames(pr).has("standing-merge-grant")) continue;
      const comments = commentsByIssue.get(num) ?? [];
      const approvedAt = latestApproveForHead(comments, sha, authors);
      if (!approvedAt) continue;
      const checks = await budgetedGet(`${repo}:checks#${num}`, `repos/${repo}/commits/${sha}/check-runs?per_page=100`);
      if (checks === null) {
        repoHadFailure.add(repo);
        continue;
      }
      const runs = Array.isArray(checks?.check_runs) ? checks.check_runs : [];
      const allGreen = runs.length > 0 && runs.every((r) => r?.status === "completed" && r?.conclusion === "success");
      if (!allGreen) continue;
      pushCard({
        id: `pr:${repo}#${num}@${sha}`,
        kind: "pr-ready-to-merge",
        needs_owner: true,
        title: typeof pr.title === "string" && pr.title.trim() ? pr.title : `#${num}`,
        link: `https://github.com/${repo}/pull/${num}`,
        record: { repository: repo, number: num, comment_id: null },
        since: clampSince(approvedAt, readAt),
        resolved_at: null,
      });
    }
  }

  if (priorFeed?.schema === "openwiz.feed.v1" && Array.isArray(priorFeed.cards)) {
    for (const prev of priorFeed.cards) {
      if (!prev?.id || seenCardIds.has(prev.id)) continue;
      const repo = prev?.record?.repository;
      if (!readRepos.has(repo) || repoHadFailure.has(repo)) continue;
      if (prev.resolved_at === null) {
        pushCard({ ...prev, needs_owner: false, resolved_at: clampResolved(readAt, prev.since, readAt) });
      }
    }
  }

  rawCards.sort((a, b) => a.id.localeCompare(b.id));
  const feed = {
    schema: "openwiz.feed.v1",
    read_at: readAt,
    budget: { used, allowed },
    cards: rawCards,
    unavailable,
  };
  const errors = validateFeed(feed);
  if (errors.length > 0) throw new Error(`produced invalid feed: ${errors.join("; ")}`);
  return feed;
}

export async function runOnce(options) {
  const outputPath = options.outputPath ?? path.join(options.home, ".openwiz", "feed.v1.json");
  const feed = await produceFeed({ ...options, outputPath });
  await publishFeed(outputPath, `${JSON.stringify(feed, null, 2)}\n`);
  return { outputPath, feed };
}

export function parseArgs(argv) {
  let once = false;
  let home = null;
  let outputPath = null;
  let settingsPath = null;
  let owner = null;
  let gh = "gh";
  let budget = DEFAULT_BUDGET;
  let now = null;
  const repositories = [];
  const authors = [];
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--once") {
      once = true;
      continue;
    }
    const val = argv[i + 1];
    if (val === undefined) return { ok: false, error: `missing value for ${flag}` };
    i += 1;
    if (flag === "--home" && val !== "") home = val;
    else if (flag === "--out" && val !== "") outputPath = val;
    else if (flag === "--settings" && val !== "") settingsPath = val;
    else if (flag === "--gh" && val !== "") gh = val;
    else if (flag === "--owner" && LOGIN_RE.test(val)) owner = val;
    else if (flag === "--author" && LOGIN_RE.test(val)) authors.push(val);
    else if (flag === "--repo" && REPO_RE.test(val)) {
      if (!repositories.includes(val)) repositories.push(val);
    }
    else if (flag === "--now" && normalizeUtc(val)) now = normalizeUtc(val);
    else if (flag === "--budget" && /^[1-9][0-9]*$/.test(val)) budget = Number(val);
    else return { ok: false, error: `invalid option ${flag}` };
  }
  if (!once) return { ok: false, error: "pass --once to run one feed refresh" };
  if (!home && !outputPath) return { ok: false, error: "pass --home <dir> or --out <file>" };
  if (repositories.length === 0) return { ok: false, error: "pass at least one --repo <owner/name>" };
  return { ok: true, options: { home: home ?? path.dirname(outputPath), outputPath, settingsPath, owner, authors, repositories, gh, budget, now } };
}

async function main(argv) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`feed-producer: ${parsed.error}\n`);
    process.exitCode = 2;
    return;
  }
  try {
    const { outputPath, feed } = await runOnce(parsed.options);
    process.stdout.write(`wrote ${outputPath}: ${feed.cards.length} cards, ${feed.budget.used}/${feed.budget.allowed} requests, ${feed.unavailable.length} unavailable\n`);
  } catch (error) {
    process.stderr.write(`feed-producer: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
