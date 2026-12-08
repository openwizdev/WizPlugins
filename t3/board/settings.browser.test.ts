import assert from "node:assert/strict";
import { accessSync, constants, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import type { Browser } from "playwright-core";
import { buildBoard, pickSpecs, readAgents } from "./board.ts";
import { createFakeSettingsServer } from "./fake-settings-server.ts";
import type { SettingsJson, SettingsSetRequest, SettingsWriteAnswer } from "./settings-api.ts";
import { railCss, renderRail } from "./rail.ts";
import { renderPage } from "./render.ts";
import { createSettingsClient, readBusy, readUsage, settingsCss, settingsScript, settingsView } from "./settings.ts";
import { syntheticBusy, syntheticSettings, syntheticUsage } from "./settings.test.ts";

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
if (missing && process.env.T3_REQUIRE_BROWSER === "1") throw new Error(`The Settings view's browser test can't run: ${missing}`);
const skip = missing ? `skipped: ${missing}` : false;

const token = "synthetic-page-token";
const now = Date.parse("2030-01-10T12:05:00Z");
let saved: Record<string, SettingsJson> = {};
const sets: SettingsSetRequest[] = [];
const undos: unknown[] = [];
const asked: string[] = [];
let lastChange: { path: string; old: SettingsJson; new: SettingsJson } | null = null;
const changed = (changes: { path: string; old: SettingsJson; new: SettingsJson }[]): SettingsWriteAnswer =>
  ({ schema: "openwiz.settings-cli.v1", kind: "changed", version: 2, changes });
const fake = createFakeSettingsServer({
  pageToken: token,
  set: (request) => {
    sets.push(request);
    if (request.path === "hosts.home.reviewer") return { schema: "openwiz.settings-cli.v1", kind: "refused", reason: "Synthetic refusal: that host is busy." };
    lastChange = { path: request.path, old: saved[request.path] ?? null, new: request.value };
    saved[request.path] = request.value;
    return changed([lastChange]);
  },
  undo: (request) => {
    undos.push(request);
    if (!lastChange) return { kind: "unavailable", reason: "Nothing to undo." };
    const back = { path: lastChange.path, old: lastChange.new, new: lastChange.old };
    saved[back.path] = back.new;
    lastChange = null;
    return changed([back]);
  },
  askWiz: ({ words }) => { asked.push(words); },
});

async function body(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

let browser: Browser | null = null;
let server: Server | null = null;
let base = "";

async function page(base: string): Promise<string> {
  const client = createSettingsClient((input, init) => fetch(new URL(input, base), init), token);
  const board = buildBoard({ specs: pickSpecs({ kind: "missing" }, { kind: "missing" }, now), agents: readAgents({ kind: "missing" }, now), t3: "off", now });
  const boardCss = /<style>([\s\S]*?)<\/style>/.exec(renderPage(board, { refreshSeconds: 0 }))![1]!;
  const view = settingsView({ settings: await client.read(), usage: readUsage(syntheticUsage), busy: readBusy(syntheticBusy, now), cards: [], client });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="openwiz-page-token" content="${token}"><title>WizBar Settings</title><style>${boardCss}${railCss}${settingsCss}</style></head>`
    + `<body data-view="settings"><div class="shell">${renderRail({ needsYouCount: 0, current: "settings", settings: true })}`
    + `<main><div class="view" id="view-settings" data-view="settings" style="display:block">${view}</div></main></div>`
    + `<script nonce="synthetic">${settingsScript}</script></body></html>`;
}

before(async () => {
  if (skip) return;
  const settings = syntheticSettings();
  saved = { "roles.builder": settings.settings.roles && (settings.settings.roles as Record<string, SettingsJson>).builder! };
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", base);
    if (url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-synthetic'; connect-src 'self'" });
      return response.end(await page(base));
    }
    const input = request.method === "POST" ? (await body(request)).toString("utf8") : undefined;
    const reply = url.pathname === "/api/settings" && request.method === "GET"
      ? Response.json(settings)
      : await fake(new Request(url, { method: request.method, headers: request.headers as Record<string, string>, body: input }));
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(await reply.text());
  }).listen(0, "127.0.0.1");
  await new Promise((done) => server!.once("listening", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await playwright!.chromium.launch({ executablePath: browserPath });
});

after(async () => {
  await browser?.close();
  server?.close();
  server?.closeAllConnections();
});

test("at 390 and 1440 px the Settings view fits, reads large, writes with a tap, undoes, and asks Wiz", { skip }, async () => {
  for (const width of [390, 1440]) {
    sets.length = 0; undos.length = 0; asked.length = 0; lastChange = null;
    const context = await browser!.newContext({ viewport: { width, height: 1100 }, colorScheme: "dark" });
    const tab = await context.newPage();
    const errors: string[] = [];
    tab.on("pageerror", (error) => { errors.push(error.message); });
    await tab.goto(base);

    assert.equal(await tab.locator('.rail a[data-view="settings"]').getAttribute("aria-current"), "page", "Settings is the current rail tab");
    assert.deepEqual(await tab.locator("[data-part]").evaluateAll((parts) => parts.map((part) => (part as HTMLElement).dataset.part)),
      ["ask", "who", "where", "usage"]);
    assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth), width, "nothing spills sideways");
    const spills = await tab.locator(".s-row").evaluateAll((rows) => rows.filter((row) => row.scrollWidth > row.clientWidth + 1).length);
    assert.equal(spills, 0, "no row spills");
    const overlaps = await tab.locator(".s-row").evaluateAll((rows) => rows.flatMap((row) => {
      const name = row.querySelector(".s-name")!.getBoundingClientRect();
      const value = row.querySelector("select, .s-val")!;
      const boxes = [value, ...value.querySelectorAll("*")].map((part) => part.getBoundingClientRect()).filter((box) => box.width > 0);
      const apart = boxes.every((box) => name.right <= box.left + 0.5 || name.bottom <= box.top + 0.5);
      return apart ? [] : [row.textContent];
    }));
    assert.deepEqual(overlaps, [], "each row's name and value are readable side by side or stacked, never on top of each other");
    const sizes = await tab.locator(".s-row select, .s-row .s-val").evaluateAll((values) => values.map((value) => parseFloat(getComputedStyle(value).fontSize)));
    assert.ok(sizes.length >= 12 && sizes.every((size) => size >= 16), `row values read at 16 px or more: ${sizes}`);
    if (process.env.T3_SCREENSHOTS) {
      mkdirSync(process.env.T3_SCREENSHOTS, { recursive: true });
      await tab.screenshot({ path: join(process.env.T3_SCREENSHOTS, `settings-${width}.png`), animations: "disabled" });
    }

    const reviewer = tab.locator('select[data-path="roles.reviewer"]');
    const greyed = await reviewer.locator("option:disabled").evaluateAll((options) => options.map((o) => o.textContent!));
    assert.equal(greyed.length, 4, "both Claude choices on both open Claude accounts");
    assert.ok(greyed.every((label) => label.startsWith("claude-") && label.endsWith("same family as the Builder")), greyed.join("\n"));
    assert.equal(await tab.locator(".s-why").innerText(), "Greyed out: Claude choices, because the Builder is Claude and reviews must be cross-family.");
    assert.equal(await tab.locator("text=held-back").count(), 0, "no reserved account");

    const builder = tab.locator('select[data-path="roles.builder"]');
    await builder.focus();
    const pick = await builder.locator("option", { hasText: "opus-5-5 · medium · personal" }).first().getAttribute("value");
    await builder.selectOption(pick!);
    const result = tab.locator("[data-settings-result]");
    await result.locator("button", { hasText: "Undo" }).waitFor();
    assert.equal(await tab.evaluate(() => (document.activeElement as HTMLElement).dataset.path), "roles.builder", "focus stays on the row after a write");
    assert.equal(sets.length, 1);
    assert.equal(sets[0]!.path, "roles.builder");
    assert.deepEqual(sets[0]!.value, JSON.parse(pick!));
    assert.match(await result.innerText(), /Changed\s+roles\.builder: claude-opus-5-5 · medium · work → claude-opus-5-5 · medium · personal/);
    assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth), width, "the result fits too");

    await result.locator("button", { hasText: "Undo" }).click();
    await result.locator("text=Undone").waitFor();
    assert.deepEqual(undos, [{}]);
    assert.match(await result.innerText(), /roles\.builder: claude-opus-5-5 · medium · personal → claude-opus-5-5 · medium · work/);
    assert.match(await builder.inputValue(), /"account":"work"/, "Undo puts the row back");
    assert.equal(await tab.evaluate(() => (document.activeElement as HTMLElement).dataset.path), "roles.builder", "focus returns to the row");

    const home = tab.locator('select[data-path="hosts.home.reviewer"]');
    const before = await home.inputValue();
    await home.selectOption(JSON.stringify("boat"));
    await result.locator("text=Not changed: Synthetic refusal: that host is busy.").waitFor();
    assert.equal(await home.inputValue(), before, "a refused write puts the row back to the saved value");
    assert.equal(await result.locator("button").count(), 0, "a refusal offers no Undo");

    const words = "  Use the work account\tfor reviews  ";
    await tab.locator("#settings-ask-words").fill(words);
    await tab.locator("[data-settings-ask] button[type=submit]").click();
    await tab.locator("[data-settings-ask-status]", { hasText: "Sent to Wiz" }).waitFor();
    assert.deepEqual(asked, [words], "the words go unchanged");
    assert.deepEqual(errors, []);
    await context.close();
  }
});
