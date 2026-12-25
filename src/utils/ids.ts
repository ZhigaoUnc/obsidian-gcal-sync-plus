const CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
const PID_LENGTH = 16;

function randomChars(length: number): string {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let result = "";
  for (let i = 0; i < length; i++) result += CHARS[bytes[i] % CHARS.length];
  return result;
}

/** Time-based 16-char base36 id, compatible with task ids from the original plugin. */
export function generateTaskId(existing?: (id: string) => boolean): string {
  for (let attempt = 0; attempt < 10; attempt++) {
    const timestamp = Date.now().toString(36);
    const suffixLength = Math.max(PID_LENGTH - timestamp.length, 8);
    const id = `${timestamp}${randomChars(suffixLength)}`.slice(0, PID_LENGTH);
    if (!existing || !existing(id)) return id;
  }
  return `${Date.now().toString(36)}${randomChars(PID_LENGTH)}`.slice(0, PID_LENGTH);
}

export function randomToken(bytes = 32): string {
  const buffer = new Uint8Array(bytes);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(buffer);
  } else {
    for (let i = 0; i < bytes; i++) buffer[i] = Math.floor(Math.random() * 256);
  }
  return base64UrlEncode(buffer);
}

export function base64UrlEncode(buffer: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < buffer.length; i++) binary += String.fromCharCode(buffer[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Base64Url(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return base64UrlEncode(new Uint8Array(digest));
}
