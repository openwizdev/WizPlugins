import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBoard, pickSpecs, readAgents } from "./board.ts";
import { renderPage } from "./render.ts";

const now = Date.parse("2026-11-27T12:00:00Z");
const missing = { kind: "missing" } as const;
const board = buildBoard({ specs: pickSpecs(missing, missing, now), agents: readAgents(missing, now), t3: "off", now });
const page = renderPage(board, { refreshSeconds: 15, nonce: "synthetic" });

test("the first rail entry is named Needs you", () => {
  const rail = page.match(/<nav class="rail".*?<\/nav>/)?.[0] ?? "";
  assert.equal(rail.match(/<span class="label">([^<]+)/)?.[1], "Needs you");
});

test("a fresh page opens on the Needs you view", () => {
  assert.equal(page.match(/<body data-view="([^"]+)"/)?.[1], "needs-you");
});
