/**
 * Normalizes a user-supplied hashtag to "#lowercase".
 * Empty input means "no tag filter". Only the first whitespace-delimited token
 * is used so accidental trailing text does not create an impossible filter.
 */
export function normalizeHashtag(value: unknown): string {
  const raw = typeof value === "string" ? value : value == null ? "" : String(value);
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const token = trimmed.split(/\s+/)[0] || "";
  const body = token.replace(/^#+/, "");
  if (!body) return "";
  return `#${body.toLowerCase()}`;
}

/** Extracts normalized hashtags from free text using the same shape the task parser preserves. */
export function extractHashtags(text: string): string[] {
  const tags: string[] = [];
  const re = /(^|\s)(#[^\s#]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const normalized = normalizeHashtag(match[2]);
    if (normalized) tags.push(normalized);
  }
  return tags;
}
