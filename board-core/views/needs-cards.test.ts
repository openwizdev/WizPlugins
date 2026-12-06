import assert from "node:assert/strict";
import { test } from "node:test";
import { renderPage } from "../rail.ts";
import { countOf, ready, renderView, unavailable } from "../view.ts";
import { needsCardsView, selectNeedsCards, type FeedCard, type NeedsFeed } from "./needs-cards.ts";

const time = (day: number) => `2030-01-${String(day).padStart(2, "0")}T12:00:00Z`;
const record = { repository: "syn-owner/syn-app", number: 42, comment_id: 501 };
const spec: FeedCard = {
  id: "spec:syn-owner/syn-app#42:501",
  kind: "spec-to-approve",
  needs_owner: true,
  title: "Approve <widgets> & \"parts\" 'now'",
  link: "https://github.com/syn-owner/syn-app/issues/42#issuecomment-501",
  record,
  since: time(2),
  resolved_at: null,
};
const note = (number: number, since: string): FeedCard => ({
  id: `blocker:syn-owner/syn-app#${number}`,
  kind: "blocker",
  needs_owner: false,
  title: `Note ${number}`,
  link: `https://github.com/syn-owner/syn-app/issues/${number}`,
  record: { repository: record.repository, number, comment_id: null },
  since,
  resolved_at: null,
});
const links = (html: string) => [...html.matchAll(/<a href="([^"]+)"/g)].map((match) => match[1]);

test("one open selection drives the cards, rail badge and repository-scoped spec references", () => {
  const merge: FeedCard = {
    ...spec,
    id: `pr:syn-owner/syn-app#49@${"1".repeat(40)}`,
    kind: "pr-ready-to-merge",
    title: "Merge widgets",
    link: "https://github.com/syn-owner/syn-app/pull/49",
    record: { repository: record.repository, number: 49, comment_id: null },
    since: time(4),
  };
  const sameNumberOtherRepo: FeedCard = {
    ...spec,
    id: "spec:syn-owner/syn-other#42:502",
    title: "Approve another spec",
    link: "https://github.com/syn-owner/syn-other/issues/42#issuecomment-502",
    record: { ...record, repository: "syn-owner/syn-other", comment_id: 502 },
    since: time(3),
  };
  const resolved: FeedCard = {
    ...spec,
    id: "spec:syn-owner/syn-app#81:503",
    needs_owner: false,
    title: "Already approved",
    link: "https://github.com/syn-owner/syn-app/issues/81#issuecomment-503",
    record: { ...record, number: 81, comment_id: 503 },
    resolved_at: time(5),
  };
  const blocker: FeedCard = { ...note(88, time(1)), needs_owner: true };
  const scrollOnly = note(100, time(8));
  const cards = Object.freeze([merge, scrollOnly, resolved, sameNumberOtherRepo, spec, blocker]);
  const input = selectNeedsCards(ready({ cards, unavailable: [] }));
  const html = renderPage(needsCardsView, input);
  assert.deepEqual(links(html), [blocker.link, spec.link, sameNumberOtherRepo.link, merge.link, scrollOnly.link]);
  assert.match(html, /class="badge">4<\/span>/);
  assert.match(html, /Spec to approve/);
  assert.match(html, /PR ready to merge/);
  assert.match(html, /Blocker/);
  assert.match(html, /Approve &lt;widgets&gt; &amp; &quot;parts&quot; &#39;now&#39;/);
  assert.doesNotMatch(html, /Already approved/);
  assert.equal(input.status, "ready");
  assert.deepEqual(input.data.specReferences, [
    { repository: "syn-owner/syn-app", number: 42 },
    { repository: "syn-owner/syn-other", number: 42 },
  ]);
});

test("notes show newest first and only the ones after ten are folded", () => {
  const cards = Array.from({ length: 12 }, (_, i) => note(i + 1, time(i + 1)));
  const render = (items: readonly FeedCard[]) =>
    renderView(needsCardsView, selectNeedsCards(ready({ cards: items, unavailable: [] })));
  const html = render(cards);
  const [visible, folded] = html.split("<details>");
  assert.deepEqual(links(visible), [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map(
    (number) => `https://github.com/syn-owner/syn-app/issues/${number}`,
  ));
  assert.match(folded, /<summary>2 more notes<\/summary>/);
  assert.deepEqual(links(folded), [
    "https://github.com/syn-owner/syn-app/issues/2",
    "https://github.com/syn-owner/syn-app/issues/1",
  ]);
  assert.doesNotMatch(render(cards.slice(0, 10)), /<details>/);
});

test("unavailable feed is uncounted and a partial read can be retried with the same cards intact", () => {
  const cards = Object.freeze([Object.freeze(spec)]);
  const complete = ready<NeedsFeed>({ cards, unavailable: [] });
  const render = (input: ReturnType<typeof selectNeedsCards>) => renderView(needsCardsView, input);
  const missing = selectNeedsCards(unavailable("Missing <feed>"));
  assert.match(render(missing), /Needs you unavailable: Missing &lt;feed&gt;/);
  assert.equal(countOf(needsCardsView, missing), null);

  const before = render(selectNeedsCards(complete));
  const partial = selectNeedsCards(ready({
    cards, unavailable: [{ source: "syn-owner/syn-app:pulls", reason: "Read failed <retry>" }],
  }));
  assert.match(render(partial), /syn-owner\/syn-app:pulls unavailable: Read failed &lt;retry&gt;/);
  assert.deepEqual(links(render(partial)), [spec.link]);
  const emptyPartial = selectNeedsCards(ready({
    cards: [], unavailable: [{ source: "issues", reason: "Read failed" }],
  }));
  assert.doesNotMatch(render(emptyPartial), /Nothing needs you/);
  assert.match(render(selectNeedsCards(ready({ cards: [], unavailable: [] }))), /Nothing needs you/);
  assert.equal(render(selectNeedsCards(complete)), before);
  assert.equal(cards[0].link, spec.link);
});

test("a non-record URL never becomes a card link", () => {
  const cards = [
    { ...spec, title: "Unsafe URL", link: "javascript:alert(1)" },
    { ...note(88, time(3)), title: "Similar host", link: "https://github.com.invalid/syn-owner/syn-app/issues/88" },
  ];
  const html = renderView(needsCardsView, selectNeedsCards(ready({ cards, unavailable: [] })));
  assert.match(html, /Unsafe URL/);
  assert.match(html, /Similar host/);
  assert.deepEqual(links(html), []);
});
