import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBoard, pickSpecs, readAgents, readT3, type FileRead } from "./board.ts";
import { activeViews, monogram, parsePin, pinUrl, renderRail, views } from "./rail.ts";
import { renderBoard, renderPage } from "./render.ts";
import { syntheticAgents, syntheticSpecs, syntheticThreads } from "./fixtures/synthetic.ts";

const now = Date.parse("2026-11-27T12:00:00Z");
const content = (value: unknown): FileRead => ({ kind: "content", text: JSON.stringify(value) });
const missing: FileRead = { kind: "missing" };
const board = (threads: unknown[] | "off" = syntheticThreads(now)) => buildBoard({
  specs: pickSpecs(content(syntheticSpecs(now)), missing, now),
  agents: readAgents(content(syntheticAgents(now)), now),
  t3: threads === "off" ? "off" : readT3([JSON.stringify(threads)]),
  now,
});
const pins = [{ label: "Slack", url: "https://example.slack.com/" }, { label: "Terminal", url: "http://localhost:7681/" }];

const viewOf = (html: string, key: string) => {
  const start = html.indexOf(`<div class="view" id="view-${key}"`);
  assert.ok(start >= 0, `view ${key} is drawn`);
  const next = html.slice(start + 1).search(/<div class="view" |<footer/);
  return html.slice(start, next < 0 ? undefined : start + 1 + next);
};

test("a pin is Label=URL, http or https, with no login in it", () => {
  assert.deepEqual(parsePin("Slack=https://example.slack.com/client"), { label: "Slack", url: "https://example.slack.com/client" });
  assert.deepEqual(parsePin(" Terminal = http://localhost:7681 "), { label: "Terminal", url: "http://localhost:7681/" });
  assert.deepEqual(parsePin("Search=https://example.com/?q=a=b"), { label: "Search", url: "https://example.com/?q=a=b" }, "split at the first =");
  assert.throws(() => parsePin("https://example.com"), /needs Label=URL/);
  assert.throws(() => parsePin("=https://example.com"), /needs Label=URL/);
  assert.throws(() => parsePin("Slack="), /needs Label=URL/);
  assert.throws(() => parsePin("X=javascript:alert(1)"), /http or https/);
  assert.throws(() => parsePin("X=data:text/html,hi"), /http or https/);
  assert.throws(() => parsePin("X=file:///etc/passwd"), /http or https/);
  assert.throws(() => parsePin("X=https://me:secret@example.com/"), /no login/);
  assert.throws(() => parsePin(`${"a".repeat(25)}=https://example.com/`), /at most 24/);
  assert.equal(pinUrl("JavaScript:alert(1)"), null);
  assert.equal(monogram("slack"), "S");
  assert.equal(monogram("ötzi"), "Ö");
});

test("the rail reserves the decided order and shows the available views, then pins", () => {
  const html = renderRail({ pins, needsYouCount: 4, current: "needs-you" });
  assert.match(html, /^<nav class="rail" aria-label="Board views">/);
  assert.deepEqual([...html.matchAll(/<span class="label">([^<]+)/g)].map((m) => m[1]), ["Needs you", "Specs", "Slack", "Terminal"]);
  assert.deepEqual([...html.matchAll(/href="(#view-[a-z-]+)"/g)].map((m) => m[1]), ["#view-needs-you", "#view-specs"]);
  assert.equal(html.match(/aria-current="page"/g)?.length, 1);
  assert.match(html, /<a class="tab" href="#view-needs-you" data-view="needs-you" aria-current="page">/);
  assert.match(html, /<hr class="rail-rule"><a class="tab pin" href="https:\/\/example\.slack\.com\/" target="_blank" rel="noopener noreferrer">/);
  assert.match(html, /<span class="mono" aria-hidden="true">T<\/span><span class="label">Terminal<span class="sr"> \(opens a new tab\)<\/span>/);
  assert.match(html, /data-badge="needs-you"><b>4<\/b><span class="sr"> need you<\/span>/);
  assert.deepEqual(views.map(({ label }) => label), ["Needs you", "Specs", "Agents", "Usage"]);

  const quiet = renderRail({ needsYouCount: 0, current: null });
  assert.doesNotMatch(quiet, /aria-current/);
  assert.doesNotMatch(quiet, /rail-rule/, "no pins, no divider");
  assert.match(quiet, /data-badge="needs-you" hidden>/, "a zero badge is hidden, never a 0");
});

test("the rail draws only web links and escapes every label", () => {
  const html = renderRail({ pins: [{ label: `<img src=x onerror=alert(1)>`, url: "https://example.com/?a=1&b=\"2\"" }, { label: "Bad", url: "javascript:alert(1)" }], needsYouCount: 0, current: null });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /href="https:\/\/example\.com\/\?a=1&amp;b=%222%22"/);
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, />Bad</);
});

test("the live page opens on Needs you with its script; a still page shows every view and has no script", () => {
  const live = renderPage(board(), { refreshSeconds: 15, nonce: "abc", pins });
  assert.match(live, /<body data-view="needs-you"><div class="shell"><nav class="rail"/);
  assert.match(live, /<script nonce="abc">/);
  assert.match(live, /max-width: 419\.98px/, "the script and the style switch to icons at the same width");
  assert.match(live, /@media \(max-width:419\.98px\)/);
  assert.match(live, /target="_blank" rel="noopener noreferrer"/);

  const still = renderPage(board(), { refreshSeconds: 0, pins });
  assert.match(still, /<body><div class="shell"><nav class="rail"/);
  assert.doesNotMatch(still, /<script/);
  assert.doesNotMatch(still, /<a [^>]*aria-current/);
  for (const { key } of activeViews) assert.match(still, new RegExp(`id="view-${key}"`));
});

test("Needs you shows pinned web links and only specs that need the owner", () => {
  const view = viewOf(renderBoard(board(), { pins }), "needs-you");
  assert.match(view, /Pinned<\/span>.*href="https:\/\/example\.slack\.com\/".*Slack/);
  assert.match(view, /1 ticket needs you<\/span> · 1 spec/);
  assert.match(view, /class="spec-name">The reader/);
  assert.doesNotMatch(view, /class="spec-name[^"]*">Search|Asking on GitHub|Plan the next release/);
});

test("Needs you never says nothing waits when it can't read: a missing specs file is unavailable there too", () => {
  const b = buildBoard({ specs: pickSpecs(missing, missing, now), agents: readAgents(missing, now), t3: "off", now });
  const view = viewOf(renderBoard(b), "needs-you");
  assert.match(view, /Specs unavailable: no file yet/);
  assert.doesNotMatch(view, /No spec ticket needs you/);

  const calm = syntheticSpecs(now);
  for (const s of calm.specs) for (const t of s.tickets) if (t.state === "needs-you") t.state = "building";
  const quiet = buildBoard({ specs: pickSpecs(content(calm), missing, now), agents: readAgents(missing, now), t3: "off", now });
  assert.match(viewOf(renderBoard(quiet), "needs-you"), /No spec ticket needs you\./);
});

test("Specs keeps the full Specs section without the Agents or Usage views", () => {
  const html = renderBoard(board());
  const specs = viewOf(html, "specs");
  assert.match(specs, /Specs 2 · <span class="warn">1 ticket needs you \(1 spec\)<\/span>/);
  assert.match(specs, /The reader.*Search.*Quiet 1/);
  assert.doesNotMatch(html, /id="view-(?:agents|usage)"|Reviewer · RD4/);
});

test("the refreshed fragment carries the rail's badge counts", () => {
  assert.match(renderBoard(board()), /<i hidden data-badges data-needs-you="1"><\/i>$/);
  assert.match(renderBoard(board()), /^<header>/);
});
