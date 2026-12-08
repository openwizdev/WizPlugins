import type { Board, Dot, DotState, SpecRow } from "./board.ts";
import { leaseMinutes } from "./board.ts";
import { activeViews, defaultView, esc, narrowPx, pinLinks, railCss, renderRail, type ViewKey, type Pin } from "./rail.ts";

import { agentsCss, agentsView, waitingCount, waitingThreads, type Kit } from "./agents.ts";
import { usageCss, usageView } from "./usage.ts";

export { esc };

const safeUrl = (url: string | null) => (url !== null && /^https:\/\/github\.com\//.test(url) ? url : null);
const link = (url: string | null, text: string, cls = "") => {
  const href = safeUrl(url);
  const c = cls ? ` class="${cls}"` : "";
  return href ? `<a${c} href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>` : `<span${c}>${esc(text)}</span>`;
};

export function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

const dotWords: Record<DotState, string> = {
  done: "done", "done-recent": "done in the last hour", building: "being built", review: "in review",
  "needs-you": "needs you", "yours-later": "later", held: "held", "not-started": "not started",
};
const reasonWords: Record<string, string> = {
  missing: "no file yet", unreadable: "can't read the file", malformed: "the file doesn't read",
  "unknown-schema": "unknown file version", stale: "older than 30 minutes",
};
const reason = (r: string) => reasonWords[r] ?? r;

function dots(row: SpecRow): string {
  const counts = new Map<DotState, number>();
  for (const d of row.dots) counts.set(d.state, (counts.get(d.state) ?? 0) + 1);
  const label = `${row.total} tickets: ${[...counts].map(([s, n]) => `${n} ${dotWords[s]}`).join(", ")}`;
  const one = (d: Dot) => `<i class="dot ${d.state}${d.breathing ? " breath" : ""}" title="${esc(`${d.code ?? d.ticket}: ${dotWords[d.state]}`)}"></i>`;
  return `<span class="dots" role="img" aria-label="${esc(label)}">${row.dots.map(one).join("")}</span>`;
}

function spec(row: SpecRow): string {
  const notes = [
    row.needsYou > 0 ? `<span class="warn">${row.needsYou} needs you</span>` : "",
    row.yoursLater > 0 ? `<span class="soft">${row.needsYou > 0 ? "· " : ""}${row.yoursLater} later</span>` : "",
    row.doneLastHour > 0 ? `<span>${row.doneLastHour} done · 1h</span>` : "",
  ].join("");
  const line = `<div class="spec-line"><span class="lead"></span>`
    + `<span class="spec-name${row.muted ? " muted" : ""}">${esc(row.shortName)}</span><span class="notes">${notes}</span>`
    + `<span class="count">${row.done}/${row.total}</span>${link(row.url, "↗", "gh")}</div>${dots(row)}`;
  return `<li class="spec"><div>${line}</div></li>`;
}

const section = (key: string, title: string, body: string) =>
  `<section><details open data-key="section:${key}"><summary class="rule"><span>${title}</span><hr></summary>${body}</details></section>`;

export interface Extras { note?: string | null; pins?: readonly Pin[]; staticUsage?: boolean; agents?: boolean; threads?: Board["t3"] }

const needsYouCount = (board: Board, threads?: Board["t3"]) =>
  board.specs.status === "ready" ? board.specs.needsYou + (waitingCount(threads) ?? 0) : waitingCount(threads);
const view = (key: ViewKey, title: string, body: string) =>
  `<div class="view" id="view-${key}" data-view="${key}"><h2 class="view-title">${title}</h2>${body}</div>`;

function needsYouView(board: Board, pins: readonly Pin[] | undefined, threads: Board["t3"] | undefined, kit: Kit): string {
  const links = pinLinks(pins);
  const out: string[] = [];
  if (links.length > 0) out.push(section("pinned", "Pinned", `<ul>${links.map((link) => `<li>${link}</li>`).join("")}</ul>`));
  out.push(waitingThreads(threads, board.now, kit));
  if (board.specs.status === "unavailable") {
    out.push(section("needs-you-specs", "Specs", `<p class="unavailable">Specs unavailable: ${esc(reason(board.specs.reason))}</p>`));
  } else {
    const due = board.specs.rows.filter((r) => r.needsYou > 0);
    const specs = due.length === 1 ? "spec" : "specs";
    const title = due.length === 0 ? "Specs"
      : `<span class="warn">${board.specs.needsYou} ${board.specs.needsYou === 1 ? "ticket needs" : "tickets need"} you</span> · ${due.length} ${specs}`;
    out.push(section("needs-you-specs", title, due.length === 0 ? `<p class="meta">No spec ticket needs you.</p>` : `<ul class="specs">${due.map(spec).join("")}</ul>`));
  }
  return out.join("");
}

function specsView(board: Board): string {
  if (board.specs.status === "unavailable") {
    return section("specs", "Specs", `<p class="unavailable">Specs unavailable: ${esc(reason(board.specs.reason))}</p>`);
  }
  const main = board.specs.rows.filter((r) => !r.quiet);
  const quiet = board.specs.rows.filter((r) => r.quiet);
  const quietGroup = quiet.length === 0 ? ""
    : `<li class="quiet"><details data-key="quiet"><summary>Quiet ${quiet.length}</summary><ul>${quiet.map(spec).join("")}</ul></details></li>`;
  const rule = esc(board.specs.rule).replace(/ · (\d+ tickets? needs? you.*)$/, ' · <span class="warn">$1</span>');
  const empty = board.specs.rows.length === 0 ? `<p class="meta">No running specs.</p>` : "";
  return section("specs", rule, `${empty}<ul class="specs">${main.map(spec).join("")}${quietGroup}</ul>`);
}

export function renderBoard(board: Board, extras: Extras = {}): string {
  const { now } = board;
  const note = extras.note ?? null;
  const out = [`<header><b>WizBar</b></header>`];
  const kit: Kit = { link, section, ago, reason };
  const body: Record<(typeof activeViews)[number]["key"], string> = {
    "needs-you": needsYouView(board, extras.pins, extras.threads, kit), specs: specsView(board),
  };
  for (const { key, label } of activeViews) out.push(view(key, label, body[key]));
  if (extras.agents) out.push(view("agents", "Agents", agentsView(board, kit)));
  const usage = usageView(board, reason);
  out.push(extras.staticUsage ? `<div class="view" id="view-usage" data-view="usage">${usage}</div>` : `<template data-board-usage>${usage}</template>`);

  const sources = [
    board.specs.status === "ready" ? `specs ${ago(board.specs.generatedAt, now)}` : "",
    board.agents.status === "ready" ? `GitHub notes live for ${leaseMinutes}m` : `GitHub notes unavailable: ${reason(board.agents.reason)}`,
  ].filter(Boolean).join(" · ");
  out.push(`<footer class="meta">${note ? `<span class="warn">${esc(note)}</span><br>` : ""}${esc(sources)}</footer>`);
  out.push(`<i hidden data-badges data-needs-you="${needsYouCount(board, extras.threads) ?? ""}"></i>`);
  return out.join("");
}

const css = `
:root{color-scheme:light dark;--bg:#161616;--card:#222;--fg:#ededed;--muted:#b7b7b7;--border:#292929;--warn:#fc8c45;--ok:#7fc77f;
  --line:rgb(255 255 255/.08);--hover:rgb(255 255 255/.04);--active:rgb(255 255 255/.08);--pop:#1d1d1d;--focus:#5b8def}
@media (prefers-color-scheme:light){:root{--bg:#fafafa;--card:#f0f0f0;--fg:#1a1a1a;--muted:#6b6b6b;--border:#dedede;--warn:#d9631e;--ok:#3f9a4a;
  --line:rgb(0 0 0/.08);--hover:rgb(0 0 0/.04);--active:rgb(0 0 0/.07);--pop:#fff;--focus:#3e63dd}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif}
main{flex:1;min-width:0;max-width:600px;padding:10px 8px;container:board/inline-size}a{color:inherit;text-decoration:none}a:hover{text-decoration:underline}
body[data-view] .view{display:none}
${[...activeViews.map(({ key }) => key), "agents", "usage"].map((key) => `body[data-view="${key}"] #view-${key}`).join(",")}{display:block}
.pinned-link{display:inline-flex;align-items:center;gap:6px;padding:3px 10px}
.view-title{margin:14px 10px 0;font-size:13px;font-weight:600}body[data-view] .view-title{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
header{display:flex;justify-content:space-between;align-items:baseline;padding:2px 10px 8px}
ul{list-style:none;margin:0;padding:0}summary{list-style:none;cursor:pointer}summary::-webkit-details-marker{display:none}
.rule{display:flex;align-items:center;gap:8px;margin:10px 10px 4px;color:var(--muted);font-size:12px;font-weight:500}
.rule hr{flex:1;border:0;border-top:1px solid var(--border);margin:0}
.meta{color:var(--muted);font-size:12px}.warn{color:var(--warn)}.unavailable{color:var(--muted);margin:4px 10px}
.spec>div,.spec>details>summary{display:block;padding:5px 10px;border-radius:8px}.spec>div:hover,.spec summary:hover{background:color-mix(in oklab,var(--card) 70%,transparent)}
.spec details[open]{background:var(--card);border-radius:8px;padding-bottom:4px;margin:2px 0}
.spec-line{display:flex;align-items:center;gap:8px}.lead{width:10px;flex:none;color:var(--muted)}
.spec-name{flex:1;min-width:6rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}.spec-name.muted{color:var(--muted)}
.notes{display:flex;gap:8px;font-size:12px;white-space:nowrap}.count{color:var(--muted);font-variant-numeric:tabular-nums;font-size:12px}
.gh{color:var(--muted);font-size:12px}
.dots{display:flex;flex-wrap:wrap;gap:3px;margin:5px 0 0 18px}.dot{width:5px;height:5px;border-radius:50%;display:block}
.dot.done{background:color-mix(in oklab,var(--ok) 55%,var(--bg))}.dot.done-recent{background:color-mix(in oklab,var(--ok) 85%,var(--bg))}
.dot.building,.dot.review{box-shadow:inset 0 0 0 1px var(--muted)}.dot.needs-you{background:var(--warn)}
.dot.yours-later{box-shadow:inset 0 0 0 1px color-mix(in oklab,var(--warn) 60%,transparent)}
.dot.held{box-shadow:inset 0 0 0 1px color-mix(in oklch,var(--muted) 45%,var(--bg))}.dot.not-started{background:var(--border)}
.breath{animation:breath 2s ease-in-out infinite}@keyframes breath{50%{opacity:.4}}
@media (prefers-reduced-motion:reduce){.breath{animation:none}}
.soft{color:var(--muted)}
.quiet>details>summary{padding:5px 10px 5px 28px;color:var(--muted);font-size:12px}
@container board (max-width:340px){.spec-line{flex-wrap:wrap;row-gap:2px}.notes{order:5;flex-basis:100%;padding-left:18px}}
footer{padding:12px 10px 4px}
section>details>p{margin:4px 10px}section>details>p.warn{font-size:12px}
#stale{display:none;margin:0 10px 6px;color:var(--warn);font-size:12px}#stale.on{display:block}`;

export function renderPage(board: Board, options: { refreshSeconds: number; nonce?: string; note?: string | null; pins?: readonly Pin[]; threads?: Board["t3"] }): string {
  const live = options.refreshSeconds > 0;
  const script = live ? `<script nonce="${esc(options.nonce ?? "")}">
(() => {
  const root = document.getElementById("board"), stale = document.getElementById("stale"), rail = document.querySelector(".rail"), key = "wizbar-t3-open";
  const saved = () => { try { return JSON.parse(sessionStorage.getItem(key) || "{}"); } catch { return {}; } };
  const restore = () => { const s = saved(); for (const d of root.querySelectorAll("details[data-key]")) if (d.dataset.key in s) d.open = s[d.dataset.key]; };
  root.addEventListener("toggle", (e) => { const d = e.target; if (!d.dataset || !d.dataset.key) return; const s = saved(); s[d.dataset.key] = d.open; try { sessionStorage.setItem(key, JSON.stringify(s)); } catch {} }, true);
  restore();

  const views = ${JSON.stringify([...activeViews.map((v) => v.key), "agents", "usage"])}, viewKey = "wizbar-t3-view";
  const agentsOpen = () => document.body.dataset.view === "agents";
  const mountAgents = () => {
    const shown = root.querySelector("#view-agents");
    if (!agentsOpen()) { shown?.remove(); return; }
    if (shown) return;
    const panel = document.createElement("div"), wait = document.createElement("p");
    panel.id = "view-agents";
    panel.dataset.view = "agents";
    panel.className = "view";
    wait.className = "meta";
    wait.textContent = "Reading agents…";
    panel.append(wait);
    root.querySelector("footer")?.before(panel);
  };
  const badges = () => {
    const b = root.querySelector("[data-badges]");
    if (b) for (const el of rail.querySelectorAll("[data-badge]")) { const count = b.getAttribute("data-" + el.dataset.badge) || ""; el.hidden = Number(count) <= 0; el.querySelector("b").textContent = count; }
  };
  const refresh = async () => {
    const agents = agentsOpen();
    try {
      const r = await fetch(agents ? "/board?view=agents" : "/board", { cache: "no-store" });
      if (!r.ok) throw new Error(String(r.status));
      const html = await r.text();
      if (agentsOpen() !== agents) return;
      root.innerHTML = html; mountUsage(); mountAgents(); restore(); badges(); stale.classList.remove("on");
    } catch { stale.classList.add("on"); }
  };
  const mountUsage = () => {
    const shown = root.querySelector("#view-usage");
    if (document.body.dataset.view !== "usage") { shown?.remove(); return; }
    if (shown) return;
    const template = root.querySelector("template[data-board-usage]");
    if (!template) return;
    const panel = document.createElement("div");
    panel.id = "view-usage";
    panel.dataset.view = "usage";
    panel.className = "view";
    panel.append(template.content.cloneNode(true));
    template.after(panel);
  };
  const fromHash = () => { const m = /^#view-([a-z-]+)$/.exec(location.hash); return m && views.includes(m[1]) ? m[1] : null; };
  const show = (v, remember) => {
    document.body.dataset.view = v;
    mountUsage();
    mountAgents();
    if (v === "agents") { remember = false; void refresh(); }
    for (const a of rail.querySelectorAll("a[data-view]")) if (a.dataset.view === v) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    restore();
    if (remember) { try { sessionStorage.setItem(viewKey, v); } catch {} history.replaceState(null, "", "#view-" + v); }
  };
  let first = fromHash();
  if (first === "agents") first = null;
  if (!first) { try { first = sessionStorage.getItem(viewKey); } catch {} }
  show(views.includes(first) && first !== "agents" ? first : ${JSON.stringify(defaultView)}, false);
  addEventListener("hashchange", () => { const v = fromHash(); if (v) show(v, true); });

  const narrow = matchMedia("(max-width: ${narrowPx - 0.02}px)");
  let timer = 0, peeked = null, swallow = false;
  const unpeek = () => { if (peeked) peeked.classList.remove("peek"); peeked = null; };
  document.addEventListener("pointerdown", (e) => {
    clearTimeout(timer); unpeek(); swallow = false;
    const a = e.target.closest && e.target.closest(".rail .tab");
    if (!a || e.pointerType === "mouse" || !narrow.matches) return;
    timer = setTimeout(() => { peeked = a; swallow = true; a.classList.add("peek"); setTimeout(() => { if (peeked === a) unpeek(); }, 1800); }, 450);
  });
  for (const type of ["pointerup", "pointercancel", "pointerleave"]) rail.addEventListener(type, () => clearTimeout(timer));
  rail.addEventListener("contextmenu", (e) => { if (swallow) e.preventDefault(); });
  rail.addEventListener("click", (e) => {
    const a = e.target.closest("a");
    if (!a) return;
    if (swallow) { e.preventDefault(); swallow = false; return; }
    if (!a.dataset.view) return;
    e.preventDefault(); show(a.dataset.view, true); scrollTo(0, 0);
  });
  setInterval(refresh, ${Math.round(options.refreshSeconds * 1000)});
})();
</script>` : "";
  const rail = renderRail({ pins: options.pins, needsYouCount: needsYouCount(board, options.threads), current: live ? defaultView : null, agents: live, usage: true });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>WizBar</title><style>${css}${railCss}${agentsCss}${usageCss}</style></head><body${live ? ` data-view="${defaultView}"` : ""}><div class="shell">${rail}<main><p id="stale">The board server stopped answering; this is the last view.</p>`
    + `<div id="board">${renderBoard(board, { note: options.note ?? null, pins: options.pins, staticUsage: !live, threads: options.threads })}</div></main></div>${script}</body></html>`;
}
