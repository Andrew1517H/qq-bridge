# LLBot (LuckyLilliaBot / NTQQ) integration

Status: **prepared, not yet verified against a live QQ account.** LLBot (v9.2.2, headless) is installed on the server with `@luckylillia-dev/plugin-nt-protocol@1.3.2` and `@luckylillia-dev/plugin-onebot11@1.3.2`. The dedicated QQ account is still waiting for LuckyLillia's manual authorization review. Everything below that is marked *verified from source* comes from reading the installed plugin's source maps; end-to-end behavior must still be confirmed after login.

## Verified from the OneBot 11 plugin source

### Listener configuration

The plugin config is `{ connect: [...] }`. Each entry has `type`, `enable`, `name`, `token`, `messageFormat`, `reportSelfMessage`, `reportOfflineMessage`, `debug`, `filter`. Supported types:

| type | defaults | fields |
|---|---|---|
| `ws` (forward WebSocket, clients connect to LLBot) | `host 127.0.0.1`, `port 3001` | `host`, `port`, `heartInterval` |
| `http` (action API + SSE `/_events`) | `host 127.0.0.1`, `port 3000` | `host`, `port` |
| `ws-reverse` | none | `url`, `heartInterval` |
| `http-post` | none | `url`, `enableHeart`, `heartInterval` |

- `messageFormat: "array"` (default) is required for structured segments; `"string"` sends CQ-code strings.
- A listener bound to `0.0.0.0`, `::` or an empty host throws at startup unless `token` is set. Binding `127.0.0.1` is enough because LLBot and DSH run on the same host.
- `reportSelfMessage: true` makes the bot's own messages arrive as `post_type: "message_sent"`; our normalizer and adapter accept both `message` and `message_sent`.

### Authentication

- HTTP action: `POST http://<host>:<port>/<action>` with `Authorization: Bearer <token>` header, or `?access_token=<token>` query.
- Forward WebSocket: token is checked on the upgrade request via `Authorization: Bearer <token>` header or `?access_token=<token>` query. Do not send an application-level `{action:"auth"}` frame; it is not part of the protocol.
- Node's global `WebSocket` cannot set custom headers, so `buildWebSocketUrl()` appends `access_token` to the URL. Tokens must never be logged.
- Response shape: `{ status: "ok" | "failed", retcode: 0, data, message, wording, echo }`. Our client treats non-zero `retcode` or `status !== "ok"` as an error.

### Actions and segments

- Actions used by the adapter: `get_login_info`, `get_group_info`, `get_group_msg_history`, `get_msg`, `get_image`, `send_group_msg`, `delete_msg`, `set_group_whole_ban`.
- Inbound group message event: `group_id` (number), `message_id`, `message_seq`, `message` (segment array), `message_format`, `sender { user_id, nickname, card }`, `time` (unix seconds), `self_id`.
- Inbound segments: `text`, `at` (`qq` or `qq: "all"`), `face`, `reply` (`id`), `image` (`file`, `url`, `summary`, `subType`), `mface` (`emoji_package_id`, `emoji_id`, `key`, `summary`), `record`, `video`, `file`, `forward`, `markdown`; anything else is stored as `unknown`.
- Outbound segments used: `text`, `reply`, `image` and `mface`. `send_group_msg` body: `{ group_id, message: [{type, data}, ...], auto_escape, echo? }`.
- Outbound media (`image` / `record` / `video` / `file`) resolves `data.url || data.file` through LLBot's `uri2local`, which accepts `base64://...`, `file://...`, a local absolute path, `http(s)://...` and `data:` URLs. Since LLBot and this project share the host, sticker/image files are sent as `file://` URLs with `subType: 1` for stickers. Confirm on the live instance that `file://` works for its runtime user and permissions.
- `mface` send requires `emoji_package_id`, `emoji_id`, `key` and `summary` from a captured inbound market face; the sticker library stores these fields in `index.json` (`type: "mface"`). Never invent these values.

## Configuration on the server (after the QQ authorizes)

1. In LLBot WebUI → plugin settings → OneBot 11, enable two listeners:
   - `http`: host `127.0.0.1`, port `3000`, token `<random-long-token>`, message format `array`, report self message `true`.
   - `ws`: host `127.0.0.1`, port `3001`, same token, message format `array`, report self message `true`.
   Keep both on loopback; do not expose 3000/3001 to the public interface. Do not use `ws-reverse` for now (it would need a WebSocket server in this project).
2. Store the token only in a root-owned, mode-600 env file on the server, for example `/etc/qq-bridge/llbot.env`:
   ```bash
   LLBOT_API_BASE=http://127.0.0.1:3000
   LLBOT_WS_URL=ws://127.0.0.1:3001
   LLBOT_ACCESS_TOKEN=<token>
   QQ_BRIDGE_DATA_DIR=/var/lib/qq-bridge
   QQ_BRIDGE_GROUPS=<comma-separated group ids to archive, empty = all>
   ```
   Never paste the token into git, documentation, chat or logs.
3. Probe connectivity and login state:
   ```bash
   set -a; . /etc/qq-bridge/llbot.env; set +a
   node /opt/qq-bridge/dist/cli/llbot-probe.js --group <group-id> --wait 30 --count 1
   ```
   Expected: `login ok: user_id=...`; after sending a group message from another account, one `event: post_type=message ...` line. `--wait 0` checks HTTP only.
4. Run the archive daemon (phase 1; no auto-reply yet):
   ```bash
   set -a; . /etc/qq-bridge/llbot.env; set +a
   node /opt/qq-bridge/dist/cli/llbot-archive.js
   ```
   It downloads media immediately, stores rows in `<dataDir>/qq-bridge.sqlite`, files under `<dataDir>/media/<sha256[0:2]>/`, and logs one line per newly archived message. Run it under systemd (`Restart=always`, `EnvironmentFile=/etc/qq-bridge/llbot.env`) once verified, with the repository checkout at `/opt/qq-bridge`.

## Repository pieces already in place

- `src/adapters/onebot/client.ts`: HTTP action client, forward WS subscription with reconnect, `access_token` query auth for WS, Bearer header for HTTP.
- `src/adapters/llbot/normalize.ts`: LLBot/OneBot 11 event and segment normalization, including `message_sent`, stickers, market faces, replies, media.
- `src/adapters/llbot/adapter.ts`: `LlbotAdapter` — ingest + immediate media download + SQLite archive, `buildContext()`, `sendText()` (chunked), `sendImage()`, `sendSticker()`, whitelist.
- `src/core/`: SQLite archive, content-addressed media store, group context builder with character budget and image list, reply chunker, sticker library.
- `src/cli/llbot-probe.ts` and `src/cli/llbot-archive.ts`: readiness probe and archive daemon.
- `src/tests/`: 17 mocked tests covering normalizer, archive/context/media, stickers, update check, adapter send/ingest flow, WS URL auth and `message_sent` normalization. No live QQ test exists yet.

## Phase 2 — LLBot inside the DSH plugin (implemented, mocked tests only)

The plugin now embeds `LlbotTransport` (`src/plugin/llbot-transport.ts`) alongside the official QQ bot transport; both can run at the same time and are independent. UI: **Settings → QQ 接入 → LLBot 接入 (NTQQ / OneBot 11)**.

1. **Archive + sessions**: every message in an allowed group is archived (SQLite under `<dshHome>/qq-bridge/llbot/` by default, or `llbot.dataDir`). A triggered message becomes a normal `QqBridge.handleInbound()` turn for chat key `group:<group_id>` (session `qqbot-group-<group_id>`), so existing per-chat workspace, permission tiers, slash commands, streaming chunks, `[[img: path]]` outbound markers and the chat→session mapping continue to work unchanged. LLBot bypasses the official-bot openid allowlist/pairing; access is controlled by the LLBot group/user/type/trigger rules below.
2. **Trigger rules** (editable in the UI; saved to `<dshHome>/qq-bridge/llbot-settings.json`, not in the repo):
   - `groups`: allowed group ids; empty = no group is processed; `['*']` = all groups. Only allowed groups are archived and eligible.
   - `users`: allowed QQ user ids; empty or `['*']` = all users in allowed groups.
   - `triggers.onMention` (default on): a direct `@` of the bot's own QQ id (mentioning `@all` or another user does not fire).
   - `triggers.onReply` (default on): a reply segment whose archived target message was sent by the bot itself (`replySnapshot.userId === selfId`).
   - `triggers.onKeyword` + `keywords`: case-insensitive substring match in the message text (default off).
   - `triggers.onAll`: every message passing group/user/type rules fires (default off).
   - `triggers.messageTypes`: at least one selected content type must be present: `text`, `image`, `sticker` (image with `subType=1` or `mface`), `record`, `video`, `file`, `forward`, `other`. Default `text,image,sticker`.
   - `triggers.cooldownMs` (default 2000): minimum interval between two triggered turns in the same group.
   - Messages from the bot's own QQ id are always ignored for triggering (they are still archived if LLBot reports self messages).
3. **Context**: on a trigger the transport calls `buildContext(groupId, { limit, maxChars, includeMediaPaths, excludeMessageId: currentId })` so the transcript holds only earlier messages, then prepends it to the prompt as `promptContext`; the current message is appended separately with sender id and nickname. The transcript keeps chronological order, reply quotes, mention/face/sticker labels and stored media paths; older messages are dropped first when over budget. Stored images on the current message are passed to the existing attachment pipeline as DSH images (from local archive files, no re-download).
4. **Outbound**: `deliver()` routes LLBot turns to `LlbotAdapter.sendText()` (chunks up to `llbot.sendChunkLimit`, default 4000, reply segment on the first chunk). `[[img: path]]` markers go through the workspace path check and `LlbotAdapter.sendImage()` for images or `sendFile()` for other files; if a marker fails, the bot appends a short human-readable note as before. The transport stats count sent messages/files.
5. **Token**: stored only in the DSH credential service under `llbot.accessTokenRef` (default `LLBOT_ACCESS_TOKEN`); the UI token input is write-only and writes via `credentials.set`. The settings JSON holds no token. `LLBOT_ACCESS_TOKEN` can also come from the process environment, which the credential service overlays automatically.
6. **Lifecycle**: `bridge.connectLlbot()` starts on plugin activation when `llbot.enabled` (from Config or saved UI settings) and is restarted by saving settings in the UI; `bridge.disconnect()` stops both transports. Connection failures are surfaced in the LLBot status block (`lastError`) and in `/qq status`.

### Tests and remaining live checks

- Unit tests (22 total, mocked): normalization, content-type detection, every trigger condition/filter/cooldown, transport→inbound payload with context, archive/context/media, adapter ingest + send flow. `QqBridge` delivery routing and snapshot were smoke-tested with a stub transport; the UI syntax compiles, but no browser/host run of the new settings section exists yet.
- Must be verified live after LLBot login: full plugin boot with LLBot enabled (DSH host loads the new UI and transport), real `get_login_info`, real group events and self-message reporting, reply id/sequence matching for `onReply`, `file://` outbound images/files and mface stickers, image attachment conversion into DSH, permission tiers on numeric group/user keys, and restart/reconnect behavior.
- Operator notes: after changing LLBot listeners or token, save in the UI (or restart dsh-qq). Bind both LLBot listeners to `127.0.0.1`; never expose them publicly. If you want a message to fire without a mention (testing), enable `onMention` off + `onKeyword` or temporarily `onAll`.

## Open questions to verify live

- Dedicated QQ can join the target group without restrictions; whether OneBot reports all messages or only @ events.
- Exact meaning of `reply` segment `id` (message id vs sequence) for quoting; current code tries message id then seq.
- Whether `file://` outbound images and `mface` work with our files/permissions, and whether `subType: 1` is sufficient for stickers.
- Media URL lifetime and size limits; the adapter downloads on receipt with a default 20 MiB cap (`QQ_BRIDGE_MAX_MEDIA_MB` overrides).
- Rate limits for long split replies (adapter sleeps 300 ms between chunks).
