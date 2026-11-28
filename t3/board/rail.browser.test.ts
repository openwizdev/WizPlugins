import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { syntheticSpecs } from "./fixtures/synthetic.ts";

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
if (missing && process.env.T3_REQUIRE_BROWSER === "1") throw new Error(`The rail's browser test can't run: ${missing}`);
const skip = missing ? `skipped: ${missing}` : false;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
let browser: Browser | null = null;
let server: ChildProcess | null = null;
let home = "";
let base = "";

before(async () => {
  if (skip) return;
  home = mkdtempSync(join(tmpdir(), "wizbar-t3-rail-"));
  server = spawn(process.execPath, [here("./server.ts"), "--port", "0", "--home", home, "--repo", "example/site", "--producer", here("./fixtures/fake-producer.ts"),
    "--refresh", "1",
    "--pin", "Slack=https://example.slack.com/", "--pin", "Terminal=http://localhost:7681/"], { stdio: ["ignore", "pipe", "pipe"] });
  base = await new Promise<string>((resolve, reject) => {
    let out = "";
    server!.stdout!.on("data", (d) => {
      out += d;
      const m = /http:\/\/localhost:(\d+)/.exec(out);
      if (m) resolve(`http://localhost:${m[1]}/`);
    });
    server!.on("exit", (code) => reject(new Error(`server exited ${code}`)));
  });
  browser = await playwright!.chromium.launch({ executablePath: browserPath });
});

after(async () => {
  await browser?.close();
  server?.kill();
  if (home) rmSync(home, { recursive: true, force: true });
});

async function open(width: number, options: { touch?: boolean } = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser!.newContext({ viewport: { width, height: 800 }, colorScheme: "dark", hasTouch: options.touch ?? false });
  const page = await context.newPage();
  await page.goto(base);

  await page.waitForFunction(() => document.querySelector("#view-specs .spec") !== null, undefined, { timeout: 10_000 });
  return { context, page };
}
const tab = (page: Page, label: string) => page.locator(".rail .tab").filter({ has: page.locator(".label", { hasText: new RegExp(`^${label}`) }) });
const labelOf = (page: Page, label: string) => tab(page, label).locator(".label");
const opacity = (page: Page, label: string) => labelOf(page, label).evaluate((el) => getComputedStyle(el).opacity);
const settled = (page: Page, label: string, value: string) =>
  page.waitForFunction(([l, v]) => [...document.querySelectorAll(".rail .tab")].some((t) => t.querySelector(".label")?.firstChild?.textContent === l
    && getComputedStyle(t.querySelector(".label")!).opacity === v), [label, value] as const, { timeout: 2000 });
const view = (page: Page) => page.evaluate(() => document.body.dataset.view);

async function capture(page: Page, width: number) {
  const path = process.env.T3_SCREENSHOTS;
  if (!path) return;
  mkdirSync(path, { recursive: true });
  await page.screenshot({ path: join(path, `needs-you-${width}.png`), animations: "disabled" });
  await tab(page, "Specs").click();
  await page.mouse.move(300, 700);
  await page.screenshot({ path: join(path, `specs-${width}.png`), animations: "disabled" });
}

test("from 420 px the rail shows each label beside its icon", { skip }, async () => {
  for (const width of [1440, 420]) {
    const { context, page } = await open(width);
    const rail = (await page.locator(".rail").boundingBox())!;
    assert.ok(rail.width >= 120, `rail ${rail.width}px wide at ${width}`);
    for (const label of ["Needs you", "Specs", "Slack", "Terminal"]) {
      assert.equal(await opacity(page, label), "1", `${label} at ${width}`);
      const box = (await labelOf(page, label).boundingBox())!;
      assert.ok(box.x + box.width <= rail.x + rail.width, `${label} sits inside the rail at ${width}`);
      assert.equal(await labelOf(page, label).evaluate((el) => el.scrollWidth <= el.clientWidth), true, `${label} isn't cut at ${width}`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, "nothing spills sideways");
    if (width === 1440) await capture(page, width);
    await context.close();
  }
});

test("under 420 px the rail shows icons only, and a label on hover or keyboard focus", { skip }, async () => {
  const { context, page } = await open(419);
  assert.ok(((await page.locator(".rail").boundingBox())!.width) <= 46, "a narrow rail at 419 px");
  await context.close();

  const { context: c390, page: p } = await open(390);
  const rail = (await p.locator(".rail").boundingBox())!;
  assert.ok(rail.width <= 46, `rail ${rail.width}px wide`);
  for (const label of ["Needs you", "Specs", "Slack", "Terminal"]) assert.equal(await opacity(p, label), "0", `${label} hidden`);
  assert.equal(await p.locator('.rail [data-badge="needs-you"]').isVisible(), true, "Now keeps a dot for what needs you");

  await tab(p, "Specs").hover();
  await settled(p, "Specs", "1");
  const shown = (await labelOf(p, "Specs").boundingBox())!;
  assert.ok(shown.x >= rail.x + rail.width, "the label shows to the right of the rail, over the board");
  await p.mouse.move(300, 700);
  await settled(p, "Specs", "0");

  await p.keyboard.press("Tab");
  assert.equal(await p.evaluate(() => (document.activeElement as HTMLElement).dataset.view), "needs-you");
  await settled(p, "Needs you", "1");
  await p.keyboard.press("Tab");
  await settled(p, "Specs", "1");
  await settled(p, "Needs you", "0");

  for (const key of ["specs", "needs-you"]) {
    await p.evaluate((k) => { location.hash = `#view-${k}`; }, key);
    await p.waitForFunction((selected) => document.body.dataset.view === selected, key);
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), 390, `${key} doesn't spill sideways at 390 px`);
  }
  await capture(p, 390);
  await c390.close();
});

test("under 420 px a long press shows the label and doesn't open the tab; a tap does", { skip }, async () => {
  const { context, page } = await open(390, { touch: true });
  const press = (type: string) => tab(page, "Specs").evaluate((el, t) =>
    el.dispatchEvent(new PointerEvent(t, { pointerType: "touch", bubbles: true, isPrimary: true })), type);
  await press("pointerdown");
  await page.waitForFunction(() => document.querySelector('.rail [data-view="specs"].peek') !== null);
  await settled(page, "Specs", "1");
  await press("pointerup");
  await tab(page, "Specs").evaluate((el) => (el as HTMLElement).click());
  assert.equal(await view(page), "needs-you", "the press only showed the label");

  const box = (await tab(page, "Specs").boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  assert.equal(await view(page), "specs");
  await settled(page, "Specs", "0");
  await context.close();
});

test("one view at a time; it stays open, with focus, through a refresh and a reload, and the badges follow", { skip }, async () => {
  const { context, page } = await open(1440);
  assert.equal(await view(page), "needs-you");
  assert.equal(await page.locator("#view-agents, #view-usage").count(), 0);
  assert.equal(await page.locator("#view-needs-you").isVisible(), true);
  assert.equal(await page.locator("#view-specs").isVisible(), false);
  assert.equal(await tab(page, "Needs you").getAttribute("aria-current"), "page");
  assert.equal(await page.locator('.rail [data-badge="needs-you"] b').textContent(), "1");

  await tab(page, "Specs").click();
  assert.equal(await view(page), "specs");
  assert.equal(await page.evaluate(() => location.hash), "#view-specs");
  assert.equal(await page.locator("#view-specs").isVisible(), true);
  assert.equal(await page.locator("#view-needs-you").isVisible(), false);
  assert.equal(await tab(page, "Specs").getAttribute("aria-current"), "page");
  assert.equal(await tab(page, "Needs you").getAttribute("aria-current"), null);

  const changed = syntheticSpecs(Date.now());
  changed.specs[0]!.tickets.find((ticket) => ticket.state === "building")!.state = "needs-you";
  writeFileSync(join(home, ".openwiz", "specs.v2.json"), JSON.stringify(changed));

  await page.evaluate(() => { document.querySelector("#board header")!.setAttribute("data-old", ""); });
  await page.waitForFunction(() => document.querySelector("#board header[data-old]") === null, undefined, { timeout: 5000 });
  assert.equal(await view(page), "specs");
  assert.equal(await page.locator("#view-specs").isVisible(), true);
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.view), "specs", "the rail keeps focus: it isn't redrawn");
  await page.waitForFunction(() => document.querySelector('.rail [data-badge="needs-you"] b')?.textContent === "2");

  await page.reload();
  assert.equal(await view(page), "specs");
  await page.goto(base);
  assert.equal(await view(page), "specs", "the session remembers the view without the address");
  const fresh = await context.newPage();
  await fresh.goto(base + "#view-agents");
  assert.equal(await view(fresh), "needs-you", "an unavailable view cannot be the default");
  await context.close();
});

test("pinned links open in a new tab and leave the board as it is", { skip }, async () => {
  const { context, page } = await open(1440);
  const pins = await page.locator(".rail .pin").evaluateAll((links) => links.map((a) => [a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")]));
  assert.deepEqual(pins, [["https://example.slack.com/", "_blank", "noopener noreferrer"], ["http://localhost:7681/", "_blank", "noopener noreferrer"]]);
  await context.close();
});
