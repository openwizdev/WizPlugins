import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeSettingsServer, SETTINGS_SHOW_FIXTURE } from "./fake-settings-server.ts";
import type { SettingsCard, SettingsReadAnswer, SettingsShowAnswer } from "./settings-api.ts";

const now = Date.parse("2030-01-10T12:05:00Z");
const token = "synthetic-page-token";

async function load() {
  const module = import("./settings.ts");
  await assert.doesNotReject(module, "the Settings view module is available");
  return module;
}

// Synthetic settings in the settings contract's shape: two families, one reserved account.
export const syntheticSettings = (): SettingsShowAnswer => ({
  ...SETTINGS_SHOW_FIXTURE,
  settings: {
    ...SETTINGS_SHOW_FIXTURE.settings,
    roles: {
      orchestrator: { harness: "claude-code", model: "claude-opus-5-5", effort: "high", account: "work", fallback: [] },
      builder: {
        harness: "claude-code", model: "claude-opus-5-5", effort: "medium", account: "work",
        fallback: [{ harness: "claude-code", model: "claude-opus-5-5", effort: "medium", account: "personal" }],
      },
      fixer: "follows builder",
      reviewer: { harness: "codex", model: "gpt-6.2-sol", effort: "medium", account: "codex-work", fallback: [] },
      small_builder: "follows builder",
    },
    accounts: {
      work: { harness: "claude-code", host: "local", reserved: false },
      personal: { harness: "claude-code", host: "local", reserved: false },
      "codex-work": { harness: "codex", host: "local", reserved: false },
      "held-back": { harness: "codex", host: "local", reserved: true },
    },
    hosts: { home: { orchestrator: "local", builder: "local", reviewer: "local" }, overflow: { serves: "builder", host: "boat" }, max_agents: 3, projects: {} },
    drivers: { local: true, boat: true, "off-host": false },
  },
});

export const syntheticUsage = {
  schema: "openwiz.usage.v1",
  lanes: [
    { lane: "local:claude:work", label: "work", driver: "local", source: "claude /usage", status: "signed-in",
      windows: [{ label: "Session", used_percent: 12, resets_at: "2030-01-10T15:00:00Z" }, { label: "Weekly", used_percent: 38.5, resets_at: "2030-01-13T00:00:00Z" }],
      checked_at: "2030-01-10T12:00:00Z", target: { amount: 40, unit: "percent", by: "2030-01-13T00:00:00Z" }, margin: 5, pace: "on pace" },
    { lane: "local:claude:personal", label: "personal", driver: "local", source: "claude /usage", status: "signed-out", windows: [], checked_at: "2030-01-10T12:00:00Z" },
    { lane: "local:codex:codex-work", label: "codex-work", driver: "local", source: "codex app-server", status: "unavailable", windows: [],
      checked_at: "2030-01-10T12:00:00Z", reason: "probe-failed", message: "probe failed" },
  ],
};

export const syntheticBusy = {
  schema: "openwiz.hosts.v1",
  read_at: "2030-01-10T12:00:00Z",
  hosts: [
    { driver: "local", home_for: ["orchestrator", "builder", "reviewer"], overflow: false, running: 2, max_agents: 3, full: false },
    { driver: "boat", home_for: [], overflow: true, running: 1, max_agents: null, full: false },
  ],
};

const card = (id: string, title: string, order: number): SettingsCard => ({
  id, title, order, render: () => `<h3>${title}</h3><ul><li class="s-row"><span class="s-name">Row</span><span class="s-val">value</span></li></ul>`,
});

const unusedClient = {
  read: () => assert.fail("rendering does not read"), set: () => assert.fail("rendering does not write"),
  undo: () => assert.fail("rendering does not undo"), askWiz: () => assert.fail("rendering does not ask"),
};

async function view(overrides: { settings?: SettingsReadAnswer; usage?: unknown; busy?: unknown; cards?: readonly SettingsCard[] } = {}) {
  const { settingsView, readUsage, readBusy } = await load();
  return settingsView({
    settings: overrides.settings ?? syntheticSettings(),
    usage: readUsage("usage" in overrides ? overrides.usage : syntheticUsage),
    busy: readBusy("busy" in overrides ? overrides.busy : syntheticBusy, now),
    cards: overrides.cards ?? [],
    client: unusedClient,
  });
}

const options = (html: string, path: string) => {
  const select = new RegExp(`<select[^>]*data-path="${path.replace(".", "\\.")}"[^>]*>(.*?)</select>`).exec(html);
  assert.ok(select, `a dropdown for ${path}`);
  return [...select[1]!.matchAll(/<option([^>]*)>([^<]*)<\/option>/g)].map(([, attrs, label]) => ({ attrs: attrs!, label: label! }));
};

// catches: parts out of the mock's order, a listed card dropped or shown before the mock's parts, a row with two values.
test("the view shows the mock's four parts in order, one value per row, then each listed card in its order", async () => {
  const html = await view({ cards: [card("persona", "Persona", 20), card("keys", "Accounts and keys", 10)] });
  const parts = [...html.matchAll(/data-part="([a-z-]+)"/g)].map(([, part]) => part);
  assert.deepEqual(parts, ["ask", "who", "where", "usage", "keys", "persona"]);
  assert.match(html, /Ask Wiz to change anything/);
  assert.equal([...html.matchAll(/class="s-example"/g)].length, 2, "two synthetic examples under the Ask box");
  assert.ok(html.indexOf("Tap any row to change it, or just tell Wiz · undo keeps 10 versions") > html.indexOf('data-card="persona"'));
  const rows = [...html.matchAll(/<li class="s-row[^"]*">(.*?)<\/li>/g)].map(([, row]) => row!);
  assert.ok(rows.length >= 12, `rows: ${rows.length}`);
  for (const row of rows) {
    assert.equal([...row.matchAll(/<select|class="s-val"/g)].length, 1, `one value in ${row}`);
  }
  assert.deepEqual([...html.matchAll(/<span class="s-name">([^<]*)<\/span>/g)].map(([, name]) => name).slice(0, 13), [
    "Orchestrator", "Builder", "Fixer", "Reviewer", "Small builder",
    "Home · Orchestrator", "Home · Builder", "Home · Reviewer", "When full",
    "work · claude", "personal · claude", "codex-work · codex", "Row",
  ]);
  assert.match(html, /<option[^>]*selected[^>]*>claude-opus-5-5 · medium · work · Weekly 39%<\/option>/);
  assert.match(html, /<option[^>]*selected[^>]*>local · 2 of 3 running<\/option>/);
  assert.match(html, /<option[^>]*selected[^>]*>boat · 1 running<\/option>/);
  assert.match(html, /Weekly 39%<\/span><span class="s-pace">on pace</);
  assert.match(html, /personal · claude<\/span><span class="s-val">signed out</);
  assert.match(html, /codex-work · codex<\/span><span class="s-val">unavailable: probe failed</);
});

// catches: a reviewer choice of the builder's family left selectable, a missing reason, a reserved account offered anywhere.
test("the reviewer dropdown greys out the builder's family with the reason, and reserved accounts appear in no dropdown", async () => {
  const html = await view();
  const reviewer = options(html, "roles.reviewer");
  const claude = reviewer.filter(({ label }) => label.startsWith("claude-"));
  assert.ok(claude.length >= 2);
  for (const option of claude) {
    assert.match(option.attrs, / disabled/, option.label);
    assert.match(option.label, /same family as the Builder/);
  }
  assert.ok(reviewer.some(({ attrs, label }) => label.startsWith("gpt-6.2-sol") && !attrs.includes("disabled")));
  assert.match(html, /Greyed out: Claude choices, because the Builder is Claude and reviews must be cross-family\./);
  const builder = options(html, "roles.builder");
  assert.ok(builder.every(({ attrs }) => !attrs.includes("disabled")), "only the reviewer is greyed");
  assert.doesNotMatch(html, /held-back/, "a reserved account appears in no dropdown");
  assert.ok(builder.some(({ label }) => label === "claude-opus-5-5 · medium · personal · signed out"), "each account shows its meter");
  assert.ok(reviewer.some(({ label }) => label === "gpt-6.2-sol · medium · codex-work · meter unavailable"));
  assert.ok(options(html, "hosts.overflow").every(({ label }) => !label.includes("off-host")), "only turned-on drivers are offered");
});

test("an account's meter reads the lane the usage command names with the settings harness id, and a duplicate never changes the pick", async () => {
  const work = syntheticUsage.lanes[0]!;
  const cli = { ...work, lane: "local:claude-code:work" };
  const rest = syntheticUsage.lanes.slice(1);
  const selected = /<option[^>]*selected[^>]*>claude-opus-5-5 · medium · work · Weekly 39%<\/option>/;
  const html = await view({ usage: { ...syntheticUsage, lanes: [cli, ...rest] } });
  assert.match(html, selected, "a local:claude-code:<label> lane is the account's meter");
  assert.doesNotMatch(html, /· work · no meter/);

  const short = { ...work, windows: [{ ...work.windows[1]!, used_percent: 7 }] };
  const values = (page: string) => options(page, "roles.builder").map(({ attrs }) => /value="([^"]*)"/.exec(attrs)![1]);
  for (const lanes of [[cli, short, ...rest], [short, cli, ...rest]]) {
    const both = await view({ usage: { ...syntheticUsage, lanes } });
    assert.match(both, selected, "the lane with the exact harness id is the meter, in either order");
    assert.doesNotMatch(both, /· work · Weekly 7%/);
    assert.deepEqual(values(both), values(html), "the value a tap writes is the same whichever lane is the meter");
  }
  const other = await view({ usage: { ...syntheticUsage, lanes: [{ ...cli, lane: "local:claude-code:elsewhere", label: "elsewhere" }, ...rest] } });
  assert.match(other, /claude-opus-5-5 · medium · work · no meter/, "another account's lane is not this account's meter");
  const codex = await view({ usage: { ...syntheticUsage, lanes: [{ ...work, lane: "local:claude:codex-work", label: "codex-work" }, ...syntheticUsage.lanes.slice(0, 2)] } });
  assert.match(codex, /gpt-6\.2-sol · medium · codex-work · no meter/, "a Claude lane is never a Codex account's meter");
});

// catches: an unreadable settings file, usage reading or busy snapshot shown as zero or as a default.
test("unreadable settings, usage or busy counts show unavailable, never zero or a default", async () => {
  const missing = await view({ settings: { kind: "unavailable", reason: "Settings file is missing." }, usage: { status: "unavailable", reason: "probe-failed" }, busy: null });
  assert.match(missing, /Settings unavailable: Settings file is missing\./);
  assert.match(missing, /Usage unavailable/);
  assert.doesNotMatch(missing, /<select|\b0\b|not set|0%/);
  assert.match(missing, /data-part="ask"/, "the Ask box still works");

  const unreadable = await view({ usage: { schema: "openwiz.usage.v1", lanes: [{ lane: "local:claude:work" }] }, busy: { ...syntheticBusy, read_at: "2030-01-10T11:00:00Z" } });
  assert.match(unreadable, /Usage unavailable/);
  assert.match(unreadable, /claude-opus-5-5 · medium · work · meter unavailable/);
  assert.match(unreadable, /local · busy count unavailable/);
  assert.doesNotMatch(unreadable, /\d+ running|\d+%/);

  const { readBusy } = await load();
  const bad = [
    undefined, "{", { ...syntheticBusy, schema: "openwiz.hosts.v0" }, { ...syntheticBusy, read_at: "2030-01-10T12:06:00Z" },
    { ...syntheticBusy, hosts: [{ ...syntheticBusy.hosts[0], running: -1 }] },
    { ...syntheticBusy, hosts: [{ ...syntheticBusy.hosts[0], running: 3, full: false }] },
    { ...syntheticBusy, hosts: [syntheticBusy.hosts[0], syntheticBusy.hosts[0]] },
  ];
  for (const snapshot of bad) assert.equal(readBusy(snapshot, now).status, "unavailable", JSON.stringify(snapshot));
});

// catches: a tap that drops the role's saved fallback, or a value that is not the chosen one.
test("a role option writes the chosen choice and keeps the role's saved fallback", async () => {
  const html = await view();
  const personal = options(html, "roles.builder").find(({ label }) => label.startsWith("claude-opus-5-5 · medium · personal"));
  const value = JSON.parse(/value="([^"]*)"/.exec(personal!.attrs)![1]!.replaceAll("&quot;", "\""));
  assert.deepEqual(value, {
    account: "personal", effort: "medium", fallback: [{ harness: "claude-code", model: "claude-opus-5-5", effort: "medium", account: "personal" }],
    harness: "claude-code", model: "claude-opus-5-5",
  });
});

// catches: the route client posting without the page token, rewriting the Ask words, or throwing on a failed read.
test("the route client sends the page token and the words unchanged, and turns failed reads into unavailable", async () => {
  const { createSettingsClient } = await load();
  const asked: string[] = [];
  const sets: unknown[] = [];
  const fake = createFakeSettingsServer({ pageToken: token, askWiz: ({ words }) => { asked.push(words); }, set: (request) => {
    sets.push(request);
    return { schema: "openwiz.settings-cli.v1", kind: "changed", version: 2, changes: [{ path: request.path, old: false, new: request.value }] };
  } });
  const client = createSettingsClient((input, init) => fake(new Request(new URL(String(input), "http://localhost"), init)), token);
  assert.equal((await client.read()).kind, "show");
  assert.deepEqual(await client.set({ path: "telemetry", value: true }), {
    schema: "openwiz.settings-cli.v1", kind: "changed", version: 2, changes: [{ path: "telemetry", old: false, new: true }],
  });
  assert.deepEqual(sets, [{ path: "telemetry", value: true }]);
  const words = "  Use the work account\nfor reviews  ";
  assert.deepEqual(await client.askWiz({ words }), { kind: "sent", message: "Sent to Wiz" });
  assert.deepEqual(asked, [words]);
  assert.equal((await createSettingsClient((input, init) => fake(new Request(new URL(String(input), "http://localhost"), init)), "wrong").set({ path: "telemetry", value: true })).kind, "refused");
  assert.deepEqual(sets.length, 1, "a refused token writes nothing");

  const down = createSettingsClient(() => Promise.reject(new Error("connection refused")), token);
  assert.deepEqual(await down.read(), { kind: "unavailable", reason: "The board server did not answer." });
  const garbled = createSettingsClient(() => Promise.resolve(new Response("not json", { status: 200 })), token);
  assert.equal((await garbled.set({ path: "telemetry", value: true })).kind, "unavailable");
  const missing = createFakeSettingsServer({ pageToken: token, read: () => null });
  assert.deepEqual(await createSettingsClient((input, init) => missing(new Request(new URL(String(input), "http://localhost"), init)), token).read(),
    { kind: "unavailable", reason: "Settings file could not be read." });
});

// catches: synthetic text from the settings file injected into the page as markup.
test("every value from the settings file and usage reading is escaped", async () => {
  const settings = syntheticSettings();
  const hostile = { ...settings, settings: { ...settings.settings, accounts: { ...settings.settings.accounts as object, "<b>x": { harness: "claude-code", host: "local", reserved: false } } } };
  const html = await view({ settings: hostile });
  assert.doesNotMatch(html, /<b>x/);
  assert.match(html, /&lt;b&gt;x/);
});

// catches: the Settings tab missing, out of place after the pins, or shown on pages that don't mount the view.
test("the rail's Settings tab follows the views, is current on Settings, and stays off until a page mounts the view", async () => {
  const { renderRail, settingsTab } = await import("./rail.ts");
  const pins = [{ label: "Docs", url: "https://example.com/" }];
  const on = renderRail({ pins, needsYouCount: 0, current: "settings", settings: true });
  assert.deepEqual([...on.matchAll(/data-view="([a-z-]+)"/g)].map(([, key]) => key), ["needs-you", "specs", "settings"]);
  assert.match(on, /<a class="tab" href="#view-settings" data-view="settings" aria-current="page"><svg[^]*?<span class="label">Settings<\/span><\/a><hr class="rail-rule">/);
  assert.deepEqual(settingsTab, { key: "settings", label: "Settings" });
  assert.doesNotMatch(renderRail({ pins, needsYouCount: 0, current: "specs", settings: true }), /data-view="settings" aria-current/);
  assert.doesNotMatch(renderRail({ pins, needsYouCount: 0, current: "needs-you" }), /settings/i, "existing pages are unchanged");
});
