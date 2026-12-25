export class Logger {
  private debugEnabled = false;

  constructor(private readonly name = "gcal-sync-plus") {}

  setDebug(enabled: boolean): void {
    this.debugEnabled = enabled;
  }

  debug(...args: unknown[]): void {
    if (this.debugEnabled) console.debug(`[${this.name}]`, ...args);
  }

  info(...args: unknown[]): void {
    if (this.debugEnabled) console.info(`[${this.name}]`, ...args);
  }

  warn(...args: unknown[]): void {
    console.warn(`[${this.name}]`, ...args);
  }

  error(...args: unknown[]): void {
    console.error(`[${this.name}]`, ...args);
  }

  /** Truncate and strip obvious control characters before logging an API body. */
  static safeBody(text: string | undefined | null, maxLength = 300): string {
    if (!text) return "";
    const cleaned = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
    return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}...` : cleaned;
  }
}
