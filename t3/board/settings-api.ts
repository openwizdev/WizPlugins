export const SETTINGS_CLI_SCHEMA = "openwiz.settings-cli.v1";
export const SETTINGS_PAGE_TOKEN_HEADER = "x-openwiz-page-token";

export interface SettingsRoute {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly needsPageToken: boolean;
}

export const SETTINGS_ROUTES = {
  read: { method: "GET", path: "/api/settings", needsPageToken: false },
  set: { method: "POST", path: "/api/settings/set", needsPageToken: true },
  undo: { method: "POST", path: "/api/settings/undo", needsPageToken: true },
  askWiz: { method: "POST", path: "/api/settings/ask", needsPageToken: true },
} as const satisfies Record<string, SettingsRoute>;

export type SettingsJson =
  | null | boolean | number | string
  | readonly SettingsJson[]
  | { readonly [key: string]: SettingsJson };

export type SettingsKey = {
  readonly store: "token-service-key" | "boat-env" | "macos-keychain" | "linux-secret-service" | "env-file" | "cloudroom-secret";
  readonly entry: string;
  readonly opt_in: boolean;
  readonly on: boolean;
  readonly set_at: string | null;
  readonly last_used_at: string;
};

export interface SettingsShowAnswer {
  readonly schema: typeof SETTINGS_CLI_SCHEMA;
  readonly kind: "show";
  readonly settings: {
    readonly keys: Readonly<Record<string, SettingsKey>>;
    readonly [field: string]: SettingsJson;
  };
}

export interface SettingsMissingAnswer {
  readonly schema: typeof SETTINGS_CLI_SCHEMA;
  readonly kind: "missing";
}

export interface SettingsChangedAnswer {
  readonly schema: typeof SETTINGS_CLI_SCHEMA;
  readonly kind: "changed";
  readonly version: number;
  readonly changes: readonly { path: string; old: SettingsJson; new: SettingsJson }[];
}

export interface SettingsRefusedAnswer {
  readonly schema: typeof SETTINGS_CLI_SCHEMA;
  readonly kind: "refused";
  readonly reason: string;
}

export interface SettingsUnavailableAnswer {
  readonly kind: "unavailable";
  readonly reason: string;
}

export interface SettingsSetRequest { path: string; value: SettingsJson }
export interface SettingsUndoRequest { n?: number }
export interface SettingsAskRequest { words: string }

export type SettingsReadAnswer = SettingsShowAnswer | SettingsUnavailableAnswer;
export type SettingsWriteAnswer = SettingsChangedAnswer | SettingsRefusedAnswer | SettingsUnavailableAnswer;
export type SettingsAskAnswer =
  | { readonly kind: "sent"; readonly message: "Sent to Wiz" }
  | SettingsRefusedAnswer | SettingsUnavailableAnswer;

export interface SettingsRouteClient {
  read(): Promise<SettingsReadAnswer>;
  set(request: SettingsSetRequest): Promise<SettingsWriteAnswer>;
  undo(request?: SettingsUndoRequest): Promise<SettingsWriteAnswer>;
  askWiz(request: SettingsAskRequest): Promise<SettingsAskAnswer>;
}

export interface SettingsCard {
  readonly id: string;
  readonly title: string;
  readonly order: number;
  render(answer: SettingsReadAnswer, client: SettingsRouteClient): string;
}
