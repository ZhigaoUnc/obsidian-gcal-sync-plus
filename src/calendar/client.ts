import { requestUrl } from "obsidian";
import { Logger } from "../core/logger";
import { sleep, Semaphore } from "../utils/async";

const CALENDAR_BASE = "https://www.googleapis.com/calendar/v3";

export class CalendarApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly reason?: string,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "CalendarApiError";
  }
}

export interface CalendarClientAuth {
  getAccessToken(): Promise<string>;
  forceRefresh(): Promise<string>;
}

export function isEventGoneError(error: unknown): boolean {
  return (
    error instanceof CalendarApiError &&
    (error.status === 404 || error.status === 410)
  );
}

export function isAuthError(error: unknown): boolean {
  return error instanceof CalendarApiError && error.status === 401;
}

export class GoogleCalendarClient {
  private readonly semaphore: Semaphore;

  constructor(
    private readonly auth: CalendarClientAuth,
    private readonly logger: Logger,
    concurrency = 4
  ) {
    this.semaphore = new Semaphore(Math.max(1, Math.min(8, concurrency)));
  }

  private buildUrl(path: string, query?: Record<string, string>): string {
    let url = `${CALENDAR_BASE}${path}`;
    if (query && Object.keys(query).length > 0) {
      url += `?${new URLSearchParams(query).toString()}`;
    }
    return url;
  }

  private retryAfterMs(headers: Record<string, string>): number | undefined {
    const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === "retry-after");
    if (!key) return undefined;
    const raw = headers[key];
    if (!raw) return undefined;
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(raw);
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
    return undefined;
  }

  private async rawRequest(
    method: string,
    path: string,
    query?: Record<string, string>,
    body?: unknown,
    accessToken?: string
  ): Promise<{ status: number; text: string; headers: Record<string, string>; data: any }> {
    const headers: Record<string, string> = {};
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await requestUrl({
      url: this.buildUrl(path, query),
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      throw: false,
    });
    let data: any = undefined;
    if (response.text) {
      try {
        data = JSON.parse(response.text);
      } catch {
        data = undefined;
      }
    }
    return { status: response.status, text: response.text, headers: response.headers || {}, data };
  }

  private async request<T>(
    method: string,
    path: string,
    options: { query?: Record<string, string>; body?: unknown } = {}
  ): Promise<T> {
    return this.semaphore.run(async () => {
      const maxAttempts = 4;
      let authRetried = false;
      let lastError: unknown;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let accessToken: string;
        try {
          accessToken = await this.auth.getAccessToken();
        } catch (error) {
          throw new CalendarApiError(
            `Not authenticated: ${error instanceof Error ? error.message : String(error)}`,
            401
          );
        }

        try {
          const response = await this.rawRequest(method, path, options.query, options.body, accessToken);

          if (response.status === 401 && !authRetried) {
            authRetried = true;
            try {
              await this.auth.forceRefresh();
            } catch (refreshError) {
              throw new CalendarApiError(
                `Authentication failed: ${refreshError instanceof Error ? refreshError.message : String(refreshError)}`,
                401
              );
            }
            attempt--; // Don't count an auth refresh against retry attempts.
            continue;
          }

          if (response.status >= 200 && response.status < 300) {
            return (response.data ?? (undefined as unknown as T)) as T;
          }

          const reason = response.data?.error?.errors?.[0]?.reason || response.data?.error?.status;
          const message =
            response.data?.error?.message ||
            Logger.safeBody(response.text) ||
            `Google Calendar request failed with status ${response.status}`;
          const apiError = new CalendarApiError(
            `Calendar API ${response.status}: ${message}`,
            response.status,
            reason,
            this.retryAfterMs(response.headers)
          );

          const retryable = response.status === 429 || response.status >= 500;
          if (retryable && attempt < maxAttempts) {
            const backoff = apiError.retryAfterMs ?? Math.min(30000, 500 * 2 ** (attempt - 1));
            const delay = Math.floor(backoff + Math.random() * 250);
            this.logger.debug(`${method} ${path} -> ${response.status}; retrying in ${delay}ms`);
            await sleep(delay);
            continue;
          }
          throw apiError;
        } catch (error) {
          lastError = error;
          if (error instanceof CalendarApiError) throw error;
          const message = error instanceof Error ? error.message : String(error);
          if (attempt < maxAttempts) {
            const delay = Math.min(30000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
            this.logger.debug(`${method} ${path} network error (${message}); retrying in ${delay}ms`);
            await sleep(delay);
            continue;
          }
          throw new CalendarApiError(`Network error: ${message}`);
        }
      }

      throw lastError instanceof Error
        ? lastError
        : new CalendarApiError(`Calendar request failed: ${String(lastError)}`);
    });
  }

  private async listPages(query: Record<string, string>): Promise<any[]> {
    const items: any[] = [];
    let pageToken: string | undefined;
    do {
      const params: Record<string, string> = { ...query };
      if (pageToken) params.pageToken = pageToken;
      const response = await this.request<any>("GET", "/calendars/primary/events", { query: params });
      if (Array.isArray(response?.items)) items.push(...response.items);
      pageToken = response?.nextPageToken;
    } while (pageToken);
    return items;
  }

  async listPluginEvents(options: { updatedMin?: string } = {}): Promise<any[]> {
    const query: Record<string, string> = {
      privateExtendedProperty: "isObsidianTask=true",
      maxResults: "2500",
      singleEvents: "true",
      showDeleted: "true",
    };
    if (options.updatedMin) query.updatedMin = options.updatedMin;
    return this.listPages(query);
  }

  async insertEvent(payload: unknown): Promise<any> {
    return this.request<any>("POST", "/calendars/primary/events", {
      query: { sendUpdates: "none" },
      body: payload,
    });
  }

  async patchEvent(eventId: string, payload: unknown): Promise<any> {
    return this.request<any>("PATCH", `/calendars/primary/events/${encodeURIComponent(eventId)}`, {
      query: { sendUpdates: "none" },
      body: payload,
    });
  }

  async deleteEvent(eventId: string): Promise<void> {
    try {
      await this.request<void>("DELETE", `/calendars/primary/events/${encodeURIComponent(eventId)}`, {
        query: { sendUpdates: "none" },
      });
    } catch (error) {
      if (isEventGoneError(error)) return;
      throw error;
    }
  }
}
