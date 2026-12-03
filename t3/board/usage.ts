import type { Board, Scan, Tally } from "./board.ts";
import { esc } from "./rail.ts";

const unavailable = (label: string, reason: string) => `<p class="unavailable">${label} unavailable: ${esc(reason)}</p>`;

function row(label: string, value: string): string {
  return `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
}

function tally(label: string, counts: readonly Tally[]): string {
  const entries = counts.map(({ name, count }) => row(name, String(count))).join("");
  return `<div><h4>${label}</h4><dl>${entries}</dl></div>`;
}

function scan({ used, budget, unchanged }: Scan): string {
  return `${used} of ${budget} · ${unchanged} unchanged`;
}

export function usageView(board: Board, reason: (code: string) => string): string {
  const { agents, t3, running, usage, requests } = board;
  const runningRows = agents.status === "unavailable" ? unavailable("Running agents", reason(agents.reason))
    : t3.status === "unavailable" ? unavailable("Running agents", reason(t3.reason))
    : !running || !usage ? '<p class="meta">No running agents.</p>'
    : `<div class="usage-groups">${tally("By harness", usage.harnesses)}${tally("By model", usage.models)}</div>`;
  const requestRows = requests.status === "unavailable"
    ? unavailable("Request counts", requests.reason === "malformed" ? "malformed producer output" : reason(requests.reason))
    : `<dl>${row("Specs", scan(requests.value.specs))}${row("Agents", scan(requests.value.agents))}</dl>`;

  return `<div class="usage"><h2>Usage</h2><section><h3>Running agents</h3>${runningRows}</section>`
    + `<section><h3>Request counts</h3>${requestRows}</section></div>`;
}

export const usageCss = `
.usage{padding:0 10px}.usage h2{font-size:18px;margin:0 0 12px}
.usage section{padding:12px;margin-bottom:8px;background:var(--card);border:1px solid var(--border);border-radius:8px}
.usage h3{font-size:13px;margin:0 0 8px}.usage h4{font-size:12px;color:var(--muted);font-weight:500;margin:0 0 2px}
.usage-groups{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(min(100%,145px),1fr))}
.usage dl,.usage p{margin:0}.usage dl>div{display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:3px 0}
.usage dt{overflow-wrap:anywhere}.usage dd{margin:0;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}`;
