import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderPage } from "../rail.ts";
import { firstRunView, readFirstRun } from "./first-run.ts";

const start = 1800000000000;
const timing = {
  schema: "openwiz.first-ten.v1",
  kind: "timing",
  os: { name: "linux", version: "99.1" },
  candidate_version: "0.2.0-rc.1",
  quick_grill_budget_seconds: 120,
  ticket_sizes: ["S", "S", "S"],
  steps: {
    install_line_started: { source: "installer_log", at_unix_ms: start },
    setup_done: { source: "onboarding_state", elapsed_ms: 45000 },
    harness_signed_in: { source: "onboarding_state", elapsed_ms: 90000 },
    grill_confirmed: { source: "onboarding_state", elapsed_ms: 210000 },
    plan_approved: { source: "onboarding_state", elapsed_ms: 240000 },
  },
};

function state(t: { after: (callback: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "first-run-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, "first-ten");
  mkdirSync(folder, { mode: 0o700 });
  return { root, file: join(folder, "timing.json") };
}

test("a contract timing file lights the observed steps on the minimal board", (t) => {
  const { root, file } = state(t);
  writeFileSync(file, JSON.stringify(timing), { mode: 0o600 });
  const html = renderPage(firstRunView, readFirstRun(root, start + 300000));
  assert.match(html, /5:00<\/strong> \/ 10:00/, "the elapsed clock comes from the install mark");
  const rows = Array.from(html.matchAll(/<li data-state="([^"]+)"/g), (m) => m[1]);
  assert.deepEqual(rows, ["recorded", "recorded", "recorded", "recorded", "recorded", "waiting", "waiting"]);
  for (const time of ["0:00", "0:45", "1:30", "3:30", "4:00"]) assert.match(html, new RegExp(`>${time}</time>`));
  assert.equal((html.match(/<code>/g) ?? []).length, 7);
});

test("missing and incomplete reads stay unavailable and a retry preserves the recovered snapshot", (t) => {
  const { root, file } = state(t);
  const render = () => renderPage(firstRunView, readFirstRun(root, start + 600001));
  assert.match(render(), /First run unavailable/);
  writeFileSync(file, '{"schema":', { mode: 0o600 });
  assert.match(render(), /First run unavailable/);
  assert.equal(readFileSync(file, "utf8"), '{"schema":');
  const snapshot = JSON.stringify(timing);
  writeFileSync(file + ".new", snapshot, { mode: 0o600 });
  renameSync(file + ".new", file);
  assert.match(render(), /10:00\.001<\/strong> \/ 10:00/);
  assert.match(render(), /Ten-minute target missed/);
  assert.equal(readFileSync(file, "utf8"), snapshot);
  chmodSync(file, 0o644);
  assert.match(render(), /First run unavailable/);
  assert.equal(readFileSync(file, "utf8"), snapshot);
});
