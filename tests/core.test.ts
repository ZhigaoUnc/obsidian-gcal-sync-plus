import assert from "node:assert/strict";
import {
  applySnapshotToTask,
  ensureTaskIds,
  isTaskSyncable,
  parseTaskLine,
  parseTasksFromContent,
  serializeTask,
  snapshotFromTask,
} from "../src/tasks/parser";
import {
  addDays,
  addMinutes,
  formatReminder,
  localOffsetString,
  toGoogleDateTime,
} from "../src/utils/time";
import {
  attachTaskIdToPayload,
  buildEventPayload,
  parseCalendarEvent,
} from "../src/sync/events";
import { mergeSnapshots, snapshotsEqual } from "../src/sync/merge";
import { generateTaskId } from "../src/utils/ids";
import { parseCallbackInput } from "../src/auth/authManager";
import { DEFAULT_SETTINGS, type TaskSnapshot } from "../src/types";

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed++;
  console.log(`  ok - ${name}`);
}

function section(name: string): void {
  console.log(`\n${name}`);
}

// ---------------------------------------------------------------- time

section("time utilities");
test("UTC offsets are computed for the task date, not today (DST)", () => {
  // The test script runs with TZ=America/New_York.
  assert.equal(localOffsetString("2026-01-15", "12:00"), "-05:00");
  assert.equal(localOffsetString("2026-07-15", "12:00"), "-04:00");
  // DST starts 2026-03-08 in the US; 01:30 is still EST, 03:30 is EDT.
  assert.equal(localOffsetString("2026-03-08", "01:30"), "-05:00");
  assert.equal(localOffsetString("2026-03-08", "03:30"), "-04:00");
});

test("addDays handles month and year boundaries", () => {
  assert.equal(addDays("2026-02-28", 1), "2026-03-01");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2024-03-01", -1), "2024-02-29");
});

test("addMinutes rolls over midnight", () => {
  assert.deepEqual(addMinutes("2026-12-31", "23:45", 30), {
    date: "2027-01-01",
    time: "00:15",
  });
  assert.deepEqual(addMinutes("2026-06-01", "10:00", 90), {
    date: "2026-06-01",
    time: "11:30",
  });
});

test("reminder formatting", () => {
  assert.equal(formatReminder(0), "0m");
  assert.equal(formatReminder(30), "30m");
  assert.equal(formatReminder(60), "1h");
  assert.equal(formatReminder(90), "90m");
  assert.equal(formatReminder(1440), "1d");
});

// ---------------------------------------------------------------- parser

section("task parser");
const sampleLine =
  "- [ ] Write report 📅 2026-12-25 ⏰ 9:05 ➡️ 10:30 🔔 15m #work 🆔 abc123 <!-- task-id: my2qjw8fftziltrd -->";

test("parses all supported markers and IDs", () => {
  const task = parseTaskLine(sampleLine, "notes/a.md", 3);
  assert.ok(task);
  assert.equal(task.id, "my2qjw8fftziltrd");
  assert.equal(task.completed, false);
  assert.equal(task.title, "Write report");
  assert.equal(task.date, "2026-12-25");
  assert.equal(task.time, "09:05");
  assert.equal(task.endTime, "10:30");
  assert.equal(task.reminder, 15);
  assert.match(task.extra, /#work/);
  assert.deepEqual(task.tags, ["#work"]);
  assert.match(task.extra, /🆔 abc123/);
  assert.equal(task.indent, "");
  assert.equal(task.bullet, "-");
});

test("parses completed tasks with completion date", () => {
  const task = parseTaskLine("- [x] Done 📅 2026-12-20 ✅ 2026-12-21 <!-- task-id: abcdef1234567890 -->", "a.md", 0);
  assert.ok(task);
  assert.equal(task.completed, true);
  assert.equal(task.completedDate, "2026-12-21");
  assert.equal(task.title, "Done");
});

test("parses Dataview inline-field due dates and preserves other fields", () => {
  const task = parseTaskLine(
    "- [ ] Pay rent [due:: 2026-07-06] [priority:: high] #work [repeat:: every month]",
    "a.md",
    0
  )!;
  assert.equal(task.format, "dataview");
  assert.equal(task.title, "Pay rent");
  assert.equal(task.date, "2026-07-06");
  assert.deepEqual(task.tags, ["#work"]);
  assert.match(task.extra, /\[priority:: high\]/);
  assert.match(task.extra, /\[repeat:: every month\]/);
  assert.equal(isTaskSyncable(task, "#work"), true);
  assert.equal(isTaskSyncable(task, "#gcal"), false);

  const paren = parseTaskLine("- [ ] Parenthesized (due:: 2026-07-07)", "a.md", 1)!;
  assert.equal(paren.format, "dataview");
  assert.equal(paren.title, "Parenthesized");
  assert.equal(paren.date, "2026-07-07");

  const mixed = parseTaskLine(
    "- [ ] Mixed [due:: 2026-07-08] ⏰ 09:30 ➡️ 10:15 🔔 15m #gcal",
    "a.md",
    2
  )!;
  assert.equal(mixed.date, "2026-07-08");
  assert.equal(mixed.time, "09:30");
  assert.equal(mixed.endTime, "10:15");
  assert.equal(mixed.reminder, 15);
});

test("rewrites Dataview tasks using the due field and keeps metadata", () => {
  const task = parseTaskLine(
    "- [ ] Pay rent [due:: 2026-07-06] [priority:: high] #gcal <!-- task-id: dvtaskid1234567 -->",
    "a.md",
    0
  )!;
  const next = applySnapshotToTask(
    task,
    { title: "Pay rent now", date: "2026-07-09", reminder: 30 },
    30
  );
  const line = serializeTask(next);
  assert.equal(
    line,
    "- [ ] Pay rent now [due:: 2026-07-09] [priority:: high] #gcal <!-- task-id: dvtaskid1234567 -->"
  );
  const reparsed = parseTaskLine(line, "a.md", 0)!;
  assert.equal(reparsed.format, "dataview");
  assert.equal(reparsed.title, "Pay rent now");
  assert.equal(reparsed.date, "2026-07-09");
  assert.deepEqual(reparsed.tags, ["#gcal"]);
});

test("auto-assigns IDs to dated Dataview tasks", () => {
  let counter = 0;
  const input = [
    "- [ ] Dated [due:: 2026-07-06] #gcal",
    "- [ ] Undated [priority:: high] #gcal",
  ].join("\n");
  const result = ensureTaskIds(input, "a.md", () => `dvid000000000000${++counter}`, "#gcal");
  assert.equal(result.addedIds.length, 1);
  const lines = result.content.split("\n");
  assert.ok(lines[0].endsWith("<!-- task-id: dvid0000000000001 -->"));
  assert.ok(!lines[1].includes("task-id"));
});

test("supports product builder markers in extra metadata", () => {
  const task = parseTaskLine("- [ ] Ship 📅 2026-12-25 🛫 2026-12-20 ⏳ 2026-12-24 🔁 every week ⏫ #ship", "a.md", 0);
  assert.ok(task);
  assert.equal(task.title, "Ship");
  assert.equal(task.date, "2026-12-25");
  assert.match(task.extra, /🛫 2026-12-20/);
  assert.match(task.extra, /⏳ 2026-12-24/);
  assert.match(task.extra, /🔁 every week/);
  assert.match(task.extra, /⏫/);
  assert.match(task.extra, /#ship/);
});

test("recognizes explicit zero reminders", () => {
  const task = parseTaskLine("- [ ] No ping 📅 2026-12-25 🔔 0m", "a.md", 0);
  assert.ok(task);
  assert.equal(task.reminder, 0);
  assert.equal(task.title, "No ping");
});

test("ignores tasks inside code fences and supports CRLF", () => {
  const content = [
    "- [ ] Real 📅 2026-12-25",
    "```md",
    "- [ ] Fake 📅 2026-12-25",
    "```",
    "- [ ] Also real 📅 2026-12-26",
  ].join("\r\n");
  const tasks = parseTasksFromContent(content, "a.md");
  assert.deepEqual(
    tasks.map((t) => t.title),
    ["Real", "Also real"]
  );
});

test("ensureTaskIds only adds IDs to incomplete dated tasks and preserves CRLF", () => {
  let counter = 0;
  const input = [
    "- [ ] Dated 📅 2026-12-25",
    "- [ ] Undated",
    "- [x] Completed 📅 2026-12-24",
    "- [ ] Existing 📅 2026-12-26 <!-- task-id: abcdefabcdef1234 -->",
    "```",
    "- [ ] Fenced 📅 2026-12-27",
    "```",
    "",
  ].join("\r\n");
  const result = ensureTaskIds(input, "a.md", () => `testid000000000${++counter}`);
  assert.equal(result.addedIds.length, 1);
  assert.ok(result.content.includes("- [ ] Dated 📅 2026-12-25 <!-- task-id: testid0000000001 -->"));
  assert.ok(result.content.includes("- [ ] Undated\r\n"));
  assert.ok(!result.content.split("\r\n")[2].includes("task-id"));
  assert.ok(!result.content.includes("Fenced 📅 2026-12-27 <!--"));
  assert.equal((result.content.match(/\r\n/g) || []).length, (input.match(/\r\n/g) || []).length);
  assert.equal(result.content.endsWith("\r\n"), true);
});

test("required hashtag filters sync eligibility and ID assignment", () => {
  const tagged = parseTaskLine("- [ ] Tagged 📅 2026-12-25 #GCal", "a.md", 0)!;
  assert.deepEqual(tagged.tags, ["#gcal"]);
  assert.equal(isTaskSyncable(tagged, "#gcal"), true);
  assert.equal(isTaskSyncable(tagged, "gcal"), true);

  const other = parseTaskLine("- [ ] Other 📅 2026-12-25 #work", "a.md", 0)!;
  assert.equal(isTaskSyncable(other, "#gcal"), false);
  assert.equal(snapshotFromTask(other, 30, "#gcal"), null);

  const untagged = parseTaskLine("- [ ] Untagged 📅 2026-12-25", "a.md", 0)!;
  assert.equal(isTaskSyncable(untagged, ""), true);
  assert.equal(isTaskSyncable(untagged, "#gcal"), false);
  assert.equal(snapshotFromTask(untagged, 30, "#gcal"), null);
  assert.ok(snapshotFromTask(tagged, 30, "#gcal"));

  let counter = 0;
  const input = [
    "- [ ] Tagged 📅 2026-12-25 #gcal",
    "- [ ] Other 📅 2026-12-25 #work",
    "- [ ] Untagged 📅 2026-12-25",
  ].join("\n");
  const result = ensureTaskIds(input, "a.md", () => `tagid00000000000${++counter}`, "#gcal");
  assert.equal(result.addedIds.length, 1);
  const lines = result.content.split("\n");
  assert.ok(lines[0].includes("task-id: tagid000000000001"));
  assert.ok(!lines[1].includes("task-id"));
  assert.ok(!lines[2].includes("task-id"));
});

test("snapshot uses default reminder unless explicitly overridden", () => {
  const implicit = parseTaskLine("- [ ] A 📅 2026-12-25", "a.md", 0)!;
  const explicitZero = parseTaskLine("- [ ] B 📅 2026-12-25 🔔 0m", "a.md", 1)!;
  const explicit = parseTaskLine("- [ ] C 📅 2026-12-25 🔔 2h", "a.md", 2)!;
  assert.equal(snapshotFromTask(implicit, 30)?.reminder, 30);
  assert.equal(snapshotFromTask(explicitZero, 30)?.reminder, 0);
  assert.equal(snapshotFromTask(explicit, 30)?.reminder, 120);
  assert.equal(snapshotFromTask(parseTaskLine("- [ ] No date", "a.md", 0)!, 30), null);
});

test("applySnapshotToTask preserves id, bullet, tags and extra metadata", () => {
  const task = parseTaskLine(
    "  * [ ] Old title 📅 2026-12-25 ⏰ 09:00 🔔 30m #home <!-- task-id: abcdef1234567890 -->",
    "a.md",
    0
  )!;
  const snapshot: TaskSnapshot = {
    title: "New title",
    date: "2026-12-26",
    time: "14:15",
    endTime: "15:00",
    reminder: 10,
  };
  const updated = applySnapshotToTask(task, snapshot, 30);
  const line = serializeTask(updated);
  assert.match(line, /^  \* \[ \] New title /);
  assert.match(line, /📅 2026-12-26/);
  assert.match(line, /⏰ 14:15/);
  assert.match(line, /➡️ 15:00/);
  assert.match(line, /🔔 10m/);
  assert.match(line, /#home/);
  assert.match(line, /<!-- task-id: abcdef1234567890 -->$/);
  const reparsed = parseTaskLine(line, "a.md", 0)!;
  assert.ok(snapshotsEqual(snapshotFromTask(reparsed, 30), snapshot));
});

test("reminder equal to the default omits the marker while keeping semantics", () => {
  const task = parseTaskLine("- [ ] Task 📅 2026-12-25 🔔 30m", "a.md", 0)!;
  const updated = applySnapshotToTask(task, { title: "Task", date: "2026-12-25", reminder: 30 }, 30);
  const line = serializeTask(updated);
  assert.ok(!line.includes("🔔"));
  assert.equal(snapshotFromTask(parseTaskLine(line, "a.md", 0)!, 30)?.reminder, 30);
});

// ---------------------------------------------------------------- events

section("Google Calendar event mapping");
test("all-day events use an exclusive next-day end date", () => {
  const snapshot: TaskSnapshot = { title: "Holiday", date: "2026-12-31", reminder: 30 };
  const payload = attachTaskIdToPayload(buildEventPayload(snapshot, DEFAULT_SETTINGS), "taskid1234567890");
  assert.deepEqual(payload.start, { date: "2026-12-31" });
  assert.deepEqual(payload.end, { date: "2027-01-01" });
  assert.deepEqual(payload.reminders, {
    useDefault: false,
    overrides: [{ method: "popup", minutes: 30 }],
  });
  assert.equal(payload.extendedProperties.private.obsidianTaskId, "taskid1234567890");
  assert.equal(payload.extendedProperties.private.isObsidianTask, "true");
  assert.equal(payload.extendedProperties.private.schemaVersion, "2");
});

test("zero reminder clears overrides", () => {
  const snapshot: TaskSnapshot = { title: "Silent", date: "2026-12-25", reminder: 0 };
  const payload = buildEventPayload(snapshot, DEFAULT_SETTINGS);
  assert.deepEqual(payload.reminders, { useDefault: false, overrides: [] });
});

test("timed task without endTime uses the default duration and crosses midnight", () => {
  const settings = { ...DEFAULT_SETTINGS, defaultDurationMinutes: 30 };
  const snapshot: TaskSnapshot = {
    title: "Late",
    date: "2026-12-31",
    time: "23:45",
    reminder: 0,
  };
  const payload = buildEventPayload(snapshot, settings);
  assert.equal(payload.start.dateTime, toGoogleDateTime("2026-12-31", "23:45"));
  assert.ok(payload.end.dateTime?.startsWith("2027-01-01T00:15:00"));
  assert.equal(payload.extendedProperties.private.hasExplicitEndTime, "false");
  assert.equal(payload.extendedProperties.private.defaultDurationMinutes, "30");
});

test("overnight endTime rolls to the next day; normal endTime stays same day", () => {
  const settings = { ...DEFAULT_SETTINGS, defaultDurationMinutes: 90 };
  const overnight = buildEventPayload(
    { title: "Night shift", date: "2026-12-25", time: "22:00", endTime: "01:30", reminder: 0 },
    settings
  );
  assert.ok(overnight.start.dateTime?.startsWith("2026-12-25T22:00:00"));
  assert.ok(overnight.end.dateTime?.startsWith("2026-12-26T01:30:00"));

  const daytime = buildEventPayload(
    { title: "Standup", date: "2026-12-25", time: "09:00", endTime: "09:15", reminder: 0 },
    settings
  );
  assert.ok(daytime.end.dateTime?.startsWith("2026-12-25T09:15:00"));
  assert.equal(daytime.extendedProperties.private.hasExplicitEndTime, "true");
  assert.equal(daytime.extendedProperties.private.defaultDurationMinutes, undefined);
});

test("timed default-duration events round-trip without inventing an endTime marker", () => {
  const settings = { ...DEFAULT_SETTINGS, defaultDurationMinutes: 30 };
  const payload = attachTaskIdToPayload(
    buildEventPayload(
      { title: "Standup", date: "2026-12-25", time: "09:00", reminder: 0 },
      settings
    ),
    "timedtask12345678"
  );
  const parsed = parseCalendarEvent(
    {
      id: "evt",
      status: "confirmed",
      summary: payload.summary,
      start: payload.start,
      end: payload.end,
      reminders: payload.reminders,
      extendedProperties: payload.extendedProperties,
    },
    30
  );
  assert.ok(parsed);
  assert.equal(parsed.snapshot?.time, "09:00");
  assert.equal(parsed.snapshot?.endTime, undefined);
  assert.equal(parsed.needsRepair, false);

  // If the plugin default duration changed, the event is flagged for one PATCH
  // while the task still does not gain an endTime marker.
  const needsDurationSync = parseCalendarEvent(
    {
      id: "evt",
      status: "confirmed",
      summary: payload.summary,
      start: payload.start,
      end: payload.end,
      reminders: payload.reminders,
      extendedProperties: payload.extendedProperties,
    },
    60
  );
  assert.equal(needsDurationSync?.needsRepair, true);
  assert.equal(needsDurationSync?.snapshot?.endTime, undefined);

  // A remote edit that moves the end away from the stored default is surfaced.
  const movedEnd = parseCalendarEvent(
    {
      id: "evt",
      status: "confirmed",
      summary: payload.summary,
      start: payload.start,
      end: { dateTime: toGoogleDateTime("2026-12-25", "10:00") },
      reminders: payload.reminders,
      extendedProperties: payload.extendedProperties,
    },
    30
  );
  assert.equal(movedEnd?.snapshot?.endTime, "10:00");

  // An explicit endTime that happens to equal the default duration is preserved.
  const explicitPayload = attachTaskIdToPayload(
    buildEventPayload(
      { title: "Standup", date: "2026-12-25", time: "09:00", endTime: "09:30", reminder: 0 },
      settings
    ),
    "timedtask12345678"
  );
  const explicitParsed = parseCalendarEvent(
    {
      id: "evt2",
      status: "confirmed",
      summary: explicitPayload.summary,
      start: explicitPayload.start,
      end: explicitPayload.end,
      reminders: explicitPayload.reminders,
      extendedProperties: explicitPayload.extendedProperties,
    },
    30
  );
  assert.equal(explicitParsed?.snapshot?.endTime, "09:30");

  // An explicit full-day timed range (start == end on the next day) round-trips.
  const fullDayPayload = attachTaskIdToPayload(
    buildEventPayload(
      { title: "Offsite", date: "2026-12-25", time: "09:00", endTime: "09:00", reminder: 0 },
      settings
    ),
    "timedtask12345678"
  );
  assert.ok(fullDayPayload.end.dateTime?.startsWith("2026-12-26T09:00:00"));
  const fullDayParsed = parseCalendarEvent(
    {
      id: "evt3",
      status: "confirmed",
      summary: fullDayPayload.summary,
      start: fullDayPayload.start,
      end: fullDayPayload.end,
      reminders: fullDayPayload.reminders,
      extendedProperties: fullDayPayload.extendedProperties,
    },
    30
  );
  assert.equal(fullDayParsed?.snapshot?.endTime, "09:00");
});

test("parses a new-format all-day event", () => {
  const parsed = parseCalendarEvent({
    id: "evt1",
    status: "confirmed",
    summary: "Holiday",
    start: { date: "2026-12-25" },
    end: { date: "2026-12-26" },
    reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 15 }] },
    extendedProperties: {
      private: { obsidianTaskId: "abc", isObsidianTask: "true", schemaVersion: "2" },
    },
    updated: "2026-12-20T10:00:00Z",
  });
  assert.ok(parsed);
  assert.equal(parsed.cancelled, false);
  assert.equal(parsed.needsRepair, false);
  assert.deepEqual(parsed.snapshot, {
    title: "Holiday",
    date: "2026-12-25",
    reminder: 15,
  });
});

test("flags old-plugin events for repair and parses same-day old all-day events", () => {
  const parsed = parseCalendarEvent({
    id: "old1",
    status: "confirmed",
    summary: "Legacy",
    start: { date: "2026-12-25" },
    end: { date: "2026-12-25" },
    reminders: { useDefault: false, overrides: [] },
    extendedProperties: {
      private: { obsidianTaskId: "abc", isObsidianTask: "true", version: "123" },
    },
  });
  assert.ok(parsed);
  assert.equal(parsed.needsRepair, true);
  assert.equal(parsed.snapshot?.date, "2026-12-25");
  assert.equal(parsed.snapshot?.reminder, 0);
});

test("parses timed events including overnight end times", () => {
  const start = toGoogleDateTime("2026-12-25", "22:00");
  const end = toGoogleDateTime("2026-12-26", "01:30");
  const parsed = parseCalendarEvent({
    id: "evt2",
    status: "confirmed",
    summary: "Night shift",
    start: { dateTime: start },
    end: { dateTime: end },
    reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 5 }] },
    extendedProperties: { private: { obsidianTaskId: "night", schemaVersion: "2" } },
  });
  assert.ok(parsed);
  assert.deepEqual(parsed.snapshot, {
    title: "Night shift",
    date: "2026-12-25",
    time: "22:00",
    endTime: "01:30",
    reminder: 5,
  });
});

test("cancelled events are reported as deletions", () => {
  const parsed = parseCalendarEvent({
    id: "evt3",
    status: "cancelled",
    extendedProperties: { private: { obsidianTaskId: "gone" } },
  });
  assert.ok(parsed);
  assert.equal(parsed.cancelled, true);
  assert.equal(parsed.taskId, "gone");
});

test("ignores non-plugin events", () => {
  assert.equal(
    parseCalendarEvent({
      id: "evt4",
      status: "confirmed",
      summary: "Person event",
      start: { date: "2026-12-25" },
    }),
    null
  );
});

// ---------------------------------------------------------------- merge

section("three-way merge");
test("non-overlapping local and remote edits both survive", () => {
  const base: TaskSnapshot = { title: "Old", date: "2026-12-25", time: "09:00", reminder: 30 };
  const local: TaskSnapshot = { ...base, title: "Local title" };
  const remote: TaskSnapshot = { ...base, date: "2026-12-26", reminder: 0 };
  const result = mergeSnapshots(base, local, remote, "local");
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.merged, {
    title: "Local title",
    date: "2026-12-26",
    time: "09:00",
    reminder: 0,
  });
});

test("same-field conflicts follow the configured policy", () => {
  const base: TaskSnapshot = { title: "Old", date: "2026-12-25", reminder: 30 };
  const local: TaskSnapshot = { ...base, title: "Local", reminder: 10 };
  const remote: TaskSnapshot = { ...base, title: "Remote", reminder: 20 };
  const localWins = mergeSnapshots(base, local, remote, "local");
  assert.deepEqual(localWins.conflicts.sort(), ["reminder", "title"]);
  assert.equal(localWins.merged.title, "Local");
  assert.equal(localWins.merged.reminder, 10);

  const remoteWins = mergeSnapshots(base, local, remote, "remote");
  assert.equal(remoteWins.merged.title, "Remote");
  assert.equal(remoteWins.merged.reminder, 20);
});

test("clearing an optional field is merged and normalized", () => {
  const base: TaskSnapshot = { title: "T", date: "2026-12-25", time: "09:00", endTime: "10:00", reminder: 30 };
  const local: TaskSnapshot = { ...base, endTime: undefined };
  const remote: TaskSnapshot = { ...base, reminder: 60 };
  const result = mergeSnapshots(base, local, remote, "local");
  assert.equal(result.merged.endTime, undefined);
  assert.equal(result.merged.reminder, 60);
  assert.ok(!("endTime" in result.merged) || result.merged.endTime === undefined);
  assert.ok(snapshotsEqual(result.merged, {
    title: "T",
    date: "2026-12-25",
    time: "09:00",
    reminder: 60,
  }));
});

// ---------------------------------------------------------------- ids & auth helpers

section("ids and OAuth callback parsing");
test("generates 16-char lowercase base36 task ids", () => {
  const ids = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const id = generateTaskId((candidate) => ids.has(candidate));
    assert.match(id, /^[a-z0-9]{16}$/);
    ids.add(id);
  }
  assert.equal(ids.size, 200);
});

test("parses pasted OAuth callback URLs and query strings", () => {
  assert.deepEqual(
    parseCallbackInput("http://127.0.0.1:42813/oauth/callback?code=abc123&state=xyz"),
    { code: "abc123", state: "xyz", error: undefined }
  );
  assert.deepEqual(parseCallbackInput("?code=1&error=access_denied"), {
    code: "1",
    state: undefined,
    error: "access_denied",
  });
  assert.throws(() => parseCallbackInput("   "));
});

console.log(`\n${passed} tests passed.`);
