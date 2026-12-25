import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type GoogleCalendarSyncPlusPlugin from "./main";
import { getRedirectUri } from "./auth/authManager";
import { setTaskIdHidingEnabled } from "./ui/taskIdExtension";

export class GoogleCalendarSyncPlusSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: GoogleCalendarSyncPlusPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    const plugin = this.plugin;
    const settings = plugin.settings;
    containerEl.empty();
    containerEl.addClass("gcal-sync-plus-settings");

    containerEl.createEl("h2", { text: "Google Calendar Sync Plus" });

    // Connection
    containerEl.createEl("h3", { text: "Google account" });
    const statusEl = containerEl.createEl("div", { cls: "gcal-sync-plus-connection-status" });
    const connected = plugin.authManager.isAuthenticated();
    statusEl.setText(connected ? "Status: Connected" : "Status: Not connected");
    statusEl.toggleClass("is-connected", connected);

    const redirectSetting = new Setting(containerEl)
      .setName("OAuth redirect URI")
      .setDesc("Add this exact URI to your Google Cloud OAuth client (application type: Desktop app).");
    const redirectCode = redirectSetting.descEl.createEl("code", {
      text: getRedirectUri(settings),
      cls: "gcal-sync-plus-code-block",
    });
    redirectSetting.addButton((button) =>
      button.setButtonText("Copy").onClick(async () => {
        await copyText(getRedirectUri(settings));
        new Notice("Callback URL copied.");
      })
    );

    new Setting(containerEl)
      .setName("OAuth Client ID")
      .setDesc("Client ID from Google Cloud Console.")
      .addText((text) => {
        text
          .setPlaceholder("xxxxx.apps.googleusercontent.com")
          .setValue(settings.oauthClientId)
          .onChange(async (value) => {
            settings.oauthClientId = value.trim();
            await plugin.saveSettings();
          });
        text.inputEl.style.width = "100%";
      });

    new Setting(containerEl)
      .setName("OAuth Client Secret")
      .setDesc(
        "Google's token endpoint currently requires this for Desktop app clients, even with PKCE. " +
          "Stored only in this vault's plugin data and sent only to Google's token endpoint."
      )
      .addText((text) => {
        text
          .setPlaceholder("GOCSPX-...")
          .setValue(settings.oauthClientSecret)
          .onChange(async (value) => {
            settings.oauthClientSecret = value.trim();
            await plugin.saveSettings();
          });
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "off";
        text.inputEl.style.width = "100%";
      });

    new Setting(containerEl)
      .setName("Local callback port")
      .setDesc("Port used for the desktop OAuth callback (default 42813). Must match the redirect URI above.")
      .addText((text) => {
        text.setValue(String(settings.oauthRedirectPort)).onChange(async (value) => {
          const parsed = Number(value);
          if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 65535) return;
          settings.oauthRedirectPort = Math.round(parsed);
          redirectCode.setText(getRedirectUri(settings));
          await plugin.saveSettings();
        });
        text.inputEl.type = "number";
      });

    const accountButtons = new Setting(containerEl)
      .setName("Connection")
      .setDesc("Desktop opens a browser and catches the callback automatically. Mobile uses a paste-the-URL step.");
    if (!connected) {
      accountButtons.addButton((button) =>
        button
          .setButtonText("Connect")
          .setCta()
          .onClick(async () => {
            await plugin.connectGoogle(false);
          })
      );
    } else {
      accountButtons.addButton((button) =>
        button
          .setButtonText("Reconnect")
          .onClick(async () => {
            await plugin.connectGoogle(false);
          })
      );
      accountButtons.addButton((button) =>
        button
          .setButtonText("Disconnect")
          .setWarning()
          .onClick(async () => {
            await plugin.disconnectGoogle();
            this.display();
          })
      );
    }
    accountButtons.addButton((button) =>
      button.setButtonText("Paste callback URL").onClick(async () => {
        await plugin.connectGoogle(true);
      })
    );

    const help = containerEl.createEl("details", { cls: "gcal-sync-plus-help" });
    help.createEl("summary", { text: "How to create your Google OAuth client" });
    const ol = help.createEl("ol");
    const items = [
      "Open Google Cloud Console and create or select a project.",
      "Enable the Google Calendar API.",
      "Go to Credentials → Create credentials → OAuth client ID.",
      "Choose Desktop app, then add the redirect URI shown above.",
      "Copy the Client ID and Client Secret into the fields above. Google currently requires the client secret for Desktop app token exchanges, even with PKCE.",
      "If the app is in Testing mode, add your Google account as a test user.",
    ];
    for (const item of items) ol.createEl("li", { text: item });

    // Sync settings
    containerEl.createEl("h3", { text: "Sync" });
    new Setting(containerEl)
      .setName("Enable sync")
      .setDesc("Sync dashed tasks with a valid 📅 date (and required hashtag, if set) to Google Calendar.")
      .addToggle((toggle) =>
        toggle.setValue(settings.syncEnabled).onChange(async (value) => {
          settings.syncEnabled = value;
          await plugin.saveSettings();
          plugin.handleSyncEnabledChanged();
        })
      );

    new Setting(containerEl)
      .setName("Automatic sync interval (minutes)")
      .setDesc("Periodic calendar check and retry. Set to 0 to disable. Local edits still sync immediately.")
      .addText((text) => {
        text.setValue(String(settings.autoSyncIntervalMinutes)).onChange(async (value) => {
          const parsed = Number(value);
          if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1440) return;
          settings.autoSyncIntervalMinutes = Math.round(parsed);
          await plugin.saveSettings();
          plugin.restartPeriodicSync();
        });
        text.inputEl.type = "number";
      });

    new Setting(containerEl)
      .setName("Included folders or files")
      .setDesc("One path per line. Leave empty to scan the whole vault.")
      .addTextArea((text) => {
        text
          .setPlaceholder("Inbox\nProjects/Work.md")
          .setValue(settings.includeFolders.join("\n"))
          .onChange(async (value) => {
            settings.includeFolders = value
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean);
            await plugin.saveSettings();
            plugin.handleIncludeFoldersChanged();
          });
        text.inputEl.rows = 4;
      });

    new Setting(containerEl)
      .setName("Required hashtag")
      .setDesc(
        "Only sync tasks containing this hashtag, e.g. #gcal. Leave empty to sync every dated task."
      )
      .addText((text) => {
        text
          .setPlaceholder("#gcal")
          .setValue(settings.requiredTag)
          .onChange(async (value) => {
            settings.requiredTag = value.trim();
            await plugin.saveSettings();
            plugin.handleRequiredTagChanged();
          });
      });

    new Setting(containerEl)
      .setName("Default reminder (minutes)")
      .setDesc("Used when a task has no 🔔 marker. Set to 0 for no reminder. Changing this updates existing events.")
      .addText((text) => {
        text.setValue(String(settings.defaultReminderMinutes)).onChange(async (value) => {
          const parsed = Number(value);
          if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10080) return;
          settings.defaultReminderMinutes = Math.round(parsed);
          await plugin.saveSettings();
          plugin.handleSyncConfigChanged();
        });
        text.inputEl.type = "number";
      });

    new Setting(containerEl)
      .setName("Default event duration (minutes)")
      .setDesc("Used for timed tasks that have ⏰ but no ➡️ end time.")
      .addText((text) => {
        text.setValue(String(settings.defaultDurationMinutes)).onChange(async (value) => {
          const parsed = Number(value);
          if (!Number.isFinite(parsed) || parsed < 1 || parsed > 1440) return;
          settings.defaultDurationMinutes = Math.round(parsed);
          await plugin.saveSettings();
          plugin.handleDefaultDurationChanged();
        });
        text.inputEl.type = "number";
      });

    new Setting(containerEl)
      .setName("Apply changes made in Google Calendar")
      .setDesc("Three-way merge remote title/time/reminder edits back into the task line.")
      .addToggle((toggle) =>
        toggle.setValue(settings.applyRemoteChanges).onChange(async (value) => {
          settings.applyRemoteChanges = value;
          await plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Conflict policy")
      .setDesc("Which side wins when the same field is changed locally and remotely.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("local", "Local task wins")
          .addOption("remote", "Google Calendar wins")
          .setValue(settings.conflictPolicy)
          .onChange(async (value) => {
            settings.conflictPolicy = value === "remote" ? "remote" : "local";
            await plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Recreate events deleted in Google Calendar")
      .setDesc("Off: an event deleted in Google Calendar is unlinked until the task changes. On: it is recreated on next sync.")
      .addToggle((toggle) =>
        toggle.setValue(settings.recreateMissingEvents).onChange(async (value) => {
          settings.recreateMissingEvents = value;
          await plugin.saveSettings();
          plugin.handleRecreateMissingChanged();
        })
      );

    new Setting(containerEl)
      .setName("Auto-assign task IDs")
      .setDesc("Adds hidden <!-- task-id: ... --> comments to incomplete tasks that match the sync filter.")
      .addToggle((toggle) =>
        toggle.setValue(settings.autoAssignTaskIds).onChange(async (value) => {
          settings.autoAssignTaskIds = value;
          await plugin.saveSettings();
          plugin.handleIdAssignmentChanged();
        })
      );

    new Setting(containerEl)
      .setName("Hide task IDs in editor")
      .setDesc(
        "Visually hides <!-- task-id: ... --> comments in the editor. IDs stay in the Markdown and continue to sync."
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.hideTaskIds).onChange(async (value) => {
          settings.hideTaskIds = value;
          setTaskIdHidingEnabled(value);
          await plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Parallel API requests")
      .setDesc("Maximum concurrent Google Calendar operations (1–8).")
      .addText((text) => {
        text.setValue(String(settings.concurrency)).onChange(async (value) => {
          const parsed = Number(value);
          if (!Number.isFinite(parsed) || parsed < 1 || parsed > 8) return;
          settings.concurrency = Math.round(parsed);
          await plugin.saveSettings();
          plugin.handleConcurrencyChanged();
        });
        text.inputEl.type = "number";
      });

    new Setting(containerEl)
      .setName("Debug logging")
      .setDesc("Write verbose diagnostics to the developer console. Tokens are never logged.")
      .addToggle((toggle) =>
        toggle.setValue(settings.debugLogging).onChange(async (value) => {
          settings.debugLogging = value;
          await plugin.saveSettings();
        })
      );

    // Actions
    containerEl.createEl("h3", { text: "Actions" });
    new Setting(containerEl)
      .setName("Sync now")
      .setDesc("Reconcile both sides and sync pending changes.")
      .addButton((button) =>
        button
          .setButtonText("Sync now")
          .setCta()
          .onClick(async () => {
            await plugin.runManualSync();
          })
      );

    new Setting(containerEl)
      .setName("Full calendar reconcile")
      .setDesc("Ignore the incremental cursor and compare every plugin event.")
      .addButton((button) =>
        button.setButtonText("Reconcile").onClick(async () => {
          await plugin.runReconcile();
        })
      );

    new Setting(containerEl)
      .setName("Rebuild local task index")
      .setDesc("Re-scan included notes without touching Google Calendar.")
      .addButton((button) =>
        button.setButtonText("Rebuild").onClick(async () => {
          await plugin.rebuildIndex();
        })
      );

    new Setting(containerEl)
      .setName("Clean up orphaned calendar events")
      .setDesc("Find plugin events whose task no longer exists (or is completed) and delete them after confirmation.")
      .addButton((button) =>
        button.setWarning().setButtonText("Find orphans").onClick(async () => {
          await plugin.cleanOrphanEvents();
        })
      );

    const stats = plugin.getDiagnosticsSummary();
    const statsEl = containerEl.createEl("pre", { cls: "gcal-sync-plus-stats" });
    statsEl.setText(stats);
  }
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const el = document.createElement("textarea");
    el.value = text;
    document.body.appendChild(el);
    el.select();
    document.execCommand("copy");
    document.body.removeChild(el);
  }
}
