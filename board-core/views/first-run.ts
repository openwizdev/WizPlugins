import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { esc, ready, unavailable, type Input, type View } from "../view.ts";

const command = 'python3 "$install_skill/scripts/first_fleet.py"';
const resume = `${command} next --state "$fleet_state" --setup-state "$setup_state"`;
const launch = `${command} launch --state "$fleet_state" --spec "$spec"`;
const progress = `${command} progress --state "$fleet_state" --spec "$spec" --openwiz "$openwiz"`;
const firstMerge = `${command} first-merge --state "$fleet_state" --pr "$pr"`;
const milestones = [
  ["install_line_started", "Install started", "The install command started.", "installer_log", "at_unix_ms", resume],
  ["setup_done", "Setup complete", "OpenWiz finished setup.", "onboarding_state", "elapsed_ms", resume],
  ["harness_signed_in", "Harness signed in", "OpenWiz verified the agent sign-in.", "onboarding_state", "elapsed_ms", resume],
  ["grill_confirmed", "Grill confirmed", "You confirmed the first fleet’s idea.", "onboarding_state", "elapsed_ms", resume],
  ["plan_approved", "Plan approved", "The first fleet’s plan passed its checks.", "onboarding_state", "elapsed_ms", launch],
  ["first_pull_request_opened", "Pull request opened", "GitHub recorded the first pull request opening.", "github_created_at", "elapsed_ms", progress],
  ["first_pull_request_merged", "Pull request merged", "GitHub recorded the first pull request merging.", "github_merged_at", "total_ms", firstMerge],
] as const;
const target = 600000;

export interface FirstRun {
  readonly elapsed: number;
  readonly marks: readonly number[];
}

export function firstRunMerged(input: Input<FirstRun>): boolean {
  return input.status === "ready" && input.data.marks.length === milestones.length;
}

function owned(info: Stats, mode: number): boolean {
  return info.uid === process.getuid?.() && (Number(info.mode) & 0o7777) === mode;
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function outsideRepository(path: string): boolean {
  for (let folder = path; ; folder = dirname(folder)) {
    if (exists(join(folder, ".git")) || ["HEAD", "objects", "refs"].every((name) => exists(join(folder, name)))) return false;
    if (folder === dirname(folder)) return true;
  }
}

function checkedRead(stateDir: string): string {
  if (!isAbsolute(stateDir) || stateDir.split(sep).some((part) => part === "." || part === "..")) throw new Error();
  const root = resolve(stateDir);
  const folder = join(root, "first-ten");
  if (realpathSync(folder) !== folder || !outsideRepository(folder)) throw new Error();
  for (const path of [root, folder]) {
    const info = lstatSync(path);
    if (!info.isDirectory() || !owned(info, 0o700)) throw new Error();
  }
  const fd = openSync(join(folder, "timing.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || !owned(info, 0o600)) throw new Error();
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

function uniqueKeys(text: string): boolean {
  const keys: Set<string>[] = [];
  for (const token of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/gs)) {
    if (token[0] === "{") keys.push(new Set());
    else if (token[0] === "}") keys.pop();
    else if (token[2]) {
      const key: string = JSON.parse(token[1]);
      const current = keys.at(-1)!;
      if (current.has(key)) return false;
      current.add(key);
    }
  }
  return true;
}

function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

const ms = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const version = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9]/.test(value)
  && !/[^A-Za-z0-9._+-]/.test(value) && value.length <= 64;

function readMarks(text: string, now: number): FirstRun {
  const record: unknown = JSON.parse(text);
  if (!uniqueKeys(text)
    || !fields(record, ["schema", "kind", "quick_grill_budget_seconds", "steps"], ["os", "candidate_version", "ticket_sizes"])
    || record.schema !== "openwiz.first-ten.v1" || record.kind !== "timing" || record.quick_grill_budget_seconds !== 120
    || ("candidate_version" in record && !version(record.candidate_version))
    || ("os" in record && (!fields(record.os, ["name", "version"])
      || (record.os.name !== "linux" && record.os.name !== "macos") || !version(record.os.version)))
    || !fields(record.steps, [milestones[0][0]], milestones.slice(1).map(([key]) => key))) throw new Error();

  const count = Object.keys(record.steps).length;
  const sizes = record.ticket_sizes;
  if ((count >= 5 || "ticket_sizes" in record)
      && (!Array.isArray(sizes) || sizes.length < 1 || sizes.length > 3 || sizes.some((size) => size !== "S"))) throw new Error();

  let start = 0;
  const marks: number[] = [];
  for (const [key, , , source, field] of milestones.slice(0, count)) {
    const event = record.steps[key];
    if (!fields(event, ["source", field]) || event.source !== source) throw new Error();
    const observed = event[field];
    if (!ms(observed)) throw new Error();
    if (field === "at_unix_ms") start = observed;
    else if (observed < (marks.at(-1) ?? 0) || !ms(start + observed)) throw new Error();
    marks.push(field === "at_unix_ms" ? 0 : observed);
  }

  const last = marks.at(-1) ?? 0;
  return { elapsed: count === milestones.length ? last : Math.max(last, now - start), marks };
}

function defaultStateDir(): string {
  const override = process.env.OPENWIZ_STATE_DIR;
  if (override) return override;
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "openwiz");
  const xdg = process.env.XDG_STATE_HOME;
  return xdg && isAbsolute(xdg) ? join(xdg, "openwiz") : join(homedir(), ".local", "state", "openwiz");
}

export function readFirstRun(stateDir = defaultStateDir(), now = Date.now()): Input<FirstRun> {
  try {
    return ready(readMarks(checkedRead(stateDir), now));
  } catch {
    return unavailable("The timing file is missing, unreadable, or invalid.");
  }
}

function clock(ms: number): string {
  const min = Math.floor(ms / 60000);
  const sec = String(Math.floor(ms / 1000) % 60).padStart(2, "0");
  const fraction = ms % 1000;
  return `${min}:${sec}${fraction ? "." + String(fraction).padStart(3, "0") : ""}`;
}

const css = `<style>
[data-view="first-run"]{--first-done:#176749;--first-warn:#9d381d;--first-line:#ccc;--first-paper:#fff;--first-ink:#21232a}
@media(prefers-color-scheme:light){body[data-view="first-run"]{color-scheme:light;--bg:#f4f5f7;--fg:#21232a;--line:#d7d8dc;--active:#e3e5e9}}
@media(prefers-color-scheme:dark){[data-view="first-run"]{--first-done:#7bd4ac;--first-warn:#ffab91;--first-line:#50515a;--first-paper:#17181b;--first-ink:#eee}}
.first-run-timeline{background:var(--first-paper);color:var(--first-ink);padding:12px 16px;max-width:40rem;border-radius:8px}
.first-run-clock{margin:0 0 14px;font-variant-numeric:tabular-nums}
.first-run-clock strong{font-size:1.4em}
.first-run-clock[data-late="true"] strong{color:var(--first-warn)}
.first-run-steps{list-style:none;margin:0;padding:0}
.first-run-steps li{position:relative;border-inline-start:1px solid var(--first-line);margin-inline-start:6px;padding:0 0 10px 14px}
.first-run-steps li::before{content:"";position:absolute;inset-inline-start:-5px;top:.4em;border:1px solid var(--first-line);background:var(--first-paper);border-radius:50%;width:9px;height:9px}
.first-run-steps li[data-state="recorded"]::before{background:var(--first-done);border-color:var(--first-done)}
.first-run-steps li:last-child{border-color:transparent;padding-bottom:0}
.first-run-steps h3{font-size:inherit;margin:0;display:flex;flex-wrap:wrap;gap:4px 12px;justify-content:space-between}
.first-run-steps p{margin:2px 0}
.first-run-steps time{color:var(--first-done);font-variant-numeric:tabular-nums}
.first-run-steps code{overflow-wrap:anywhere}
@media(max-width:520px){
body[data-view="first-run"]>.shell{display:block}
body[data-view="first-run"]>.shell>.rail{width:auto;min-height:0;border-right:0;border-bottom:1px solid var(--line)}
}
</style>`;

export const firstRunView: View<FirstRun> = {
  id: "first-run",
  label: "First run",
  render({ elapsed, marks }) {
    const late = elapsed >= target;
    const rows = milestones.map(([, label, summary, , , next], i) => {
      const observed = marks[i];
      return `<li data-state="${observed === undefined ? "waiting" : "recorded"}"><h3>${esc(label)}`
        + (observed === undefined ? "<span>Waiting</span>" : `<time datetime="PT${esc(observed / 1000)}S">${esc(clock(observed))}</time>`)
        + `</h3><p>${observed === undefined ? "This step has yet to be recorded." : esc(summary)}</p><code>${esc(next)}</code></li>`;
    });
    return css + `<section class="first-run-timeline"><p class="first-run-clock" data-late="${esc(String(late))}">`
      + `<strong>${esc(clock(elapsed))}</strong> / 10:00${late ? " · Ten-minute target missed" : ""}</p>`
      + `<ol class="first-run-steps" aria-label="First run steps">${rows.join("")}</ol></section>`;
  },
};
