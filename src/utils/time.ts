export function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function isValidDate(date: string | undefined): date is string {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split("-").map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(year, month - 1, day);
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day;
}

export function isValidTime(time: string | undefined): time is string {
  return !!time && /^([01]?\d|2[0-3]):[0-5]\d$/.test(time);
}

export function normalizeTime(time: string): string | undefined {
  if (!isValidTime(time)) return undefined;
  const [h, m] = time.split(":");
  return `${pad2(Number(h))}:${m}`;
}

export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function timeToMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

function minutesToTime(total: number): string {
  const normalized = ((total % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(normalized / 60))}:${pad2(normalized % 60)}`;
}

/** Adds minutes to a local date/time, returning the possibly next-day date and time. */
export function addMinutes(date: string, time: string, minutes: number): { date: string; time: string } {
  const start = timeToMinutes(time);
  const total = start + minutes;
  const dayShift = Math.floor(total / 1440);
  return {
    date: addDays(date, dayShift),
    time: minutesToTime(total),
  };
}

/**
 * Returns the UTC offset for the specific local date/time (handles DST correctly,
 * unlike computing the offset from the current date).
 */
export function localOffsetString(date: string, time: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const local = new Date(year, month - 1, day, hour, minute, 0, 0);
  const offset = -local.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

export function toGoogleDateTime(date: string, time: string): string {
  return `${date}T${time}:00${localOffsetString(date, time)}`;
}

export function googleDateTimeToLocalParts(value: string): { date: string; time: string } | null {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return {
    date: `${parsed.getFullYear()}-${pad2(parsed.getMonth() + 1)}-${pad2(parsed.getDate())}`,
    time: `${pad2(parsed.getHours())}:${pad2(parsed.getMinutes())}`,
  };
}

export function formatReminder(minutes: number): string {
  const value = Math.max(0, Math.round(minutes));
  if (value === 0) return "0m";
  if (value % 1440 === 0) return `${value / 1440}d`;
  if (value % 60 === 0) return `${value / 60}h`;
  return `${value}m`;
}

export function parseReminderValue(value: number, unit: string): number {
  switch (unit.toLowerCase()) {
    case "h":
      return value * 60;
    case "d":
      return value * 1440;
    default:
      return value;
  }
}
