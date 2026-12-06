import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { syntheticAgents, writeHome } from "./fixtures/synthetic.ts";
import { renderPage } from "./render.ts";
import { BoardState, parseArgs, serve } from "./server.ts";

const completion = "3 specs, 5 of 59 specs requests (2 unchanged) · 3 of 20 agents requests (1 unchanged)";

async function fixture(t: TestContext, hostile = false) {
  const home = await mkdtemp(join(tmpdir(), "wizbar-usage-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  writeHome(home);
  const agentsFile = join(home, ".openwiz", "agents.v1.json");
  if (hostile) {
    const agents = syntheticAgents(Date.now());
    Object.assign(agents.agents[0]!, { harness: "Codex <demo>", model: 'synthetic & "new"' });
    await writeFile(agentsFile, JSON.stringify(agents));
  }
  const producer = join(home, "producer.mjs");
  const state = new BoardState(parseArgs(["--home", home, "--repo", "example/site", "--producer", producer, "--refresh", "1"]));
  const run = async (line: string, code = 0) => {
    await writeFile(producer, `process.stdout.write(${JSON.stringify(line + "\n")}); process.exitCode = ${code};\n`);
    await state.produce();
  };
  const server = serve(state).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const html = async (path = "/") => {
    const response = await fetch(url + path);
    assert.equal(response.status, 200);
    return response.text();
  };
  return { state, run, html, url, agentsFile };
}

test("the board shows live agents and the producer's two counts with escaped names", async (t) => {
  const { run, html } = await fixture(t, true);
  await run(completion + " · synthetic diagnostic marker");
  const page = await html();
  const rail = page.match(/<nav class="rail".*?<\/nav>/s)?.[0] ?? "";
  assert.ok(rail.includes('href="#view-usage"'), "the live rail opens Usage");
  assert.ok(rail.indexOf('href="#view-specs"') < rail.indexOf('href="#view-usage"'));
  assert.match(await html("/board"), /Codex &lt;demo&gt;.*synthetic &amp; &quot;new&quot;/s);
  assert.match(page, /Specs.*5 of 59.*2 unchanged/s);
  assert.match(page, /Agents.*3 of 20.*1 unchanged/s);
  assert.doesNotMatch(page, /<demo>|synthetic diagnostic marker/, "does not emit raw markup or child output");
  assert.doesNotMatch(await html("/board.json"), /synthetic diagnostic marker/);
  assert.doesNotMatch(page, /<dt>gpt-6\.1-sol<\/dt>/, "the expired agent is not counted");
});

test("missing, incomplete, failed, and stale reads show their reasons and allow a safe retry", async (t) => {
  const { state, run, html, agentsFile } = await fixture(t);
  const original = await readFile(agentsFile, "utf8");
  assert.match(await html("/board"), /Request counts unavailable: no producer run yet/);
  for (const line of ["5 of 59 specs requests (2 unchanged)", completion + "\n" + completion, completion.replace("5 of", "-5 of"),
    "60 of 59 specs requests (2 unchanged) · 3 of 20 agents requests (1 unchanged)"]) {
    await run(line);
    assert.match(await html("/board"), /Request counts unavailable: malformed/);
  }
  await run(completion, 1);
  const failed = await html("/board");
  assert.match(failed, /Request counts unavailable: producer failed/);
  assert.doesNotMatch(failed, /5 of 59/);
  assert.equal(await readFile(agentsFile, "utf8"), original);
  await run(completion);
  assert.match(await html("/board"), /5 of 59/);
  assert.equal(await readFile(agentsFile, "utf8"), original);
  const stale = renderPage(await state.board(Date.now() + 31 * 60_000), { refreshSeconds: 0 });
  assert.match(stale, /Request counts unavailable: older than 30 minutes/);
  assert.match(stale, /Running agents unavailable: older than 30 minutes/);
  await writeFile(agentsFile, "{");
  assert.match(await html("/board"), /Running agents unavailable: the file doesn&#39;t read/);
  await rm(agentsFile);
  assert.match(await html("/board"), /Running agents unavailable: no file yet/);
});

test("Usage opens, refreshes, and fits dark desktop and phone views", async (t) => {
  const require = createRequire(new URL("../../wizbar/package.json", import.meta.url));
  const playwright = require("playwright-core") as typeof import("playwright-core");
  const binaries = (process.env.PATH ?? "").split(delimiter).flatMap((dir) =>
    ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map((name) => join(dir, name)));
  const chrome = [process.env.CHROMIUM_PATH, playwright.chromium.executablePath(), ...binaries,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => path && existsSync(path));
  if (!chrome && process.env.T3_REQUIRE_BROWSER !== "1") return t.skip("Chrome or Chromium is not installed");
  assert.ok(chrome, "Chrome or Chromium is required");
  const { run, url } = await fixture(t);
  const browser = await playwright.chromium.launch({ executablePath: chrome });
  t.after(() => browser.close());
  for (const width of [390, 1440]) {
    await run(completion);
    const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme: "dark" });
    try {
      const page = await context.newPage();
      await page.goto(url);
      const tab = page.locator('.rail a[href="#view-usage"]');
      assert.equal(await tab.count(), 1, "Usage is selectable on the live rail");
      assert.equal(await page.locator("#view-usage").count(), 0, "the initial view needs no Usage elements");
      await tab.click();
      const usage = page.locator("#view-usage");
      assert.match(await usage.innerText(), /Running agents.*Claude.*Codex.*Request counts.*5 of 59/s);
      assert.deepEqual(await usage.locator(".usage-groups dt").allTextContents(), ["Claude", "Codex", "claude-opus-5-5", "gpt-6.1-sol"]);
      assert.deepEqual(await usage.locator(".usage-groups dd").allTextContents(), ["1", "1", "1", "1"]);
      assert.equal(await tab.getAttribute("aria-current"), "page");
      assert.equal(await page.locator("#view-specs").isVisible(), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      if (process.env.T3_SCREENSHOTS) {
        await mkdir(process.env.T3_SCREENSHOTS, { recursive: true });
        await page.mouse.move(width - 10, 700);
        await page.screenshot({ path: join(process.env.T3_SCREENSHOTS, `usage-${width}.png`), animations: "disabled" });
      }
      await run("4 of 59 specs requests (1 unchanged) · 2 of 20 agents requests (0 unchanged)");
      await page.waitForFunction(() => document.querySelector("#view-usage")?.textContent?.includes("4 of 59"));
      await page.reload();
      assert.equal(await tab.getAttribute("aria-current"), "page");
      assert.match(await usage.innerText(), /4 of 59/);
    } finally {
      await context.close();
    }
  }
});

test("Usage reads a lane meter when the user opens the tab", async (t) => {
  const require = createRequire(new URL("../../wizbar/package.json", import.meta.url));
  const { chromium } = require("playwright-core") as typeof import("playwright-core");
  const binaries = (process.env.PATH ?? "").split(delimiter).flatMap((dir) =>
    ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map((name) => join(dir, name)));
  const chrome = [process.env.CHROMIUM_PATH, chromium.executablePath(), ...binaries,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => path && existsSync(path));
  if (!chrome && process.env.T3_REQUIRE_BROWSER !== "1") return t.skip("Chrome or Chromium is not installed");
  assert.ok(chrome, "Chrome or Chromium is required");
  const { run, url } = await fixture(t);
  await run(completion);
  const browser = await chromium.launch({ executablePath: chrome });
  t.after(() => browser.close());
  const page = await browser.newPage({ timezoneId: "America/Los_Angeles", locale: "en-US" });
  await page.route("**/api/usage", (route) => route.fulfill({ json: {
    schema: "openwiz.usage.v1",
    lanes: [{
      lane: "local:claude:grove", label: "Grove <demo>", driver: "local", source: "openwiz usage",
      status: "signed-in", windows: [{ label: "Week", used_percent: 36, resets_at: "2030-01-03T04:00:00Z" }],
      checked_at: "2030-01-02T18:00:00Z", target: { amount: 40, unit: "percent", by: "2030-01-03T03:00:00Z" },
      margin: 5, pace: "on pace",
    }],
  } }));
  await page.goto(url);
  await page.locator('.rail a[href="#view-usage"]').click();
  const view = page.locator("#view-usage");
  const label = view.getByText("Grove <demo>", { exact: true });
  const appeared = await label.waitFor({ timeout: 3000 }).then(() => true, () => false);
  assert.ok(appeared, "Usage should render the escaped lane label from GET /api/usage");
  const text = await view.innerText();
  assert.match(text, /36\s*%/);
  assert.match(text, /8(?::00)?\s*PM/i);
  assert.match(text, /40\s*% by .*7(?::00)?\s*PM/i);
  assert.match(text, /on pace/i);
  assert.match(text, /Running agents.*Request counts/s);
  assert.doesNotMatch(await view.innerHTML(), /<demo>/);
});
