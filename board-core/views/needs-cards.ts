import { esc, ready, type Input, type View } from "../view.ts";

export interface FeedRecord {
  readonly repository: string;
  readonly number: number;
  readonly comment_id: number | null;
}

type FeedCardKind = "spec-to-approve" | "pr-ready-to-merge" | "release" | "key-needed"
  | "setting-proposal" | "blocker" | "quota-switch" | "driver-suggestion";

export interface FeedCard {
  readonly id: string;
  readonly kind: FeedCardKind;
  readonly needs_owner: boolean;
  readonly title: string;
  readonly link: string;
  readonly record: FeedRecord;
  readonly since: string;
  readonly resolved_at: string | null;
}

interface UnavailableSource {
  readonly source: string;
  readonly reason: string;
}

export interface NeedsFeed {
  readonly cards: readonly FeedCard[];
  readonly unavailable: readonly UnavailableSource[];
}

interface NeedsCards {
  readonly ownerCards: readonly FeedCard[];
  readonly notes: readonly FeedCard[];
  readonly specReferences: readonly Pick<FeedRecord, "repository" | "number">[];
  readonly unavailable: readonly UnavailableSource[];
}

const kindLabels: Record<FeedCardKind, string> = {
  "spec-to-approve": "Spec to approve",
  "pr-ready-to-merge": "PR ready to merge",
  release: "Release",
  "key-needed": "Key needed",
  "setting-proposal": "Setting proposal",
  blocker: "Blocker",
  "quota-switch": "Quota switch",
  "driver-suggestion": "Driver suggestion",
};

const oldestFirst = (a: FeedCard, b: FeedCard) => a.since.localeCompare(b.since);

export function selectNeedsCards(input: Input<NeedsFeed>): Input<NeedsCards> {
  if (input.status === "unavailable") return input;

  const open = input.data.cards.filter((card) => card.resolved_at === null);
  const ownerCards = open.filter((card) => card.needs_owner).sort(oldestFirst);
  const notes = open.filter((card) => !card.needs_owner).sort((a, b) => oldestFirst(b, a));
  const specReferences = ownerCards
    .filter((card) => card.kind === "spec-to-approve")
    .map(({ record: { repository, number } }) => ({ repository, number }));
  return ready({ ownerCards, notes, specReferences, unavailable: input.data.unavailable });
}

const githubRecordLink = /^https:\/\/github\.com\/[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}\/[A-Za-z0-9._-]{1,100}\/(?:issues|pull)\/[1-9][0-9]*(?:#issuecomment-[1-9][0-9]*)?$/;
const visibleNoteLimit = 10;

function cardList(cards: readonly FeedCard[], label: string): string {
  const rows = cards.map(({ kind, title, link }) => {
    const text = esc(title);
    const heading = githubRecordLink.test(link) ? `<a href="${esc(link)}">${text}</a>` : text;
    return `<li><span class="meta">${esc(kindLabels[kind])}</span> ${heading}</li>`;
  });
  return `<ol class="needs-cards" aria-label="${esc(label)}">${rows.join("")}</ol>`;
}

export const needsCardsView: View<NeedsCards> = {
  id: "needs-you",
  label: "Needs you",
  count: ({ ownerCards }) => ownerCards.length,
  render({ ownerCards, notes, unavailable }) {
    const sections = unavailable.map(({ source, reason }) =>
      `<p class="unavailable">${esc(source)} unavailable: ${esc(reason)}</p>`);
    if (ownerCards.length) {
      sections.push(cardList(ownerCards, "Needs your action"));
    } else if (unavailable.length === 0) {
      sections.push('<p class="meta">Nothing needs you.</p>');
    }
    if (notes.length) {
      sections.push("<h3>Notes</h3>", cardList(notes.slice(0, visibleNoteLimit), "Recent notes"));
    }
    const olderNotes = notes.slice(visibleNoteLimit);
    if (olderNotes.length) {
      const summary = olderNotes.length === 1 ? "1 more note" : `${olderNotes.length} more notes`;
      sections.push(`<details><summary>${esc(summary)}</summary>${cardList(olderNotes, "Older notes")}</details>`);
    }
    return sections.join("");
  },
};
