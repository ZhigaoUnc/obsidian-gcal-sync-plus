import assert from "node:assert/strict";
import { SyncEngine } from "../src/sync/engine";
import { Logger } from "../src/core/logger";
import { DEFAULT_SETTINGS, type Settings, type Task, type TaskLink, type TaskSnapshot } from "../src/types";
import { applySnapshotToTask, parseTaskLine, snapshotFromTask } from "../src/tasks/parser";
import type { CalendarEventPayload, GoogleCalendarEvent } from "../src/sync/events";

if (typeof (globalThis as any).window === "undefined") {
  (globalThis as any).window = globalThis;
}

class FakeIndexer {
  tasks = new Map<string, Task>();
  applyCalls: Array<{ filePath: string; updates: Map<string, TaskSnapshot> }> = [];

  addTask(line: string, filePath = "Notes/a.md"): Task {
    const task = parseTaskLine(line, filePath, 0)!;
    assert.ok(task.id);
    this.tasks.set(task.id, task);
    return task;
  }

  getTask(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  getAllTaskIds(): Set<string> {
    return new Set(this.tasks.keys());
  }

  getTasksForFile(filePath: string): Task[] {
    return Array.from(this.tasks.values()).filter((task) => task.filePath === filePath);
  }

  async fileTaskContainsIdAsync(_filePath: string, taskId: string): Promise<"yes" | "no" | "excluded"> {
    return this.tasks.has(taskId) ? "yes" : "no";
  }

  async applyTaskSnapshots(
    filePath: string,
    updates: Map<string, TaskSnapshot>,
    defaultReminderMinutes: number
  ): Promise<boolean> {
    this.applyCalls.push({ filePath, updates: new Map(updates) });
    let changed = false;
    for (const [id, snapshot] of updates) {
      const task = this.tasks.get(id);
      if (!task || task.filePath !== filePath) continue;
      const next = applySnapshotToTask(task, snapshot, defaultReminderMinutes);
      const before = JSON.stringify(snapshotFromTask(task, defaultReminderMinutes));
      const after = JSON.stringify(snapshotFromTask(next, defaultReminderMinutes));
      if (before !== after) changed = true;
      this.tasks.set(id, next);
    }
    return changed;
  }
}

class FakeClient {
  events: GoogleCalendarEvent[] = [];
  nextId = 1;
  listQueries: Array<{ updatedMin?: string }> = [];
  insertCalls: CalendarEventPayload[] = [];
  patchCalls: Array<{ id: string; payload: CalendarEventPayload }> = [];
  deleteCalls: string[] = [];

  async listPluginEvents(options: { updatedMin?: string } = {}): Promise<GoogleCalendarEvent[]> {
    this.listQueries.push(options);
    return JSON.parse(JSON.stringify(this.events));
  }

  async insertEvent(payload: CalendarEventPayload): Promise<GoogleCalendarEvent> {
    const clone = JSON.parse(JSON.stringify(payload));
    this.insertCalls.push(clone);
    const event: GoogleCalendarEvent = {
      id: `event${this.nextId++}`,
      ...clone,
      updated: new Date().toISOString(),
    };
    this.events.push(event);
    return JSON.parse(JSON.stringify(event));
  }

  async patchEvent(id: string, payload: CalendarEventPayload): Promise<GoogleCalendarEvent> {
    const clone = JSON.parse(JSON.stringify(payload));
    this.patchCalls.push({ id, payload: clone });
    const index = this.events.findIndex((event) => event.id === id);
    const event: GoogleCalendarEvent = {
      ...(index >= 0 ? this.events[index] : {}),
      ...clone,
      id,
      updated: new Date().toISOString(),
    };
    if (index >= 0) this.events[index] = event;
    else this.events.push(event);
    return JSON.parse(JSON.stringify(event));
  }

  async deleteEvent(id: string): Promise<void> {
    this.deleteCalls.push(id);
    this.events = this.events.filter((event) => event.id !== id);
  }
}

function setup(initialSettings: Partial<Settings> = {}) {
  const settings: Settings = { ...DEFAULT_SETTINGS, ...initialSettings };
  const links: Record<string, TaskLink> = {};
  const store = {
    data: {
      schemaVersion: 1,
      settings,
      links,
      syncState: { lastRemoteSyncAt: 0, lastFullSyncAt: 0 },
    },
    saves: 0,
    scheduleSave() {
      this.saves++;
    },
  };
  const indexer = new FakeIndexer();
  const client = new FakeClient();
  const notices: string[] = [];
  const host = {
    app: {} as any,
    settings,
    store: store as any,
    logger: new Logger(),
    auth: { isAuthenticated: () => true } as any,
    client: client as any,
    notify: (message: string) => notices.push(message),
    notifyThrottled: (message: string) => notices.push(message),
    onStatusChanged: () => undefined,
  };
  const engine = new SyncEngine(host as any, indexer as any);
  return { settings, links, store, indexer, client, notices, engine };
}

function remoteEvent(
  taskId: string,
  snapshot: TaskSnapshot,
  options: { id?: string; schemaVersion?: string; updated?: string; reminders?: GoogleCalendarEvent["reminders"] } = {}
): GoogleCalendarEvent {
  const event: GoogleCalendarEvent = {
    id: options.id || `evt-${taskId}`,
    status: "confirmed",
    summary: snapshot.title,
    start: snapshot.time
      ? { dateTime: `${snapshot.date}T${snapshot.time}:00` }
      : { date: snapshot.date },
    end: snapshot.endTime
      ? { dateTime: `${snapshot.date}T${snapshot.endTime}:00` }
      : snapshot.time
        ? { dateTime: `${snapshot.date}T${snapshot.time}:00` }
        : { date: snapshot.date },
    reminders: options.reminders ?? {
      useDefault: false,
      overrides: snapshot.reminder > 0 ? [{ method: "popup", minutes: snapshot.reminder }] : [],
    },
    extendedProperties: {
      private: {
        obsidianTaskId: taskId,
        isObsidianTask: "true",
        ...(options.schemaVersion === undefined ? { schemaVersion: "2" } : { schemaVersion: options.schemaVersion }),
      },
    },
    updated: options.updated || "2026-12-20T10:00:00.000Z",
  };
  return event;
}

let passed = 0;
async function test(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

async function main(): Promise<void> {
  console.log("sync engine");

  await test("creates a calendar event for a new local task and stores its link", async () => {
    const { settings, indexer, client, links, engine } = setup();
    const task = indexer.addTask("- [ ] Write report 📅 2026-12-25 🔔 15m <!-- task-id: task000000000001 -->");
    const ok = await engine.syncNow("auto");
    assert.equal(ok, true);
    assert.equal(client.listQueries.length, 1);
    assert.equal(client.insertCalls.length, 1);
    const payload = client.insertCalls[0];
    assert.equal(payload.summary, "Write report");
    assert.deepEqual(payload.start, { date: "2026-12-25" });
    assert.deepEqual(payload.end, { date: "2026-12-26" });
    assert.deepEqual(payload.reminders.overrides, [{ method: "popup", minutes: 15 }]);
    assert.equal(payload.extendedProperties.private.obsidianTaskId, "task000000000001");
    assert.equal(links["task000000000001"].eventId, "event1");
    assert.deepEqual(links["task000000000001"].base, snapshotFromTask(task, settings.defaultReminderMinutes));
    assert.equal(engine.getStatus().pending, 0);
    assert.equal(engine.getStatus().state, "idle");
    engine.stop();
  });

  await test("local edit PATCHes the existing linked event", async () => {
    const { settings, indexer, client, links, engine } = setup();
    const task = indexer.addTask("- [ ] Write report 📅 2026-12-25 <!-- task-id: task000000000001 -->");
    await engine.syncNow("auto");
    assert.equal(links[task.id].eventId, "event1");
    const edited = parseTaskLine(
      "- [ ] Write final report 📅 2026-12-25 ⏰ 09:00 ➡️ 10:00 🔔 5m <!-- task-id: task000000000001 -->",
      "Notes/a.md",
      0
    )!;
    indexer.tasks.set(task.id, edited);
    engine.onTasksChanged(new Set([task.id]));
    assert.equal(engine.getStatus().pending, 1);
    await engine.flushPending();
    assert.equal(client.patchCalls.length, 1);
    assert.equal(client.patchCalls[0].id, "event1");
    assert.equal(client.patchCalls[0].payload.summary, "Write final report");
    assert.ok(client.patchCalls[0].payload.start.dateTime?.startsWith("2026-12-25T09:00:00"));
    assert.ok(client.patchCalls[0].payload.end.dateTime?.startsWith("2026-12-25T10:00:00"));
    assert.deepEqual(links[task.id].base, snapshotFromTask(edited, settings.defaultReminderMinutes));
    assert.equal(engine.getStatus().pending, 0);
    engine.stop();
  });

  await test("remote edit merges into the local task and uses an incremental updatedMin query", async () => {
    const { settings, indexer, client, links, engine } = setup();
    const task = indexer.addTask("- [ ] Write report 📅 2026-12-25 <!-- task-id: task000000000001 -->");
    await engine.syncNow("auto");
    const baseSnapshot = snapshotFromTask(indexer.getTask(task.id)!, settings.defaultReminderMinutes)!;
    client.events = [
      remoteEvent(task.id, { ...baseSnapshot, title: "Remote title" }, { id: "event1" }),
    ];
    const ok = await engine.syncNow("auto");
    assert.equal(ok, true);
    assert.equal(client.listQueries[1].updatedMin !== undefined, true);
    assert.equal(indexer.applyCalls.length, 1);
    assert.equal(indexer.applyCalls[0].updates.get(task.id)?.title, "Remote title");
    assert.equal(indexer.getTask(task.id)!.title, "Remote title");
    assert.equal(client.patchCalls.length, 0);
    assert.equal(links[task.id].eventId, "event1");
    assert.equal(links[task.id].base?.title, "Remote title");
    assert.equal(engine.getStatus().pending, 0);
    engine.stop();
  });

  await test("non-overlapping local and remote edits merge and push the combined result", async () => {
    const { settings, indexer, client, links, engine } = setup();
    const task = indexer.addTask("- [ ] Write report 📅 2026-12-25 <!-- task-id: task000000000001 -->");
    await engine.syncNow("auto");
    const baseSnapshot = snapshotFromTask(indexer.getTask(task.id)!, settings.defaultReminderMinutes)!;
    // Local changes the date while Google changes the title.
    const localTask = parseTaskLine(
      "- [ ] Write report 📅 2026-12-30 <!-- task-id: task000000000001 -->",
      "Notes/a.md",
      0
    )!;
    indexer.tasks.set(task.id, localTask);
    client.events = [
      remoteEvent(task.id, { ...baseSnapshot, title: "Remote title" }, { id: "event1" }),
    ];
    const ok = await engine.syncNow("auto");
    assert.equal(ok, true);
    const merged = indexer.getTask(task.id)!;
    assert.equal(merged.title, "Remote title");
    assert.equal(merged.date, "2026-12-30");
    // One PATCH pushes the merged snapshot (local title fix + remote date fix).
    assert.equal(client.patchCalls.length, 1);
    assert.equal(client.patchCalls[0].payload.summary, "Remote title");
    assert.deepEqual(client.patchCalls[0].payload.start, { date: "2026-12-30" });
    assert.deepEqual(client.patchCalls[0].payload.end, { date: "2026-12-31" });
    assert.deepEqual(links[task.id].base, {
      title: "Remote title",
      date: "2026-12-30",
      reminder: settings.defaultReminderMinutes,
    });
    engine.stop();
  });

  await test("conflicting edits honor the remote conflict policy", async () => {
    const { settings, indexer, client, engine } = setup({ conflictPolicy: "remote" });
    const task = indexer.addTask("- [ ] Original 📅 2026-12-25 <!-- task-id: task000000000001 -->");
    await engine.syncNow("auto");
    const baseSnapshot = snapshotFromTask(indexer.getTask(task.id)!, settings.defaultReminderMinutes)!;
    indexer.tasks.set(
      task.id,
      parseTaskLine("- [ ] Local title 📅 2026-12-25 <!-- task-id: task000000000001 -->", "Notes/a.md", 0)!
    );
    client.events = [
      remoteEvent(task.id, { ...baseSnapshot, title: "Remote title" }, { id: "event1" }),
    ];
    await engine.syncNow("auto");
    assert.equal(indexer.getTask(task.id)!.title, "Remote title");
    assert.equal(client.patchCalls.length, 0);
    engine.stop();
  });

  await test("remote deletion unlinks instead of recreating until the task changes again", async () => {
    const { settings, indexer, client, links, engine } = setup();
    const task = indexer.addTask("- [ ] Write report 📅 2026-12-25 <!-- task-id: task000000000001 -->");
    await engine.syncNow("auto");
    assert.equal(client.insertCalls.length, 1);
    const currentSnapshot = snapshotFromTask(indexer.getTask(task.id)!, settings.defaultReminderMinutes)!;
    client.events = [
      {
        id: "event1",
        status: "cancelled",
        extendedProperties: { private: { obsidianTaskId: task.id } },
        updated: new Date().toISOString(),
      },
    ];
    await engine.syncNow("auto");
    assert.equal(links[task.id].eventId, null);
    assert.deepEqual(links[task.id].base, currentSnapshot);
    assert.equal(client.insertCalls.length, 1);
    assert.equal(engine.getStatus().pending, 0);

    // A later task edit creates a fresh event.
    indexer.tasks.set(
      task.id,
      parseTaskLine(
        "- [ ] Write report v2 📅 2026-12-26 <!-- task-id: task000000000001 -->",
        "Notes/a.md",
        0
      )!
    );
    engine.onTasksChanged(new Set([task.id]));
    await engine.flushPending();
    assert.equal(client.insertCalls.length, 2);
    assert.equal(links[task.id].eventId, "event2");
    engine.stop();
  });

  await test("timed default-duration events do not gain an endTime marker and update on duration change", async () => {
    const { settings, indexer, client, links, engine } = setup({ defaultDurationMinutes: 30 });
    const task = indexer.addTask(
      "- [ ] Standup 📅 2026-12-25 ⏰ 09:00 <!-- task-id: task000000000001 -->"
    );
    await engine.syncNow("auto");
    assert.equal(client.insertCalls.length, 1);
    assert.ok(client.insertCalls[0].end.dateTime?.startsWith("2026-12-25T09:30:00"));
    assert.equal(client.insertCalls[0].extendedProperties.private.hasExplicitEndTime, "false");
    assert.equal(indexer.getTask(task.id)!.endTime, undefined);

    // Incremental pull of the event we just created must not write ➡️ 09:30.
    await engine.syncNow("auto");
    assert.equal(indexer.applyCalls.length, 0);
    assert.equal(indexer.getTask(task.id)!.endTime, undefined);
    assert.equal(client.patchCalls.length, 0);

    // Changing the default duration PATCHes the event, not the task line.
    settings.defaultDurationMinutes = 60;
    engine.handleDefaultDurationChanged();
    assert.equal(engine.getStatus().pending, 1);
    await engine.flushPending();
    assert.equal(client.patchCalls.length, 1);
    assert.ok(client.patchCalls[0].payload.end.dateTime?.startsWith("2026-12-25T10:00:00"));
    assert.equal(client.patchCalls[0].payload.extendedProperties.private.defaultDurationMinutes, "60");
    assert.equal(indexer.getTask(task.id)!.endTime, undefined);
    assert.equal(links[task.id].forcePush, undefined);
    engine.stop();
  });

  await test("required hashtag limits which tasks are created and pushed", async () => {
    const { indexer, client, links, engine } = setup({ requiredTag: "#gcal" });
    const tagged = indexer.addTask(
      "- [ ] Tagged 📅 2026-12-25 #GCal <!-- task-id: task000000000001 -->"
    );
    const untagged = indexer.addTask(
      "- [ ] Untagged 📅 2026-12-25 <!-- task-id: task000000000002 -->"
    );
    await engine.syncNow("auto");
    assert.equal(client.insertCalls.length, 1);
    assert.equal(client.insertCalls[0].extendedProperties.private.obsidianTaskId, tagged.id);
    assert.equal(links[tagged.id].eventId, "event1");
    assert.equal(links[untagged.id], undefined);
    assert.equal(engine.getStatus().pending, 0);

    // Editing an out-of-scope task must not create or patch anything.
    indexer.tasks.set(
      untagged.id,
      parseTaskLine(
        "- [ ] Untagged edited 📅 2026-12-26 <!-- task-id: task000000000002 -->",
        "Notes/a.md",
        0
      )!
    );
    engine.onTasksChanged(new Set([untagged.id]));
    await engine.flushPending();
    assert.equal(client.insertCalls.length, 1);
    assert.equal(client.patchCalls.length, 0);
    assert.equal(engine.getStatus().pending, 0);
    engine.stop();
  });

  await test("removing the required hashtag pauses sync and leaves the event untouched", async () => {
    const { settings, indexer, client, links, engine } = setup({ requiredTag: "#gcal" });
    const task = indexer.addTask(
      "- [ ] Tagged 📅 2026-12-25 #gcal <!-- task-id: task000000000001 -->"
    );
    await engine.syncNow("auto");
    assert.equal(client.insertCalls.length, 1);
    assert.equal(links[task.id].eventId, "event1");

    // Removing the tag stops local edits from being pushed.
    indexer.tasks.set(
      task.id,
      parseTaskLine(
        "- [ ] Untagged now 📅 2026-12-26 <!-- task-id: task000000000001 -->",
        "Notes/a.md",
        0
      )!
    );
    engine.onTasksChanged(new Set([task.id]));
    assert.equal(engine.getStatus().pending, 0);
    await engine.flushPending();
    assert.equal(client.patchCalls.length, 0);
    assert.equal(links[task.id].eventId, "event1");

    // Remote edits are ignored while the task is out of scope.
    client.events = [
      remoteEvent(
        task.id,
        { title: "Remote edit", date: "2026-12-27", reminder: settings.defaultReminderMinutes },
        { id: "event1" }
      ),
    ];
    await engine.syncNow("auto");
    assert.equal(indexer.applyCalls.length, 0);
    assert.equal(indexer.getTask(task.id)!.title, "Untagged now");

    // Re-adding the tag resumes syncing the latest local state.
    indexer.tasks.set(
      task.id,
      parseTaskLine(
        "- [ ] Untagged now 📅 2026-12-26 #gcal <!-- task-id: task000000000001 -->",
        "Notes/a.md",
        0
      )!
    );
    engine.onTasksChanged(new Set([task.id]));
    assert.equal(engine.getStatus().pending, 1);
    await engine.flushPending();
    assert.equal(client.patchCalls.length, 1);
    assert.equal(client.patchCalls[0].payload.summary, "Untagged now");
    assert.deepEqual(client.patchCalls[0].payload.start, { date: "2026-12-26" });
    engine.stop();
  });

  await test("completing a task deletes its calendar event and link", async () => {
    const { indexer, client, links, engine } = setup();
    const task = indexer.addTask("- [ ] Write report 📅 2026-12-25 <!-- task-id: task000000000001 -->");
    await engine.syncNow("auto");
    assert.equal(links[task.id].eventId, "event1");
    indexer.tasks.set(
      task.id,
      parseTaskLine(
        "- [x] Write report 📅 2026-12-25 ✅ 2026-12-25 <!-- task-id: task000000000001 -->",
        "Notes/a.md",
        0
      )!
    );
    engine.onTasksChanged(new Set([task.id]));
    await engine.flushPending();
    assert.deepEqual(client.deleteCalls, ["event1"]);
    assert.equal(links[task.id], undefined);
    assert.equal(engine.getStatus().pending, 0);
    engine.stop();
  });

  await test("adopts and repairs an old-plugin event with one PATCH", async () => {
    const { indexer, client, links, engine } = setup();
    const task = indexer.addTask("- [ ] Legacy 📅 2026-12-25 🔔 0m <!-- task-id: task000000000001 -->");
    const snapshot = snapshotFromTask(task, DEFAULT_SETTINGS.defaultReminderMinutes)!;
    client.events = [
      remoteEvent(task.id, snapshot, {
        id: "oldevent",
        schemaVersion: "",
        reminders: { useDefault: false, overrides: [] },
      }),
    ];
    // Remove the schemaVersion key entirely to emulate the old plugin payload.
    delete client.events[0].extendedProperties!.private!.schemaVersion;
    await engine.syncNow("auto");
    assert.equal(client.insertCalls.length, 0);
    assert.equal(client.patchCalls.length, 1);
    assert.equal(client.patchCalls[0].id, "oldevent");
    assert.equal(client.patchCalls[0].payload.extendedProperties.private.schemaVersion, "2");
    assert.deepEqual(client.patchCalls[0].payload.start, { date: "2026-12-25" });
    assert.deepEqual(client.patchCalls[0].payload.end, { date: "2026-12-26" });
    assert.equal(links[task.id].eventId, "oldevent");
    engine.stop();
  });

  console.log(`\n${passed} engine tests passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
