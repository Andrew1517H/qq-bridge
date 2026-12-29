# OneBot group archive integration

Status: **unit/mock-verified; live QQ traffic still needs the checklist below.** The integration is receive-only and never sends messages through OneBot.

## Architecture

```
QQ group --OneBot v11 events--> OneBot archive adapter
  --SQLite messages + SHA-256 media--> archive service (receive-only)
official QQ group @ --> DSH plugin -> agent.inject(read-only entries) + followup(current request) -> official bot API reply
```

- The adapter, OneBot client and archive service expose no send API; `send_group_msg` is not implemented.
- OneBot events never start DSH turns. Triggering remains the official QQ bot's job.
- Official group events carry `group_openid`, which is different from the numeric OneBot `group_id`. Map them in settings: one line `officialGroupOpenid=OneBotNumericGroupId` per group.
- On an @ in a mapped group, `QqBridge.runTurnOnce()` resolves the mapping, then injects each archived member message as its own `agent.inject({ role: 'user', source: { kind: 'qq-group-archive', messageId, seq, timestamp } })` context message in chronological order. Static workspace/format/attachment/outbound rules are injected once per new conversation (`agent.inject`, source kind `qq-bridge-context`); later turns only send the current route and request. The only real user message is `agent.followup({ source: { kind: 'user' }, content: currentRequest })`, which contains workspace boundaries, route and format rules, and the current request but no archive text. source carries only locator fields; group id/sender id/types/raw stay in the database.
- Entries are compact: `[YYYY-MM-DD HH:MM] nickname (#senderId): text`, `↪ nickname (#msgId): ...` replies, `[image attachments/archive/...]` media. Read-only and field semantics are explained once in the prompt/workspace note. New sessions, rotations, evicted cursors and `compaction/summary` re-anchor a bounded 50-message seed window; later turns inject only newer messages. The current official request's NowLuma archive echo (latest matching text/time within 10 minutes) is suppressed for that turn only; older identical messages stay available. The archive service also records groups seen on events even when they are outside `groups` (and can refresh joined groups through OneBot `get_group_list`), so the settings page can allow a newly joined group with one click. Self and official-bot messages are stored with origin marks, excluded by default, and shown as `[self]`/`[official-bot]` only in explicit `qq_history` queries. Media paths are workspace-relative and materialized on demand under `attachments/archive/`.
- With `perChatWorkspace`, mapped history is refreshed at `<workspace>/<chatHistoryDir>/group-<OneBotGroupId>.md` (default `chatHistoryDir: chat-history/onebot`; up to `historyLimit`, default 500, member messages by default). Legacy `chat-history/llbot/` files are not deleted. Incoming official-bot images/files are materialized under `attachments/incoming/`; `attachments/manifest.jsonl` records source/message id/name/MIME/size/SHA-256/status and origin in the private workspace only.
- `/new` rotates the chat's DSH session; the OneBot archive is shared group memory and is not cleared by `/new`.

## Configuration

Settings page **Settings → QQ 接入 → OneBot 群归档** edits `onebot` (legacy config key `llbot` and legacy settings file `llbot-settings.json` are still read; saving writes `onebot-settings.json` and mirrors the legacy file for rollback).

- `enabled`, `apiBase` (default `http://127.0.0.1:3000`), `wsUrl` (default `ws://127.0.0.1:3001`), `accessTokenRef` (default `LLBOT_ACCESS_TOKEN`, legacy credential name kept).
- `groups`: numeric OneBot group ids to archive (empty = none, `*` = all); `users`: optional QQ ids (empty / `*` = all).
- `ignoreUserIds` / `ignoreSenders` (aliases, merged; top-level `ignoreSenders` also merged): noise sender QQ uid / openid / UIN values, never nicknames. `officialBotIds` marks official bot account ids as `origin=official-bot`; `self` (`self_id` / `message_sent`) and official-bot messages are still archived and deduplicated by group+message id, preserved with raw, and excluded from context by default (`ignoreSelf=true`); false opts back into injecting them.
- `triggerWords`: noise checks use a copy with leading @ mentions aimed at configured bot ids stripped; messages whose remaining text is empty or consists only of these words are skipped. A message with real body text archives with its @ targets preserved for display/history/context.
- `messageTypes`: `text / image / sticker / record / video / file / forward / other`. `face`, `mface`, `marketface` classify as `sticker`; `markdown` classifies as `text`; unknown rich segments become `other` and retain a safe readable placeholder instead of disappearing.
- `groupMap`: official openid -> OneBot numeric group id, one `openid=group` per line. `context`: `limit` (default 50 seed window), `maxChars` (12000), `includeMediaPaths` (true). `historyLimit`: 500. `maxMediaBytes`: 20 MiB.
- `sharedWorkspacePath` (plugin top-level): optional **writable** cross-group task/asset shared directory, explicitly non-private. Templates and relative paths are resolved by the path layer; configuration loading rejects overlap/containment with `workspaceRoot` or `dshHome`, filesystem roots and relative dot paths with an explicit error. Resolved absolute paths then still pass tenancy validation. Each turn routes `private` by default: shared is read-only reference and guards deny shared writes; only explicit cross-group/shared intent routes `shared`. Another chat's private workspace and `dshHome` are always rejected. Chat logs, `people.md`, `records/`, `attachments/` and private data are never written to shared, and `qq_history` queries only the current mapped group's database.
- `dataDir` (legacy alias): empty defaults to top-level `archiveDir` (`${DATA_ROOT}/onebot`), but an existing legacy `legacyArchiveDir` (`${DATA_ROOT}/llbot`) directory is reused with its `messages.sqlite` when the canonical default directory does not exist. Top-level `archiveDir` wins when explicitly configured; old `settings.dataDir` still works when `archiveDir` is not explicitly set.

### Path configuration

The DSH plugin resolves all paths through `src/plugin/paths.ts`. Top-level fields: `dshHome`, `instanceRoot`, `dataRoot`, `settingsFile`, `legacySettingsFile`, `stateFile`, `archiveDir`, `legacyArchiveDir`, `mediaDir`, `workspacePath`, `workspaceRoot`, `workspaceTemplateDir`, `sharedWorkspacePath`, and `chatHistoryDir` (relative inside each chat workspace). Built-in defaults are only placeholders/relative subpaths (`${dshHome}/qq-bridge`, `${dataRoot}/state.json`, `${instanceRoot}/workspaces`, ...); no machine path is compiled in.

Supported placeholders: `${dshHome}`, `${home}`, `${configDir}`, `${instanceRoot}` and other path-field names, plus upper-case aliases such as `${DSH_HOME}`, `${INSTANCE_ROOT}`, `${DATA_ROOT}`, `${ARCHIVE_DIR}`, `${MEDIA_DIR}`, `${SHARED_WORKSPACE}`. `~` expands to home; relative values resolve against the instance config file's directory. Undefined variables, non-absolute/malformed/control-character paths, cycles and shared workspace overlap errors are reported clearly.

Instance-specific values live outside the repository: copy [instance.example.yaml](../instance.example.yaml) to `${DSH_HOME}/qq-bridge/instance.yaml` (`.yml`/`.json` also accepted), or set `QQ_BRIDGE_INSTANCE_CONFIG=/absolute/path/to/instance.yaml`. Priority for path fields: environment (`DSH_HOME`, `QQ_BRIDGE_INSTANCE_ROOT`/`INSTANCE_ROOT`) > instance file > profile config > safe defaults. Non-path keys in the instance file deep-merge over the profile. Edit the instance file without changing source; never commit a populated copy.

Deployment config is also external: copy [deploy.env.example](../deploy.env.example) outside the repo (default search `${DSH_HOME}/qq-bridge/deploy.env`; `DEPLOY_ENV` selects an explicit path). `PLUGIN_DIR` is required; `REPO_DIR`, `PACKAGE_NAME`, `DSH_HOME`, `DSH_SERVICE`, `BACKUP_DIR`, `STAGE_ROOT`, `RUN_TESTS`, `RESTART`, `PULL` are supported. Explicit environment variables override the file. The deploy script keeps test, backup, atomic swap, identity rename and restart-failure rollback behavior.

Media downloads accept only `http(s)` URLs (never local paths or `file://`), enforce byte limits while streaming, use a timeout, and store content-addressed files under the controlled media directory; untrusted file names are sanitized. Failed or remote-only media is recorded as such and never shown as a local path.

Safe reply streaming: attempts are tracked separately and never concatenated. No transient draft is sent before the turn ends. Segmentation is allowed only for a confirmed final reply from a single attempt with no tool call/retry; the caller sends the segments serially and their concatenation equals the final text exactly. Fast turns, stream-disabled turns, multi-attempt/tool/retry turns send one final reply.

## Server setup (example, placeholders only)

1. Configure the OneBot v11 implementation on the same host: forward WebSocket on `127.0.0.1:3001`, HTTP on `127.0.0.1:3000`, array message format, both bound to loopback (if bound to `0.0.0.0`, `::` or an empty host, require a token). Set the same access token on both listeners.
2. Store the access token in the DSH credential service under the reference name configured in `accessTokenRef` (legacy default `LLBOT_ACCESS_TOKEN`). Never put it in the repository or profile patch.
3. Run the readiness probe with env `ONEBOT_API_BASE` / `ONEBOT_WS_URL` / `ONEBOT_ACCESS_TOKEN` (legacy `LLBOT_*` env names also accepted):
   `node dist/cli/llbot-probe.js --group <group-id> --wait 30 --count 1` (legacy binary/script name; new aliases `onebot:probe` / `qq-bridge-onebot-probe`).
4. Open **Settings → QQ 接入 → OneBot 群归档**: enable, fill groups `*` or numeric ids, users (optional), ignore ids, trigger words (optional), message types, group map, context, and save. Confirm status shows running and `lastError` empty. Saving restarts only this archive service.
5. In the test group, send an @ to the official bot. Expected: the official bot replies once through the official API; the injected context entries are separate messages with `source.kind = qq-group-archive`, not `user`; the current request is the only `source.kind = user` message; the archive never sends anything.
6. Verify ignored official-bot messages, pure @ messages and trigger-only messages are counted as skipped (not archived, not injected), while an @ message with body text is archived with its @ targets preserved (names resolved when available). Check archive stats `seen / archived / skipped`, `lastEvent`, `lastContext`, and that the only real user message is the current request.
7. Optional mapping history: confirm `<workspace>/<chatHistoryDir>/group-<id>.md` (default `chat-history/onebot`) refreshes and old session logs remain searchable per workspace. Confirm shared-workspace operations are allowed and another chat's private workspace is rejected.
8. Verify the journal/logs contain no access token and that restarting the DSH service reconnects the OneBot WS and official bot.

## Live media/rich-text acceptance checklist (test group)

Send these and verify the corresponding archive/context entry:

- plain text; mixed text + image; image only; sticker; face / mface / marketface; markdown rich text; record; video; file; forward (node summary); reply quote; unknown rich segment (json/xml/ark).
- Expected: each message has one independent entry with read-only marker, metadata, type, readable body or placeholder, reply reference, and for stored media a local safe path; failed/oversize/timeout/remote-only media shows a readable failure/remote-only note and never a local path; unknown segments are not silently dropped.
- Oversize media, HTTP error, stream over-limit and timeout must archive the message with a failed media record rather than crashing; path traversal/file-name tricks must remain inside the media directory.
- Official bot's own replies must not be archived when its QQ id is configured / `message_sent`; pure @ and trigger-only messages must not appear in archive or context; @ with body must keep both body text and @ target labels.

## Compatibility

- Old `llbot-settings.json`, old `llbot` config key, `LLBOT_ACCESS_TOKEN`, `${DATA_ROOT}/llbot` archive directory/DB, old workspace sessions, old `chat-history/llbot/` files and old package export `qq-bridge/llbot` remain supported. New names: `onebot` config key, `onebot-settings.json`, `setOneBotSettings`, `connectOneBot`/`stopOneBot`/`onebotSnapshot`, `OneBotArchiveService`, `OneBotArchiveAdapter`, `normalizeOneBotSettings`, `shouldArchiveOneBotMessage`, `resolveOneBotGroupId`; legacy aliases stay.
- Migration: copy old profile path values into the external instance file (placeholders as above), verify resolved paths (settings/state/archive/workspace/shared) and legacy fallback, deploy with the external `deploy.env`, and roll back by restoring `${PLUGIN_DIR}.pre-<timestamp>` plus the previous external config files. No archive data, settings, media, exports or sessions are moved or deleted automatically.
- Archive purge for pre-ignore-rule data: the core API also exposes `purgeByUserIds(userIds, groupIds?)` and `deleteMessage(groupId, messageId)` for optional administrative cleanup of old official-bot records; purging never re-ingests anything.
