import {
  SETTINGS_PAGE_TOKEN_HEADER, SETTINGS_ROUTES,
  type SettingsAskAnswer, type SettingsCard, type SettingsJson, type SettingsReadAnswer, type SettingsRoute,
  type SettingsRouteClient, type SettingsWriteAnswer,
} from "./settings-api.ts";
import { esc } from "./rail.ts";

// The Settings view (ST6b): the accepted mock's Ask box, Who does what, Where agents run and Usage,
// then each card of settings-cards.ts. Values come from the settings route (settings-cli v1), the
// usage reading (usage v1 lanes) and the busy snapshot (hosts v1); anything unreadable says unavailable.

type Json = SettingsJson;
type Fields = { readonly [key: string]: Json };

export interface UsageWindow { readonly label: string; readonly used_percent: number }
export interface UsageLane {
  readonly lane: string; readonly label: string; readonly driver: string;
  readonly status: "signed-in" | "signed-out" | "unavailable";
  readonly windows: readonly UsageWindow[]; readonly message?: string; readonly pace?: string;
}
export type UsageRead = { readonly status: "ready"; readonly lanes: readonly UsageLane[] } | { readonly status: "unavailable" };

export interface BusyHost { readonly driver: string; readonly running: number; readonly max_agents: number | null; readonly full: boolean }
export type BusyRead = { readonly status: "ready"; readonly hosts: ReadonlyMap<string, BusyHost> } | { readonly status: "unavailable" };

export interface SettingsInputs {
  readonly settings: SettingsReadAnswer;
  readonly usage: UsageRead;
  readonly busy: BusyRead;
  readonly cards: readonly SettingsCard[];
  readonly client: SettingsRouteClient;
}

const isFields = (value: unknown): value is Fields => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** A usage v1 answer (from `/api/usage`) as lanes, or unavailable when any lane can't be read. */
export function readUsage(answer: unknown): UsageRead {
  if (!isFields(answer) || answer.schema !== "openwiz.usage.v1" || !Array.isArray(answer.lanes)) return { status: "unavailable" };
  const lanes: UsageLane[] = [];
  for (const lane of answer.lanes) {
    if (!isFields(lane) || !text(lane.lane) || !text(lane.label) || !text(lane.driver) || !Array.isArray(lane.windows)
      || !["signed-in", "signed-out", "unavailable"].includes(lane.status as string)) return { status: "unavailable" };
    const windows = lane.windows.filter((w): w is Fields => isFields(w) && text(w.label) && typeof w.used_percent === "number"
      && Number.isFinite(w.used_percent) && w.used_percent >= 0 && w.used_percent <= 100);
    if (windows.length !== lane.windows.length || (lane.status === "signed-in") !== (windows.length > 0)) return { status: "unavailable" };
    lanes.push({
      lane: lane.lane, label: lane.label, driver: lane.driver, status: lane.status as UsageLane["status"],
      windows: windows.map((w) => ({ label: w.label as string, used_percent: w.used_percent as number })),
      ...(text(lane.message) ? { message: lane.message } : {}), ...(text(lane.pace) ? { pace: lane.pace } : {}),
    });
  }
  return { status: "ready", lanes };
}

/** The hosts v1 busy snapshot; missing, refused or older than two fleet ticks (or later than now) is unavailable. */
export function readBusy(snapshot: unknown, now: number, maxAgeMs = 10 * 60_000): BusyRead {
  if (!isFields(snapshot) || snapshot.schema !== "openwiz.hosts.v1" || !text(snapshot.read_at) || !utc.test(snapshot.read_at)
    || !Array.isArray(snapshot.hosts)) return { status: "unavailable" };
  const age = now - Date.parse(snapshot.read_at);
  if (!(age >= 0 && age <= maxAgeMs)) return { status: "unavailable" };
  const hosts = new Map<string, BusyHost>();
  let overflow = 0;
  for (const host of snapshot.hosts) {
    if (!isFields(host) || !text(host.driver) || hosts.has(host.driver) || !count(host.running) || typeof host.overflow !== "boolean"
      || !(host.max_agents === null || count(host.max_agents)) || typeof host.full !== "boolean"
      || host.full !== (host.max_agents !== null && host.running >= host.max_agents)) return { status: "unavailable" };
    if (host.overflow) overflow++;
    hosts.set(host.driver, { driver: host.driver, running: host.running, max_agents: host.max_agents, full: host.full });
  }
  return overflow > 1 ? { status: "unavailable" } : { status: "ready", hosts };
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;
const noAnswer = { kind: "unavailable", reason: "The board server did not answer." } as const;

/** A SettingsRouteClient over the ST6 routes, for a page holding `pageToken`. Failed reads come back unavailable. */
export function createSettingsClient(fetcher: Fetch, pageToken: string, timeoutMs = 15_000): SettingsRouteClient {
  const call = async (route: SettingsRoute, body?: object) => {
    try {
      const headers: Record<string, string> = route.needsPageToken ? { [SETTINGS_PAGE_TOKEN_HEADER]: pageToken } : {};
      if (body) headers["content-type"] = "application/json";
      const response = await fetcher(route.path, {
        method: route.method, headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store", signal: AbortSignal.timeout(timeoutMs),
      });
      const answer: unknown = await response.json();
      return isFields(answer) && text(answer.kind) ? answer : noAnswer;
    } catch {
      return noAnswer;
    }
  };
  return {
    read: () => call(SETTINGS_ROUTES.read) as Promise<SettingsReadAnswer>,
    set: (request) => call(SETTINGS_ROUTES.set, request) as Promise<SettingsWriteAnswer>,
    undo: (request = {}) => call(SETTINGS_ROUTES.undo, request) as Promise<SettingsWriteAnswer>,
    askWiz: (request) => call(SETTINGS_ROUTES.askWiz, request) as Promise<SettingsAskAnswer>,
  };
}

/** JSON with sorted keys, so a saved value and an option compare equal whatever the key order. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isFields(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

const roleNames = [["orchestrator", "Orchestrator"], ["builder", "Builder"], ["fixer", "Fixer"], ["reviewer", "Reviewer"], ["small_builder", "Small builder"]] as const;
const families: Readonly<Record<string, string>> = { "claude-code": "Claude", codex: "GPT", antigravity: "Gemini" };
const familyOf = (choice: unknown): string | undefined =>
  isFields(choice) && typeof choice.harness === "string" && Object.hasOwn(families, choice.harness) ? families[choice.harness] : undefined;
const sameFamily = " · same family as the Builder";
const greyedWhy = "Greyed out: {family} choices, because the Builder is {family} and reviews must be cross-family.";
const unavailable = (what: string, reason?: string) => `<p class="unavailable">${esc(what)} unavailable${reason ? `: ${esc(reason)}` : ""}</p>`;

interface Option { value: Json; label: string; disabled?: boolean; family?: string }

function row(name: string, value: string, cls = "s-row"): string {
  return `<li class="${cls}"><span class="s-name">${esc(name)}</span>${value}</li>`;
}

let ids = 0;
function dropdown(name: string, path: string, current: Json, choices: readonly Option[]): string {
  const id = `settings-${path.replace(/[^a-z0-9]+/gi, "-")}-${++ids}`;
  const now = canonical(current);
  const list = choices.some((o) => canonical(o.value) === now) ? choices : [{ value: current, label: "current value not offered", disabled: true }, ...choices];
  const body = list.map((o) => {
    const value = canonical(o.value);
    const family = o.family === undefined ? "" : ` data-family="${esc(o.family)}"`;
    return `<option value="${esc(value)}"${family}${value === now ? " selected" : ""}${o.disabled ? " disabled" : ""}>${esc(o.label)}</option>`;
  }).join("");
  return `<li class="s-row"><label class="s-label" for="${id}"><span class="s-name">${esc(name)}</span></label>`
    + `<select id="${id}" data-path="${esc(path)}" data-saved="${esc(now)}">${body}</select></li>`;
}

function meter(usage: UsageRead, host: unknown, harness: unknown, label: string): string {
  if (usage.status === "unavailable") return "meter unavailable";
  const named = (kind: unknown) => usage.lanes.find((l) => l.driver === host && l.lane.split(":")[1] === kind && l.lane.split(":")[2] === label);
  const lane = named(harness) ?? (harness === "claude-code" ? named("claude") : undefined);
  if (!lane) return "no meter";
  if (lane.status === "signed-out") return "signed out";
  if (lane.status === "unavailable") return "meter unavailable";
  const top = lane.windows.reduce((a, b) => (b.used_percent > a.used_percent ? b : a));
  return `${top.label} ${Math.round(top.used_percent)}%`;
}

function who(fields: Fields, usage: UsageRead): string {
  const roles = fields.roles, accounts = fields.accounts;
  if (!isFields(roles) || !isFields(accounts)) return unavailable("Settings", "the roles or accounts could not be read");
  const open = Object.entries(accounts).filter((entry): entry is [string, Fields] => isFields(entry[1]) && entry[1].reserved === false);
  const seen = new Map<string, Fields>();
  for (const role of Object.values(roles)) {
    if (!isFields(role)) continue;
    for (const choice of [role, ...(Array.isArray(role.fallback) ? role.fallback : [])]) {
      if (isFields(choice) && text(choice.harness) && text(choice.model) && text(choice.effort)) {
        seen.set(canonical([choice.harness, choice.model, choice.effort]), choice);
      }
    }
  }
  const builderFamily = familyOf(roles.builder);
  const rows = roleNames.map(([key, name]) => {
    const current = roles[key] ?? "not set";
    const fallback = isFields(current) && Array.isArray(current.fallback) ? current.fallback : [];
    const special: Option[] = key === "fixer" || key === "small_builder" ? [{ value: "follows builder", label: "follows builder" }]
      : key === "reviewer" ? [{ value: "waits", label: "waits" }] : [];
    const options = [...special, ...[...seen.values()].flatMap((choice) => open.filter(([, account]) => account.harness === choice.harness)
      .map(([label, account]) => {
        const family = key === "reviewer" ? familyOf(choice) : undefined;
        const same = family !== undefined && family === builderFamily;
        return {
          value: { harness: choice.harness!, model: choice.model!, effort: choice.effort!, account: label, fallback },
          label: `${choice.model} · ${choice.effort} · ${label} · ${meter(usage, account.host, choice.harness, label)}${same ? sameFamily : ""}`,
          disabled: same, ...(family === undefined ? {} : { family }),
        };
      }))];
    return dropdown(name, `roles.${key}`, current, options);
  });
  return `<ul>${rows.join("")}</ul><p class="s-why" data-settings-why>${builderFamily ? esc(greyedWhy.replaceAll("{family}", builderFamily)) : ""}</p>`;
}

function busyWord(busy: BusyRead, driver: string): string {
  if (busy.status === "unavailable") return "busy count unavailable";
  const host = busy.hosts.get(driver);
  if (!host) return "not in use";
  return `${host.running}${host.max_agents === null ? "" : ` of ${host.max_agents}`} running${host.full ? " · full" : ""}`;
}

function where(fields: Fields, busy: BusyRead): string {
  const hosts = fields.hosts, drivers = fields.drivers;
  if (!isFields(hosts) || !isFields(hosts.home) || !isFields(drivers)) return unavailable("Settings", "the hosts could not be read");
  const on = Object.keys(drivers).filter((driver) => drivers[driver] === true);
  const pick = (driver: string) => ({ value: driver, label: `${driver} · ${busyWord(busy, driver)}` });
  const home = hosts.home;
  const rows = roleNames.filter(([key]) => key in home).map(([key, name]) => dropdown(`Home · ${name}`, `hosts.home.${key}`, home[key]!, on.map(pick)));
  const overflow: Option[] = [{ value: null, label: "wait for a free home" },
    ...on.map((driver) => ({ ...pick(driver), value: { serves: "builder", host: driver } }))];
  rows.push(dropdown("When full", "hosts.overflow", hosts.overflow ?? null, overflow));
  return `<ul>${rows.join("")}</ul>`;
}

function lanes(usage: UsageRead): string {
  if (usage.status === "unavailable") return unavailable("Usage");
  if (usage.lanes.length === 0) return `<p class="meta">No lanes report usage.</p>`;
  return `<ul>${usage.lanes.map((lane) => {
    const name = `${lane.label} · ${lane.lane.split(":")[1]}`;
    if (lane.status !== "signed-in") return row(name, `<span class="s-val">${esc(lane.status === "signed-out" ? "signed out" : `unavailable: ${lane.message ?? "no reading"}`)}</span>`, "s-row s-lane");
    const top = lane.windows.reduce((a, b) => (b.used_percent > a.used_percent ? b : a));
    const pct = Math.round(top.used_percent);
    return row(name, `<span class="s-val"><span class="s-bar" aria-hidden="true"><i style="width:${pct}%"></i></span>`
      + `<span class="s-pct">${esc(top.label)} ${pct}%</span>${lane.pace ? `<span class="s-pace">${esc(lane.pace)}</span>` : ""}</span>`, "s-row s-lane");
  }).join("")}</ul>`;
}

const examples = ["Use the work account for reviews", "When home is full, send builders to the overflow host"];

/** The Settings view's HTML. Its client script (settingsScript) makes the rows and the Ask box work. */
export function settingsView({ settings, usage, busy, cards, client }: SettingsInputs): string {
  const fields = settings.kind === "show" ? settings.settings as Fields : null;
  const missing = settings.kind === "show" ? "" : unavailable("Settings", settings.reason);
  const card = (part: string, title: string, body: string) => `<section class="s-card" data-part="${part}"><h3>${esc(title)}</h3>${body}</section>`;
  const listed = [...cards].sort((a, b) => a.order - b.order)
    .map((c) => `<section class="s-card" data-part="${esc(c.id)}" data-card="${esc(c.id)}">${c.render(settings, client)}</section>`);
  return `<div class="settings" data-settings>`
    + `<section class="s-ask" data-part="ask"><form data-settings-ask><label for="settings-ask-words">Ask Wiz to change anything</label>`
    + `<div class="s-ask-row"><input id="settings-ask-words" name="words" autocomplete="off" placeholder="Tell Wiz what to change"><button type="submit">Send</button></div>`
    + `${examples.map((e) => `<p class="s-example">“${esc(e)}”</p>`).join("")}<p class="s-ask-status" role="status" data-settings-ask-status></p></form></section>`
    + card("who", "Who does what", fields ? who(fields, usage) : missing)
    + card("where", "Where agents run", fields ? where(fields, busy) : missing)
    + card("usage", "Usage", lanes(usage))
    + listed.join("")
    + `<div class="s-result" role="status" tabindex="-1" data-settings-result></div>`
    + `<p class="s-foot">Tap any row to change it, or just tell Wiz · undo keeps 10 versions</p></div>`;
}

/** The view's client: a tap writes through the set route and shows the changed lines with Undo; Ask sends the words. */
export const settingsScript = `(() => {
  const root = document.querySelector("[data-settings]");
  if (!root || root.dataset.wired) return;
  root.dataset.wired = "1";
  const routes = ${JSON.stringify(SETTINGS_ROUTES)}, header = ${JSON.stringify(SETTINGS_PAGE_TOKEN_HEADER)};
  const token = () => document.querySelector('meta[name="openwiz-page-token"]')?.getAttribute("content") ?? "";
  const result = root.querySelector("[data-settings-result]");
  const canonical = (v) => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]"
    : v && typeof v === "object" ? "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v);
  const word = (v) => v === null ? "none" : typeof v === "string" ? v
    : v && typeof v === "object" && "model" in v ? [v.model, v.effort, v.account].join(" · ")
    : v && typeof v === "object" && "host" in v ? v.host : JSON.stringify(v);
  const post = async (route, body) => {
    try {
      const r = await fetch(route.path, { method: "POST", cache: "no-store", signal: AbortSignal.timeout(15000),
        headers: { "content-type": "application/json", [header]: token() }, body: JSON.stringify(body) });
      const answer = await r.json();
      return answer && typeof answer.kind === "string" ? answer : { kind: "unavailable", reason: "The board server did not answer." };
    } catch { return { kind: "unavailable", reason: "The board server did not answer." }; }
  };
  const p = (text, cls) => { const el = document.createElement("p"); el.textContent = text; if (cls) el.className = cls; return el; };
  const families = ${JSON.stringify(families)}, sameFamily = ${JSON.stringify(sameFamily)}, greyedWhy = ${JSON.stringify(greyedWhy)};
  const regrey = (builder) => {
    const family = builder && typeof builder === "object" && typeof builder.harness === "string" && Object.hasOwn(families, builder.harness) ? families[builder.harness] : "";
    for (const option of root.querySelectorAll('select[data-path="roles.reviewer"] option[data-family]')) {
      const same = family !== "" && option.dataset.family === family;
      const label = option.textContent.endsWith(sameFamily) ? option.textContent.slice(0, -sameFamily.length) : option.textContent;
      option.disabled = same;
      option.textContent = same ? label + sameFamily : label;
    }
    const why = root.querySelector("[data-settings-why]");
    if (why) why.textContent = family ? greyedWhy.replaceAll("{family}", family) : "";
  };
  const sync = (changes) => {
    for (const c of changes) {
      if (c.path === "roles.builder") regrey(c.new);
      const select = [...root.querySelectorAll("select[data-path]")].find((s) => s.dataset.path === c.path);
      if (!select) continue;
      const value = canonical(c.new), option = [...select.options].find((o) => o.value === value);
      if (option) { select.value = value; select.dataset.saved = value; }
    }
  };
  const shown = (answer, title, undo) => {
    if (answer.kind !== "changed") return result.replaceChildren(p("Not changed: " + (answer.reason ?? "no answer"), "unavailable"));
    const lines = answer.changes.map((c) => p(c.path + ": " + word(c.old) + " → " + word(c.new), "s-changed"));
    const nodes = [p(title, "s-title"), ...lines];
    if (undo) { const b = document.createElement("button"); b.type = "button"; b.textContent = "Undo"; b.dataset.settingsUndo = ""; nodes.push(b); }
    result.replaceChildren(...nodes);
  };
  root.addEventListener("change", async (event) => {
    const select = event.target.closest("select[data-path]");
    if (!select) return;
    const saved = select.dataset.saved;
    root.setAttribute("aria-busy", "true");
    const answer = await post(routes.set, { path: select.dataset.path, value: JSON.parse(select.value) });
    root.removeAttribute("aria-busy");
    if (answer.kind === "changed") { select.dataset.saved = select.value; sync(answer.changes); }
    else select.value = saved;
    shown(answer, "Changed", true);
  });
  root.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-settings-undo]");
    if (!button) return;
    button.disabled = true;
    const answer = await post(routes.undo, {});
    if (answer.kind === "changed") sync(answer.changes);
    shown(answer, "Undone", false);
    const back = answer.kind === "changed" && [...root.querySelectorAll("select[data-path]")].find((s) => s.dataset.path === answer.changes[0]?.path);
    (back || result).focus();
  });
  const ask = root.querySelector("[data-settings-ask]"), status = root.querySelector("[data-settings-ask-status]");
  ask.addEventListener("submit", async (event) => {
    event.preventDefault();
    const words = ask.elements.words.value;
    if (!words.trim()) { status.textContent = "Type what to change first."; return; }
    status.textContent = "Sending…";
    const answer = await post(routes.askWiz, { words });
    if (answer.kind === "sent") { status.textContent = "Sent to Wiz"; ask.elements.words.value = ""; }
    else status.textContent = "Not sent: " + (answer.reason ?? "no answer");
  });
})();`;

export const settingsCss = `
.settings{display:grid;gap:10px;padding:10px;max-width:720px;font-size:16px}
.settings section{padding:12px 14px;background:var(--card);border:1px solid var(--border);border-radius:10px;min-width:0}
.settings h3{font-size:13px;font-weight:600;color:var(--muted);margin:0 0 6px}
.settings ul{list-style:none;margin:0;padding:0}
.s-ask label{display:block;font-size:18px;font-weight:600;margin-bottom:8px}
.s-ask-row{display:flex;gap:8px}.s-ask input{flex:1;min-width:0}
.settings input,.settings select,.settings button{font:inherit;font-size:16px;color:var(--fg);background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:6px 10px}
.settings button{cursor:pointer}.settings select{min-width:0;max-width:100%;text-overflow:ellipsis}
.settings :focus-visible{outline:2px solid var(--focus);outline-offset:1px}
.s-example{margin:4px 0 0;color:var(--muted);font-size:14px}.s-ask-status{margin:6px 0 0;min-height:1em}
.s-row{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:44px;border-top:1px solid var(--line)}
.s-row:first-child{border-top:0}.s-row>.s-name,.s-label{flex:none;max-width:45%;overflow-wrap:anywhere}.s-row select{flex:1 1 0}
.s-lane{flex-wrap:wrap}.s-val{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0;margin-left:auto;justify-content:flex-end;text-align:right}
.s-bar{display:block;width:72px;height:6px;border-radius:3px;background:var(--line);overflow:hidden;flex:none}.s-bar i{display:block;height:100%;background:var(--ok)}
.s-pct{font-variant-numeric:tabular-nums;white-space:nowrap}.s-pace{color:var(--muted);font-size:14px;white-space:nowrap}
.s-why{margin:6px 0 0;color:var(--muted);font-size:14px}.s-why:empty{display:none}
.s-result{position:sticky;bottom:0;display:grid;gap:4px;padding:10px 14px;background:var(--card);border:1px solid var(--border);border-radius:10px}.s-result:empty{display:none}
.s-result p{margin:0}.s-result .s-title{font-weight:600}.s-result button{justify-self:start}
.s-foot{margin:0 4px;color:var(--muted);font-size:14px}
.settings .unavailable{margin:0}
@media (max-width:480px){.s-row{flex-wrap:wrap;padding:4px 0}.s-row>.s-name,.s-label{max-width:none}.s-row select{flex-basis:100%}}`;
