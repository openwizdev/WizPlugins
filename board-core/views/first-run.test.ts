import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRail, renderPage } from "../rail.ts";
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
  const root = mkdtempSync(join(realpathSync(tmpdir()), "first-run-"));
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

const complete = {
  ...timing,
  steps: {
    ...timing.steps,
    first_pull_request_opened: { source: "github_created_at", elapsed_ms: 400000 },
    first_pull_request_merged: { source: "github_merged_at", total_ms: 599999 },
  },
};
const opened = {
  ...timing,
  steps: { ...timing.steps, first_pull_request_opened: complete.steps.first_pull_request_opened },
};

const cli = 'python3 "$install_skill/scripts/first_fleet.py"';
const next = `${cli} next --state "$fleet_state" --setup-state "$setup_state"`;
const commands = [next, next, next, next,
  `${cli} launch --state "$fleet_state" --spec "$spec"`,
  `${cli} progress --state "$fleet_state" --spec "$spec" --openwiz "$openwiz"`,
  `${cli} first-merge --state "$fleet_state" --pr "$pr"`,
];

test("an existing snapshot advances through both GitHub events, freezes at merge and moves under Specs", (t) => {
  const { root, file } = state(t);
  const render = (record: unknown) => {
    const bytes = JSON.stringify(record);
    writeFileSync(file, bytes, { mode: 0o600 });
    const input = readFirstRun(root, start + 700000);
    const html = renderPage(firstRunView, input);
    const rail = createRail({ firstRun: input });
    rail.register({ id: "usage", label: "Usage", render: () => "" });
    rail.register({ id: "specs", label: "Specs", render: () => "" });
    assert.equal(readFileSync(file, "utf8"), bytes);
    return { html, entries: rail.entries() };
  };
  const running = render(opened);
  assert.match(running.html, /data-state="recorded"><h3>Pull request opened<time datetime="PT400S">6:40<\/time>/);
  assert.match(running.html, /data-state="waiting"><h3>Pull request merged<span>Waiting<\/span>/);
  assert.match(running.html, /11:40<\/strong>/);
  assert.deepEqual(running.entries, [
    { kind: "view", id: "specs", label: "Specs" },
    { kind: "view", id: "usage", label: "Usage" },
    { kind: "view", id: "first-run", label: "First run" },
  ]);

  const merged = render(complete);
  assert.equal((merged.html.match(/<li data-state="recorded"/g) ?? []).length, 7);
  assert.match(merged.html, /data-state="recorded"><h3>Pull request merged<time datetime="PT599.999S">9:59\.999<\/time>/);
  assert.match(merged.html, /9:59\.999<\/strong> \/ 10:00/);
  assert.doesNotMatch(merged.html, /Ten-minute target missed/);
  assert.deepEqual(merged.entries, [
    { kind: "view", id: "specs", label: "Specs" },
    { kind: "view", id: "first-run", label: "First run", parent: "specs" },
    { kind: "view", id: "usage", label: "Usage" },
  ]);
  assert.deepEqual(Array.from(merged.html.matchAll(/<code>(.*?)<\/code>/g), (m) => m[1].replaceAll("&quot;", '"')), commands);
});

test("the completed clock uses the GitHub merge time, including the ten-minute boundary", (t) => {
  const { root, file } = state(t);
  writeFileSync(file, JSON.stringify({
    ...complete,
    steps: { ...complete.steps, first_pull_request_merged: { source: "github_merged_at", total_ms: 600000 } },
  }), { mode: 0o600 });
  const html = renderPage(firstRunView, readFirstRun(root, start + 700000));
  assert.match(html, /10:00<\/strong> \/ 10:00 · Ten-minute target missed/);
});

test("the reader rejects invalid timing shapes and unsafe source paths", (t) => {
  const { root, file } = state(t);
  const snapshot = JSON.stringify(timing);
  const invalid = [
    snapshot.replace('"kind":"timing"', '"kind":"receipt"'),
    snapshot.replace('"elapsed_ms":45000', '"elapsed_ms":45000,"elapsed_ms":45000'),
    snapshot.replace('"elapsed_ms":90000', '"elapsed_ms":1'),
    snapshot.replace('"setup_done"', '"unknown_step"'),
    snapshot.replace('"kind":"timing"', '"kind":"timing","repository":"example/demo"'),
    JSON.stringify(complete).replace('"github_created_at"', '"onboarding_state"'),
    JSON.stringify(complete).replace('"github_merged_at"', '"github_created_at"'),
  ];
  for (const raw of invalid) {
    writeFileSync(file, raw, { mode: 0o600 });
    assert.equal(readFirstRun(root, start).status, "unavailable");
  }
  const real = file + ".source";
  writeFileSync(real, snapshot, { mode: 0o600 });
  rmSync(file);
  symlinkSync(real, file);
  assert.equal(readFirstRun(root, start).status, "unavailable");
  rmSync(file);
  renameSync(real, file);
  assert.equal(readFirstRun(root, start).status, "ready");
  mkdirSync(join(root, ".git"));
  assert.equal(readFirstRun(root, start).status, "unavailable");
  assert.equal(readFileSync(file, "utf8"), snapshot);
});

test("First run fits the phone and desktop board in both themes", { skip: !process.env.FIRST_RUN_SCREENSHOTS }, async (t) => {
  const { root, file } = state(t);
  writeFileSync(file, JSON.stringify(opened), { mode: 0o600 });
  const html = renderPage(firstRunView, readFirstRun(root, start + 425000));
  const require = createRequire(new URL("../../wizbar/package.json", import.meta.url));
  const { chromium } = require("playwright-core") as typeof import("../../wizbar/node_modules/playwright-core/index.js");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const evidence = mkdtempSync(join(process.env.FIRST_RUN_SCREENSHOTS!, "first-run-"));
  for (const colorScheme of ["light", "dark"] as const) {
    for (const width of [390, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 840 }, colorScheme });
      try {
        const requests: string[] = [];
        page.on("request", (request) => requests.push(request.url()));
        await page.setContent(html);
        await page.keyboard.press("Tab");
        assert.equal(await page.locator(".rail .tab").evaluate((tab) => tab === tab.ownerDocument.activeElement), true);
        assert.equal(await page.locator("body").evaluate((body) => body.scrollWidth), width);
        assert.equal(await page.locator('li[data-state="recorded"]').count(), 6);
        assert.equal(await page.locator('li[data-state="waiting"]').count(), 1);
        assert.deepEqual(requests, []);
        await page.screenshot({ path: join(evidence, `${colorScheme}-${width}.png`), fullPage: true });
      } finally {
        await page.close();
      }
    }
  }
});
