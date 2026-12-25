import type { App } from "obsidian";
import type { TaskLink, TaskSnapshot } from "../types";
import type { AuthManager } from "../auth/authManager";
import type { PluginStore } from "../core/store";
import type { Logger } from "../core/logger";
import type { TaskIndexer } from "../tasks/indexer";
import { snapshotFromTask } from "../tasks/parser";
import { mergeSnapshots, snapshotsEqual } from "./merge";
import {
  attachTaskIdToPayload,
  buildEventPayload,
  parseCalendarEvent,
  type GoogleCalendarEvent,
} from "./events";
import {
  type GoogleCalendarClient,
  isAuthError,
  isEventGoneError,
} from "../calendar/client";
import { runWithConcurrency } from "../utils/async";

export interface SyncUiStatus {
  state: "disconnected" | "idle" | "syncing" | "error";
  pending: number;
  lastError: string | null;
  lastSyncAt: number;
}

export interface EngineHost {
  app: App;
  settings: import("../types").Settings;
  store: PluginStore;
  logger: Logger;
  auth: AuthManager;
  client: GoogleCalendarClient;
  notify(message: string): void;
  notifyThrottled(message: string, key: string, isError?: boolean): void;
  onStatusChanged(): void;
}

interface ActiveEventInfo {
  event: GoogleCalendarEvent;
  snapshot: TaskSnapshot;
  updatedAt: number;
  needsRepair: boolean;
}

export class SyncEngine {
  private pending = new Set<string>();
  private pushTimer: number | null = null;
  private retryDelayMs = 15000;
  private pushing = false;
  private syncRunning = false;
  private operationQueue: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private lastError: string | null = null;
  private lastAuthErrorAt = 0;
  private reconcileCompletedOnce = false;

  constructor(
    private readonly host: EngineHost,
    private readonly indexer: TaskIndexer
  ) {
    this.reconcileCompletedOnce = false;
  }

  getStatus(): SyncUiStatus {
    let state: SyncUiStatus["state"];
    if (!this.host.auth.isAuthenticated()) state = "disconnected";
    else if (this.pushing || this.syncRunning) state = "syncing";
    else if (this.lastError) state = "error";
    else state = "idle";
    return {
      state,
      pending: this.pending.size,
      lastError: this.lastError,
      lastSyncAt: this.host.store.data.syncState.lastRemoteSyncAt,
    };
  }

  canSync(): boolean {
    return !this.stopped && this.host.settings.syncEnabled && this.host.auth.isAuthenticated();
  }

  onIndexReady(): void {
    this.refreshAllPending();
    // Never push before the first successful remote reconcile: existing calendar events
    // (including ones created by the old plugin) must be linked first to avoid duplicates.
    if (this.canSync() && this.reconcileCompletedOnce) this.schedulePush(400);
    this.host.onStatusChanged();
  }

  onTasksChanged(ids: Set<string>): void {
    for (const id of ids) this.refreshTaskPending(id);
    if (this.pending.size > 0 && this.canSync() && this.reconcileCompletedOnce) {
      this.schedulePush(700);
    }
    this.host.onStatusChanged();
  }

  refreshTaskPending(id: string): void {
    const settings = this.host.settings;
    const task = this.indexer.getTask(id);
    let link = this.host.store.data.links[id];

    if (!task) {
      if (!link) {
        this.pending.delete(id);
        return;
      }
      if (!link.eventId) {
        delete this.host.store.data.links[id];
        this.host.store.scheduleSave();
        this.pending.delete(id);
        return;
      }
      this.pending.add(id);
      return;
    }

    if (task.completed) {
      if (link) this.pending.add(id);
      else this.pending.delete(id);
      return;
    }

    const snapshot = snapshotFromTask(
      task,
      settings.defaultReminderMinutes,
      settings.requiredTag
    );
    if (!snapshot) {
      // Task without a valid date: keep any existing event untouched.
      this.pending.delete(id);
      return;
    }

    if (!link) {
      this.pending.add(id);
      return;
    }

    if (link.eventId === null) {
      if (link.base === null || !snapshotsEqual(snapshot, link.base)) this.pending.add(id);
      else this.pending.delete(id);
      return;
    }

    if (!snapshotsEqual(snapshot, link.base) || link.forcePush) {
      this.pending.add(id);
      return;
    }

    if (link.filePath !== task.filePath) {
      link.filePath = task.filePath;
      this.host.store.scheduleSave();
    }
    this.pending.delete(id);
  }

  refreshAllPending(): void {
    const ids = new Set<string>(this.indexer.getAllTaskIds());
    for (const id of Object.keys(this.host.store.data.links)) ids.add(id);
    for (const id of Array.from(this.pending)) ids.add(id);
    for (const id of ids) this.refreshTaskPending(id);
  }

  updateLinksForRename(oldPath: string, newPath: string): void {
    let changed = false;
    for (const link of Object.values(this.host.store.data.links)) {
      if (link.filePath === oldPath) {
        link.filePath = newPath;
        changed = true;
      } else if (link.filePath.startsWith(`${oldPath}/`)) {
        link.filePath = `${newPath}/${link.filePath.slice(oldPath.length + 1)}`;
        changed = true;
      }
    }
    if (changed) this.host.store.scheduleSave();
  }

  schedulePush(delay = 700): void {
    if (this.stopped || !this.canSync()) return;
    if (!this.reconcileCompletedOnce) return;
    if (this.pushTimer !== null) return;
    this.pushTimer = window.setTimeout(() => {
      this.pushTimer = null;
      void this.flushPending();
    }, Math.max(0, delay));
  }

  private clearPushTimer(): void {
    if (this.pushTimer !== null) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.operationQueue.then(operation, operation);
    this.operationQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async flushPending(): Promise<void> {
    if (!this.canSync()) return;
    this.clearPushTimer();
    await this.enqueue(async () => {
      await this.pushPendingInternal();
    });
  }

  private scheduleRetry(): void {
    if (this.stopped || !this.canSync() || !this.reconcileCompletedOnce) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(300000, Math.round(this.retryDelayMs * 1.8));
    this.clearPushTimer();
    this.schedulePush(delay);
  }

  private async createEvent(taskId: string, snapshot: TaskSnapshot): Promise<GoogleCalendarEvent> {
    const payload = attachTaskIdToPayload(
      buildEventPayload(snapshot, this.host.settings),
      taskId
    );
    const event = await this.host.client.insertEvent(payload);
    if (!event?.id) throw new Error("Google Calendar did not return an event id.");
    return event as GoogleCalendarEvent;
  }

  private async pushPendingInternal(): Promise<void> {
    if (!this.canSync() || !this.reconcileCompletedOnce || this.pushing) return;
    if (this.pending.size === 0) return;

    this.pushing = true;
    this.host.onStatusChanged();
    let firstError: unknown = null;
    const ids = Array.from(this.pending);
    const concurrency = Math.max(1, Math.min(8, this.host.settings.concurrency || 4));

    try {
      await runWithConcurrency(ids, concurrency, async (id) => {
        if (!this.pending.has(id)) return;
        try {
          await this.pushTask(id);
        } catch (error) {
          firstError = firstError ?? error;
          this.host.logger.error(`Failed to sync task ${id}`, error);
          if (isAuthError(error)) this.handleAuthError(error);
        }
      });
    } finally {
      this.pushing = false;
    }

    if (firstError) {
      this.lastError = firstError instanceof Error ? firstError.message : String(firstError);
      this.host.notifyThrottled(
        `Task sync failed: ${this.lastError}`,
        "push-error",
        true
      );
      this.scheduleRetry();
    } else {
      this.lastError = null;
      this.retryDelayMs = 15000;
    }

    this.host.onStatusChanged();
    if (this.pending.size > 0 && !firstError && this.canSync()) {
      // New changes arrived while a request was in flight. Re-schedule only if
      // there are new ids; ids that stayed pending are waiting on an external
      // condition and must not create a tight retry loop.
      const processed = new Set(ids);
      const hasNewPending = Array.from(this.pending).some((id) => !processed.has(id));
      if (hasNewPending) this.schedulePush(350);
    }
  }

  private async pushTask(id: string): Promise<void> {
    const settings = this.host.settings;
    const task = this.indexer.getTask(id);
    const link = this.host.store.data.links[id];

    if (!task) {
      if (!link) {
        this.pending.delete(id);
        return;
      }
      const presence = await this.indexer.fileTaskContainsIdAsync(link.filePath, id);
      if (presence === "yes") {
        // The index is stale or the file is outside the current queue; leave pending.
        return;
      }
      if (presence === "excluded") {
        this.pending.delete(id);
        return;
      }
      if (link.eventId) await this.host.client.deleteEvent(link.eventId);
      delete this.host.store.data.links[id];
      this.host.store.scheduleSave();
      this.refreshTaskPending(id);
      return;
    }

    if (task.completed) {
      if (link) {
        if (link.eventId) await this.host.client.deleteEvent(link.eventId);
        delete this.host.store.data.links[id];
        this.host.store.scheduleSave();
      }
      this.refreshTaskPending(id);
      return;
    }

    const desired = snapshotFromTask(
      task,
      settings.defaultReminderMinutes,
      settings.requiredTag
    );
    if (!desired) {
      this.pending.delete(id);
      return;
    }

    if (!link) {
      const event = await this.createEvent(id, desired);
      this.host.store.data.links[id] = {
        eventId: event.id!,
        filePath: task.filePath,
        base: desired,
        updatedAt: Date.now(),
      };
      this.host.store.scheduleSave();
      this.refreshTaskPending(id);
      return;
    }

    if (link.eventId) {
      if (!link.forcePush && snapshotsEqual(desired, link.base)) {
        if (link.filePath !== task.filePath) {
          link.filePath = task.filePath;
          this.host.store.scheduleSave();
        }
        this.pending.delete(id);
        return;
      }
      try {
        const payload = attachTaskIdToPayload(buildEventPayload(desired, settings), id);
        await this.host.client.patchEvent(link.eventId, payload);
        link.base = desired;
        link.filePath = task.filePath;
        link.updatedAt = Date.now();
        delete link.forcePush;
        this.host.store.scheduleSave();
        this.refreshTaskPending(id);
      } catch (error) {
        if (!isEventGoneError(error)) throw error;
        delete link.forcePush;
        if (settings.recreateMissingEvents) {
          const event = await this.createEvent(id, desired);
          link.eventId = event.id!;
          link.base = desired;
          link.filePath = task.filePath;
          link.updatedAt = Date.now();
          this.host.store.scheduleSave();
          this.refreshTaskPending(id);
        } else {
          link.eventId = null;
          link.base = desired;
          link.filePath = task.filePath;
          link.updatedAt = Date.now();
          this.host.store.scheduleSave();
          this.pending.delete(id);
          this.host.notifyThrottled(
            `Calendar event for "${task.title}" no longer exists; task was unlinked.`,
            `gone-${id}`,
            false
          );
        }
      }
      return;
    }

    // link.eventId is null: only recreate when the task changed since it was unlinked.
    if (link.base !== null && snapshotsEqual(desired, link.base)) {
      this.pending.delete(id);
      return;
    }
    const event = await this.createEvent(id, desired);
    link.eventId = event.id!;
    link.base = desired;
    link.filePath = task.filePath;
    link.updatedAt = Date.now();
    delete link.forcePush;
    this.host.store.scheduleSave();
    this.refreshTaskPending(id);
  }

  /**
   * Default duration only affects timed tasks without an explicit end time.
   * Mark their linked events for one PATCH so Google Calendar picks up the new
   * duration while the task lines stay unchanged.
   */
  handleDefaultDurationChanged(): void {
    let changed = false;
    for (const [id, link] of Object.entries(this.host.store.data.links)) {
      if (!link.eventId) continue;
      const task = this.indexer.getTask(id);
      if (!task || task.completed) continue;
      const snapshot = snapshotFromTask(
        task,
        this.host.settings.defaultReminderMinutes,
        this.host.settings.requiredTag
      );
      if (snapshot?.time && !snapshot.endTime) {
        link.forcePush = true;
        link.updatedAt = Date.now();
        this.pending.add(id);
        changed = true;
      }
    }
    if (changed) {
      this.host.store.scheduleSave();
      if (this.canSync() && this.reconcileCompletedOnce) this.schedulePush(300);
    }
    this.host.onStatusChanged();
  }

  private handleAuthError(error: unknown): void {
    this.host.logger.warn("Google authentication error", error);
    const now = Date.now();
    if (now - this.lastAuthErrorAt > 30000) {
      this.lastAuthErrorAt = now;
      this.host.notify("Google Calendar authentication failed. Reconnect in plugin settings.");
    }
    this.host.onStatusChanged();
  }

  async syncNow(mode: "manual" | "auto" | "startup" = "auto"): Promise<boolean> {
    if (!this.host.settings.syncEnabled) {
      if (mode === "manual") this.host.notify("Sync is disabled in settings.");
      return false;
    }
    if (!this.host.auth.isAuthenticated()) {
      if (mode === "manual") this.host.notify("Connect to Google Calendar first in plugin settings.");
      return false;
    }
    this.clearPushTimer();
    return this.enqueue(async () => {
      this.syncRunning = true;
      this.host.onStatusChanged();
      try {
        this.refreshAllPending();
        const store = this.host.store.data;
        const staleFull =
          !store.syncState.lastFullSyncAt ||
          Date.now() - store.syncState.lastFullSyncAt > 24 * 60 * 60 * 1000;
        const full = mode !== "auto" || staleFull || !store.syncState.lastRemoteSyncAt;
        await this.reconcileInternal(full);
        await this.pushPendingInternal();
        this.lastError = null;
        return true;
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.host.logger.error("Calendar sync failed", error);
        if (isAuthError(error)) this.handleAuthError(error);
        else this.host.notifyThrottled(`Calendar sync failed: ${this.lastError}`, "sync-error", true);
        if (this.canSync() && this.reconcileCompletedOnce && this.pending.size > 0) {
          this.scheduleRetry();
        }
        return false;
      } finally {
        this.syncRunning = false;
        this.host.onStatusChanged();
        if (
          this.pending.size > 0 &&
          this.canSync() &&
          this.reconcileCompletedOnce &&
          this.pushTimer === null
        ) {
          this.schedulePush(900);
        }
      }
    });
  }

  /** Forces a pull even if the periodic incremental sync isn't due. */
  async reconcileNow(): Promise<boolean> {
    if (!this.host.auth.isAuthenticated() || !this.host.settings.syncEnabled) return false;
    return this.enqueue(async () => {
      this.syncRunning = true;
      this.host.onStatusChanged();
      try {
        this.refreshAllPending();
        await this.reconcileInternal(true);
        await this.pushPendingInternal();
        this.lastError = null;
        return true;
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.host.logger.error("Calendar reconcile failed", error);
        if (isAuthError(error)) this.handleAuthError(error);
        else this.host.notifyThrottled(`Calendar sync failed: ${this.lastError}`, "sync-error", true);
        return false;
      } finally {
        this.syncRunning = false;
        this.host.onStatusChanged();
      }
    });
  }

  async refreshFromIndexChange(): Promise<void> {
    this.refreshAllPending();
    await this.enqueue(async () => {
      await this.pushPendingInternal();
    });
  }

  private async reconcileInternal(full: boolean): Promise<void> {
    const settings = this.host.settings;
    const store = this.host.store.data;
    const requestStartedAt = Date.now();
    const incremental = !full && store.syncState.lastRemoteSyncAt > 0;
    const updatedMin = incremental
      ? new Date(store.syncState.lastRemoteSyncAt - 120_000).toISOString()
      : undefined;

    this.host.logger.debug(
      incremental ? `Incremental calendar pull since ${updatedMin}` : "Full calendar reconcile"
    );

    const rawEvents = await this.host.client.listPluginEvents({ updatedMin });
    const activeByTask = new Map<string, ActiveEventInfo[]>();
    const cancelledEvents: Array<{ taskId: string; event: GoogleCalendarEvent }> = [];

    for (const raw of rawEvents as GoogleCalendarEvent[]) {
      const parsed = parseCalendarEvent(raw, settings.defaultDurationMinutes);
      if (!parsed) continue;
      if (parsed.cancelled) {
        cancelledEvents.push({ taskId: parsed.taskId, event: raw });
        continue;
      }
      if (!parsed.snapshot || !raw.id || !parsed.snapshot.date) continue;
      const list = activeByTask.get(parsed.taskId) ?? [];
      list.push({
        event: raw,
        snapshot: parsed.snapshot,
        updatedAt: parsed.updatedAt,
        needsRepair: parsed.needsRepair,
      });
      activeByTask.set(parsed.taskId, list);
    }

    const seenEventIds = new Set<string>();
    const duplicateEventIds = new Set<string>();
    const repairTaskIds = new Set<string>();
    const localUpdates = new Map<string, Map<string, TaskSnapshot>>();
    const affectedIds = new Set<string>();

    for (const [taskId, list] of activeByTask) {
      list.sort((a, b) => b.updatedAt - a.updatedAt);
      const existingLink = store.links[taskId];
      let primary = existingLink?.eventId
        ? list.find((item) => item.event.id === existingLink.eventId)
        : undefined;
      if (!primary) primary = list[0];
      if (!primary?.event.id) continue;
      if (primary.needsRepair) repairTaskIds.add(taskId);

      for (const other of list) {
        if (other !== primary && other.event.id) duplicateEventIds.add(other.event.id);
      }

      const eventId = primary.event.id;
      const remoteSnapshot = primary.snapshot;
      seenEventIds.add(eventId);

      const link = store.links[taskId];
      const localTask = this.indexer.getTask(taskId);

      if (!link) {
        if (!localTask) continue; // Orphan events are left alone; use the cleanup command.
        if (localTask.completed) {
          store.links[taskId] = {
            eventId,
            filePath: localTask.filePath,
            base: remoteSnapshot,
            updatedAt: Date.now(),
          };
          affectedIds.add(taskId);
          this.pending.add(taskId);
          this.host.store.scheduleSave();
          continue;
        }
        const localSnapshot = snapshotFromTask(
          localTask,
          settings.defaultReminderMinutes,
          settings.requiredTag
        );
        if (!localSnapshot) continue;
        // Link a pre-existing event (e.g. from the old plugin). Local edits win.
        store.links[taskId] = {
          eventId,
          filePath: localTask.filePath,
          base: remoteSnapshot,
          updatedAt: Date.now(),
        };
        affectedIds.add(taskId);
        this.host.store.scheduleSave();
        continue;
      }

      if (link.eventId && link.eventId !== eventId) {
        // A second event for the same task id: remove the duplicate.
        duplicateEventIds.add(eventId);
        continue;
      }

      if (!localTask) {
        affectedIds.add(taskId);
        continue;
      }
      if (localTask.completed) {
        affectedIds.add(taskId);
        continue;
      }
      const localSnapshot = snapshotFromTask(
        localTask,
        settings.defaultReminderMinutes,
        settings.requiredTag
      );
      if (!localSnapshot) continue;

      if (!link.base) {
        link.base = remoteSnapshot;
        link.updatedAt = Date.now();
        affectedIds.add(taskId);
        this.host.store.scheduleSave();
        continue;
      }

      if (snapshotsEqual(remoteSnapshot, link.base)) {
        affectedIds.add(taskId);
        continue;
      }

      if (!settings.applyRemoteChanges) {
        // Keep local state; base=remote ensures the local value is pushed again.
        link.base = remoteSnapshot;
        link.updatedAt = Date.now();
        affectedIds.add(taskId);
        this.host.store.scheduleSave();
        continue;
      }

      const localChanged = !snapshotsEqual(localSnapshot, link.base);
      const remoteChanged = !snapshotsEqual(remoteSnapshot, link.base);
      if (!localChanged && !remoteChanged) {
        affectedIds.add(taskId);
        continue;
      }

      const { merged, conflicts } = mergeSnapshots(
        link.base,
        localSnapshot,
        remoteSnapshot,
        settings.conflictPolicy
      );
      if (conflicts.length > 0) {
        this.host.logger.warn(`Conflict in task ${taskId} on fields: ${conflicts.join(", ")}`);
        this.host.notifyThrottled(
          `Sync conflict in "${localTask.title}" (${conflicts.join(", ")}); resolved using "${settings.conflictPolicy}" policy.`,
          `conflict-${taskId}`,
          false
        );
      }

      link.base = remoteSnapshot;
      link.filePath = localTask.filePath;
      link.updatedAt = Date.now();
      this.host.store.scheduleSave();
      affectedIds.add(taskId);

      if (!snapshotsEqual(merged, localSnapshot)) {
        const updates = localUpdates.get(localTask.filePath) ?? new Map<string, TaskSnapshot>();
        updates.set(taskId, merged);
        localUpdates.set(localTask.filePath, updates);
      }
    }

    for (const { taskId, event } of cancelledEvents) {
      const link = store.links[taskId];
      if (!link || !event.id || link.eventId !== event.id) continue;
      this.handleRemoteEventRemoved(taskId, link);
      affectedIds.add(taskId);
    }

    if (full) {
      for (const [taskId, link] of Object.entries(store.links)) {
        if (!link.eventId) continue;
        if (seenEventIds.has(link.eventId)) continue;
        this.handleRemoteEventRemoved(taskId, link);
        affectedIds.add(taskId);
      }
    }

    for (const [filePath, updates] of localUpdates) {
      try {
        await this.indexer.applyTaskSnapshots(
          filePath,
          updates,
          settings.defaultReminderMinutes
        );
        for (const id of updates.keys()) affectedIds.add(id);
      } catch (error) {
        this.host.logger.error(`Failed to apply remote changes to ${filePath}`, error);
        for (const id of updates.keys()) this.pending.add(id);
      }
    }

    if (duplicateEventIds.size > 0) {
      for (const eventId of duplicateEventIds) {
        try {
          await this.host.client.deleteEvent(eventId);
        } catch (error) {
          this.host.logger.warn(`Could not remove duplicate event ${eventId}`, error);
        }
      }
    }

    for (const id of affectedIds) this.refreshTaskPending(id);

    // Events written by the old plugin (or an older schema) may have a broken
    // all-day end date or a zero-length timed range. Force one PATCH to repair
    // them, without overriding any pending local edits or merged remote changes.
    for (const id of repairTaskIds) {
      const link = store.links[id];
      if (!link || !link.eventId || this.pending.has(id)) continue;
      link.base = null;
      link.updatedAt = Date.now();
      this.pending.add(id);
      this.host.store.scheduleSave();
    }

    store.syncState.lastRemoteSyncAt = requestStartedAt;
    if (!incremental) store.syncState.lastFullSyncAt = Date.now();
    this.reconcileCompletedOnce = true;
    this.host.store.scheduleSave();
  }

  private handleRemoteEventRemoved(taskId: string, link: TaskLink): void {
    const task = this.indexer.getTask(taskId);
    if (!task || task.completed) {
      delete this.host.store.data.links[taskId];
      this.pending.delete(taskId);
      this.host.store.scheduleSave();
      return;
    }

    const snapshot = snapshotFromTask(
      task,
      this.host.settings.defaultReminderMinutes,
      this.host.settings.requiredTag
    );

    if (this.host.settings.recreateMissingEvents && snapshot) {
      link.eventId = null;
      link.base = null;
      link.updatedAt = Date.now();
      this.pending.add(taskId);
      this.host.store.scheduleSave();
      return;
    }

    link.eventId = null;
    // Remember the current task state so a remote deletion is not immediately undone.
    // The next local change (or enabling recreation) will create a fresh event.
    link.base = snapshot;
    link.updatedAt = Date.now();
    this.pending.delete(taskId);
    this.host.store.scheduleSave();
  }

  async syncAfterFileChange(filePath: string): Promise<void> {
    this.refreshAllPending();
    await this.enqueue(async () => {
      if (this.canSync() && !this.reconcileCompletedOnce) {
        try {
          await this.reconcileInternal(true);
        } catch (error) {
          this.lastError = error instanceof Error ? error.message : String(error);
          this.host.logger.error("Calendar sync failed", error);
          if (isAuthError(error)) this.handleAuthError(error);
          else this.host.notifyThrottled(`Calendar sync failed: ${this.lastError}`, "sync-error", true);
          return;
        }
      }
      const tasks = this.indexer.getTasksForFile(filePath);
      for (const task of tasks) if (task.id) this.refreshTaskPending(task.id);
      await this.pushPendingInternal();
    });
  }

  async getOrphanCandidates(): Promise<Array<{ eventId: string; taskId: string; summary: string }>> {
    return this.enqueue(async () => {
      const events = (await this.host.client.listPluginEvents()) as GoogleCalendarEvent[];
      const candidates: Array<{ eventId: string; taskId: string; summary: string }> = [];
      for (const event of events) {
        if (!event.id || event.status === "cancelled") continue;
        const taskId = event.extendedProperties?.private?.obsidianTaskId;
        if (!taskId) continue;
        const task = this.indexer.getTask(taskId);
        if (!task || task.completed) {
          candidates.push({ eventId: event.id, taskId, summary: event.summary || "(untitled)" });
        }
      }
      return candidates;
    });
  }

  async deleteOrphanEvents(eventIds: string[]): Promise<number> {
    if (eventIds.length === 0) return 0;
    return this.enqueue(async () => {
      let deleted = 0;
      const deletedSet = new Set(eventIds);
      for (const eventId of eventIds) {
        try {
          await this.host.client.deleteEvent(eventId);
          deleted++;
        } catch (error) {
          this.host.logger.warn(`Failed to delete orphan event ${eventId}`, error);
        }
      }
      for (const [taskId, link] of Object.entries(this.host.store.data.links)) {
        if (link.eventId && deletedSet.has(link.eventId)) {
          delete this.host.store.data.links[taskId];
        }
      }
      this.host.store.scheduleSave();
      return deleted;
    });
  }

  clearPendingForAuthChange(): void {
    this.clearPushTimer();
    if (!this.host.auth.isAuthenticated()) {
      this.pending.clear();
      this.lastError = null;
    } else {
      this.refreshAllPending();
      if (this.reconcileCompletedOnce) this.schedulePush(300);
    }
    this.host.onStatusChanged();
  }

  stop(): void {
    this.stopped = true;
    this.clearPushTimer();
  }
}
