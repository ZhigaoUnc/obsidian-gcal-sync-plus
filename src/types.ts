export interface TaskSnapshot {
  title: string;
  date: string;
  time?: string;
  endTime?: string;
  /** Effective reminder in minutes. 0 means no reminder. */
  reminder: number;
}

export interface TaskLink {
  /** Google Calendar event id, or null after a remote deletion when recreation is disabled. */
  eventId: string | null;
  filePath: string;
  /**
   * Last known remote (or intentionally unlinked) state.
   * null means an event must be created on the next push.
   */
  base: TaskSnapshot | null;
  updatedAt: number;
  /** Forces one PATCH even when the snapshot is unchanged (e.g. default duration changed). */
  forcePush?: boolean;
}

export interface Task {
  id: string;
  hasId: boolean;
  /** Date marker format found on the line: Obsidian Tasks emoji or Dataview inline field. */
  format: "emoji" | "dataview";
  filePath: string;
  lineNumber: number;
  rawLine: string;
  indent: string;
  bullet: "-" | "*" | "+";
  completed: boolean;
  completedDate?: string;
  title: string;
  date?: string;
  time?: string;
  endTime?: string;
  /** Explicit reminder from the task line, in minutes. Undefined means use the plugin default. */
  reminder?: number;
  /** Normalized hashtags found on the task line (e.g. "#gcal"). */
  tags: string[];
  /** Unmanaged task metadata (tags, Tasks plugin emojis, etc.) preserved on rewrite. */
  extra: string;
}

export interface ParsedFile {
  path: string;
  mtime: number;
  tasks: Task[];
}

export interface StoredTokens {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  token_type?: string;
  scope?: string;
  obtained_at: number;
}

export interface PendingAuth {
  state: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
  createdAt: number;
}

export interface SyncState {
  lastRemoteSyncAt: number;
  lastFullSyncAt: number;
}

export interface Settings {
  oauthClientId: string;
  /** Optional client secret supplied by the user when Google requires it for token exchange. */
  oauthClientSecret: string;
  oauthRedirectPort: number;
  syncEnabled: boolean;
  autoSyncIntervalMinutes: number;
  includeFolders: string[];
  /** If set (e.g. "#gcal"), only tasks containing this hashtag are synced. */
  requiredTag: string;
  defaultReminderMinutes: number;
  defaultDurationMinutes: number;
  applyRemoteChanges: boolean;
  conflictPolicy: "local" | "remote";
  recreateMissingEvents: boolean;
  autoAssignTaskIds: boolean;
  /** Visually hide inline `<!-- task-id: ... -->` comments in the editor. */
  hideTaskIds: boolean;
  concurrency: number;
  debugLogging: boolean;
}

export interface PluginData {
  schemaVersion: number;
  settings: Settings;
  links: Record<string, TaskLink>;
  syncState: SyncState;
  pendingAuth?: PendingAuth;
  /** Only used when Obsidian's SecretStorage API is unavailable. */
  fallbackTokens?: StoredTokens;
}

export const DEFAULT_SETTINGS: Settings = {
  oauthClientId: "",
  oauthClientSecret: "",
  oauthRedirectPort: 42813,
  syncEnabled: true,
  autoSyncIntervalMinutes: 5,
  includeFolders: [],
  requiredTag: "",
  defaultReminderMinutes: 30,
  defaultDurationMinutes: 30,
  applyRemoteChanges: true,
  conflictPolicy: "local",
  recreateMissingEvents: false,
  autoAssignTaskIds: true,
  hideTaskIds: true,
  concurrency: 4,
  debugLogging: false,
};

export const DEFAULT_PLUGIN_DATA: PluginData = {
  schemaVersion: 1,
  settings: { ...DEFAULT_SETTINGS },
  links: {},
  syncState: {
    lastRemoteSyncAt: 0,
    lastFullSyncAt: 0,
  },
};
