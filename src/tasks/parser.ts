import type { Task, TaskSnapshot } from "../types";
import { formatReminder, isValidDate, isValidTime, normalizeTime, parseReminderValue } from "../utils/time";
import { extractHashtags, normalizeHashtag } from "../utils/tags";

const TASK_LINE_RE = /^(\s*)([-*+])\s+\[([ xX])\]\s+(.*)$/;
const ID_SINGLE_RE = /<!--\s*task-id:\s*([a-z0-9]{6,32})\s*-->/i;
const ID_GLOBAL_RE = /<!--\s*task-id:\s*[a-z0-9]{6,32}\s*-->/gi;
const DATE_RE = /📅\uFE0F?\s*(\d{4}-\d{2}-\d{2})/;
const DATAVIEW_DUE_RE =
  /(?:\[\s*due::\s*(\d{4}-\d{2}-\d{2})\s*\]|\(\s*due::\s*(\d{4}-\d{2}-\d{2})\s*\))/i;
const DATAVIEW_DUE_GLOBAL_RE =
  /(?:\[\s*due::\s*(\d{4}-\d{2}-\d{2})\s*\]|\(\s*due::\s*(\d{4}-\d{2}-\d{2})\s*\))/gi;
const TIME_RE = /⏰\uFE0F?\s*(\d{1,2}:\d{2})/;
const END_TIME_RE = /➡\uFE0F?\s*(\d{1,2}:\d{2})/;
const REMINDER_RE = /🔔\uFE0F?\s*(\d+)\s*([mhd])/i;
const COMPLETION_RE = /✅\uFE0F?\s*(\d{4}-\d{2}-\d{2})/;

const EXTRA_PATTERNS: RegExp[] = [
  /🛫\uFE0F?\s*\d{4}-\d{2}-\d{2}/gu,
  /⏳\uFE0F?\s*\d{4}-\d{2}-\d{2}/gu,
  /🔁\uFE0F?\s*[^📅⏰➡🔔✅🛫⏳🆔⛔➕⏩⏫🔼🔽🔺⏬#]+/gu,
  /🆔\uFE0F?\s*\S+/gu,
  /⛔\uFE0F?\s*\S+/gu,
  /➕\uFE0F?\s*\S+/gu,
  /⏩\uFE0F?\s*\S+/gu,
  /[⏫🔼🔽🔺⏬]/gu,
  /\[\s*[A-Za-z][\w-]*::[^\]\n]*\]/gu,
  /\(\s*[A-Za-z][\w-]*::[^\)\n]*\)/gu,
];

export function parseTaskLine(rawLine: string, filePath: string, lineNumber: number): Task | null {
  const match = rawLine.match(TASK_LINE_RE);
  if (!match) return null;

  const [, indent, bullet, status, rawBody] = match;
  let body = rawBody;
  const tags = extractHashtags(rawBody);

  const idMatch = body.match(ID_SINGLE_RE);
  const id = idMatch ? idMatch[1].toLowerCase() : "";
  if (idMatch) body = body.replace(ID_GLOBAL_RE, " ");

  let completedDate: string | undefined;
  const completionMatch = body.match(COMPLETION_RE);
  if (completionMatch) {
    completedDate = completionMatch[1];
    body = body.replace(/✅\uFE0F?\s*\d{4}-\d{2}-\d{2}/g, " ");
  }

  let date: string | undefined;
  let format: Task["format"] = "emoji";
  const dataviewDueMatch = body.match(DATAVIEW_DUE_RE);
  if (dataviewDueMatch) {
    format = "dataview";
    date = dataviewDueMatch[1] || dataviewDueMatch[2];
    body = body.replace(DATAVIEW_DUE_GLOBAL_RE, " ");
  } else {
    const dateMatch = body.match(DATE_RE);
    if (dateMatch) {
      date = dateMatch[1];
      body = body.replace(/📅\uFE0F?\s*\d{4}-\d{2}-\d{2}/g, " ");
    }
  }

  let time: string | undefined;
  const timeMatch = body.match(TIME_RE);
  if (timeMatch) {
    time = normalizeTime(timeMatch[1]);
    body = body.replace(/⏰\uFE0F?\s*\d{1,2}:\d{2}/g, " ");
  }

  let endTime: string | undefined;
  const endMatch = body.match(END_TIME_RE);
  if (endMatch) {
    endTime = normalizeTime(endMatch[1]);
    body = body.replace(/➡\uFE0F?\s*\d{1,2}:\d{2}/g, " ");
  }

  let reminder: number | undefined;
  const reminderMatch = body.match(REMINDER_RE);
  if (reminderMatch) {
    reminder = parseReminderValue(Number(reminderMatch[1]), reminderMatch[2]);
    body = body.replace(/🔔\uFE0F?\s*\d+\s*[mhd]/gi, " ");
  }

  const extras: string[] = [];
  for (const pattern of EXTRA_PATTERNS) {
    body = body.replace(pattern, (token) => {
      extras.push(token.trim());
      return " ";
    });
  }
  body = body.replace(/(^|\s)(#[^\s#]+)/g, (_match, lead: string, tag: string) => {
    extras.push(tag);
    return lead || " ";
  });

  const title = body.replace(/[ \t]+/g, " ").trim();

  return {
    id,
    hasId: !!id,
    format,
    filePath,
    lineNumber,
    rawLine,
    indent,
    bullet: bullet as Task["bullet"],
    completed: status.toLowerCase() === "x",
    completedDate,
    title,
    date,
    time,
    endTime,
    reminder,
    tags,
    extra: extras.filter(Boolean).join(" "),
  };
}

export function taskHasRequiredTag(task: Task, requiredTag = ""): boolean {
  const required = normalizeHashtag(requiredTag);
  if (!required) return true;
  return task.tags.includes(required);
}

export function isTaskSyncable(task: Task, requiredTag = ""): boolean {
  return (
    isValidDate(task.date) &&
    !!task.title.trim() &&
    taskHasRequiredTag(task, requiredTag)
  );
}

function isFenceLine(line: string): boolean {
  return /^\s*(```|~~~)/.test(line);
}

export function parseTasksFromContent(content: string, filePath: string): Task[] {
  const tasks: Task[] = [];
  const lines = content.split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
    if (isFenceLine(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const task = parseTaskLine(raw, filePath, i);
    if (task) tasks.push(task);
  }
  return tasks;
}

function mapLines(content: string, transform: (line: string, lineIndex: number) => string): string {
  const parts = content.split(/(\r?\n)/);
  let lineIndex = 0;
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = transform(parts[i], lineIndex++);
  }
  return parts.join("");
}

function injectIdIntoLine(line: string, id: string): string {
  const trimmed = line.replace(/\s+$/, "");
  return `${trimmed} <!-- task-id: ${id} -->`;
}

export interface EnsureIdsResult {
  content: string;
  addedIds: string[];
}

/**
 * Adds task ids to syncable, incomplete tasks that don't have one yet.
 * The callback receives the latest content so it can be used inside vault.process().
 */
export function ensureTaskIds(
  content: string,
  filePath: string,
  generateId: () => string,
  requiredTag = ""
): EnsureIdsResult {
  const addedIds: string[] = [];
  const known = new Set<string>();
  const initial = parseTasksFromContent(content, filePath);
  for (const task of initial) if (task.id) known.add(task.id);

  let inFence = false;
  const nextContent = mapLines(content, (line, lineIndex) => {
    if (isFenceLine(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    const task = parseTaskLine(line, filePath, lineIndex);
    if (!task || task.hasId || task.completed) return line;
    if (!isTaskSyncable(task, requiredTag)) return line;
    let id = generateId();
    while (known.has(id)) id = generateId();
    known.add(id);
    addedIds.push(id);
    return injectIdIntoLine(line, id);
  });

  return { content: nextContent, addedIds };
}

export function snapshotFromTask(
  task: Task,
  defaultReminderMinutes: number,
  requiredTag = ""
): TaskSnapshot | null {
  if (!isTaskSyncable(task, requiredTag) || !task.date) return null;
  const requestedReminder =
    task.reminder !== undefined ? task.reminder : defaultReminderMinutes;
  const snapshot: TaskSnapshot = {
    title: task.title.trim(),
    date: task.date,
    reminder: Math.max(0, Math.min(40320, Math.round(requestedReminder))),
  };
  if (task.time && isValidTime(task.time)) snapshot.time = normalizeTime(task.time);
  if (task.endTime && isValidTime(task.endTime)) snapshot.endTime = normalizeTime(task.endTime);
  return snapshot;
}

export function applySnapshotToTask(
  task: Task,
  snapshot: TaskSnapshot,
  defaultReminderMinutes: number
): Task {
  const nextReminder =
    snapshot.reminder === defaultReminderMinutes ? undefined : Math.max(0, Math.round(snapshot.reminder));
  return {
    ...task,
    title: snapshot.title,
    date: snapshot.date,
    time: snapshot.time,
    endTime: snapshot.endTime,
    reminder: nextReminder,
    rawLine: serializeTask({
      ...task,
      title: snapshot.title,
      date: snapshot.date,
      time: snapshot.time,
      endTime: snapshot.endTime,
      reminder: nextReminder,
    }),
  };
}

/** Canonical task line serialization used when refreshing a line from remote state. */
export function serializeTask(task: Task): string {
  const checkbox = `${task.indent}${task.bullet} [${task.completed ? "x" : " "}] `;
  const parts: string[] = [checkbox + task.title.trim()];
  if (task.date) {
    parts.push(task.format === "dataview" ? `[due:: ${task.date}]` : `📅 ${task.date}`);
  }
  if (task.time) parts.push(`⏰ ${task.time}`);
  if (task.endTime) parts.push(`➡️ ${task.endTime}`);
  if (task.reminder !== undefined) parts.push(`🔔 ${formatReminder(task.reminder)}`);
  if (task.completed && task.completedDate) parts.push(`✅ ${task.completedDate}`);
  if (task.extra.trim()) parts.push(task.extra.trim());
  if (task.id) parts.push(`<!-- task-id: ${task.id} -->`);
  return parts.join(" ");
}
