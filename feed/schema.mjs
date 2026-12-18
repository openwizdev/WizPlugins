export const WITHHELD_TITLE = "Title withheld by the privacy guard";
export const WITHHELD_REASON = "record withheld by the privacy guard";

const NO_KEY = /sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_|glpat-|xox[abprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.|-----BEGIN/;
const NO_PRIVATE_ID = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}|\b(?:acct|usr|user|org|team|proj|prj|mch|auto|thr|cr)_[A-Za-z0-9_-]{3,}|\/(?:Users|home)\//;
const LONG_TOKEN = /[A-Za-z0-9+=_-]{40,}/;

export const UTC_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
export const REPO_RE = /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}\/[A-Za-z0-9._-]{1,100}$/;
export const LABEL_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const HOST_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LANE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*:[A-Za-z0-9._-]+:[A-Za-z0-9_-]{1,32}$/;
const CHOICE_REF_RE = /^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*:[A-Za-z0-9._-]+:[A-Za-z0-9_-]{1,32}$/;
const LISTING_RE = /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+\/[A-Za-z0-9._/-]+$/;
const CARD_ID_RE = /^(?:(?:spec|release|key|setting|quota|driver):[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]*:[1-9][0-9]*|pr:[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]*@[0-9a-f]{40}|blocker:[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]*(?::[1-9][0-9]*)?)$/;
const LINK_RE = /^https:\/\/github\.com\/[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}\/[A-Za-z0-9._-]{1,100}\/(?:issues|pull)\/[1-9][0-9]*(?:#issuecomment-[1-9][0-9]*)?$/;

const ID_PREFIX = {
  "spec-to-approve": "spec",
  "pr-ready-to-merge": "pr",
  release: "release",
  "key-needed": "key",
  "setting-proposal": "setting",
  blocker: "blocker",
  "quota-switch": "quota",
  "driver-suggestion": "driver",
};
const NEEDS_OWNER_OPEN = new Set(["spec-to-approve", "pr-ready-to-merge", "release", "key-needed", "setting-proposal"]);
const SCROLL_ONLY = new Set(["quota-switch", "driver-suggestion"]);
const ROLES = new Set(["orchestrator", "builder", "fixer", "reviewer", "small_builder"]);
const PROPOSAL_ROLES = new Set([...ROLES, "fleet"]);
const HOME_ROLES = new Set(["orchestrator", "builder", "reviewer"]);

export function hasKey(text) {
  return typeof text !== "string" || NO_KEY.test(text);
}

export function hasPrivate(text) {
  return typeof text !== "string" || NO_KEY.test(text) || NO_PRIVATE_ID.test(text) || LONG_TOKEN.test(text);
}

export function isSingleLine(text, max = 240) {
  return typeof text === "string" && text.length >= 1 && text.length <= max && !/[\r\n]/.test(text) && !hasPrivate(text);
}

export function normalizeUtc(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\.\d+Z$/, "Z");
  if (!UTC_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? trimmed : null;
}

export function settingsPathOk(p) {
  if (typeof p !== "string" || p.length === 0 || p.length > 160 || hasPrivate(p)) return false;
  if (p === "telemetry") return true;
  if (p.startsWith("hosts.projects.")) return REPO_RE.test(p.slice("hosts.projects.".length));
  if (p.startsWith("budgets.")) {
    let rest = p.slice("budgets.".length);
    for (const suffix of [".amount", ".unit", ".by"]) {
      if (rest.endsWith(suffix)) {
        rest = rest.slice(0, -suffix.length);
        break;
      }
    }
    return rest.length <= 120 && LANE_RE.test(rest);
  }
  const parts = p.split(".");
  if (parts[0] === "roles" && (parts.length === 2 || parts.length === 3) && ROLES.has(parts[1])) {
    return parts.length === 2 || ["harness", "model", "effort", "account", "fallback"].includes(parts[2]);
  }
  if (parts[0] === "accounts" && (parts.length === 3 || parts.length === 4) && LABEL_RE.test(parts[1])) {
    return parts.length === 3
      ? ["harness", "host", "reserved", "profile"].includes(parts[2])
      : parts[2] === "profile" && (parts[3] === "variable" || parts[3] === "folder");
  }
  if (parts[0] === "hosts") {
    if (parts.length === 2) return parts[1] === "overflow" || parts[1] === "max_agents";
    if (parts.length === 3 && parts[1] === "home") return HOME_ROLES.has(parts[2]);
    return parts.length === 3 && parts[1] === "overflow" && parts[2] === "host";
  }
  if (parts[0] === "drivers" && parts.length === 2) return parts[1].length <= 40 && HOST_RE.test(parts[1]);
  if (parts[0] === "keys" && parts.length === 3 && LABEL_RE.test(parts[1])) {
    return ["store", "entry", "on"].includes(parts[2]);
  }
  if (parts[0] === "channels" && parts.length === 2) {
    return parts[1] !== "t3" && parts[1].length <= 40 && HOST_RE.test(parts[1]);
  }
  return false;
}

const COMMENT_SPECS = {
  "openwiz:setting-proposal v1": { kind: "setting-proposal", keys: ["path", "current", "proposed", "reason", "role"] },
  "openwiz:key-needed v1": { kind: "key-needed", keys: ["key"] },
  "openwiz:quota-switch v1": { kind: "quota-switch", keys: ["role", "from", "to", "resets_at"] },
  "openwiz:driver-suggestion v1": { kind: "driver-suggestion", keys: ["driver", "reason", "listing"] },
};

export function parseCommentForm(body) {
  if (typeof body !== "string") return null;
  let lines = body.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines = lines.slice(0, -1);
  if (lines.length === 0) return null;
  const spec = COMMENT_SPECS[lines[0]];
  if (!spec) return null;
  const fields = {};
  const keys = [];
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(": ");
    if (idx <= 0) return null;
    const key = line.slice(0, idx);
    keys.push(key);
    fields[key] = line.slice(idx + 2);
  }
  if (keys.length !== spec.keys.length || keys.some((k, i) => k !== spec.keys[i])) return null;
  if (spec.kind === "setting-proposal") {
    if (!settingsPathOk(fields.path) || !isSingleLine(fields.current, 160) || !isSingleLine(fields.proposed, 160)) return null;
    if (fields.current === fields.proposed || !isSingleLine(fields.reason, 200) || !PROPOSAL_ROLES.has(fields.role)) return null;
  } else if (spec.kind === "key-needed") {
    if (!LABEL_RE.test(fields.key) || hasPrivate(fields.key)) return null;
  } else if (spec.kind === "quota-switch") {
    if (!ROLES.has(fields.role) || !CHOICE_REF_RE.test(fields.from) || !CHOICE_REF_RE.test(fields.to)) return null;
    if (hasPrivate(fields.from) || hasPrivate(fields.to) || fields.from === fields.to) return null;
    if (!UTC_RE.test(fields.resets_at)) return null;
  } else if (spec.kind === "driver-suggestion") {
    if (fields.driver.length > 40 || !HOST_RE.test(fields.driver) || hasPrivate(fields.driver)) return null;
    if (fields.reason !== "home full" && fields.reason !== "quota out") return null;
    if (fields.listing.length > 240 || !LISTING_RE.test(fields.listing) || hasPrivate(fields.listing)) return null;
  }
  return { kind: spec.kind, fields };
}

export function parseStatusNote(body) {
  if (typeof body !== "string") return null;
  const lines = body.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim());
  if (lines[0] !== "<!-- openwiz:status v1 -->") return null;
  const fields = {};
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const idx = line.indexOf(": ");
    if (idx > 0) fields[line.slice(0, idx)] = line.slice(idx + 2);
  }
  if (!fields.agent || !fields.state) return null;
  return fields;
}

export function cardErrors(card, readAt) {
  const errs = [];
  if (!card || typeof card !== "object") return ["card is not an object"];
  const prefix = ID_PREFIX[card.kind];
  if (!prefix) errs.push("invalid kind");
  if (typeof card.id !== "string" || !CARD_ID_RE.test(card.id) || hasKey(card.id)) errs.push("invalid id");
  if (typeof card.needs_owner !== "boolean") errs.push("invalid needs_owner");
  if (!isSingleLine(card.title, 240)) errs.push("invalid title");
  if (typeof card.link !== "string" || !LINK_RE.test(card.link) || hasKey(card.link)) errs.push("invalid link");
  const rec = card.record;
  if (!rec || typeof rec !== "object" || typeof rec.repository !== "string" || !REPO_RE.test(rec.repository) || hasKey(rec.repository)) {
    errs.push("invalid record.repository");
  }
  if (!rec || !Number.isInteger(rec.number) || rec.number < 1) errs.push("invalid record.number");
  if (!rec || (rec.comment_id !== null && (!Number.isInteger(rec.comment_id) || rec.comment_id < 1))) {
    errs.push("invalid record.comment_id");
  }
  if (!UTC_RE.test(card.since) || (readAt && card.since > readAt)) errs.push("invalid since");
  if (card.resolved_at !== null) {
    if (!UTC_RE.test(card.resolved_at) || card.resolved_at < card.since || (readAt && card.resolved_at > readAt)) {
      errs.push("invalid resolved_at");
    }
    if (card.needs_owner !== false) errs.push("resolved card must not need owner");
  } else {
    if (NEEDS_OWNER_OPEN.has(card.kind) && card.needs_owner !== true) errs.push("open needs-owner kind must be true");
    if (SCROLL_ONLY.has(card.kind) && card.needs_owner !== false) errs.push("scroll-only kind must be false");
  }
  if (prefix && rec && errs.length === 0) {
    if (card.kind === "pr-ready-to-merge") {
      if (rec.comment_id !== null || !card.id.startsWith(`pr:${rec.repository}#${rec.number}@`) || card.link !== `https://github.com/${rec.repository}/pull/${rec.number}`) {
        errs.push("pr id/link mismatch");
      }
    } else if (rec.comment_id === null) {
      if (card.kind !== "blocker" || card.id !== `blocker:${rec.repository}#${rec.number}` || card.link !== `https://github.com/${rec.repository}/issues/${rec.number}`) {
        errs.push("issue id/link mismatch");
      }
    } else {
      const expectedId = `${prefix}:${rec.repository}#${rec.number}:${rec.comment_id}`;
      const issueLink = `https://github.com/${rec.repository}/issues/${rec.number}#issuecomment-${rec.comment_id}`;
      const pullLink = `https://github.com/${rec.repository}/pull/${rec.number}#issuecomment-${rec.comment_id}`;
      if (card.id !== expectedId || (card.link !== issueLink && card.link !== pullLink)) {
        errs.push("comment id/link mismatch");
      }
    }
  }
  return errs;
}

export function sanitizeCard(rawCard, readAt) {
  const cleaned = { ...rawCard, title: typeof rawCard.title === "string" ? rawCard.title.replace(/[\r\n]+/g, " ").trim().slice(0, 240) : "" };
  let errs = cardErrors(cleaned, readAt);
  if (errs.length === 1 && errs[0] === "invalid title") {
    const withheld = { ...cleaned, title: WITHHELD_TITLE };
    if (cardErrors(withheld, readAt).length === 0) return { card: withheld, unavailable: null };
  }
  if (errs.length === 0) return { card: cleaned, unavailable: null };
  return { card: null, unavailable: { source: "cards", reason: WITHHELD_REASON } };
}

export function validateFeed(doc) {
  const errs = [];
  if (!doc || typeof doc !== "object" || doc.schema !== "openwiz.feed.v1") errs.push("invalid schema");
  if (!UTC_RE.test(doc?.read_at)) errs.push("invalid read_at");
  if (!doc?.budget || !Number.isInteger(doc.budget.used) || doc.budget.used < 0 || !Number.isInteger(doc.budget.allowed) || doc.budget.allowed < 1 || doc.budget.used > doc.budget.allowed) {
    errs.push("invalid budget");
  }
  if (!Array.isArray(doc?.cards)) errs.push("cards must be an array");
  if (!Array.isArray(doc?.unavailable)) errs.push("unavailable must be an array");
  const seen = new Set();
  for (const card of doc?.cards ?? []) {
    if (seen.has(card.id)) errs.push(`duplicate id ${card.id}`);
    seen.add(card.id);
    errs.push(...cardErrors(card, doc.read_at));
  }
  for (const item of doc?.unavailable ?? []) {
    if (!item || !isSingleLine(item.source, 240) || !isSingleLine(item.reason, 240)) errs.push("invalid unavailable entry");
  }
  return errs;
}
