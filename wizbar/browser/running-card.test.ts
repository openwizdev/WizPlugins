import { accessSync, constants } from "node:fs";
import { mkdir } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";

const candidates = process.env.CHROMIUM_PATH ? [process.env.CHROMIUM_PATH] : [
  chromium.executablePath(),
  ...(process.env.PATH ?? "").split(delimiter).flatMap((dir) =>
    ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map((name) => join(dir, name))),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];
const browserPath = candidates.find((path) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
});

if (!browserPath) {
  const message = "No Chromium or Chrome found. Install Chromium with Playwright or set CHROMIUM_PATH.";
  if (process.env.WIZBAR_REQUIRE_BROWSER === "1") throw new Error(message);
  process.stderr.write(`Skipping WizBar browser tests. ${message}\n`);
}

let server: ViteDevServer;
let browser: Browser;
let url: string;
const evidence = process.env.WIZBAR_BROWSER_EVIDENCE === "1"
  ? resolve("../docs/evidence/wizbar-0-7/r1")
  : null;

beforeAll(async () => {
  server = await createServer({
    configFile: false,
    esbuild: { jsx: "automatic" },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  url = new URL("/browser/running-card.html", server.resolvedUrls!.local[0]).href;
  browser = await chromium.launch({ executablePath: browserPath });
  if (evidence) await mkdir(evidence, { recursive: true });
}, 30_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

function geometry(list: Locator) {
  return list.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const top = rect.top + node.clientTop;
    const bottom = top + node.clientHeight;
    const rows = [...node.querySelectorAll("[data-thread]")].map((row) => row.getBoundingClientRect());
    const whole = ({ top: y1, bottom: y2 }: DOMRect) => y1 >= top - 0.5 && y2 <= bottom + 0.5;
    return {
      atTop: node.scrollTop === 0,
      atBottom: node.scrollHeight - node.clientHeight - node.scrollTop < 1,
      firstWhole: whole(rows[0]!),
      lastWhole: whole(rows.at(-1)!),
      partialRows: rows.filter((row) => row.bottom > top + 0.5 && row.top < bottom - 0.5 && !whole(row)).length,
    };
  });
}

async function expectFade(fade: Locator, list: Locator, edge: "top" | "bottom") {
  const [overlay, viewport] = await Promise.all([fade.boundingBox(), list.boundingBox()]);
  expect.soft(overlay?.height, `${edge} fade covers one row of text`).toBeGreaterThanOrEqual(24);
  expect.soft(overlay?.width).toBe(viewport?.width);
  const { gradient, surface } = await fade.evaluate((node) => ({
    gradient: getComputedStyle(node).backgroundImage,
    surface: getComputedStyle(node.closest('[aria-label="Running threads"]')!).backgroundColor,
  }));
  expect.soft(gradient).toContain(edge === "top" ? "linear-gradient(to top," : "linear-gradient(");
  expect.soft(gradient).toMatch(/transparent|rgba\(0, 0, 0, 0\)/);
  expect.soft(gradient).toContain(`${surface} 85%`);
  const y = edge === "top" ? viewport!.y + 24 : viewport!.y + viewport!.height - 24;
  expect.soft(overlay?.y, `${edge} fade overlaps the edge row`).toBe(y);
}

async function tabThroughRows(page: Page, list: Locator, key: "Tab" | "Shift+Tab", steps: number) {
  const visited: string[] = [];
  const obscured: { row: string; by: string[] }[] = [];
  for (let i = 0; i < steps; i++) {
    await page.keyboard.press(key);
    const result = await list.evaluate(async (viewport) => {
      // Let the scroll event update the fades before checking their painted bounds.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const button = document.activeElement;
      const row = button?.closest("[data-thread]");
      if (!row || !viewport.contains(row)) return null;
      const bounds = button!.getBoundingClientRect();
      const visible = viewport.getBoundingClientRect();
      const by: string[] = [];
      if (bounds.top < visible.top - 0.5 || bounds.bottom > visible.bottom + 0.5) by.push("list edge");
      for (const overlay of [
        ...viewport.parentElement!.querySelectorAll("[data-scroll-fade]"),
        ...viewport.querySelectorAll("button[aria-controls]"),
      ]) {
        const rect = overlay.getBoundingClientRect();
        if (bounds.bottom > rect.top + 0.5 && bounds.top < rect.bottom - 0.5 &&
          bounds.right > rect.left + 0.5 && bounds.left < rect.right - 0.5) {
          by.push(overlay.getAttribute("data-scroll-fade") ?? "group heading");
        }
      }
      if (!button!.matches(":focus-visible")) by.push("no keyboard focus indicator");
      return { row: row.getAttribute("data-thread")!, by };
    });
    if (result) {
      visited.push(result.row);
      if (result.by.length > 0) obscured.push(result);
    }
  }
  return { visited, obscured };
}

it.skipIf(!browserPath).each([600, 900])("shows all 100 threads in a %i px window", async (height) => {
  const page = await browser.newPage({ viewport: { width: 350, height }, reducedMotion: "reduce" });
  try {
    await page.goto(url);
    const trigger = page.getByRole("button", { name: "100 running" });
    const card = page.getByRole("region", { name: "Running threads" });
    const list = card.locator('[aria-label="Threads"]');
    await trigger.hover();
    const start = (await trigger.boundingBox())!;
    const panel = (await card.boundingBox())!;
    expect.soft(panel.y, "the card fits above its trigger").toBeGreaterThanOrEqual(0);
    expect(panel.y + panel.height).toBeLessThan(start.y);
    await page.mouse.move(start.x + start.width / 2, panel.y + panel.height - 2, { steps: 12 });
    expect(await card.isVisible(), "pointer can cross the gap").toBe(true);
    await page.mouse.move(1, height - 40);
    expect(await card.isVisible()).toBe(false);

    await page.keyboard.press("Tab");
    expect(await trigger.evaluate((node) => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Tab");
    const focus = await card.evaluate((node) => {
      const focused = document.activeElement!;
      const style = getComputedStyle(focused);
      return {
        inCard: node.contains(focused) && focused.matches(":focus-visible"),
        visible: (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0)
          || (style.boxShadow !== "none" && style.boxShadow.includes("1px")),
      };
    });
    expect(focus).toEqual({ inCard: true, visible: true });

    const topFade = card.locator('[data-scroll-fade="top"]');
    const bottomFade = card.locator('[data-scroll-fade="bottom"]');
    await expect.poll(async () => await bottomFade.isVisible()).toBe(true);
    expect(await topFade.isVisible()).toBe(false);

    expect(await list.locator("[data-thread]").count()).toBe(100);
    expect.soft(await geometry(list), "top exposes the whole first row and clips no row").toMatchObject({
      atTop: true, atBottom: false, firstWhole: true, partialRows: 0,
    });
    await expectFade(bottomFade, list, "bottom");
    const summary = await card.locator("p").evaluateAll((lines) =>
      lines.map((line) => ({ text: line.textContent, height: line.getBoundingClientRect().height, fits: line.scrollWidth <= line.clientWidth })));
    expect.soft(summary).toEqual([
      { text: "100 running", height: 30, fits: true },
      { text: "100 awake · 0 starting · 0 asleep", height: 20, fits: true },
      expect.objectContaining({
        text: "Cloud agents in their own sandbox may be missing from this list. GitHub agent data is unavailable.",
        fits: true,
      }),
      { text: "0 cloud, 100 local", height: 18, fits: true },
    ]);
    if (evidence) await page.screenshot({ path: resolve(evidence, `${height}-top.png`) });
    await list.hover();
    await page.mouse.wheel(0, 300);
    await expect.poll(async () => await topFade.isVisible()).toBe(true);
    expect(await bottomFade.isVisible()).toBe(true);
    const heading = list.getByRole("button", { name: "Sample palette 60" });
    expect.soft((await heading.boundingBox())?.y, "the current spec heading stays at the top").toBe((await list.boundingBox())?.y);
    await page.mouse.wheel(0, 10_000);
    await expect.poll(async () => (await geometry(list)).atBottom).toBe(true);
    expect.soft(await geometry(list), "bottom exposes the whole last row and clips no row").toMatchObject({
      atTop: false, atBottom: true, lastWhole: true, partialRows: 0,
    });
    await expect.poll(async () => await bottomFade.isVisible()).toBe(false);
    expect(await topFade.isVisible()).toBe(true);
    await expectFade(topFade, list, "top");
    if (evidence) await page.screenshot({ path: resolve(evidence, `${height}-bottom.png`) });
    await page.mouse.wheel(0, -10_000);
    await expect.poll(async () => (await geometry(list)).firstWhole).toBe(true);

    const rows = Array.from({ length: 100 }, (_, index) => `sample-${index + 1}`);
    const controls = rows.length + 3; // Three expanded group headings.
    // Focus already sits on the first group heading (the harness legend is not a tab stop).
    const forward = await tabThroughRows(page, list, "Tab", controls - 1);
    expect.soft(forward.visited).toEqual(rows);
    expect.soft(forward.obscured, "forward Tab keeps each row clear").toEqual([]);
    const backward = await tabThroughRows(page, list, "Shift+Tab", controls - 1);
    expect.soft(backward.visited).toEqual(rows.slice(0, -1).reverse());
    expect.soft(backward.obscured, "reverse Tab keeps each row clear").toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

it.skipIf(!browserPath)("shows all large machine totals without clipping or ellipsis", async () => {
  const page = await browser.newPage({ viewport: { width: 350, height: 600 } });
  try {
    await page.goto(`${url}?large-summary=1`);
    await page.getByRole("button", { name: "360 running, 120 waiting on you" }).hover();
    const card = page.getByRole("region", { name: "Running threads" });
    const waiting = card.getByText("120 waiting on you");
    const machines = card.getByText("120 cloud, 120 local, 120 unknown");
    await waiting.waitFor({ state: "visible" });
    await machines.waitFor({ state: "visible" });
    for (const line of [waiting, machines]) {
      const layout = await line.evaluate((node) => ({
        fitsWidth: node.scrollWidth <= node.clientWidth,
        fitsHeight: node.scrollHeight <= node.clientHeight,
        textOverflow: getComputedStyle(node).textOverflow,
      }));
      expect(layout).toEqual({ fitsWidth: true, fitsHeight: true, textOverflow: "clip" });
    }
  } finally {
    await page.close();
  }
});

it.skipIf(!browserPath)("R6 keeps three-digit footer counts on one line at 300 px and shortens as designed", async () => {
  const page = await browser.newPage({ viewport: { width: 300, height: 600 } });
  try {
    await page.goto(`${url}?narrow-footer=1`);
    const status = page.getByRole("status", { name: "125 running, 120 waiting on you, 105 on GitHub" });
    await status.waitFor({ state: "visible" });
    await expect.poll(async () => status.evaluate((node) => {
      const text = node.querySelector('[aria-hidden="true"]') as HTMLElement;
      return {
        text: text.textContent,
        oneLine: node.getBoundingClientRect().height <= 22,
        fits: text.scrollWidth <= text.clientWidth,
        hasGitHub: node.querySelector("[data-on-github]") !== null,
      };
    })).toEqual({
      text: "125 running · 120 waiting on you",
      oneLine: true,
      fits: true,
      hasGitHub: false,
    });

    await page.setViewportSize({ width: 210, height: 600 });
    await expect.poll(async () => status.evaluate((node) => {
      const text = node.querySelector('[aria-hidden="true"]') as HTMLElement;
      return {
        text: text.textContent,
        oneLine: node.getBoundingClientRect().height <= 22,
        fits: text.scrollWidth <= text.clientWidth,
        hasGitHub: node.querySelector("[data-on-github]") !== null,
      };
    })).toEqual({
      text: "125 running · 120 waiting",
      oneLine: true,
      fits: true,
      hasGitHub: false,
    });
  } finally {
    await page.close();
  }
});

it.skipIf(!browserPath)("R2 keeps all thread card detail icons inside the card at 300 px", async () => {
  const page = await browser.newPage({ viewport: { width: 300, height: 400 } });
  try {
    await page.goto(`${url}?dense-card=1`);
    const details = page.getByRole("group", { name: "Thread details" });
    await details.waitFor({ state: "visible" });
    await page.getByText("Opus 5.5 · Medium").waitFor({ state: "visible" });
    const bounds = await details.evaluate((group) => {
      const card = group.closest("li")!.firstElementChild!.getBoundingClientRect();
      const groupRect = group.getBoundingClientRect();
      const icons = [...group.querySelectorAll('[role="img"]')].map((el) => ({
        label: el.getAttribute("aria-label"),
        right: el.getBoundingClientRect().right,
      }));
      return {
        overflow: getComputedStyle(group).overflow,
        groupWithinCard: groupRect.right <= card.right + 0.5,
        iconsWithinCard: icons.every((icon) => icon.right <= card.right + 0.5),
        iconCount: icons.length,
        // Line 2 stays one line: no chip wraps (about 18 px tall at this size).
        oneLine: groupRect.height <= 22,
      };
    });
    expect(bounds).toEqual({
      overflow: "hidden",
      groupWithinCard: true,
      iconsWithinCard: true,
      iconCount: 2,
      oneLine: true,
    });
  } finally {
    await page.close();
  }
});

it.skipIf(!browserPath).each([320, 390])("dismisses the hovered location with Escape when focus is outside the card at %i px", async (width) => {
  const page = await browser.newPage({ viewport: { width, height: 400 } });
  try {
    await page.goto(`${url}?dense-card=1`);
    const cardLink = page.getByRole("link", { name: "Dense card with every detail chip at 300 px" });
    const location = page.getByText("room/1042-refine-command-palette-a1b2", { exact: true });
    await location.waitFor({ state: "attached", timeout: 10_000 });
    // comment-ok: The fixture loads the host stylesheet, which lacks these plugin-specific Tailwind variants.
    await page.addStyleTag({
      content: `
        @media (hover: hover) {
          [class~="group/card"]:hover [class~="group-hover/card:block"] { display: block; }
        }
        [class~="group/card"]:focus-within [class~="group-focus-within/card:block"] { display: block; }
      `,
    });
    await page.evaluate(() => {
      const button = document.createElement("button");
      button.textContent = "Outside the thread card";
      document.body.prepend(button);
    });
    const outside = page.getByRole("button", { name: "Outside the thread card" });
    await outside.focus();
    expect(await location.isVisible()).toBe(false);

    await cardLink.hover();
    await expect.poll(() => location.isVisible(), { message: "Hover reveals the location", timeout: 2_000 }).toBe(true);
    expect(await outside.evaluate((button) => button === document.activeElement)).toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(() => location.isVisible(), { message: "Escape hides the hovered location", timeout: 2_000 }).toBe(false);
    expect(await outside.evaluate((button) => button === document.activeElement)).toBe(true);
    expect(await cardLink.getAttribute("aria-describedby")).toBe(await location.getAttribute("id"));

    await outside.hover();
    await cardLink.hover();
    await expect.poll(() => location.isVisible()).toBe(true);
  } finally {
    await page.close();
  }
}, 20_000);

it.skipIf(!browserPath).each([200, 240, 280, 320])("keeps 'N needs you' whole on a %i px spec row", async (width) => {
  const page = await browser.newPage({ viewport: { width: 360, height: 300 } });
  try {
    await page.goto(`${url}?narrow-spec=${width}`);
    const needs = page.locator("[data-needs-you]");
    await needs.waitFor({ state: "visible" });
    const fit = await needs.evaluate((note) => {
      const box = note.getBoundingClientRect();
      const clip = note.closest("[data-notes]")!.getBoundingClientRect();
      return {
        text: note.textContent,
        whole: note.scrollWidth <= note.clientWidth + 0.5,
        inside: box.left >= clip.left - 0.5 && box.right <= clip.right + 0.5 && box.top >= clip.top - 0.5 && box.bottom <= clip.bottom + 0.5,
      };
    });
    expect(fit).toEqual({ text: "1 needs you", whole: true, inside: true });
    // Screen readers hear the full words for the short done note.
    expect(await page.locator("[data-spec] .sr-only").first().textContent()).toBe("1 done in the last hour");
  } finally {
    await page.close();
  }
});
