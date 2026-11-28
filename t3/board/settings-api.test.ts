import assert from "node:assert/strict";
import { test } from "node:test";
import type { SettingsRoute, SettingsWriteAnswer } from "./settings-api.ts";

const token = "synthetic-page-token";
const schema = "openwiz.settings-cli.v1";
const change = { path: "telemetry", old: false, new: true };
const changed = { schema, kind: "changed", version: 2, changes: [change] } satisfies SettingsWriteAnswer;
const refused = { schema, kind: "refused", reason: "The selected account is reserved." } satisfies SettingsWriteAnswer;

async function load() {
  const modules = Promise.all([
    import("./settings-api.ts"),
    import("./fake-settings-server.ts"),
    import("./settings-cards.ts"),
  ] as const);
  await assert.doesNotReject(modules, "the Settings route declarations, fake and card registry are available");
  return modules;
}

function request(route: SettingsRoute, body?: unknown, pageToken?: string): Request {
  const headers = new Headers();
  if (pageToken !== undefined) headers.set("x-openwiz-page-token", pageToken);
  if (body !== undefined) headers.set("content-type", "application/json");
  return new Request(new URL(route.path, "http://localhost"), {
    method: route.method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("the fake serves the CLI read and changed fixtures and the Ask Wiz acknowledgement", async () => {
  const [{ SETTINGS_ROUTES: routes }, { createFakeSettingsServer }] = await load();
  const delivered: string[] = [];
  const fake = createFakeSettingsServer({ pageToken: token, askWiz: ({ words }) => { delivered.push(words); } });
  assert.deepEqual(Object.values(routes).map(({ path, method, needsPageToken }) => [path, method, needsPageToken]), [
    ["/api/settings", "GET", false],
    ["/api/settings/set", "POST", true],
    ["/api/settings/undo", "POST", true],
    ["/api/settings/ask", "POST", true],
  ]);
  const show = await fake(request(routes.read));
  assert.equal(show.status, 200);
  const answer = await show.json();
  assert.deepEqual(Object.keys(answer).sort(), ["kind", "schema", "settings"]);
  assert.equal(answer.schema, schema);
  assert.equal(answer.kind, "show");
  assert.equal(answer.settings.version, 1);
  assert.deepEqual(answer.settings.keys.SYN_OPTIONAL_A, {
    store: "env-file", entry: "SYN_ENTRY_A", opt_in: true, on: false, set_at: null, last_used_at: "never",
  });
  assert.deepEqual(await (await fake(request(routes.set, { path: "telemetry", value: true }, token))).json(), changed);
  assert.deepEqual(await (await fake(request(routes.undo, {}, token))).json(), {
    schema, kind: "changed", version: 3, changes: [{ path: "telemetry", old: true, new: false }],
  });
  const words = "  Synthetic request\nwith spacing.  ";
  assert.deepEqual(await (await fake(request(routes.askWiz, { words }, token))).json(), {
    kind: "sent", message: "Sent to Wiz",
  });
  assert.deepEqual(delivered, [words]);
});

test("every POST checks the page token before dispatching an effect", async () => {
  const [{ SETTINGS_ROUTES: routes }, { createFakeSettingsServer }] = await load();
  let effects = 0;
  const write = () => { effects++; return changed; };
  const fake = createFakeSettingsServer({ pageToken: token, set: write, undo: write, askWiz: () => { effects++; } });
  const hooks = [
    [routes.set, { path: "telemetry", value: true }],
    [routes.undo, {}],
    [routes.askWiz, { words: "Synthetic request." }],
  ] as const;
  for (const [route, body] of hooks) {
    for (const pageToken of [undefined, "", "wrong-page-token"]) {
      const response = await fake(request(route, body, pageToken));
      assert.equal(response.status, 403, route.path);
      const reply = await response.json();
      assert.equal(reply.schema, schema);
      assert.equal(reply.kind, "refused");
      assert.equal(reply.reason.split("\n").length, 1);
    }
  }
  assert.equal(effects, 0);
});

test("a failed read preserves the original settings through a safe retry", async () => {
  const [{ SETTINGS_ROUTES: routes }, { createFakeSettingsServer, SETTINGS_SHOW_FIXTURE }] = await load();
  const original = structuredClone(SETTINGS_SHOW_FIXTURE);
  let source: typeof original | { schema: typeof schema; kind: "missing" } | null = original;
  let attempts = 0;
  const fake = createFakeSettingsServer({
    pageToken: token, read: () => source, set: () => { attempts++; return refused; },
  });
  const before = await (await fake(request(routes.read))).text();
  for (const failure of [{ schema, kind: "missing" } as const, null]) {
    source = failure;
    const response = await fake(request(routes.read));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      kind: "unavailable", reason: failure ? "Settings file is missing." : "Settings file could not be read.",
    });
    const write = await fake(request(routes.set, { path: "telemetry", value: true }, token));
    assert.equal(write.status, 503);
    assert.equal(attempts, 0);
  }
  source = original;
  assert.equal(await (await fake(request(routes.read))).text(), before);
  const denied = await fake(request(routes.set, { path: "telemetry", value: true }, token));
  assert.equal(denied.status, 422);
  assert.deepEqual(await denied.json(), refused);
  assert.equal(attempts, 1);
  assert.equal(await (await fake(request(routes.read))).text(), before);
});

test("the fake rejects invalid write bodies and the card registry starts empty", async () => {
  const [{ SETTINGS_ROUTES: routes }, { createFakeSettingsServer }, { SETTINGS_CARDS }] = await load();
  const fake = createFakeSettingsServer({
    pageToken: token,
    set: () => assert.fail("invalid set reached its handler"),
    undo: () => assert.fail("invalid undo reached its handler"),
    askWiz: () => assert.fail("invalid Ask Wiz reached its handler"),
  });
  for (const [route, body] of [[routes.set, { path: "telemetry" }], [routes.undo, { n: 0 }],
    [routes.askWiz, { words: "", by: "Wiz chat" }]] as const) {
    const response = await fake(request(route, body, token));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).kind, "refused");
  }
  assert.deepEqual(SETTINGS_CARDS, []);
});
