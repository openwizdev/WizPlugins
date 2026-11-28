import {
  SETTINGS_CLI_SCHEMA, SETTINGS_PAGE_TOKEN_HEADER, SETTINGS_ROUTES,
  type SettingsAskAnswer, type SettingsAskRequest, type SettingsChangedAnswer,
  type SettingsJson, type SettingsMissingAnswer, type SettingsRefusedAnswer,
  type SettingsSetRequest, type SettingsShowAnswer, type SettingsUnavailableAnswer,
  type SettingsUndoRequest, type SettingsWriteAnswer,
} from "./settings-api.ts";

export const SETTINGS_SHOW_FIXTURE: SettingsShowAnswer = {
  schema: SETTINGS_CLI_SCHEMA,
  kind: "show",
  settings: {
    schema: "openwiz.settings.v1",
    roles: { orchestrator: "not set", builder: "not set", fixer: "not set", reviewer: "not set", small_builder: "not set" },
    accounts: {},
    hosts: { home: { orchestrator: "local", builder: "local", reviewer: "local" }, overflow: null, max_agents: null, projects: {} },
    drivers: { local: true },
    budgets: {},
    keys: {
      SYN_OPTIONAL_A: { store: "env-file", entry: "SYN_ENTRY_A", opt_in: true, on: false, set_at: null, last_used_at: "never" },
      SYN_OPTIONAL_B: { store: "boat-env", entry: "SYN_ENTRY_B", opt_in: true, on: true, set_at: "2001-01-02T04:05:06Z", last_used_at: "2001-01-03T04:05:06Z" },
    },
    channels: { t3: true },
    telemetry: false,
    updates: "ask",
    version: 1,
    changed_at: "2001-01-03T04:05:06Z",
    changed_by: "fill",
    history: [],
  },
};

const changed = {
  schema: SETTINGS_CLI_SCHEMA, kind: "changed", version: 2,
  changes: [{ path: "telemetry", old: false, new: true }],
} satisfies SettingsChangedAnswer;

const undone = {
  ...changed, version: 3,
  changes: changed.changes.map(({ path, old, new: saved }) => ({ path, old: saved, new: old })),
} satisfies SettingsChangedAnswer;

interface FakeSettingsOptions {
  pageToken: string;
  read?: () => SettingsShowAnswer | SettingsMissingAnswer | null;
  set?: (request: SettingsSetRequest) => SettingsWriteAnswer;
  undo?: (request: SettingsUndoRequest) => SettingsWriteAnswer;
  askWiz?: (request: SettingsAskRequest) => void;
}

function unavailable(reason: string, status = 503): Response {
  return Response.json({ kind: "unavailable", reason } satisfies SettingsUnavailableAnswer, { status });
}

function refuse(reason: string, status: number): Response {
  return Response.json({ schema: SETTINGS_CLI_SCHEMA, kind: "refused", reason } satisfies SettingsRefusedAnswer, { status });
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  if (request.body === null) return {};
  const body: unknown = await request.json().catch(() => null);
  return body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

function writeReply(answer: SettingsWriteAnswer): Response {
  const status = { changed: 200, refused: 422, unavailable: 503 }[answer.kind];
  return Response.json(answer, { status });
}

export function createFakeSettingsServer({
  pageToken, read = () => SETTINGS_SHOW_FIXTURE, set = () => changed, undo = () => undone, askWiz,
}: FakeSettingsOptions): (request: Request) => Promise<Response> {
  const routes = SETTINGS_ROUTES;
  return async (request) => {
    const path = new URL(request.url).pathname;
    const route = Object.values(routes).find((entry) => entry.path === path);
    if (!route) return unavailable("Settings route not found.", 404);
    if (request.method !== route.method) return unavailable("Settings route method not allowed.", 405);
    if (route.needsPageToken && (!pageToken || request.headers.get(SETTINGS_PAGE_TOKEN_HEADER) !== pageToken)) {
      return refuse("A valid page token is required.", 403);
    }

    if (route !== routes.askWiz) {
      const source = read();
      if (!source) return unavailable("Settings file could not be read.");
      if (source.kind === "missing") return unavailable("Settings file is missing.");
      if (route === routes.read) return Response.json(source);
    }

    const body = await readBody(request);
    if (body === null) return refuse("Invalid Settings request.", 400);
    const size = Object.keys(body).length;
    if (route === routes.set && size === 2 && typeof body.path === "string" && body.path.trim() && Object.hasOwn(body, "value")) {
      return writeReply(set({ path: body.path, value: body.value as SettingsJson }));
    }
    if (route === routes.undo) {
      const n = body.n;
      if (size === 0) return writeReply(undo({}));
      if (size === 1 && typeof n === "number" && Number.isSafeInteger(n) && n > 0) {
        return writeReply(undo({ n }));
      }
    }
    if (route === routes.askWiz && size === 1 && typeof body.words === "string" && body.words.trim()) {
      askWiz?.({ words: body.words });
      return Response.json({ kind: "sent", message: "Sent to Wiz" } satisfies SettingsAskAnswer);
    }
    return refuse("Invalid Settings request.", 400);
  };
}
