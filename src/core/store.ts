import type { Plugin } from "obsidian";
import { DEFAULT_PLUGIN_DATA, DEFAULT_SETTINGS, type PluginData, type Settings, type TaskLink } from "../types";
import { normalizeHashtag } from "../utils/tags";

export class PluginStore {
  data: PluginData = JSON.parse(JSON.stringify(DEFAULT_PLUGIN_DATA));
  private saveTimer: number | null = null;
  private dirty = false;
  private saving: Promise<void> | null = null;

  constructor(private readonly plugin: Plugin) {}

  async load(): Promise<void> {
    const raw = (await this.plugin.loadData()) as Partial<PluginData> | null;
    if (!raw || typeof raw !== "object") {
      this.data = JSON.parse(JSON.stringify(DEFAULT_PLUGIN_DATA));
      return;
    }

    const settings: Settings = { ...DEFAULT_SETTINGS, ...(raw.settings || {}) };
    settings.includeFolders = Array.isArray(settings.includeFolders)
      ? settings.includeFolders.map(String).map((s) => s.trim()).filter(Boolean)
      : [];
    settings.oauthRedirectPort = clampInt(settings.oauthRedirectPort, 1024, 65535, 42813);
    settings.autoSyncIntervalMinutes = clampInt(settings.autoSyncIntervalMinutes, 0, 1440, 5);
    settings.oauthClientSecret =
      typeof settings.oauthClientSecret === "string" ? settings.oauthClientSecret.trim() : "";
    settings.requiredTag = normalizeHashtag(settings.requiredTag);
    if (typeof settings.hideTaskIds !== "boolean") settings.hideTaskIds = true;
    settings.defaultReminderMinutes = clampInt(settings.defaultReminderMinutes, 0, 10080, 30);
    settings.defaultDurationMinutes = clampInt(settings.defaultDurationMinutes, 1, 1440, 30);
    settings.concurrency = clampInt(settings.concurrency, 1, 8, 4);
    if (settings.conflictPolicy !== "remote") settings.conflictPolicy = "local";

    const links: Record<string, TaskLink> = {};
    if (raw.links && typeof raw.links === "object") {
      for (const [taskId, link] of Object.entries(raw.links)) {
        if (!link || typeof link !== "object") continue;
        const candidate = link as TaskLink;
        if (!candidate.filePath) continue;
        links[taskId] = {
          eventId: candidate.eventId || null,
          filePath: candidate.filePath,
          base: candidate.base || null,
          updatedAt: typeof candidate.updatedAt === "number" ? candidate.updatedAt : 0,
          ...(candidate.forcePush ? { forcePush: true } : {}),
        };
      }
    }

    this.data = {
      schemaVersion: 1,
      settings,
      links,
      syncState: {
        lastRemoteSyncAt: raw.syncState?.lastRemoteSyncAt || 0,
        lastFullSyncAt: raw.syncState?.lastFullSyncAt || 0,
      },
      pendingAuth: raw.pendingAuth,
      fallbackTokens: raw.fallbackTokens,
    };
  }

  scheduleSave(delay = 350): void {
    this.dirty = true;
    if (this.saveTimer !== null) return;
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.saveNow();
    }, delay);
  }

  async saveNow(): Promise<void> {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.saving) {
      await this.saving;
      if (!this.dirty) return;
    }
    this.dirty = false;
    const snapshot = JSON.parse(JSON.stringify(this.data)) as PluginData;
    this.saving = this.plugin
      .saveData(snapshot)
      .catch((error) => {
        this.dirty = true;
        console.error("[gcal-sync-plus] Failed to save plugin data", error);
      })
      .finally(() => {
        this.saving = null;
      });
    await this.saving;
    if (this.dirty && this.saveTimer === null) {
      this.saveTimer = window.setTimeout(() => {
        this.saveTimer = null;
        void this.saveNow();
      }, 500);
    }
  }

  async flush(): Promise<void> {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.dirty || this.saving) await this.saveNow();
  }
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}
