// Tracker producer (SR6 of openwizdev/OpenWiz#3844), to contracts/subscriber-requests.v1.md in openwizdev/OpenWiz.
// Reads only public GitHub records through the subscriber's own `gh`, GET only, within a fixed budget,
// and the installed `openwiz --version`; writes .openwiz/requests.v1.json atomically. Never writes to GitHub.
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { publishFeed } from "../feed/publish.mjs";
import { createBudgetedReader, parseFleetSettings } from "../states/github.mjs";

const execFileAsync = promisify(execFile);
const SCHEMA = "openwiz.subscriber-requests.v1";
const SCOPE = ["openwizdev/openwiz", "openwizdev/wizskills", "openwizdev/wizmarket"];
const INSTALL_STREAM = "openwizdev/openwiz"; // `openwiz --version` is the kernel's release stream only.
const STAGES = ["submitted", "triaged", "building", "pull-request", "reviewed", "merged", "released", "working-on-install"];
const RE_MARKER = /\n\nOpenWiz subscriber request operation ([0-9a-f]{32})\n?$/;
const RE_SEMVER = /(?:^|[^0-9.])v?((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?)(?![0-9A-Za-z.-])/;
const RE_TAG = /^v?((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))$/;
const RE_SHA = /^[0-9a-f]{40}$/;
const RE_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const RE_CLOSES = /(?:^|\n)\s*(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+))?#([1-9][0-9]*)\b/gi;

export function computeEta({ position, merged, windowDays }) {
  if (!Number.isInteger(position) || position < 1) return { kind: "unavailable", reason: "unknown-position" };
  if (!Number.isInteger(merged) || merged < 0 || !(windowDays > 0)) return { kind: "unavailable", reason: "unknown-throughput" };
  if (merged === 0) return { kind: "unavailable", reason: "no-throughput" };
  return { kind: "estimate", position, merged, window_days: windowDays, days: (position * windowDays) / merged };
}

export function compareVersions(a, b) {
  const [ca, pa] = a.split(/-(.*)/s), [cb, pb] = b.split(/-(.*)/s);
  const x = ca.split(".").map(Number), y = cb.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  if (pa === pb) return 0;
  if (pa === undefined) return 1;
  if (pb === undefined) return -1;
  const ia = pa.split("."), ib = pb.split(".");
  for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
    if (ia[i] === undefined) return -1;
    if (ib[i] === undefined) return 1;
    const na = /^[0-9]+$/.test(ia[i]), nb = /^[0-9]+$/.test(ib[i]);
    if (ia[i] === ib[i]) continue;
    if (na && nb) return Number(ia[i]) < Number(ib[i]) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    return ia[i] < ib[i] ? -1 : 1;
  }
  return 0;
}

export function parseArgs(argv) {
  const out = { home: process.cwd(), login: null, repos: [], budget: 50, gh: "gh", openwiz: "openwiz", recordAuthors: null, deadlineMs: 120000 };
  const next = (i, flag) => { if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--home") out.home = next(i++, a);
    else if (a === "--login") out.login = next(i++, a);
    else if (a === "--repo") out.repos.push(next(i++, a).toLowerCase());
    else if (a === "--budget") out.budget = Number(next(i++, a));
    else if (a === "--gh") out.gh = next(i++, a);
    else if (a === "--openwiz") out.openwiz = next(i++, a);
    else if (a === "--record-author") (out.recordAuthors ||= []).push(next(i++, a));
    else if (a === "--deadline-ms") out.deadlineMs = Number(next(i++, a));
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!out.repos.every((r) => SCOPE.includes(r))) throw new Error(`--repo must be one of ${SCOPE.join(", ")}`);
  if (!out.repos.length) out.repos = [...SCOPE];
  if (!Number.isInteger(out.budget) || out.budget < 1) throw new Error("--budget must be a positive integer");
  if (!Number.isInteger(out.deadlineMs) || out.deadlineMs < 1) throw new Error("--deadline-ms must be a positive integer");
  if (!out.home) throw new Error("--home must be non-empty");
  return out;
}

// Every read is all-or-nothing: a failed or over-budget read throws, so the saved file is never replaced by a partial view.
function strictReader({ gh, budget, deadlineMs }) {
  const reader = createBudgetedReader({ gh, limit: budget, timeoutMs: Math.min(30000, deadlineMs) });
  const end = Date.now() + deadlineMs;
  const check = (res, what) => {
    if (res.ok) return res.data;
    throw new Error(res.source === "budget" ? `GitHub request budget reached reading ${what}.` : `${what} could not be read.`);
  };
  const guard = (what) => { if (Date.now() > end) throw new Error(`Run time budget reached before reading ${what}.`); };
  return {
    budget: reader.budget,
    async get(endpoint, what) { guard(what); return check(await reader.get(endpoint, { source: "github", reason: what }), what); },
    async maybe(endpoint, what) {
      guard(what);
      const res = await reader.get(endpoint, { source: "github", reason: what });
      if (res.source === "budget") check(res, what);
      return res.ok ? res.data : null;
    },
    async list(endpoint, what) { guard(what); const d = check(await reader.get(endpoint, { source: "github", reason: what }), what); if (!Array.isArray(d)) throw new Error(`${what} could not be read.`); return d; },
  };
}

const trusted = (authors) => { const set = new Set(authors.map((a) => a.toLowerCase())); return (c) => set.has(String(c?.user?.login || "").toLowerCase()); };

function triageVerdict(comment) {
  for (const m of String(comment.body || "").matchAll(/```json\n([\s\S]*?)\n```/g)) {
    try {
      const v = JSON.parse(m[1]);
      if (v?.schema === SCHEMA && v.record === "triage" && typeof v.verdict === "string") return v;
    } catch { /* not a verdict block */ }
  }
  return null;
}

function statusNote(comment) {
  const body = String(comment.body || "").replace(/\r\n/g, "\n");
  if (!body.startsWith("<!-- openwiz:status v1 -->\n")) return null;
  const f = Object.fromEntries(body.split("\n").slice(1).map((l) => l.match(/^([a-z]+): (.+)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));
  if (!["builder", "reviewer", "fleet"].includes(f.agent) || !f.harness || !f.step || !RE_TIME.test(f.time || "")) return null;
  return { id: comment.id, agent: f.agent, harness: f.harness, step: f.step, time: f.time };
}

function closes(body, prRepo, ticket) {
  for (const m of String(body || "").matchAll(RE_CLOSES)) if ((m[1] || prRepo).toLowerCase() === ticket.repo && Number(m[2]) === ticket.number) return true;
  return false;
}

async function readInstalledVersion(openwiz, timeoutMs) {
  try {
    const { stdout } = await execFileAsync(openwiz, ["--version"], { timeout: timeoutMs, maxBuffer: 64 * 1024 });
    return String(stdout).match(RE_SEMVER)?.[1] ?? null;
  } catch { return null; }
}

async function trackRequest(gh, isTrusted, repo, issue, installed) {
  const stages = [{ stage: "submitted", evidence: { issue: { repo, number: issue.number } } }];
  // `tracker` is the contract's closed record; `stages` lists each reached stage with its evidence for the timeline.
  const out = { schema: SCHEMA, record: "tracker", request: { repo, number: issue.number } };
  const finish = () => {
    // No public record attests a queue position yet, so the ETA is `unknown-position` (owner decision on #3855).
    const tracker = { ...out, stage: stages.at(-1).stage, evidence: stages.at(-1).evidence, eta: computeEta({ position: null }) };
    return { url: typeof issue.html_url === "string" ? issue.html_url : null, title: typeof issue.title === "string" ? issue.title : null, tracker, stages };
  };
  const comments = await gh.list(`repos/${repo}/issues/${issue.number}/comments?per_page=100`, `Request #${issue.number} comments`);
  const verdicts = comments.filter(isTrusted).map((c) => ({ c, v: triageVerdict(c) })).filter((x) => x.v);
  const latest = verdicts.at(-1);
  if (!latest) return finish();
  const ticket = latest.v.ticket;
  const ticketOk = ["approved", "market-item"].includes(latest.v.verdict) && SCOPE.includes(String(ticket?.repo)) && Number.isInteger(ticket?.number) && ticket.number > 0;
  stages.push({ stage: "triaged", evidence: { verdict_comment: latest.c.id, verdict: latest.v.verdict } });
  if (!ticketOk) return finish();
  const notes = (await gh.list(`repos/${ticket.repo}/issues/${ticket.number}/comments?per_page=100`, `Ticket #${ticket.number} comments`)).filter(isTrusted).map(statusNote).filter(Boolean);
  const builder = notes.filter((n) => n.agent === "builder").at(-1);
  const newest = [...notes].sort((a, b) => a.time.localeCompare(b.time)).at(-1);
  if (newest) out.activity = { agent: newest.agent, harness: newest.harness, step: newest.step, time: newest.time };
  if (!builder) return finish();
  stages.push({ stage: "building", evidence: { ticket: { repo: ticket.repo, number: ticket.number }, builder_status_comment: builder.id } });
  // The linked pull request: a scope-repository pull request that cross-references the ticket and closes it.
  const refs = (await gh.list(`repos/${ticket.repo}/issues/${ticket.number}/timeline?per_page=100`, `Ticket #${ticket.number} timeline`))
    .filter((e) => e?.event === "cross-referenced" && e.source?.issue?.pull_request && SCOPE.includes(String(e.source.issue.repository?.full_name || "").toLowerCase()))
    .map((e) => ({ repo: e.source.issue.repository.full_name.toLowerCase(), number: e.source.issue.number }));
  const prs = [];
  for (const ref of refs.filter((r, i) => refs.findIndex((s) => s.repo === r.repo && s.number === r.number) === i)) {
    const pr = await gh.get(`repos/${ref.repo}/pulls/${ref.number}`, `Pull request #${ref.number}`);
    if (closes(pr.body, ref.repo, ticket) && (pr.merged_at || pr.state === "open")) prs.push({ ...ref, pr });
  }
  const merged = prs.filter((p) => p.pr.merged_at), open = prs.filter((p) => !p.pr.merged_at);
  // Ambiguous links (two merged, or no merge and two open) select nothing rather than guess.
  const linked = merged.length === 1 ? merged[0] : merged.length === 0 && open.length === 1 ? open[0] : null;
  if (!linked) return finish();
  const { pr } = linked;
  const prRef = { repo: linked.repo, number: linked.number };
  stages.push({ stage: "pull-request", evidence: { pull_request: prRef } });
  const files = await gh.list(`repos/${linked.repo}/pulls/${linked.number}/files?per_page=100`, `Pull request #${linked.number} files`);
  if (typeof pr.title === "string" && pr.title.trim() && [pr.changed_files, pr.additions, pr.deletions].every((n) => Number.isInteger(n) && n >= 0)) {
    const top = files.filter((f) => typeof f?.filename === "string").sort((a, b) => (b.changes || 0) - (a.changes || 0)).slice(0, 3).map((f) => f.filename);
    out.diff = { title: pr.title, files_changed: pr.changed_files, additions: pr.additions, deletions: pr.deletions, top_files: top };
  }
  const head = pr.head?.sha;
  if (!RE_SHA.test(String(head))) return finish();
  const verdictsAtHead = (await gh.list(`repos/${linked.repo}/issues/${linked.number}/comments?per_page=100`, `Pull request #${linked.number} comments`))
    .filter(isTrusted).map((c) => ({ c, m: String(c.body || "").match(/^VERDICT: (APPROVE|CHANGES) at ([0-9a-f]{7,40})\b/) }))
    .filter((x) => x.m && head.startsWith(x.m[2]));
  const review = verdictsAtHead.at(-1);
  if (!review || review.m[1] !== "APPROVE") return finish();
  stages.push({ stage: "reviewed", evidence: { pull_request: prRef, head, review_comment: review.c.id } });
  if (!pr.merged_at || !RE_SHA.test(String(pr.merge_commit_sha))) return finish();
  const mergeCommit = pr.merge_commit_sha;
  stages.push({ stage: "merged", evidence: { pull_request: prRef, merge_commit: mergeCommit } });
  // The containing release: the lowest stable release published after the merge that compare proves contains it.
  const releases = (await gh.list(`repos/${linked.repo}/releases?per_page=100`, `Releases of ${linked.repo}`))
    .filter((r) => !r.draft && !r.prerelease && RE_TAG.test(String(r.tag_name)) && String(r.published_at || "") >= pr.merged_at)
    .map((r) => ({ tag: r.tag_name, version: r.tag_name.match(RE_TAG)[1] }))
    .sort((a, b) => compareVersions(a.version, b.version));
  let release = null;
  for (const r of releases.slice(0, 5)) {
    const cmp = await gh.get(`repos/${linked.repo}/compare/${mergeCommit}...${r.tag}`, `Release ${r.tag} containment`);
    if (cmp?.status === "ahead" || cmp?.status === "identical") { release = r; break; }
  }
  if (!release) return finish();
  stages.push({ stage: "released", evidence: { merge_commit: mergeCommit, version: release.version } });
  if (linked.repo === INSTALL_STREAM && installed && compareVersions(installed, release.version) >= 0) {
    stages.push({ stage: "working-on-install", evidence: { version: release.version, installed_version: installed } });
  }
  return finish();
}

export async function produceRequests({ home, login = null, repos = SCOPE, budget = 50, gh = "gh", openwiz = "openwiz", recordAuthors = null, deadlineMs = 120000, now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z") }) {
  const reader = strictReader({ gh, budget, deadlineMs });
  const who = login || (await reader.get("user", "The signed-in GitHub user")).login;
  if (typeof who !== "string" || !who) throw new Error("The signed-in GitHub user could not be read.");
  const installed = await readInstalledVersion(openwiz, Math.min(10000, deadlineMs));
  const byMarker = new Map();
  const authorsFor = new Map();
  for (const repo of repos) {
    let authors = recordAuthors;
    if (!authors) {
      const fm = await reader.maybe(`repos/${repo}/contents/docs/agents/fleet.md`, `Fleet settings of ${repo}`);
      if (!fm) {
        const tree = await reader.maybe(`repos/${repo}/git/trees/HEAD?recursive=1`, `Files of ${repo}`);
        const absent = tree?.truncated === false && Array.isArray(tree.tree) && !tree.tree.some((e) => e?.path === "docs/agents/fleet.md");
        if (absent) continue;
        throw new Error(`Fleet settings of ${repo} could not be read.`);
      }
      const parsed = typeof fm?.content === "string" ? parseFleetSettings(Buffer.from(fm.content, "base64").toString("utf8")) : { ok: false };
      if (!parsed.ok) throw new Error(`Record authors of ${repo} could not be read.`);
      authors = parsed.recordAuthors;
    }
    authorsFor.set(repo, trusted(authors));
    const issues = await reader.list(`repos/${repo}/issues?creator=${encodeURIComponent(who)}&state=all&per_page=100`, `Requests in ${repo}`);
    for (const issue of issues) {
      const marker = String(issue?.body || "").replace(/\r\n/g, "\n").match(RE_MARKER)?.[1];
      if (issue?.pull_request || !marker || !Number.isInteger(issue.number)) continue;
      const prev = byMarker.get(marker);
      const older = !prev || String(issue.created_at) < String(prev.issue.created_at) || (issue.created_at === prev.issue.created_at && issue.number < prev.issue.number);
      if (older) byMarker.set(marker, { repo, issue });
    }
  }
  const requests = [];
  for (const { repo, issue } of [...byMarker.values()].sort((a, b) => String(a.issue.created_at).localeCompare(String(b.issue.created_at)))) {
    requests.push(await trackRequest(reader, authorsFor.get(repo), repo, issue, installed));
  }
  const snapshot = { schema: SCHEMA, file: "requests.v1", read_at: now(), login: who, installed_version: installed, budget: reader.budget(), stages: STAGES, requests };
  await publishFeed(path.join(home, ".openwiz", "requests.v1.json"), `${JSON.stringify(snapshot, null, 2)}\n`);
  return snapshot;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const s = await produceRequests(parseArgs(process.argv.slice(2)));
    process.stdout.write(`wrote .openwiz/requests.v1.json (${s.requests.length} requests, ${s.budget.used}/${s.budget.limit} GitHub requests)\n`);
  } catch (error) {
    process.stderr.write(`requests: ${error.message} The saved file was left unchanged.\n`);
    process.exitCode = 1;
  }
}
