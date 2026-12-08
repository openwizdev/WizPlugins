import assert from "node:assert/strict";
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import type { Browser, Page } from "playwright-core";
import { BoardState, parseArgs, serve, type Options } from "./server.ts";
import { syntheticThreads, writeHome } from "./fixtures/synthetic.ts";

const require = createRequire(new URL("../../wizbar/package.json", import.meta.url));
let playwright: typeof import("playwright-core") | null = null;
try {
  playwright = require("playwright-core") as typeof import("playwright-core");
} catch {
  playwright = null;
}
const candidates = process.env.CHROMIUM_PATH ? [process.env.CHROMIUM_PATH] : [
  ...(playwright ? [playwright.chromium.executablePath()] : []),
  ...(process.env.PATH ?? "").split(delimiter).flatMap((dir) =>
    ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map((name) => join(dir, name))),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];
const browserPath = candidates.find((path) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
});
const missing = !playwright ? "WizBar's playwright-core isn't installed (cd wizbar && npm ci)" : !browserPath ? "no Chrome or Chromium found (set CHROMIUM_PATH)" : null;
if (missing && process.env.T3_REQUIRE_BROWSER === "1") throw new Error(`The Agents view's browser test can't run: ${missing}`);
const skip = missing ? `skipped: ${missing}` : false;

const stopped = "No running T3 Code server uses /home/synthetic/.t3. Start T3 Code, then retry.";
// A stand-in for T3's `t3`, run through its shebang: it logs each call and answers from state.json beside it.
const fakeSource = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const here = (name) => new URL(name, import.meta.url);
const project = process.argv[5];
appendFileSync(here("calls.log"), project + "\\n");
const state = JSON.parse(readFileSync(here("state.json"), "utf8"));
if (state.fail) {
  process.stderr.write("${stopped}\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify(state.threads[project] ?? []));
`;

let browser: Browser | null = null;
let server: ReturnType<typeof serve> | null = null;
let home = "";
let bin = "";
let base = "";
const fleet = "fleet-project";
const setT3 = (fail: boolean) => {
  const all = syntheticThreads(Date.now());
  writeFileSync(join(bin, "state.json"), JSON.stringify({ fail, threads: { [home]: [all[2]!, all[5]!], [fleet]: [all[0]!, all[1]!, all[3]!] } }));
};
const fleetReads = () => readFileSync(join(bin, "calls.log"), "utf8").split("\n").filter((project) => project === fleet).length;

before(async () => {
  if (skip) return;
  home = mkdtempSync(join(tmpdir(), "wizbar-t3-agents-"));
  bin = mkdtempSync(join(tmpdir(), "wizbar-fake-t3-"));
  writeHome(home);
  const t3 = join(bin, "t3.mjs");
  writeFileSync(t3, fakeSource);
  chmodSync(t3, 0o755);
  writeFileSync(join(bin, "calls.log"), "");
  setT3(false);
  const options = { ...parseArgs(["--home", home, "--refresh", "1"]), t3, t3Projects: [fleet], t3TimeoutMs: 5000 } as Options;
  server = serve(new BoardState(options)).listen(0, "127.0.0.1");
  await new Promise((done) => server!.once("listening", done));
  base = `http://localhost:${(server.address() as AddressInfo).port}/`;
  browser = await playwright!.chromium.launch({ executablePath: browserPath });
});

after(async () => {
  await browser?.close();
  server?.close();
  server?.closeAllConnections();
  for (const folder of [home, bin]) if (folder) rmSync(folder, { recursive: true, force: true });
});

const view = (page: Page) => page.evaluate(() => document.body.dataset.view);
const agentsTab = (page: Page) => page.locator('.rail a[data-view="agents"]');
const refreshed = (page: Page) => page.waitForResponse((response) => new URL(response.url()).pathname === "/board");

test("no agent row is read or drawn before the Agents tab is opened, and the board opens on Needs you", { skip }, async () => {
  for (const width of [1440, 390]) {
    const context = await browser!.newContext({ viewport: { width, height: 800 }, colorScheme: "dark" });
    const page = await context.newPage();
    const asked: string[] = [];
    page.on("request", (request) => { asked.push(new URL(request.url()).pathname + new URL(request.url()).search); });
    const readsBefore = fleetReads();
    await page.goto(base);
    await refreshed(page);
    await refreshed(page);

    assert.equal(await view(page), "needs-you", "the board opens on Needs you");
    assert.deepEqual(await page.locator(".rail a[data-view] .label").evaluateAll((labels) => labels.map((label) => label.firstChild!.textContent)),
      ["Needs you", "Specs", "Agents", "Usage"], "Agents is third on the rail");
    assert.equal(await agentsTab(page).getAttribute("aria-current"), null);
    assert.match(await page.locator("#view-needs-you").innerText(), /Threads 1[\s\S]*Plan the next release/, "Needs you has the home thread waiting on the owner");
    assert.equal(await page.locator("#view-agents, .agent, .thread.running").count(), 0, "no agent row is in the page");
    assert.doesNotMatch(await page.content(), /Builder · RD3|Reviewer · RD4|Fleet #20|the query box/, "not even hidden");
    assert.deepEqual(asked.filter((path) => path.includes("agents")), [], "the page asked for no agents");
    assert.equal(fleetReads(), readsBefore, "the server read no fleet thread");

    await agentsTab(page).click();
    assert.equal(await view(page), "agents");
    const agents = page.locator("#view-agents");
    await agents.locator(".agent").first().waitFor();
    assert.ok(fleetReads() > readsBefore, "opening Agents reads the fleet's threads");
    assert.match(await agents.innerText(), /On specs 3[\s\S]*Reviewer · RD4: review the look[\s\S]*Builder · SR2: the query box[\s\S]*On GitHub 1[\s\S]*Other T3 threads 1[\s\S]*Fleet #20: Search/);
    assert.equal(await agentsTab(page).getAttribute("aria-current"), "page");
    assert.equal(await page.locator("#view-needs-you").isVisible(), false, "one view at a time");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, "nothing spills sideways");
    if (process.env.T3_SCREENSHOTS) {
      mkdirSync(process.env.T3_SCREENSHOTS, { recursive: true });
      await page.mouse.move(width - 10, 700);
      await page.screenshot({ path: join(process.env.T3_SCREENSHOTS, `agents-${width}.png`), animations: "disabled" });
    }

    await page.evaluate(() => { document.querySelector("#board header")!.setAttribute("data-old", ""); });
    await page.waitForFunction(() => document.querySelector("#board header[data-old]") === null, undefined, { timeout: 5000 });
    assert.equal(await view(page), "agents", "the open view stays open through a refresh");
    assert.ok(await agents.locator(".agent").count() > 0, "and keeps its rows");

    await page.locator('.rail a[data-view="specs"]').click();
    assert.equal(await page.locator("#view-agents, .agent").count(), 0, "leaving Agents takes its rows off the page");
    const readsAfter = fleetReads();
    await refreshed(page);
    await refreshed(page);
    assert.equal(await page.locator("#view-agents, .agent").count(), 0);
    assert.equal(fleetReads(), readsAfter, "and stops the fleet read");

    await agentsTab(page).click();
    await agents.locator(".agent").first().waitFor();
    await page.reload();
    assert.equal(await view(page), "specs", "a reload goes back to the last other view: Agents is never where the board opens");
    assert.equal(await page.locator("#view-agents, .agent").count(), 0);
    await context.close();
  }
});

test("a stopped T3 shows as unavailable with T3's own error, then recovers", { skip }, async () => {
  const context = await browser!.newContext({ viewport: { width: 1440, height: 800 }, colorScheme: "dark" });
  const page = await context.newPage();
  try {
    setT3(true);
    await page.goto(base + "#view-agents");
    assert.equal(await view(page), "needs-you", "an address can't make Agents the opening view");
    await page.waitForFunction(() => document.querySelector("#view-needs-you")?.textContent?.includes("T3 threads unavailable: No running T3 Code server"), undefined, { timeout: 5000 });
    await agentsTab(page).click();
    const agents = page.locator("#view-agents");
    await agents.locator(".unavailable").first().waitFor();
    const text = await agents.innerText();
    assert.ok(text.includes(`T3 threads unavailable: ${stopped}`), text);
    assert.match(text, /Builder · RD3: the dots/, "the agents file's rows still show");
    assert.doesNotMatch(text, /Other T3 threads|No live agents/);
    setT3(false);
    await page.waitForFunction(() => document.querySelector("#view-agents")?.textContent?.includes("Fleet #20: Search"), undefined, { timeout: 5000 });
  } finally {
    setT3(false);
    await context.close();
  }
});
