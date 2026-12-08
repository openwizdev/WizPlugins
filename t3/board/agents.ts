import type { AgentRow, Board, ThreadRow } from "./board.ts";
import { esc } from "./rail.ts";

export interface Kit {
  link(url: string | null, text: string, cls?: string): string;
  section(key: string, title: string, body: string): string;
  ago(ms: number, now: number): string;
  reason(code: string): string;
}

const stateWords: Record<AgentRow["state"], string> = { working: "working", reviewing: "reviewing", "needs-you": "needs you", failed: "failed" };
const lookWords: Record<ThreadRow["look"], string> = { running: "working", "needs-you": "needs you", failed: "failed", idle: "idle" };

function agent(a: AgentRow, now: number, kit: Kit): string {
  const model = [a.harness, a.model].filter(Boolean).join(" · ");
  return `<li class="agent ${a.state}"><i class="mark"></i><div>${kit.link(a.url, a.label, "name")}`
    + `<span class="meta">${stateWords[a.state]}${model ? ` · ${esc(model)}` : ""} · ${a.where === "t3" ? "T3" : "GitHub"} · ${kit.ago(a.updatedAt, now)}</span></div></li>`;
}

function thread(t: ThreadRow, now: number, kit: Kit): string {
  return `<li class="thread ${t.look}"><i class="mark"></i><div><span class="name">${esc(t.title)}</span>`
    + `<span class="meta">${lookWords[t.look]}${t.model ? ` · ${esc(t.model)}` : ""} · ${kit.ago(t.updatedAt, now)}</span></div></li>`;
}

const threads = (rows: readonly ThreadRow[], now: number, kit: Kit) => `<ul>${rows.map((t) => thread(t, now, kit)).join("")}</ul>`;
const t3Unavailable = (reason: string) => `<p class="unavailable">T3 threads unavailable: ${esc(reason)}</p>`;

export const waitingCount = (t3: Board["t3"] | undefined) => (t3?.status === "ready" ? t3.needsYou.length : null);

export function waitingThreads(t3: Board["t3"] | undefined, now: number, kit: Kit): string {
  if (!t3 || t3.status === "off") return "";
  if (t3.status === "unavailable") return kit.section("needs-you-threads", "Threads", t3Unavailable(t3.reason));
  const rows = t3.needsYou;
  return kit.section("needs-you-threads", `Threads ${rows.length}`,
    rows.length === 0 ? `<p class="meta">No thread is waiting on you.</p>` : threads(rows, now, kit));
}

export function agentsView(board: Board, kit: Kit): string {
  const { now, t3 } = board;
  const out: string[] = [];
  if (t3.status === "unavailable") out.push(t3Unavailable(t3.reason));
  if (board.agents.status === "unavailable") out.push(`<p class="unavailable">GitHub notes unavailable: ${esc(kit.reason(board.agents.reason))}</p>`);
  const agents = (rows: readonly AgentRow[]) => `<ul class="agents">${rows.map((a) => agent(a, now, kit)).join("")}</ul>`;
  const bySpec = board.specs.status === "ready" ? board.specs.rows.filter((r) => r.agents.length > 0) : [];
  const onSpecs = bySpec.reduce((n, r) => n + r.agents.length, 0);
  if (onSpecs > 0) {
    out.push(kit.section("agents-specs", `On specs ${onSpecs}`, `<ul>${bySpec.map((r) =>
      `<li class="group"><span class="group-name${r.muted ? " muted" : ""}">${esc(r.shortName)}</span>${agents(r.agents)}</li>`).join("")}</ul>`));
  }
  if (board.otherAgents.length > 0) out.push(kit.section("agents-github", `On GitHub ${board.otherAgents.length}`, agents(board.otherAgents)));
  if (t3.status === "ready" && t3.running.length > 0) out.push(kit.section("agents-t3", `Other T3 threads ${t3.running.length}`, threads(t3.running, now, kit)));
  if (t3.status === "ready" && t3.needsYou.length > 0) out.push(kit.section("agents-waiting", `Waiting on you ${t3.needsYou.length}`, threads(t3.needsYou, now, kit)));
  if (out.length === 0) out.push(`<p class="meta">No live agents.</p>`);
  return out.join("");
}

export const agentsCss = `
.agent,.thread{display:flex;align-items:flex-start;gap:8px;padding:3px 10px 3px 18px}.thread{padding-left:10px}
.agent>div,.thread>div{min-width:0;flex:1}
.agent .name,.thread .name,.agent .meta,.thread .meta{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mark{width:6px;height:6px;border-radius:50%;flex:none;margin-top:6px;box-shadow:inset 0 0 0 1px var(--muted)}
.working .mark,.running .mark{background:var(--ok);box-shadow:none}.reviewing .mark{box-shadow:inset 0 0 0 1.5px var(--ok)}
.needs-you .mark{background:var(--warn);box-shadow:none}.failed .mark{background:#e5484d;box-shadow:none}
.group-name{display:block;padding:6px 10px 2px;font-weight:500}.group-name.muted{color:var(--muted)}
#view-agents>p{margin:4px 10px}`;
