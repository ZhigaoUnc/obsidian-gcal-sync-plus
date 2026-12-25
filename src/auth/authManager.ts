import { App, Modal, Notice, Platform, requestUrl, Setting } from "obsidian";
import type { PendingAuth, Settings, StoredTokens } from "../types";
import { Logger } from "../core/logger";
import { randomToken, sha256Base64Url } from "../utils/ids";

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const SCOPE = "https://www.googleapis.com/auth/calendar.events";
const SECRET_ID = "gcal-sync-plus-tokens";

export interface AuthPluginHost {
  app: App;
  settings: Settings;
  logger: Logger;
  getPendingAuth(): PendingAuth | undefined;
  setPendingAuth(value: PendingAuth | undefined): void;
  getFallbackTokens(): StoredTokens | undefined;
  setFallbackTokens(value: StoredTokens | undefined): void;
  scheduleSave(): void;
  onAuthenticationChanged(): void;
  onAuthenticated(): void;
}

export function getRedirectUri(settings: Pick<Settings, "oauthRedirectPort">): string {
  const port = Number.isFinite(settings.oauthRedirectPort) ? settings.oauthRedirectPort : 42813;
  return `http://127.0.0.1:${port}/oauth/callback`;
}


export class AuthManager {
  private tokens: StoredTokens | null = null;
  private refreshPromise: Promise<StoredTokens> | null = null;
  private connecting = false;
  private activeServer: any = null;
  private activeModal: Modal | null = null;

  constructor(private readonly host: AuthPluginHost) {}

  async initialize(): Promise<void> {
    await this.loadTokens();
  }

  isAuthenticated(): boolean {
    return !!this.tokens?.refresh_token;
  }

  private secretStorage(): any | undefined {
    const storage = (this.host.app as any).secretStorage;
    return storage && typeof storage.getSecret === "function" && typeof storage.setSecret === "function"
      ? storage
      : undefined;
  }

  private async loadTokens(): Promise<void> {
    const storage = this.secretStorage();
    if (storage) {
      let raw: string | null = null;
      try {
        raw = storage.getSecret(SECRET_ID);
      } catch (error) {
        this.host.logger.warn("Could not read Obsidian SecretStorage", error);
      }
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as StoredTokens;
          if (parsed?.refresh_token) {
            this.tokens = parsed;
            return;
          }
        } catch (error) {
          this.host.logger.warn("Stored token secret could not be parsed", error);
        }
      }
      const fallback = this.host.getFallbackTokens();
      if (fallback?.refresh_token) {
        this.tokens = fallback;
        try {
          storage.setSecret(SECRET_ID, JSON.stringify(fallback));
          this.host.setFallbackTokens(undefined);
          this.host.scheduleSave();
        } catch (error) {
          this.host.logger.warn("Could not migrate tokens to Obsidian SecretStorage", error);
        }
      }
      return;
    }
    const fallback = this.host.getFallbackTokens();
    if (fallback?.refresh_token) this.tokens = fallback;
  }

  private async persistTokens(tokens: StoredTokens | null): Promise<void> {
    this.tokens = tokens;
    const storage = this.secretStorage();
    let storedInSecret = false;
    if (storage) {
      try {
        storage.setSecret(SECRET_ID, tokens ? JSON.stringify(tokens) : "");
        storedInSecret = true;
      } catch (error) {
        this.host.logger.warn("Could not update Obsidian SecretStorage", error);
      }
    }
    if (tokens && !storedInSecret) {
      this.host.setFallbackTokens(tokens);
    } else {
      this.host.setFallbackTokens(undefined);
    }
    this.host.scheduleSave();
  }

  async connect(options: { manual?: boolean } = {}): Promise<void> {
    if (this.connecting) throw new Error("Authentication is already in progress.");
    const clientId = this.host.settings.oauthClientId.trim();
    const clientSecret = this.host.settings.oauthClientSecret.trim();
    if (!clientId) {
      throw new Error("Set your Google OAuth Client ID in the plugin settings first.");
    }

    this.connecting = true;
    try {
      const verifier = randomToken(32);
      const challenge = await sha256Base64Url(verifier);
      const state = randomToken(16);
      const redirectUri = getRedirectUri(this.host.settings);
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: SCOPE,
        access_type: "offline",
        prompt: "consent",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
      });
      const authUrl = `${AUTH_ENDPOINT}?${params.toString()}`;

      if (options.manual || Platform.isMobile) {
        await this.runManualFlow(authUrl, clientId, clientSecret, state, verifier, redirectUri);
      } else {
        const callback = await this.runLoopbackFlow(authUrl, redirectUri);
        if (callback.state !== state) {
          throw new Error("OAuth state mismatch. Please try connecting again.");
        }
        await this.finishAuthorization(
          callback.code,
          clientId,
          clientSecret,
          verifier,
          redirectUri
        );
      }
    } catch (error) {
      if (this.host.getPendingAuth()) {
        this.host.setPendingAuth(undefined);
        this.host.scheduleSave();
      }
      throw error;
    } finally {
      this.connecting = false;
    }
  }

  private async finishAuthorization(
    code: string,
    clientId: string,
    clientSecret: string,
    verifier: string,
    redirectUri: string
  ): Promise<void> {
    const tokens = await this.exchangeCode(code, clientId, clientSecret, verifier, redirectUri);
    await this.persistTokens(tokens);
    this.host.setPendingAuth(undefined);
    this.host.scheduleSave();
    new Notice("Connected to Google Calendar.");
    this.host.onAuthenticationChanged();
    this.host.onAuthenticated();
  }

  private async exchangeCode(
    code: string,
    clientId: string,
    clientSecret: string,
    verifier: string,
    redirectUri: string
  ): Promise<StoredTokens> {
    const params = new URLSearchParams({
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    });
    if (clientSecret) params.set("client_secret", clientSecret);
    const body = params.toString();

    let response;
    try {
      response = await requestUrl({
        url: TOKEN_ENDPOINT,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        throw: false,
      });
    } catch (error) {
      throw new Error(`Network error while contacting Google: ${error instanceof Error ? error.message : String(error)}`);
    }

    let json: any = undefined;
    try {
      json = JSON.parse(response.text);
    } catch {
      // handled below
    }
    if (response.status >= 400 || !json?.access_token) {
      const description = json?.error_description || json?.error || Logger.safeBody(response.text);
      if (/client_secret/i.test(String(description))) {
        throw new Error(
          "Google requires your OAuth Client Secret. Paste it into Settings → Google Calendar Sync Plus → OAuth Client Secret, then connect again."
        );
      }
      throw new Error(`Google token exchange failed (${response.status}): ${description}`);
    }
    if (!json.refresh_token) {
      throw new Error(
        "Google did not return a refresh token. Revoke this app's access in your Google account settings and connect again."
      );
    }
    return {
      access_token: json.access_token,
      refresh_token: json.refresh_token,
      expires_at: Date.now() + (Number(json.expires_in) || 3600) * 1000,
      token_type: json.token_type,
      scope: json.scope,
      obtained_at: Date.now(),
    };
  }

  private async runManualFlow(
    authUrl: string,
    clientId: string,
    clientSecret: string,
    state: string,
    verifier: string,
    redirectUri: string
  ): Promise<void> {
    const pending: PendingAuth = {
      state,
      verifier,
      redirectUri,
      clientId,
      createdAt: Date.now(),
    };
    this.host.setPendingAuth(pending);
    this.host.scheduleSave();
    await this.openExternal(authUrl);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const modal = new PasteCallbackModal(this.host.app, async (input) => {
        const callback = parseCallbackInput(input);
        if (callback.error) throw new Error(`Google authorization failed: ${callback.error}`);
        if (!callback.code) throw new Error("No authorization code found in the pasted URL.");
        if (!callback.state || callback.state !== state) {
          throw new Error("The state parameter does not match this authorization request.");
        }
        await this.finishAuthorization(
          callback.code,
          clientId,
          clientSecret,
          verifier,
          redirectUri
        );
      });
      this.activeModal = modal;
      modal.onClosed = () => {
        this.activeModal = null;
        if (!settled) {
          settled = true;
          reject(new Error("Authentication was cancelled."));
        }
      };
      // Resolve only after finishAuthorization succeeds and modal closes itself.
      const originalSubmit = modal.onSubmit;
      modal.onSubmit = async (input: string) => {
        await originalSubmit(input);
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      modal.open();
    });
  }

  private async runLoopbackFlow(
    authUrl: string,
    redirectUri: string
  ): Promise<{ code: string; state: string | null }> {
    let http: any;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      http = require("http");
    } catch {
      throw new Error("Local OAuth callback server is unavailable on this platform.");
    }

    const port = this.host.settings.oauthRedirectPort;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: number | null = null;
      const server = http.createServer((req: any, res: any) => {
        try {
          const url = new URL(req.url, `http://127.0.0.1:${port}`);
          if (url.pathname !== "/oauth/callback") {
            res.writeHead(404, { "Content-Type": "text/plain" });
            res.end("Not found");
            return;
          }
          const error = url.searchParams.get("error");
          if (error) {
            this.writeHtml(res, 400, "Authentication failed", `Google returned: ${escapeHtml(error)}`);
            finish(() => reject(new Error(`Google authorization failed: ${error}`)));
            return;
          }
          const code = url.searchParams.get("code");
          const state = url.searchParams.get("state");
          if (!code) {
            this.writeHtml(res, 400, "Authentication failed", "Missing authorization code.");
            finish(() => reject(new Error("Missing authorization code in callback.")));
            return;
          }
          this.writeHtml(
            res,
            200,
            "Authentication complete",
            "You can close this tab and return to Obsidian."
          );
          finish(() => resolve({ code, state }));
        } catch (error) {
          this.writeHtml(res, 500, "Authentication error", "Internal callback error.");
          finish(() => reject(error instanceof Error ? error : new Error(String(error))));
        }
      });
      this.activeServer = server;

      const finish = (action: () => void) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        this.activeServer = null;
        try {
          server.close();
        } catch {
          // ignore
        }
        action();
      };

      server.once("error", (error: any) => {
        const message =
          error?.code === "EADDRINUSE"
            ? `Port ${port} is already in use. Change the OAuth redirect port in settings or close the app using it.`
            : `Could not start local OAuth callback server: ${error?.message || String(error)}`;
        finish(() => reject(new Error(message)));
      });

      timer = window.setTimeout(() => {
        finish(() => reject(new Error("Authentication timed out.")));
      }, 5 * 60 * 1000);

      server.listen(port, "127.0.0.1", () => {
        this.host.logger.debug(`OAuth callback server listening on ${redirectUri}`);
        this.openExternal(authUrl).catch((error) => {
          finish(() => reject(error instanceof Error ? error : new Error(String(error))));
        });
      });
    });
  }

  private writeHtml(res: any, status: number, title: string, message: string): void {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>` +
        `<body style="font-family:system-ui,sans-serif;padding:2rem;line-height:1.5">` +
        `<h1>${escapeHtml(title)}</h1><p>${message}</p></body></html>`
    );
  }

  private async openExternal(url: string): Promise<void> {
    try {
      // Electron is available on desktop Obsidian.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const electron = require("electron");
      if (electron?.shell?.openExternal) {
        await electron.shell.openExternal(url);
        return;
      }
    } catch {
      // Fall through to window.open.
    }
    const opened = window.open(url, "_blank");
    if (!opened) {
      throw new Error("Could not open the browser. Check popup blockers and try again.");
    }
  }

  async getAccessToken(): Promise<string> {
    if (!this.tokens?.refresh_token) throw new Error("Not connected to Google Calendar.");
    if (this.tokens.access_token && this.tokens.expires_at > Date.now() + 60_000) {
      return this.tokens.access_token;
    }
    const refreshed = await this.refreshAccessToken();
    return refreshed.access_token;
  }

  async forceRefresh(): Promise<string> {
    const refreshed = await this.refreshAccessToken();
    return refreshed.access_token;
  }

  private async refreshAccessToken(): Promise<StoredTokens> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.doRefresh().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  private async doRefresh(): Promise<StoredTokens> {
    const current = this.tokens;
    if (!current?.refresh_token) throw new Error("Not connected to Google Calendar.");
    const clientId = this.host.settings.oauthClientId.trim();
    if (!clientId) throw new Error("Google OAuth Client ID is missing.");

    const clientSecret = this.host.settings.oauthClientSecret.trim();
    const params = new URLSearchParams({
      client_id: clientId,
      refresh_token: current.refresh_token,
      grant_type: "refresh_token",
    });
    if (clientSecret) params.set("client_secret", clientSecret);
    const body = params.toString();

    let response;
    try {
      response = await requestUrl({
        url: TOKEN_ENDPOINT,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        throw: false,
      });
    } catch (error) {
      throw new Error(`Network error while refreshing token: ${error instanceof Error ? error.message : String(error)}`);
    }

    let json: any = undefined;
    try {
      json = JSON.parse(response.text);
    } catch {
      // handled below
    }
    if (response.status >= 400 || !json?.access_token) {
      const errorCode = json?.error;
      if (response.status === 400 && (errorCode === "invalid_grant" || errorCode === "invalid_client")) {
        await this.persistTokens(null);
        this.host.onAuthenticationChanged();
        throw new Error("Google authorization expired. Please reconnect in plugin settings.");
      }
      const description =
        json?.error_description || json?.error || Logger.safeBody(response.text);
      if (/client_secret/i.test(String(description))) {
        throw new Error(
          "Google requires your OAuth Client Secret to refresh tokens. Add it in plugin settings and reconnect."
        );
      }
      throw new Error(`Token refresh failed (${response.status}): ${description}`);
    }

    const next: StoredTokens = {
      access_token: json.access_token,
      refresh_token: json.refresh_token || current.refresh_token,
      expires_at: Date.now() + (Number(json.expires_in) || 3600) * 1000,
      token_type: json.token_type || current.token_type,
      scope: json.scope || current.scope,
      obtained_at: current.obtained_at || Date.now(),
    };
    await this.persistTokens(next);
    return next;
  }

  async disconnect(): Promise<void> {
    const token = this.tokens?.refresh_token || this.tokens?.access_token;
    if (token) {
      try {
        await requestUrl({
          url: `${REVOKE_ENDPOINT}?token=${encodeURIComponent(token)}`,
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "",
          throw: false,
        });
      } catch (error) {
        this.host.logger.warn("Token revocation request failed", error);
      }
    }
    await this.persistTokens(null);
    this.host.setPendingAuth(undefined);
    this.host.scheduleSave();
    this.host.onAuthenticationChanged();
  }

  stop(): void {
    if (this.activeServer) {
      try {
        this.activeServer.close();
      } catch {
        // ignore
      }
      this.activeServer = null;
    }
    if (this.activeModal) {
      try {
        this.activeModal.close();
      } catch {
        // ignore
      }
      this.activeModal = null;
    }
  }
}

export function parseCallbackInput(input: string): {
  code?: string;
  state?: string;
  error?: string;
} {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Paste the full URL from your browser's address bar.");
  let url: URL;
  try {
    if (trimmed.includes("://")) {
      url = new URL(trimmed);
    } else {
      const query = trimmed.startsWith("?") ? trimmed.slice(1) : trimmed;
      url = new URL(`http://localhost/?${query}`);
    }
  } catch {
    throw new Error("That does not look like a valid callback URL.");
  }
  return {
    code: url.searchParams.get("code") || undefined,
    state: url.searchParams.get("state") || undefined,
    error: url.searchParams.get("error") || undefined,
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

class PasteCallbackModal extends Modal {
  onSubmit: (input: string) => Promise<void>;
  onClosed?: () => void;
  private textarea!: HTMLTextAreaElement;
  private errorEl!: HTMLElement;
  private submitting = false;

  constructor(app: App, onSubmit: (input: string) => Promise<void>) {
    super(app);
    this.onSubmit = onSubmit;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Complete Google sign-in" });
    contentEl.createEl("p", {
      text:
        "After approving access, your browser will redirect to a localhost URL that may fail to load. " +
        "Copy the complete URL from the address bar and paste it below.",
    });
    this.textarea = contentEl.createEl("textarea", {
      attr: {
        placeholder: "http://127.0.0.1:42813/oauth/callback?code=...&state=...",
        rows: "4",
        style: "width: 100%; font-family: var(--font-monospace);",
      },
    });
    this.errorEl = contentEl.createEl("p", { cls: "mod-warning" });
    const submit = new Setting(contentEl).addButton((button) =>
      button.setButtonText("Complete connection").setCta().onClick(async () => {
        if (this.submitting) return;
        this.errorEl.setText("");
        this.submitting = true;
        try {
          await this.onSubmit(this.textarea.value);
          this.close();
        } catch (error) {
          this.errorEl.setText(error instanceof Error ? error.message : String(error));
        } finally {
          this.submitting = false;
        }
      })
    );
    submit.settingEl.style.justifyContent = "flex-end";
  }

  onClose(): void {
    this.contentEl.empty();
    this.onClosed?.();
  }
}
