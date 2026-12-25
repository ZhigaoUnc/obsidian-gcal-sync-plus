import { Menu, Notice, Plugin, TFolder, TFile } from "obsidian";
import type { PendingAuth, Settings, StoredTokens } from "./types";
import { Logger } from "./core/logger";
import { PluginStore } from "./core/store";
import { GoogleCalendarClient } from "./calendar/client";
import { AuthManager } from "./auth/authManager";
import { TaskIndexer } from "./tasks/indexer";
import { SyncEngine } from "./sync/engine";
import { isTaskSyncable } from "./tasks/parser";
import { GoogleCalendarSyncPlusSettingTab, copyText } from "./settings";
import { setTaskIdHidingEnabled, taskIdHidingExtension } from "./ui/taskIdExtension";
import { ConfirmModal } from "./ui/modals";
import { generateTaskId } from "./utils/ids";
import { normalizeHashtag } from "./utils/tags";

export default class GoogleCalendarSyncPlusPlugin extends Plugin {
  settings!: Settings;
  logger = new Logger();

  store!: PluginStore;
  authManager!: AuthManager;
  client!: GoogleCalendarClient;
  indexer!: TaskIndexer;
  engine!: SyncEngine;

  private statusBarEl!: HTMLElement;
  private ribbonEl!: HTMLElement;
  private settingsTab!: GoogleCalendarSyncPlusSettingTab;
  private syncIntervalId: number | null = null;
  private indexReadyPromise: Promise<void> = Promise.resolve();
  private notifyTimes = new Map<string, number>();
  private includeFolderTimer: number | null = null;
  private syncConfigTimer: number | null = null;
  private defaultDurationTimer: number | null = null;
  private requiredTagTimer: number | null = null;

  async onload(): Promise<void> {
    this.store = new PluginStore(this);
    await this.store.load();
    this.settings = this.store.data.settings;
    this.logger.setDebug(this.settings.debugLogging);

    this.authManager = new AuthManager(this);
    await this.authManager.initialize();
    this.client = new GoogleCalendarClient(
      this.authManager,
      this.logger,
      this.settings.concurrency
    );

    this.indexer = new TaskIndexer(this);

    const plugin = this;
    this.engine = new SyncEngine(
      {
        app: this.app,
        get settings() {
          return plugin.settings;
        },
        store: this.store,
        logger: this.logger,
        auth: this.authManager,
        get client() {
          return plugin.client;
        },
        notify: (message) => new Notice(message),
        notifyThrottled: (message, key, isError) =>
          this.notifyThrottled(message, key, isError),
        onStatusChanged: () => this.updateUi(),
      },
      this.indexer
    );

    this.registerVaultEvents();
    setTaskIdHidingEnabled(this.settings.hideTaskIds);
    this.registerEditorExtension([taskIdHidingExtension()]);

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("gcal-sync-plus-status");
    this.registerDomEvent(this.statusBarEl, "click", (evt) => {
      if (!this.authManager.isAuthenticated()) void this.connectGoogle(false);
      else this.showSyncMenu(evt);
    });

    this.ribbonEl = this.addRibbonIcon("calendar-sync", "Google Calendar Sync Plus", (evt) => {
      if (!this.authManager.isAuthenticated()) void this.connectGoogle(false);
      else this.showSyncMenu(evt);
    });

    this.settingsTab = new GoogleCalendarSyncPlusSettingTab(this.app, this);
    this.addSettingTab(this.settingsTab);

    this.registerCommands();
    this.registerFileMenu();
    this.restartPeriodicSync();
    this.updateUi();

    this.indexReadyPromise = this.initializeIndex();
  }

  private async initializeIndex(): Promise<void> {
    try {
      await this.indexer.load();
      this.engine.onIndexReady();

      let initialSync: Promise<boolean> | null = null;
      if (this.authManager.isAuthenticated() && this.settings.syncEnabled) {
        // Queue a full startup reconcile before backfill writes trigger any push.
        initialSync = this.engine.syncNow("startup");
      }
      await this.indexer.backfillTaskIds();
      this.engine.onIndexReady();
      if (initialSync) await initialSync;
    } catch (error) {
      this.logger.error("Failed to initialize task index", error);
    }
  }

  private registerVaultEvents(): void {
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile) this.indexer.scheduleFile(file);
      })
    );
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof TFile) this.indexer.scheduleFile(file);
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file instanceof TFile) this.indexer.handleDelete(file);
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile) this.indexer.handleRename(file, oldPath);
        else if (file instanceof TFolder) this.indexer.handleFolderRename(oldPath, file.path);
      })
    );
  }

  private registerCommands(): void {
    this.addCommand({
      id: "sync-now",
      name: "Sync with Google Calendar now",
      callback: () => void this.runManualSync(),
    });
    this.addCommand({
      id: "reconcile",
      name: "Full reconcile from Google Calendar",
      callback: () => void this.runReconcile(),
    });
    this.addCommand({
      id: "connect",
      name: "Connect to Google Calendar",
      callback: () => void this.connectGoogle(false),
    });
    this.addCommand({
      id: "connect-manual",
      name: "Connect to Google Calendar (paste callback URL)",
      callback: () => void this.connectGoogle(true),
    });
    this.addCommand({
      id: "disconnect",
      name: "Disconnect from Google Calendar",
      callback: () => void this.disconnectGoogle(),
    });
    this.addCommand({
      id: "rebuild-index",
      name: "Rebuild task index",
      callback: () => void this.rebuildIndex(),
    });
    this.addCommand({
      id: "clean-orphans",
      name: "Clean up orphaned calendar events",
      callback: () => void this.cleanOrphanEvents(),
    });
    this.addCommand({
      id: "copy-diagnostics",
      name: "Copy diagnostics",
      callback: async () => {
        await copyText(this.getDiagnosticsSummary());
        new Notice("Diagnostics copied to clipboard.");
      },
    });
  }

  private registerFileMenu(): void {
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile) || file.extension.toLowerCase() !== "md") return;
        menu.addItem((item) => {
          item
            .setTitle("Sync tasks in this file with Google Calendar")
            .setIcon("calendar-sync")
            .onClick(async () => {
              if (!this.authManager.isAuthenticated()) {
                new Notice("Connect to Google Calendar first.");
                return;
              }
              if (!this.settings.syncEnabled) {
                new Notice("Sync is disabled in settings.");
                return;
              }
              try {
                const tasks = await this.indexer.syncFileNow(file);
                const dated = tasks.filter(
                  (task) =>
                    task.id && isTaskSyncable(task, this.settings.requiredTag)
                );
                if (dated.length === 0) {
                  new Notice("No matching dated tasks found in this file.");
                  return;
                }
                await this.engine.syncAfterFileChange(file.path);
                new Notice(`Synced ${dated.length} task(s) in this file.`);
              } catch (error) {
                this.logger.error("File sync failed", error);
                new Notice("Failed to sync tasks in this file.");
              }
            });
        });
      })
    );
  }

  // --- AuthPluginHost implementation ---

  getPendingAuth(): PendingAuth | undefined {
    return this.store.data.pendingAuth;
  }

  setPendingAuth(value: PendingAuth | undefined): void {
    this.store.data.pendingAuth = value;
  }

  getFallbackTokens(): StoredTokens | undefined {
    return this.store.data.fallbackTokens;
  }

  setFallbackTokens(value: StoredTokens | undefined): void {
    this.store.data.fallbackTokens = value;
  }

  scheduleSave(): void {
    this.store.scheduleSave();
  }

  onAuthenticationChanged(): void {
    this.engine?.clearPendingForAuthChange();
    this.updateUi();
    this.refreshSettingsTab();
  }

  onAuthenticated(): void {
    void this.indexReadyPromise.then(async () => {
      if (!this.authManager.isAuthenticated() || !this.settings.syncEnabled) return;
      const ok = await this.engine.syncNow("startup");
      if (ok) {
        this.refreshSettingsTab();
        this.updateUi();
      }
    });
  }

  // --- IndexerHost implementation ---

  generateTaskId(): string {
    return generateTaskId();
  }

  isTaskIdTaken(id: string): boolean {
    return !!this.store.data.links[id] || this.indexer.getTask(id) !== undefined;
  }

  onTasksChanged(ids: Set<string>): void {
    this.engine?.onTasksChanged(ids);
  }

  onFileRenamed(oldPath: string, newPath: string): void {
    this.engine?.updateLinksForRename(oldPath, newPath);
  }

  // --- Settings / lifecycle helpers ---

  async saveSettings(): Promise<void> {
    this.logger.setDebug(this.settings.debugLogging);
    this.store.scheduleSave();
    this.updateUi();
  }

  private refreshSettingsTab(): void {
    try {
      const container = (this.settingsTab as unknown as { containerEl?: HTMLElement })?.containerEl;
      if (container?.isConnected) this.settingsTab.display();
    } catch {
      // ignore
    }
  }

  private notifyThrottled(message: string, key: string, isError = false): void {
    const now = Date.now();
    const last = this.notifyTimes.get(key) ?? 0;
    if (now - last < 45_000) return;
    this.notifyTimes.set(key, now);
    new Notice(message, isError ? 8000 : 5000);
  }

  private updateUi(): void {
    if (!this.statusBarEl || !this.ribbonEl || !this.engine) return;
    const status = this.engine.getStatus();
    this.ribbonEl.removeClass("is-connected", "is-syncing", "is-error", "is-disconnected");
    this.statusBarEl.removeClass("is-connected", "is-syncing", "is-error", "is-disconnected");

    let text = "GCal: Disconnected";
    let tooltip = "Click to connect to Google Calendar";
    let cls = "is-disconnected";

    if (!this.authManager.isAuthenticated()) {
      cls = "is-disconnected";
    } else if (status.state === "syncing") {
      text = `GCal: Syncing${status.pending > 0 ? ` (${status.pending})` : ""}`;
      tooltip = "Syncing tasks with Google Calendar";
      cls = "is-syncing";
    } else if (status.state === "error") {
      text = "GCal: Error";
      tooltip = status.lastError || "Google Calendar sync error";
      cls = "is-error";
    } else if (status.pending > 0) {
      text = `GCal: Pending (${status.pending})`;
      tooltip = "Changes waiting to sync";
      cls = "is-syncing";
    } else {
      text = "GCal: Synced";
      tooltip = status.lastSyncAt
        ? `Last sync: ${new Date(status.lastSyncAt).toLocaleString()}`
        : "Connected to Google Calendar";
      cls = "is-connected";
    }

    this.statusBarEl.setText(text);
    this.statusBarEl.setAttribute("aria-label", tooltip);
    this.ribbonEl.addClass(cls);
    this.ribbonEl.setAttribute("aria-label", `Google Calendar Sync Plus — ${tooltip}`);
  }

  private showSyncMenu(evt: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle("Sync now")
        .setIcon("refresh-cw")
        .onClick(() => void this.runManualSync())
    );
    menu.addItem((item) =>
      item
        .setTitle("Full reconcile from Google Calendar")
        .setIcon("calendar-sync")
        .onClick(() => void this.runReconcile())
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(this.settings.syncEnabled ? "Pause sync" : "Enable sync")
        .setIcon(this.settings.syncEnabled ? "pause" : "play")
        .onClick(async () => {
          this.settings.syncEnabled = !this.settings.syncEnabled;
          await this.saveSettings();
          this.handleSyncEnabledChanged();
        })
    );
    menu.addItem((item) =>
      item
        .setTitle("Rebuild task index")
        .setIcon("list-restart")
        .onClick(() => void this.rebuildIndex())
    );
    menu.addItem((item) =>
      item
        .setTitle("Clean orphaned calendar events")
        .setIcon("trash-2")
        .onClick(() => void this.cleanOrphanEvents())
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle("Disconnect from Google Calendar")
        .setIcon("log-out")
        .onClick(() => void this.disconnectGoogle())
    );
    menu.showAtMouseEvent(evt);
  }

  async connectGoogle(manual: boolean): Promise<void> {
    try {
      await this.authManager.connect({ manual });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/cancelled/i.test(message)) new Notice(message, 8000);
      this.logger.warn("Google connect failed", message);
    }
  }

  async disconnectGoogle(): Promise<void> {
    try {
      await this.authManager.disconnect();
      new Notice("Disconnected from Google Calendar.");
      this.updateUi();
      this.refreshSettingsTab();
    } catch (error) {
      new Notice("Failed to disconnect from Google Calendar.");
      this.logger.error("Disconnect failed", error);
    }
  }

  async runManualSync(): Promise<void> {
    if (!this.authManager.isAuthenticated()) {
      new Notice("Connect to Google Calendar first.");
      return;
    }
    new Notice("Syncing with Google Calendar…", 2000);
    const ok = await this.engine.syncNow("manual");
    if (ok) new Notice("Google Calendar sync complete.");
    this.refreshSettingsTab();
    this.updateUi();
  }

  async runReconcile(): Promise<void> {
    if (!this.authManager.isAuthenticated()) {
      new Notice("Connect to Google Calendar first.");
      return;
    }
    if (!this.settings.syncEnabled) {
      new Notice("Sync is disabled in settings.");
      return;
    }
    const ok = await this.engine.reconcileNow();
    if (ok) new Notice("Full reconcile complete.");
    this.refreshSettingsTab();
    this.updateUi();
  }

  async rebuildIndex(): Promise<void> {
    const affected = await this.indexer.reindexVault();
    this.engine.refreshAllPending();
    await this.indexer.backfillTaskIds();
    this.engine.onIndexReady();
    await this.engine.refreshFromIndexChange();
    this.logger.debug(`Index rebuilt (${affected.size} affected ids)`);
    new Notice(`Task index rebuilt: ${this.indexer.getAllTaskIds().size} tasks indexed.`);
    this.updateUi();
  }

  async cleanOrphanEvents(): Promise<void> {
    if (!this.authManager.isAuthenticated()) {
      new Notice("Connect to Google Calendar first.");
      return;
    }
    const candidates = await this.engine.getOrphanCandidates();
    if (candidates.length === 0) {
      new Notice("No orphaned calendar events found.");
      return;
    }
    const examples = candidates
      .slice(0, 5)
      .map((c) => `• ${c.summary}`)
      .join("\n");
    new ConfirmModal(this.app, {
      title: "Delete orphaned calendar events?",
      message:
        `Found ${candidates.length} event(s) marked as Obsidian tasks whose task no longer exists in the vault.\n\n` +
        `${examples}${candidates.length > 5 ? "\n…" : ""}\n\n` +
        "This permanently deletes them from Google Calendar.",
      confirmText: `Delete ${candidates.length} event(s)`,
      danger: true,
      onConfirm: async () => {
        const deleted = await this.engine.deleteOrphanEvents(candidates.map((c) => c.eventId));
        new Notice(`Deleted ${deleted} orphaned event(s).`);
        this.updateUi();
      },
    }).open();
  }

  restartPeriodicSync(): void {
    if (this.syncIntervalId !== null) {
      clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
    const minutes = this.settings.autoSyncIntervalMinutes;
    if (!minutes || minutes <= 0) return;
    this.syncIntervalId = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (!this.engine?.canSync()) return;
      void this.engine.syncNow("auto");
    }, Math.max(1, minutes) * 60_000);
  }

  handleSyncEnabledChanged(): void {
    if (this.settings.syncEnabled && this.authManager.isAuthenticated()) {
      void this.indexReadyPromise.then(() => this.engine.syncNow("auto"));
    }
    this.updateUi();
  }

  handleIncludeFoldersChanged(): void {
    if (this.includeFolderTimer !== null) clearTimeout(this.includeFolderTimer);
    this.includeFolderTimer = window.setTimeout(() => {
      this.includeFolderTimer = null;
      void this.rebuildIndex();
    }, 800);
  }

  handleSyncConfigChanged(): void {
    if (this.syncConfigTimer !== null) clearTimeout(this.syncConfigTimer);
    this.syncConfigTimer = window.setTimeout(() => {
      this.syncConfigTimer = null;
      this.engine.refreshAllPending();
      if (this.engine.canSync()) this.engine.schedulePush(500);
      this.updateUi();
    }, 600);
  }

  handleRequiredTagChanged(): void {
    if (this.requiredTagTimer !== null) clearTimeout(this.requiredTagTimer);
    this.requiredTagTimer = window.setTimeout(() => {
      this.requiredTagTimer = null;
      void this.indexReadyPromise.then(async () => {
        await this.indexer.backfillTaskIds();
        this.engine.refreshAllPending();
        if (this.engine.canSync()) this.engine.schedulePush(500);
        this.updateUi();
      });
    }, 800);
  }

  handleDefaultDurationChanged(): void {
    if (this.defaultDurationTimer !== null) clearTimeout(this.defaultDurationTimer);
    this.defaultDurationTimer = window.setTimeout(() => {
      this.defaultDurationTimer = null;
      this.engine.handleDefaultDurationChanged();
      this.updateUi();
    }, 600);
  }

  handleRecreateMissingChanged(): void {
    if (this.settings.recreateMissingEvents) {
      for (const link of Object.values(this.store.data.links)) {
        if (!link.eventId) link.base = null;
      }
      this.store.scheduleSave();
    }
    this.engine.refreshAllPending();
    if (this.engine.canSync()) this.engine.schedulePush(300);
    this.updateUi();
  }

  handleIdAssignmentChanged(): void {
    if (!this.settings.autoAssignTaskIds) return;
    void this.indexReadyPromise.then(async () => {
      await this.indexer.backfillTaskIds();
      this.engine.refreshAllPending();
      if (this.engine.canSync()) this.engine.schedulePush(500);
    });
  }

  handleConcurrencyChanged(): void {
    this.client = new GoogleCalendarClient(
      this.authManager,
      this.logger,
      this.settings.concurrency
    );
  }

  getDiagnosticsSummary(): string {
    const status = this.engine?.getStatus();
    const lastSync = this.store.data.syncState.lastRemoteSyncAt;
    const lastFull = this.store.data.syncState.lastFullSyncAt;
    return [
      `Connected: ${this.authManager?.isAuthenticated() ? "yes" : "no"}`,
      `Sync enabled: ${this.settings.syncEnabled ? "yes" : "no"}`,
      `Status: ${status?.state ?? "unknown"}`,
      `Pending tasks: ${status?.pending ?? 0}`,
      `Indexed tasks: ${this.indexer?.getAllTaskIds().size ?? 0}`,
      `Linked events: ${Object.values(this.store.data.links).filter((l) => l.eventId).length}`,
      `Included folders: ${this.settings.includeFolders.length === 0 ? "all" : this.settings.includeFolders.join(", ")}`,
      `Required hashtag: ${normalizeHashtag(this.settings.requiredTag) || "none"}`,
      `Last sync: ${lastSync ? new Date(lastSync).toLocaleString() : "never"}`,
      `Last full reconcile: ${lastFull ? new Date(lastFull).toLocaleString() : "never"}`,
      `Last error: ${status?.lastError ?? "none"}`,
      `OAuth redirect URI: http://127.0.0.1:${this.settings.oauthRedirectPort}/oauth/callback`,
    ].join("\n");
  }

  async onunload(): Promise<void> {
    this.engine?.stop();
    this.indexer?.stop();
    this.authManager?.stop();
    if (this.syncIntervalId !== null) {
      clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
    if (this.includeFolderTimer !== null) {
      clearTimeout(this.includeFolderTimer);
      this.includeFolderTimer = null;
    }
    if (this.syncConfigTimer !== null) {
      clearTimeout(this.syncConfigTimer);
      this.syncConfigTimer = null;
    }
    if (this.defaultDurationTimer !== null) {
      clearTimeout(this.defaultDurationTimer);
      this.defaultDurationTimer = null;
    }
    if (this.requiredTagTimer !== null) {
      clearTimeout(this.requiredTagTimer);
      this.requiredTagTimer = null;
    }
    await this.store?.flush();
  }
}
