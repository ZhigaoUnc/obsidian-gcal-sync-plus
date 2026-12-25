import type { TaskSnapshot } from "../types";

export type SnapshotField = "title" | "date" | "time" | "endTime" | "reminder";
export type ConflictPolicy = "local" | "remote";

const FIELDS: SnapshotField[] = ["title", "date", "time", "endTime", "reminder"];

function normalize(value: unknown, field: SnapshotField): unknown {
  if (field === "time" || field === "endTime") return value || undefined;
  if (field === "title") return String(value ?? "").trim();
  return value;
}

export function snapshotsEqual(a: TaskSnapshot | null | undefined, b: TaskSnapshot | null | undefined): boolean {
  if (!a || !b) return a === b;
  for (const field of FIELDS) {
    if (normalize(a[field], field) !== normalize(b[field], field)) return false;
  }
  return true;
}

export interface MergeResult {
  merged: TaskSnapshot;
  conflicts: SnapshotField[];
}

/**
 * Three-way field-level merge. Non-overlapping local and remote edits both survive.
 * True conflicts (same field edited on both sides) use the configured policy.
 */
export function mergeSnapshots(
  base: TaskSnapshot,
  local: TaskSnapshot,
  remote: TaskSnapshot,
  policy: ConflictPolicy
): MergeResult {
  const merged: TaskSnapshot = { ...local };
  const conflicts: SnapshotField[] = [];

  for (const field of FIELDS) {
    const b = normalize(base[field], field);
    const l = normalize(local[field], field);
    const r = normalize(remote[field], field);

    if (l === r) {
      (merged as unknown as Record<string, unknown>)[field] = local[field];
    } else if (l === b) {
      (merged as unknown as Record<string, unknown>)[field] = remote[field];
    } else if (r === b) {
      (merged as unknown as Record<string, unknown>)[field] = local[field];
    } else {
      conflicts.push(field);
      (merged as unknown as Record<string, unknown>)[field] = policy === "remote" ? remote[field] : local[field];
    }
  }

  // Normalize undefined optional fields so snapshots compare cleanly.
  if (!merged.time) delete merged.time;
  if (!merged.endTime) delete merged.endTime;

  return { merged, conflicts };
}
