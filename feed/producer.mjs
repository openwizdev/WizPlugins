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

function normalizeNextEndpoint(raw) {
  if (typeof raw !== "string") return null;
  let ep = raw.trim();
  if (ep.startsWith("https://api.github.com/")) ep = ep.slice("https://api.github.com/".length);
  if (!ep || ep.includes("://") || ep.startsWith("/") || ep.startsWith("-") || /\s/.test(ep)) return null;
  return ep;
}

function parseHttpResponse(stdout) {
  let rest = stdout;
  let head = null;
  while (rest.startsWith("HTTP/")) {
    const split = rest.search(/\r?\n\r?\n/);
    if (split < 0) return { ok: false, reason: "invalid response from GitHub" };
    head = rest.slice(0, split);
    rest = rest.slice(split).replace(/^\r?\n\r?\n/, "");
  }
  if (head !== null) {
    const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(head)?.[1]);
    if (!Number.isInteger(status) || status < 200 || status >= 300) {
      return { ok: false, reason: "GitHub read failed" };
    }
    try {
      const linkHeader = /^link:\s*(.*)$/im.exec(head)?.[1] ?? "";
      const nextMatch = /<([^>]+)>;\s*rel="next"/i.exec(linkHeader);
      const next = nextMatch ? normalizeNextEndpoint(nextMatch[1]) : null;
      if (nextMatch && !next) return { ok: false, reason: "invalid pagination link" };
      return { ok: true, body: JSON.parse(rest), next };
    } catch {
      return { ok: false, reason: "invalid JSON response from GitHub" };
    }
  }
  try {
    return { ok: true, body: JSON.parse(stdout), next: undefined };
  } catch {
    return { ok: false, reason: "invalid JSON response from GitHub" };
  }
}

function withPageParam(endpoint, page) {
  const base = endpoint.replace(/([?&])page=\d+(&|$)/, (_, sep, tail) => (tail ? sep : ""));
  return `${base}${base.includes("?") ? "&" : "?"}page=${page}`;
}

function ghGet(ghPath, endpoint) {
  return new Promise((resolve) => {
    execFile(
      ghPath,
      ["api", "--method", "GET", "--include", endpoint],
      { timeout: PER_CALL_TIMEOUT_MS, maxBuffer: MAX_BUFFER },
      (error, stdout) => {
        if (error) {
          const reason = error.killed ? "request timed out" : error.code === "ENOENT" ? "gh CLI not found" : "GitHub read failed";
          resolve({ ok: false, reason });
          return;
        }
        resolve(parseHttpResponse(stdout));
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

function firstNonEmptyLine(body) {
  if (typeof body !== "string") return "";
  for (const line of body.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function isOwnerDecision(body) {
  const line = firstNonEmptyLine(body);
  if (!line || line.includes("?")) return false;
  if (/^\*\*(?:Spec confirmed|Plan graph approved|Approved on its own|Spec declined|Plan graph declined) by\b/i.test(line)) {
    return true;
  }
  return /^(?:approved?|confirm(?:ed)?(?:\s+spec)?|declined?|rejected?)(?:\s+#[1-9][0-9]*)?(?:$|[.,!:;—-](?:\s|$)|\s+(?:as|for|with|the|this|spec|plan|on)\b)/i.test(line);
}

function isRecordedProposalAnswer(body) {
  const line = firstNonEmptyLine(body);
  if (!line || line.includes("?")) return false;
  return /^owner answered:\s*(?:yes|no)(?:$|[.,!:;—-](?:\s|$))/i.test(line);
}

function isOwnerProposalAnswer(body) {
  if (isRecordedProposalAnswer(body)) return true;
  const line = firstNonEmptyLine(body);
  if (!line || line.includes("?")) return false;
  return /^(?:yes|no|approved?|declined?)(?:$|[.,!:;—-](?:\s|$))/i.test(line);
}

function isDriverDismissal(body) {
  const line = firstNonEmptyLine(body);
  if (!line || line.includes("?")) return false;
  return /^(?:dismiss(?:ed)?|declined?|no(?:\s+thanks)?)(?:$|[.,!:;—-](?:\s|$))/i.test(line);
}

function latestApproveForHead(comments, sha, authors) {
  let approvedAt = null;
  for (const c of comments) {
    const login = String(c?.user?.login ?? "").toLowerCase();
    if (!authors.has(login) || typeof c?.body !== "string") continue;
    const text = c.body;
    const line = firstNonEmptyLine(text);
    const hasApprove = /^(?:verdict:\s*)?approve\b/i.test(line);
    const hasChanges = /^(?:verdict:\s*)?changes\b/i.test(line);
    if (!text.includes(sha)) continue;
    if (hasApprove && !hasChanges) approvedAt = normalizeUtc(c.created_at) ?? approvedAt;
    else if (hasChanges) approvedAt = null;
  }
  return approvedAt;
}

function requiredChecksFromRules(rules) {
  const names = new Set();
  for (const rule of rules) {
    if (rule?.type !== "required_status_checks") continue;
    const checks = rule?.parameters?.required_status_checks;
    if (!Array.isArray(checks)) continue;
    for (const item of checks) {
      if (typeof item?.context === "string" && item.context.trim() !== "") {
        names.add(item.context.trim());
      }
    }
  }
  return [...names];
}

function latestCheckRunByName(runs) {
  const latest = new Map();
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    const name = typeof run?.name === "string" ? run.name : "";
    if (!name) continue;
    const prev = latest.get(name);
    const started = typeof run.started_at === "string" ? run.started_at : "";
    const id = Number.isInteger(run.id) ? run.id : i;
    if (!prev || started > prev.started || (started === prev.started && id >= prev.id)) {
      latest.set(name, { run, started, id });
    }
  }
  return latest;
}

function requiredChecksGreen(runs, requiredNames) {
  const latest = latestCheckRunByName(runs);
  if (requiredNames.length > 0) {
    return requiredNames.every((name) => {
      const entry = latest.get(name);
      return entry?.run?.status === "completed" && entry?.run?.conclusion === "success";
    });
  }
  return latest.size > 0 && [...latest.values()].every(
    ({ run }) => run?.status === "completed" && run?.conclusion === "success",
  );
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
  const priorPath = options.outputPath ?? (options.home ? path.join(options.home, ".openwiz", "feed.v1.json") : null);
  const priorFeed = priorPath ? await readOptionalJson(priorPath) : null;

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

  async function budgetedGetPages(source, firstEndpoint, extract = (body) => ({ items: Array.isArray(body) ? body : null, total: null })) {
    const all = [];
    const visited = new Set();
    let endpoint = firstEndpoint;
    let pageNum = 1;
    while (endpoint) {
      if (visited.has(endpoint)) {
        addUnavailable(source, "pagination loop detected");
        return { items: all, complete: false };
      }
      visited.add(endpoint);
      if (used >= allowed) {
        addUnavailable(source, "request budget exhausted");
        return { items: all, complete: false };
      }
      used += 1;
      const res = await request(endpoint);
      if (!res.ok) {
        addUnavailable(source, res.reason);
        return { items: all, complete: false };
      }
      const { items, total } = extract(res.body);
      if (!Array.isArray(items)) {
        addUnavailable(source, "unexpected response shape from GitHub");
        return { items: all, complete: false };
      }
      all.push(...items);
      if (typeof res.next === "string" && res.next.length > 0) {
        const nextEp = normalizeNextEndpoint(res.next);
        if (!nextEp) {
          addUnavailable(source, "invalid pagination link");
          return { items: all, complete: false };
        }
        endpoint = nextEp;
        pageNum += 1;
      } else if (res.next === null) {
        if (Number.isInteger(total) && all.length < total && items.length > 0) {
          pageNum += 1;
          endpoint = withPageParam(firstEndpoint, pageNum);
        } else {
          endpoint = null;
        }
      } else if (items.length >= 100 || (Number.isInteger(total) && all.length < total && items.length > 0)) {
        pageNum += 1;
        endpoint = withPageParam(firstEndpoint, pageNum);
      } else {
        endpoint = null;
      }
    }
    return { items: all, complete: true };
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

    const issuesResult = await budgetedGetPages(`${repo}:issues`, `repos/${repo}/issues?state=open&per_page=100`);
    const commentsResult = await budgetedGetPages(`${repo}:comments`, `repos/${repo}/issues/comments?per_page=100`);
    const pullsResult = await budgetedGetPages(`${repo}:pulls`, `repos/${repo}/pulls?state=open&per_page=100`);
    if (!issuesResult.complete || !commentsResult.complete || !pullsResult.complete) repoHadFailure.add(repo);

    const openIssues = issuesResult.items.filter((i) => !i?.pull_request);
    const openPulls = pullsResult.items;
    const issueByNumber = new Map(openIssues.map((i) => [Number(i.number), i]));
    const pullByNumber = new Map(openPulls.map((p) => [Number(p.number), p]));

    const commentsByIssue = new Map();
    const sorted = [...commentsResult.items].sort((a, b) => Number(a?.id ?? 0) - Number(b?.id ?? 0));
    for (const c of sorted) {
      const num = issueNumberFromUrl(c?.issue_url);
      if (!num || !Number.isInteger(c?.id) || c.id < 1) continue;
      if (!commentsByIssue.has(num)) commentsByIssue.set(num, []);
      commentsByIssue.get(num).push(c);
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
          const blockersResult = await budgetedGetPages(`${repo}:blockers#${num}`, `repos/${repo}/issues/${num}/dependencies/blocked_by?per_page=100`);
          if (!blockersResult.complete) repoHadFailure.add(repo);
          for (const b of blockersResult.items) {
            const completed = b?.state === "closed" && b?.state_reason === "completed";
            if (!completed) {
              hasUncompletedBlocker = true;
              if (b?.state === "open" && labelNames(b).has("ready-for-human")) blockerWaitsOnOwner = true;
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
          const answer = comments.find((r) => {
            if (Number(r.id) <= Number(c.id)) return false;
            const replyLogin = String(r?.user?.login ?? "").toLowerCase();
            if (replyLogin === owner) return isOwnerProposalAnswer(r.body);
            return authors.has(replyLogin) && isRecordedProposalAnswer(r.body);
          });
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

    const branchRulesCache = new Map();
    for (const pr of openPulls) {
      const num = Number(pr.number);
      const sha = String(pr?.head?.sha ?? "");
      if (pr.draft || pr.merged_at || !SHA_RE.test(sha)) continue;
      if (labelNames(pr).has("standing-merge-grant")) continue;
      const comments = commentsByIssue.get(num) ?? [];
      const approvedAt = latestApproveForHead(comments, sha, authors);
      if (!approvedAt) continue;
      const baseRef = typeof pr?.base?.ref === "string" && pr.base.ref.trim() ? pr.base.ref.trim() : "main";
      let rulesResult = branchRulesCache.get(baseRef);
      if (!rulesResult) {
        rulesResult = await budgetedGetPages(`${repo}:rules:${baseRef}`, `repos/${repo}/rules/branches/${encodeURIComponent(baseRef)}?per_page=100`);
        branchRulesCache.set(baseRef, rulesResult);
      }
      if (!rulesResult.complete) {
        repoHadFailure.add(repo);
        continue;
      }
      const checksResult = await budgetedGetPages(
        `${repo}:checks#${num}`,
        `repos/${repo}/commits/${sha}/check-runs?per_page=100`,
        (body) => ({
          items: Array.isArray(body?.check_runs) ? body.check_runs : null,
          total: Number.isInteger(body?.total_count) ? body.total_count : null,
        }),
      );
      if (!checksResult.complete) {
        repoHadFailure.add(repo);
        continue;
      }
      const requiredNames = requiredChecksFromRules(rulesResult.items);
      if (!requiredChecksGreen(checksResult.items, requiredNames)) continue;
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
      if (!readRepos.has(repo) || prev.resolved_at !== null) continue;
      if (repoHadFailure.has(repo)) {
        pushCard(prev);
      } else {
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
