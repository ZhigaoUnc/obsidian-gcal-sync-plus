import { App, TFile } from "obsidian";
import type { ParsedFile, Settings, Task, TaskSnapshot } from "../types";
import type { Logger } from "../core/logger";
import {
  applySnapshotToTask,
  ensureTaskIds,
  isTaskSyncable,
  parseTaskLine,
  parseTasksFromContent,
  serializeTask,
} from "./parser";

export interface IndexerHost {
  app: App;
  settings: Settings;
  logger: Logger;
  generateTaskId(): string;
  isTaskIdTaken(id: string): boolean;
  onTasksChanged(ids: Set<string>): void;
  onFileRenamed(oldPath: string, newPath: string): void;
}

const MODIFY_DEBOUNCE_MS = 600;
const LOAD_BATCH_SIZE = 20;

export class TaskIndexer {
  private files = new Map<string, ParsedFile>();
  private byId = new Map<string, Task>();
  private timers = new Map<string, number>();
  private queues = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(private readonly host: IndexerHost) {}

  includesFile(path: string): boolean {
    const includes = this.host.settings.includeFolders;
    if (!includes || includes.length === 0) return true;
    for (const raw of includes) {
      const entry = raw.trim();
      if (!entry) continue;
      const normalized = entry.replace(/\\/g, "/");
      if (path === normalized) return true;
      const folder = normalized.replace(/\/+$/, "");
      if (!folder) continue;
      if (path.startsWith(`${folder}/`)) return true;
    }
    return false;
  }

  async load(): Promise<void> {
    const files = this.host.app.vault.getMarkdownFiles().filter((f) => this.includesFile(f.path));
    for (let i = 0; i < files.length; i += LOAD_BATCH_SIZE) {
      if (this.stopped) return;
      const batch = files.slice(i, i + LOAD_BATCH_SIZE);
      await Promise.all(
        batch.map(async (file) => {
          try {
            const content = await this.host.app.vault.cachedRead(file);
            const tasks = parseTasksFromContent(content, file.path);
            if (tasks.length > 0) {
              this.files.set(file.path, { path: file.path, mtime: file.stat.mtime, tasks });
              for (const task of tasks) if (task.id) this.byId.set(task.id, task);
            }
          } catch (error) {
            this.host.logger.warn(`Failed to read ${file.path}`, error);
          }
        })
      );
      await yieldToMainThread();
    }
  }

  /** Adds ids to pre-existing syncable tasks that were created without them. */
  async backfillTaskIds(): Promise<void> {
    if (!this.host.settings.syncEnabled || !this.host.settings.autoAssignTaskIds) return;
    const candidates = Array.from(this.files.values())
      .filter((file) =>
        file.tasks.some(
          (task) =>
            !task.hasId &&
            !task.completed &&
            isTaskSyncable(task, this.host.settings.requiredTag)
        )
      )
      .map((file) => file.path);
    let processed = 0;
    for (const path of candidates) {
      if (this.stopped) return;
      const file = this.host.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) {
        await this.processFile(file, { ensureIds: true, emit: true }).catch((error) =>
          this.host.logger.warn(`Failed to assign ids in ${path}`, error)
        );
      }
      processed++;
      if (processed % 10 === 0) await yieldToMainThread();
    }
  }

  scheduleFile(file: TFile, delay = MODIFY_DEBOUNCE_MS): void {
    if (this.stopped) return;
    if (file.extension.toLowerCase() !== "md") return;
    if (!this.includesFile(file.path)) {
      // The file may have been moved outside the sync scope.
      const old = this.files.get(file.path);
      if (old) void this.removeFileRecord(file.path, old);
      return;
    }
    const existing = this.timers.get(file.path);
    if (existing !== undefined) clearTimeout(existing);
    const timer = window.setTimeout(() => {
      this.timers.delete(file.path);
      const current = this.host.app.vault.getAbstractFileByPath(file.path);
      if (current instanceof TFile) {
        void this.processFile(current, { ensureIds: true, emit: true }).catch((error) =>
          this.host.logger.error(`Failed processing ${file.path}`, error)
        );
      }
    }, delay);
    this.timers.set(file.path, timer);
  }

  async processFile(
    file: TFile,
    options: { ensureIds?: boolean; emit?: boolean } = {}
  ): Promise<Task[]> {
    return this.enqueue(file.path, async () => {
      const current = this.host.app.vault.getAbstractFileByPath(file.path);
      if (!(current instanceof TFile)) return [];
      let content = await this.host.app.vault.read(current);

      if (
        options.ensureIds !== false &&
        this.host.settings.syncEnabled &&
        this.host.settings.autoAssignTaskIds
      ) {
        const parsed = parseTasksFromContent(content, current.path);
        const requiredTag = this.host.settings.requiredTag;
        const needsIds = parsed.some(
          (task) => !task.hasId && !task.completed && isTaskSyncable(task, requiredTag)
        );
        if (needsIds) {
          const processed = await this.host.app.vault.process(current, (data) => {
            const result = ensureTaskIds(
              data,
              current.path,
              () => this.nextTaskId(),
              requiredTag
            );
            return result.addedIds.length > 0 ? result.content : data;
          });
          content = processed;
        }
      }

      const finalFile = this.host.app.vault.getAbstractFileByPath(file.path);
      const mtime = finalFile instanceof TFile ? finalFile.stat.mtime : current.stat.mtime;
      return this.ingest(current.path, mtime, content, options.emit !== false);
    });
  }

  syncFileNow(file: TFile): Promise<Task[]> {
    return this.processFile(file, { ensureIds: true, emit: true });
  }

  private nextTaskId(): string {
    for (let i = 0; i < 20; i++) {
      const id = this.host.generateTaskId();
      if (!this.byId.has(id) && !this.host.isTaskIdTaken(id)) return id;
    }
    return this.host.generateTaskId();
  }

  private ingest(path: string, mtime: number, content: string, emit: boolean): Task[] {
    const old = this.files.get(path);
    const affected = new Set<string>();
    if (old) for (const task of old.tasks) if (task.id) affected.add(task.id);

    const tasks = parseTasksFromContent(content, path);
    for (const task of tasks) if (task.id) affected.add(task.id);

    if (old) {
      for (const task of old.tasks) {
        if (task.id && this.byId.get(task.id) === task) this.byId.delete(task.id);
      }
    }
    for (const task of tasks) {
      if (task.id) this.byId.set(task.id, task);
    }

    if (tasks.length > 0) {
      this.files.set(path, { path, mtime, tasks });
    } else {
      this.files.delete(path);
    }

    if (emit && affected.size > 0) this.host.onTasksChanged(affected);
    return tasks;
  }

  ingestContent(path: string, content: string, emit = true): Task[] {
    return this.ingest(path, Date.now(), content, emit);
  }

  private async removeFileRecord(path: string, previous: ParsedFile): Promise<void> {
    return this.enqueue(path, async () => {
      const stillThere = this.host.app.vault.getAbstractFileByPath(path);
      if (stillThere instanceof TFile && this.includesFile(path)) return;
      const existing = this.files.get(path) || previous;
      const affected = new Set<string>();
      for (const task of existing.tasks) {
        if (task.id) {
          affected.add(task.id);
          if (this.byId.get(task.id) === task) this.byId.delete(task.id);
        }
      }
      this.files.delete(path);
      if (affected.size > 0) this.host.onTasksChanged(affected);
    });
  }

  handleDelete(file: TFile): void {
    if (file.extension.toLowerCase() !== "md") return;
    const timer = this.timers.get(file.path);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(file.path);
    }
    const old = this.files.get(file.path);
    if (!old) return;
    void this.removeDeleted(file.path, old);
  }

  private async removeDeleted(path: string, old: ParsedFile): Promise<void> {
    return this.enqueue(path, async () => {
      const existing = this.files.get(path) || old;
      const affected = new Set<string>();
      for (const task of existing.tasks) {
        if (task.id) {
          affected.add(task.id);
          if (this.byId.get(task.id) === task) this.byId.delete(task.id);
        }
      }
      this.files.delete(path);
      if (affected.size > 0) this.host.onTasksChanged(affected);
    });
  }

  handleRename(file: TFile, oldPath: string): void {
    if (file.extension.toLowerCase() !== "md") return;
    const timer = this.timers.get(oldPath);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(oldPath);
    }
    const old = this.files.get(oldPath);
    const affected = new Set<string>();
    if (old) {
      this.files.delete(oldPath);
      for (const task of old.tasks) {
        if (!task.id) continue;
        affected.add(task.id);
        if (this.byId.get(task.id) === task) this.byId.delete(task.id);
      }
      if (this.includesFile(file.path)) {
        const movedTasks = old.tasks.map((task) => ({
          ...task,
          filePath: file.path,
        }));
        this.files.set(file.path, { path: file.path, mtime: file.stat.mtime, tasks: movedTasks });
        for (const task of movedTasks) {
          if (task.id) this.byId.set(task.id, task);
        }
      }
    }
    this.host.onFileRenamed(oldPath, file.path);
    if (this.includesFile(file.path)) {
      this.scheduleFile(file, 50);
    }
    if (affected.size > 0) this.host.onTasksChanged(affected);
  }

  /** Handles a folder rename/move when Obsidian emits only the folder event. */
  handleFolderRename(oldPath: string, newPath: string): void {
    const oldPrefix = `${oldPath.replace(/\/+$/, "")}/`;
    const newPrefix = `${newPath.replace(/\/+$/, "")}/`;
    const affected = new Set<string>();
    const moved: Array<{ oldPath: string; newPath: string; tasks: ParsedFile["tasks"] }> = [];

    for (const [path, record] of Array.from(this.files.entries())) {
      if (!path.startsWith(oldPrefix)) continue;
      this.files.delete(path);
      const target = `${newPrefix}${path.slice(oldPrefix.length)}`;
      for (const task of record.tasks) {
        if (!task.id) continue;
        affected.add(task.id);
        if (this.byId.get(task.id) === task) this.byId.delete(task.id);
      }
      if (this.includesFile(target)) {
        const movedTasks = record.tasks.map((task) => ({ ...task, filePath: target }));
        this.files.set(target, { path: target, mtime: record.mtime, tasks: movedTasks });
        for (const task of movedTasks) {
          if (task.id) this.byId.set(task.id, task);
        }
      }
      moved.push({ oldPath: path, newPath: target, tasks: record.tasks });
    }

    this.host.onFileRenamed(oldPath, newPath);
    for (const item of moved) {
      if (!this.includesFile(item.newPath)) continue;
      const file = this.host.app.vault.getAbstractFileByPath(item.newPath);
      if (file instanceof TFile) this.scheduleFile(file, 100);
    }
    if (affected.size > 0) this.host.onTasksChanged(affected);
  }

  /**
   * Rewrites matching task lines atomically, preserving the rest of each note.
   * Returns true if any line changed.
   */
  async applyTaskSnapshots(
    filePath: string,
    updates: Map<string, TaskSnapshot>,
    defaultReminderMinutes: number
  ): Promise<boolean> {
    if (updates.size === 0) return false;
    return this.enqueue(filePath, async () => {
      const abstract = this.host.app.vault.getAbstractFileByPath(filePath);
      if (!(abstract instanceof TFile)) return false;
      let changed = false;
      let finalContent: string | null = null;

      await this.host.app.vault.process(abstract, (data) => {
        changed = false;
        const parts = data.split(/(\r?\n)/);
        let lineIndex = 0;
        let inFence = false;
        for (let i = 0; i < parts.length; i += 2) {
          const line = parts[i];
          if (/^\s*(```|~~~)/.test(line)) {
            inFence = !inFence;
            lineIndex++;
            continue;
          }
          if (!inFence) {
            const task = parseTaskLine(line, filePath, lineIndex);
            if (task?.id && updates.has(task.id)) {
              const snapshot = updates.get(task.id)!;
              const nextTask = applySnapshotToTask(task, snapshot, defaultReminderMinutes);
              const serialized = serializeTask(nextTask);
              if (serialized !== line) {
                parts[i] = serialized;
                changed = true;
              }
            }
          }
          lineIndex++;
        }
        finalContent = parts.join("");
        return finalContent;
      });

      const after = this.host.app.vault.getAbstractFileByPath(filePath);
      const mtime = after instanceof TFile ? after.stat.mtime : Date.now();
      if (changed && finalContent !== null) {
        this.ingest(filePath, mtime, finalContent, true);
      }
      return changed;
    });
  }

  getTask(id: string): Task | undefined {
    return this.byId.get(id);
  }

  getTasksForFile(path: string): Task[] {
    return this.files.get(path)?.tasks ?? [];
  }

  getAllTaskIds(): Set<string> {
    return new Set(this.byId.keys());
  }

  async fileTaskContainsIdAsync(filePath: string, taskId: string): Promise<"yes" | "no" | "excluded"> {
    if (!this.includesFile(filePath)) return "excluded";
    const abstract = this.host.app.vault.getAbstractFileByPath(filePath);
    if (!(abstract instanceof TFile)) return "no";
    const record = this.files.get(filePath);
    if (record?.tasks.some((task) => task.id === taskId)) return "yes";
    try {
      const content = await this.host.app.vault.cachedRead(abstract);
      return parseTasksFromContent(content, filePath).some((task) => task.id === taskId)
        ? "yes"
        : "no";
    } catch {
      // If the note exists but cannot be read, do not treat it as deleted.
      return "yes";
    }
  }

  async reindexVault(): Promise<Set<string>> {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    const affected = new Set<string>(this.byId.keys());
    this.files.clear();
    this.byId.clear();
    await this.load();
    for (const id of this.byId.keys()) affected.add(id);
    return affected;
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private enqueue<T>(path: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(path) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(operation);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.queues.set(path, tail);
    void tail.finally(() => {
      if (this.queues.get(path) === tail) this.queues.delete(path);
    });
    return run;
  }
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}
