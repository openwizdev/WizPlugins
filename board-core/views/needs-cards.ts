import { ready, type Input, type View } from "../view.ts";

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

export function selectNeedsCards(_input: Input<NeedsFeed>): Input<NeedsCards> {
  return ready({ ownerCards: [], notes: [], specReferences: [], unavailable: [] });
}

export const needsCardsView: View<NeedsCards> = {
  id: "needs-you",
  label: "Needs you",
  count: () => 0,
  render: () => "",
};
