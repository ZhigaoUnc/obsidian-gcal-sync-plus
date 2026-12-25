import type { Settings, TaskSnapshot } from "../types";
import { addDays, addMinutes, googleDateTimeToLocalParts, isValidDate, isValidTime, toGoogleDateTime } from "../utils/time";

export interface CalendarEventDateTime {
  date?: string;
  dateTime?: string;
  timeZone?: string;
}

export interface CalendarEventPayload {
  summary: string;
  start: CalendarEventDateTime;
  end: CalendarEventDateTime;
  reminders: {
    useDefault: boolean;
    overrides: Array<{ method: "popup"; minutes: number }>;
  };
  extendedProperties: {
    private: Record<string, string>;
  };
}

export interface GoogleCalendarEvent {
  id?: string;
  status?: string;
  summary?: string;
  start?: CalendarEventDateTime;
  end?: CalendarEventDateTime;
  reminders?: {
    useDefault?: boolean;
    overrides?: Array<{ method?: string; minutes?: number }>;
  };
  extendedProperties?: {
    private?: Record<string, string>;
  };
  updated?: string;
  created?: string;
}

export interface ParsedCalendarEvent {
  taskId: string;
  cancelled: boolean;
  snapshot?: TaskSnapshot;
  updatedAt: number;
  /** True for events written by older versions (or other plugins) that need a schema refresh. */
  needsRepair: boolean;
}

export function buildEventPayload(snapshot: TaskSnapshot, settings: Settings): CalendarEventPayload {
  if (!isValidDate(snapshot.date)) throw new Error(`Invalid task date: ${snapshot.date}`);
  // Google Calendar accepts popup reminder overrides from 0 to 40320 minutes.
  const reminder = Math.max(0, Math.min(40320, Math.round(snapshot.reminder)));
  const payload: CalendarEventPayload = {
    summary: snapshot.title,
    start: { date: snapshot.date },
    end: { date: addDays(snapshot.date, 1) },
    reminders: {
      useDefault: false,
      overrides: reminder > 0 ? [{ method: "popup", minutes: reminder }] : [],
    },
    extendedProperties: {
      private: {
        obsidianTaskId: "",
        isObsidianTask: "true",
        schemaVersion: "2",
      },
    },
  };

  if (snapshot.time && isValidTime(snapshot.time)) {
    const startTime = snapshot.time;
    const hasExplicitEnd = !!snapshot.endTime && isValidTime(snapshot.endTime);
    const duration = Math.max(1, Math.round(settings.defaultDurationMinutes || 30));
    let endDate: string;
    let endTime: string;
    if (hasExplicitEnd) {
      endTime = snapshot.endTime!;
      endDate = endTime <= startTime ? addDays(snapshot.date, 1) : snapshot.date;
    } else {
      const end = addMinutes(snapshot.date, startTime, duration);
      endDate = end.date;
      endTime = end.time;
    }
    payload.start = { dateTime: toGoogleDateTime(snapshot.date, startTime) };
    payload.end = { dateTime: toGoogleDateTime(endDate, endTime) };
    payload.extendedProperties.private.hasExplicitEndTime = hasExplicitEnd ? "true" : "false";
    if (!hasExplicitEnd) {
      payload.extendedProperties.private.defaultDurationMinutes = String(duration);
    }
  }

  return payload;
}

export function attachTaskIdToPayload(payload: CalendarEventPayload, taskId: string): CalendarEventPayload {
  payload.extendedProperties.private.obsidianTaskId = taskId;
  return payload;
}

export function parseCalendarEvent(
  event: GoogleCalendarEvent,
  defaultDurationMinutes = 30
): ParsedCalendarEvent | null {
  const taskId = event.extendedProperties?.private?.obsidianTaskId;
  if (!taskId) return null;
  const updatedAt = event.updated ? Date.parse(event.updated) || 0 : 0;

  if (event.status === "cancelled") {
    return { taskId, cancelled: true, updatedAt, needsRepair: false };
  }

  const snapshot: TaskSnapshot = {
    title: (event.summary || "").trim(),
    date: "",
    reminder: 0,
  };

  if (event.start?.date) {
    snapshot.date = event.start.date;
  } else if (event.start?.dateTime) {
    const start = googleDateTimeToLocalParts(event.start.dateTime);
    if (!start) return null;
    snapshot.date = start.date;
    snapshot.time = start.time;
    if (event.end?.dateTime) {
      const end = googleDateTimeToLocalParts(event.end.dateTime);
      if (end) {
        const isSameDay = end.date === start.date && end.time > start.time;
        // Next-day end times may be earlier or equal (a full 24-hour event).
        const isOvernight = end.date === addDays(start.date, 1) && end.time <= start.time;
        const flag = event.extendedProperties?.private?.hasExplicitEndTime;
        if (isSameDay || isOvernight) {
          let includeEndTime = true;
          if (flag === "false") {
            // The event was created from a task without an explicit end time.
            // Only surface an end time if it no longer matches the duration the
            // plugin used when the event was written (i.e. it was edited remotely).
            const stored = Number(event.extendedProperties?.private?.defaultDurationMinutes);
            const duration =
              Number.isFinite(stored) && stored > 0
                ? Math.round(stored)
                : Math.max(1, Math.round(defaultDurationMinutes));
            const expectedEnd = addMinutes(start.date, start.time, duration);
            if (expectedEnd.date === end.date && expectedEnd.time === end.time) {
              includeEndTime = false;
            }
          }
          if (includeEndTime) snapshot.endTime = end.time;
        }
      }
    }
  } else {
    return null;
  }

  const reminders = event.reminders;
  if (reminders && reminders.useDefault === false) {
    const popup = reminders.overrides?.find((o) => o.method === "popup" && typeof o.minutes === "number");
    snapshot.reminder = Math.max(0, Math.min(40320, Math.round(popup?.minutes ?? 0)));
  } else {
    snapshot.reminder = 0;
  }

  const explicitEndFlag = event.extendedProperties?.private?.hasExplicitEndTime;
  let needsRepair = event.extendedProperties?.private?.schemaVersion !== "2";
  if (snapshot.time) {
    if (explicitEndFlag !== "true" && explicitEndFlag !== "false") {
      needsRepair = true;
    } else if (explicitEndFlag === "false") {
      const storedDuration = Number(event.extendedProperties?.private?.defaultDurationMinutes);
      if (!Number.isFinite(storedDuration) || storedDuration <= 0) {
        needsRepair = true;
      } else if (
        Math.round(storedDuration) !== Math.max(1, Math.round(defaultDurationMinutes || 30))
      ) {
        // The plugin's default-duration setting changed since this event was
        // written; one PATCH updates its end time to the new default.
        needsRepair = true;
      }
    }
  }

  return {
    taskId,
    cancelled: false,
    snapshot,
    updatedAt,
    needsRepair,
  };
}
