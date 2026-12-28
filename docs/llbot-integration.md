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

## Phase 2 — wiring LLBot into DSH sessions (design, not yet implemented)

1. **Session model**: one DSH session per QQ group (key `llbot-group-<group_id>`), separate from the existing official-bot `qqbot-*` sessions. Reuse the tenancy rules (owner/guest/readonly, per-chat workspace) so permissions stay the same.
2. **Trigger policy** (needs product decision): archive every whitelisted group message, but only start a model turn when the bot is `@`-mentioned, a user replies to a bot message, or an owner sends a slash command. Guard against loops by ignoring `message_sent` and bot ids.
3. **Context**: call `buildContext(groupId, { limit: 30, maxChars: 12000 })`; inject the transcript (with reply quotes, face/mention text, media labels) into the DSH prompt or expose it as a tool. Keep the image list as local paths so DSH vision can read them.
4. **Outbound**: split model replies with `sendText()` (≤4000 chars per message), convert `[[img: path]]` markers to `sendImage()` (workspace-bound path check), and expose a sticker command that calls `sendSticker()` with local `file://` or captured `mface` metadata.
5. **Transport**: start `LlbotAdapter` inside the DSH plugin (or as a separate process writing to the shared SQLite file) only when an explicit `llbot` config section is enabled; the official QQ bot path stays untouched when disabled.
6. **Acceptance gate after login**: probe shows login info and two distinct group events; archive DB has rows with media files; context contains reply quote and image path; a real group mention gets a split reply and a sticker; restart/reconnect works; group isolation holds; no token in logs.

## Open questions to verify live

- Dedicated QQ can join the target group without restrictions; whether OneBot reports all messages or only @ events.
- Exact meaning of `reply` segment `id` (message id vs sequence) for quoting; current code tries message id then seq.
- Whether `file://` outbound images and `mface` work with our files/permissions, and whether `subType: 1` is sufficient for stickers.
- Media URL lifetime and size limits; the adapter downloads on receipt with a default 20 MiB cap (`QQ_BRIDGE_MAX_MEDIA_MB` overrides).
- Rate limits for long split replies (adapter sleeps 300 ms between chunks).
