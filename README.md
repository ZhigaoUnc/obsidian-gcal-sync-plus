# Google Calendar Sync Plus

A fast, incremental, two-way sync between dashed Obsidian tasks and Google Calendar. It is a clean-room TypeScript rewrite of the older `obsidian-gcal-sync` plugin, designed to be smaller, cheaper on the Calendar API, and safer with credentials.

- Plugin id: `gcal-sync-plus`
- Display name: Google Calendar Sync Plus
- Minimum Obsidian version: 1.5.0 (desktop and mobile; `app.secretStorage` is used when available)
- Dependencies: none at runtime (everything is bundled into `main.js`)

## What is different from the old plugin

| Area | Old plugin | This plugin |
| --- | --- | --- |
| OAuth | Embedded client ID + client secret, plus a Netlify token proxy | User-owned OAuth Client ID + Client Secret, authorization code + PKCE, direct token exchange with Google. No embedded credentials and no proxy. |
| Token storage | Fake local encryption keyed from the vault path | Obsidian `app.secretStorage` when available, with a clearly labelled fallback for older versions/platforms. Tokens are never logged. The user-supplied client secret stays in this vault's plugin data and is only sent to Google's token endpoint. |
| Task indexing | Full-vault parse with artificial delays, repeated on every task | Incremental per-file index with debounced `modify`, `create`, `delete` and `rename` handling. Initial load is batched and yields to the UI. |
| Calendar traffic | Full event scan per task | Incremental pull using `privateExtendedProperty=isObsidianTask=true` and `updatedMin` with a 2-minute overlap, plus a full reconcile on startup, daily, and on demand. |
| Concurrency | Per-task locks with races/waits | One serialized sync engine, bounded API concurrency (default 4), retries honoring `Retry-After`, and a token refresh that de-duplicates concurrent refreshes. |
| Conflicts | Implicit overwrite | Three-way field-level merge (`base` / `local` / `remote`). Non-overlapping edits both survive; true conflicts use the configured policy. |
| All-day events | `end.date === start.date` (invalid Google semantics) | Exclusive next-day `end.date`. Existing events from the old plugin are repaired automatically with one PATCH. |
| Time zones | Offset computed from today's date (breaks across DST) | Offset computed for the task's own date and time. |
| Timed tasks | Zero-length unless `➡️` was supplied | Configurable default duration; overnight end times roll to the next day. |
| Task IDs | Rewrote many tasks and lost metadata in places | IDs only added to incomplete, dated tasks. Existing ID comments are respected and hidden with a lightweight viewport-only editor decoration (toggle in settings). |
| Deletions | Incomplete cleanup, risky orphan repair | Task completion removes its event; remote deletion unlinks by default (optional recreate); orphan cleanup is an explicit, confirmed command. |

## Installation

### With BRAT

1. Install the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin in Obsidian.
2. Open BRAT settings → **Add Beta plugin**.
3. Enter `ZhigaoUnc/obsidian-gcal-sync-plus`.
4. Enable **Google Calendar Sync Plus** in Settings → Community plugins.

### From a release build

Copy these three files into your vault at `.obsidian/plugins/gcal-sync-plus/`:

```
main.js
manifest.json
styles.css
```

Then enable **Google Calendar Sync Plus** in Settings → Community plugins.

### From source

```bash
npm install
npm run build        # type-checks and writes main.js
npm test             # runs the pure-logic test suite
```

To try it directly in a vault, copy the build output as above or symlink the project folder into `.obsidian/plugins/gcal-sync-plus`.

## Google Cloud / OAuth setup

You need your own Google OAuth client. The plugin ships no credentials. Google's token endpoint currently requires the client secret for Desktop app clients even when PKCE is used, so enter both values from your own Google Cloud client.

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. Enable **Google Calendar API** under *APIs & Services → Library*.
3. Configure the OAuth consent screen. In **Testing** mode, add your Google account as a test user.
4. Go to *APIs & Services → Credentials → Create credentials → OAuth client ID*.
5. Choose **Desktop app**.
6. Add this authorized redirect URI (the port is configurable in plugin settings):
   `http://127.0.0.1:42813/oauth/callback`
7. Copy the **Client ID** and **Client Secret** into the plugin settings. The secret is stored locally in this vault's plugin data and sent only to Google's token endpoint.

Then click **Connect** in the plugin settings (or the ribbon/status-bar item). On desktop, Obsidian opens the browser and catches the callback on `127.0.0.1` using a temporary local HTTP server. On mobile, or if the callback cannot be received, use **Paste callback URL** and paste the final `http://127.0.0.1:42813/oauth/callback?code=...&state=...` URL after approving access.

The plugin requests only `https://www.googleapis.com/auth/calendar.events`.

> If you used the old plugin, disable/uninstall it before enabling this one so both do not sync the same tasks. Its `data.json` contains an exposed OAuth client secret; treat that secret as compromised: delete/rotate that OAuth client in Google Cloud Console and do not reuse it here.

## Task syntax

The task syntax is compatible with the old plugin and the Obsidian Tasks plugin (both emoji and Dataview inline-field formats):

```markdown
- [ ] Title 📅 YYYY-MM-DD ⏰ HH:MM ➡️ HH:MM 🔔 30m <!-- task-id: 16chars -->
- [ ] Title [due:: YYYY-MM-DD] #gcal <!-- task-id: 16chars -->
- [ ] Title (due:: YYYY-MM-DD) #gcal <!-- task-id: 16chars -->
```

- Dataview format: `[due:: YYYY-MM-DD]` or `(due:: YYYY-MM-DD)` is treated like `📅 YYYY-MM-DD`. Other Dataview fields (`[priority:: high]`, `[scheduled:: ...]`, `[completion:: ...]`, `[repeat:: ...]`, etc.) are preserved when a line is rewritten. Dataview lines with `⏰`, `➡️` or `🔔` emoji still support timed events and custom reminders.

- `-`, `*`, `+` bullets and nested indentation are supported.
- `📅 YYYY-MM-DD` is required. Tasks without a valid date are left untouched.
- If **Required hashtag** is set (for example `#gcal`), only tasks containing that exact hashtag (case-insensitive) are synced and assigned IDs; other tasks are left untouched.
- `⏰ HH:MM` makes a timed event. Without `➡️`, the event uses the configured default duration.
- `➡️ HH:MM` sets the end time. If it is earlier than or equal to the start time, the event ends on the next day.
- `🔔` accepts `m`, `h` or `d` (`🔔 30m`, `🔔 2h`, `🔔 1d`). `🔔 0m` explicitly disables reminders for that task. Without a marker, the default reminder setting is used. A default of `0` means no reminder.
- Tasks-plugin metadata such as `#tags`, `🛫`, `⏳`, `🔁`, `🆔`, `⛔`, `➕`, `⏩` and priorities is preserved when a task line is rewritten.
- Only incomplete, dated tasks that match the required hashtag (when set) get an ID comment. Completed tasks keep their existing ID so they can be cleaned up, and tasks inside code fences are ignored.
- Task ID comments are hidden in the editor by a viewport-only CodeMirror decoration, without modifying the file. The underlying Markdown always keeps them. Turn off **Hide task IDs in editor** in settings to make them visible again; changes apply immediately in open editors.

Example:

```markdown
- [ ] Team standup 📅 2026-12-25 ⏰ 09:00 ➡️ 09:15 🔔 5m #work
- [ ] Submit report 📅 2026-12-25 ⏰ 23:30 ➡️ 00:15 #work
- [ ] Holiday 📅 2026-12-25 🔔 0m
```

- All-day events are stored with an exclusive next-day end date.
- Completing a task (`- [x]`) deletes its linked calendar event. Un-completing it creates a new event.
- Deleting a task line or its whole note deletes the linked event (after a short debounce to avoid reacting to temporary edits).
- Renaming/moving a note updates stored link paths without recreating events.
- Editing a title, date, time, end time or reminder pushes the change to Google Calendar.
- Editing an event in Google Calendar merges back into the task line. If both sides changed the same field, the conflict policy decides the winner and a throttled notice is shown.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| OAuth Client ID | empty | Client ID from Google Cloud Console. |
| OAuth Client Secret | empty | Client secret from Google Cloud Console. Required by Google for Desktop app token exchanges, even with PKCE. Stored locally in plugin data. |
| Local callback port | `42813` | Loopback port for the desktop OAuth callback. Must match the redirect URI in Google Cloud. |
| Enable sync | on | Master switch. Turning it off stops local-to-remote and remote-to-local syncing. |
| Automatic sync interval | `5` min | Periodic incremental pull/push and retry. `0` disables the timer; local edits still sync immediately after the first reconcile. |
| Included folders or files | empty (whole vault) | One vault-relative folder or file path per line. |
| Required hashtag | empty | If set (e.g. `#gcal`), only tasks containing that tag are synced. Empty syncs every dated task. |
| Default reminder | `30` min | Used when a task has no `🔔` marker. `0` = none. |
| Default duration | `30` min | Used for timed tasks without `➡️`. Changing it PATCHes linked events for those tasks without rewriting task lines. |
| Apply changes made in Google Calendar | on | Merge remote edits back into task lines. Turn off to keep local state and push it back. |
| Conflict policy | Local wins | Winner when the same field changed on both sides (`local` or `remote`). |
| Recreate events deleted in Google Calendar | off | Off: a remote deletion unlinks the event and keeps the link metadata, to avoid immediately recreating it. On: recreate on the next sync. |
| Auto-assign task IDs | on | Adds `<!-- task-id: ... -->` to incomplete tasks that match the sync filter. |
| Hide task IDs in editor | on | Visually hides `<!-- task-id: ... -->` comments without changing the Markdown. Turn off to see the IDs in the editor. |
| Parallel API requests | `4` | Bounded concurrency (1–8). |
| Debug logging | off | Verbose console diagnostics. Tokens are never logged. |

### Behavior notes

- **First run / migration:** links from the old plugin are not imported. On the first full reconcile, events marked with `isObsidianTask=true` and a matching `obsidianTaskId` are adopted by their task ID, so existing events are reused instead of duplicated. Old-plugin events are also PATCHed once to repair their schema (including the all-day end-date bug).
- **Required hashtag:** matching is case-insensitive and exact (`#gcal` matches `#GCal` but not `#gcal/work`). Tasks without the tag do not receive IDs, are not pushed, and are not updated from Google Calendar. Removing the tag from an already linked task pauses sync for it and leaves its existing calendar event untouched; adding the tag back resumes sync.
- **Remote deletion:** with *Recreate* off, deleting an event in Google Calendar unlinks it (`eventId: null`, base = current local snapshot). The task stays linked in metadata for future edits: changing the task afterward (or enabling recreation) creates a new event.
- **Orphan events:** events marked `isObsidianTask=true` with no matching task are left alone during normal sync. Use **Clean up orphaned calendar events** to review and delete them explicitly.
- **Duplicates:** if Google Calendar holds multiple plugin events with the same task ID, the linked/newest one is kept and extras are deleted.
- **Full reconcile:** runs at startup, after 24 hours, and on `Sync now`/`Full reconcile`. Incremental polls request events updated since the last cursor minus 2 minutes and use `showDeleted=true` to observe cancellations.

## Commands and UI

- Ribbon icon and status bar item: click to sync or open the sync menu (Sync now, Full reconcile, Pause/Enable, Rebuild index, Clean orphans, Disconnect).
- Commands:
  - Sync with Google Calendar now
  - Full reconcile from Google Calendar
  - Connect to Google Calendar
  - Connect to Google Calendar (paste callback URL)
  - Disconnect from Google Calendar
  - Rebuild task index
  - Clean up orphaned calendar events
  - Copy diagnostics
- File context menu: **Sync tasks in this file**.
- Diagnostics summary (also in settings and on the clipboard): connection state, pending count, indexed/linked counts, included scope, required hashtag, last sync/full reconcile, last error, redirect URI. It contains no tokens or client secrets.

## Security and privacy

- No hardcoded OAuth client credentials and no third-party token broker. Requests go to `accounts.google.com` and `googleapis.com` only.
- PKCE (`S256`) authorization code flow. Google currently requires the user-supplied client secret at its token endpoint for Desktop app clients; it is kept in this vault's plugin data (`data.json`) and sent only to Google's token endpoint. Do not commit `data.json` to git.
- Refresh/access tokens are stored through Obsidian `app.secretStorage` when the API exists (`gcal-sync-plus-tokens`). On older Obsidian builds without `secretStorage`, tokens fall back to the plugin's `data.json`; enable Obsidian Sync/OS disk encryption accordingly. Clearing tokens sets the secret to an empty string.
- The OAuth callback server binds only to `127.0.0.1`, checks the `state` parameter, and closes after a single callback or a 5-minute timeout.
- `Disconnect` revokes the refresh token at Google and clears local tokens.
- Logging strips newlines and truncates API error bodies; tokens are never included.
- Access scope is limited to calendar events. Event contents are not sent anywhere except Google Calendar.

## Limitations

- Syncs the primary Google Calendar only.
- Syncs one popup reminder per task and does not read/write event descriptions, guests, colors, locations, or recurrence rules.
- Google Calendar is not an Obsidian plugin; all-day date/time values are mapped to the device's local time zone using the delta from the task's date, so travel across time zones can shift timed events.
- A remote edit made while Obsidian is offline is merged by field on the next sync; simultaneous edits to the same field are resolved by the conflict policy rather than a character-level merge.
- Due to Google Calendar API permissions, only events created by this plugin (private extended properties) are visible to the sync engine.

## Development

```bash
npm run dev          # watch mode (esbuild)
npm run typecheck    # tsc --noEmit --skipLibCheck
npm run build        # typecheck + production bundle -> main.js
npm test             # parser/time/merge/event-mapping/OAuth helper tests
```

Project layout:

```
src/
  main.ts                 plugin lifecycle, commands, UI wiring
  types.ts                settings, links, snapshots, plugin data schema
  settings.ts             settings tab
  auth/authManager.ts     PKCE OAuth, loopback/manual callback, token refresh/revoke
  calendar/client.ts      Calendar API client (retry, pagination, bounded concurrency)
  core/store.ts           debounced plugin data persistence
  core/logger.ts          safe logging
  tasks/parser.ts         task line parser/serializer and ID injection
  tasks/indexer.ts        per-file index, atomic rewrites, rename/delete handling
  sync/engine.ts          serialized sync engine and reconcile/merge loop
  sync/events.ts          task snapshot <-> Google Calendar event mapping
  sync/merge.ts           three-way snapshot merge
  ui/taskIdExtension.ts   viewport-only task ID hiding
  ui/modals.ts            confirmation modal
  utils/                  time/DST, IDs/PKCE helpers, concurrency, logging helpers
tests/
  core.test.ts            parser, time/DST, merge, event mapping, OAuth helper tests
  indexer.test.ts         fake-vault tests for ID injection, rewrites, rename/delete
  engine.test.ts          mock Calendar API tests for create/patch/merge/delete/repair
  obsidian-stub.ts        minimal runtime stub used only by Node tests
```

Plugin data stored in `data.json` (except tokens on modern Obsidian):

```jsonc
{
  "schemaVersion": 1,
  "settings": { /* table above */ },
  "links": {
    "<taskId>": {
      "eventId": "<google event id or null>",
      "filePath": "Projects/Work.md",
      "base": { /* last synchronized task snapshot */ },
      "updatedAt": 1766660000000
    }
  },
  "syncState": {
    "lastRemoteSyncAt": 1766660000000,
    "lastFullSyncAt": 1766660000000
  }
}
```

## License

MIT
