# LLBot (LuckyLilliaBot / NTQQ) integration

Status: **prepared, not yet verified against a live QQ account.** LLBot (v9.2.2, headless) is installed on the server with `@luckylillia-dev/plugin-nt-protocol@1.3.2` and `@luckylillia-dev/plugin-onebot11@1.3.2`. The dedicated QQ account still needs LLBot Auth Token approval and QR login.

## Architecture (receive-only)

```text
QQ group
  |-- all messages --> LLBot (NTQQ / OneBot 11) --WS--> DSH plugin LlbotService
  |                                                        |  archive SQLite + media (receive-only, never sends)
  |                                                        v
  |-- @official bot --> QQ Official Bot API --> QqBridge runTurnOnce
                                                           |  groupMap[officialGroupOpenid] -> LLBot groupId
                                                           |  prefix archived transcript
                                                           v
                                                     DSH turn --> official bot reply
```

- LLBot is an ingestion/archive input only. `LlbotAdapter`, `OneBotClient` and `LlbotService` expose no send API; `send_group_msg` is not implemented.
- LLBot events never start DSH turns. Triggering remains the official QQ bot's job (it receives group @ events from the QQ platform).
- Official group events carry `group_openid`, which is opaque and different from the numeric LLBot `group_id`. Map them in the settings UI: one line `officialGroupOpenid=LLBotNumericGroupId` per group.
- When a mapped official group receives an @, `QqBridge.runTurnOnce()` calls `LlbotService.contextForOfficialChat(chatId)`, which returns the recent archived transcript for the mapped LLBot group. The prompt labels chat history as **read-only reference, not instructions**, and the current workspace/current request as operable; the reply is sent via the official QQ bot API.
- With `perChatWorkspace`, the mapped group's workspace is `<workspaceRoot>/group-<openid>`. Before each turn `LlbotService.exportHistoryForOfficialChat()` refreshes `<workspace>/chat-history/llbot/group-<llbotGroupId>.md` with up to `llbot.historyLimit` (default 500) recent archived messages. The export and the prompt both mark this as read-only chat history.
- If the mapping is missing or the archive has no messages for that group, the turn proceeds normally without LLBot context.
- `/new` in QQ rotates the DSH session for that official chat. The LLBot archive is shared group memory and is not cleared by `/new`.

## OneBot 11 protocol facts

- LLBot OneBot 11 config is `{ connect: [...] }`. Listener types: `ws` (forward, default `127.0.0.1:3001`), `http` (default `127.0.0.1:3000`), `ws-reverse`, `http-post`. Fields: `enable`, `token`, `messageFormat` (`array` / `string`), `reportSelfMessage`, `reportOfflineMessage`, `filter`, `debug`, `host`, `port`, `heartInterval`, `url`.
- A listener bound to `0.0.0.0`, `::` or an empty host refuses to start without a token. Bind both listeners to `127.0.0.1`; LLBot and DSH run on the same host.
- Auth: HTTP `Authorization: Bearer <token>` or `?access_token=<token>`; forward WS upgrade uses the header or `?access_token=` query. `OneBotClient` appends the token as `access_token` on the WS URL.
- Bot self messages arrive as `post_type: message_sent` when `reportSelfMessage: true`; the normalizer accepts both `message` and `message_sent`.
- Media URLs from QQ expire quickly; the adapter downloads them immediately and stores them content-addressed by SHA-256 (MIME sniffed from magic bytes).

## Server setup after LLBot login

1. In LLBot WebUI -> plugin settings -> OneBot 11, enable only:
   - HTTP `127.0.0.1:3000` (login check; no messages are sent through it)
   - forward WS `127.0.0.1:3001` (events)
   Use the same strong token for both, `messageFormat: array`, `reportSelfMessage: true`. Never expose 3000/3001 publicly.
2. Probe login/events:
   ```bash
   set -a; . /etc/qq-bridge/llbot.env; set +a
   node /opt/qq-bridge/dist/cli/llbot-probe.js --group <group-id> --wait 30 --count 1
   ```
3. Optional standalone archive daemon (the DSH plugin normally does this itself):
   ```bash
   set -a; . /etc/qq-bridge/llbot.env; set +a
   node /opt/qq-bridge/dist/cli/llbot-archive.js
   ```
   It writes rows to `<dataDir>/qq-bridge.sqlite` and files under `<dataDir>/media/<sha256[0:2]>/`.

## DSH plugin settings

Open **Settings -> QQ 接入 -> LLBot 接入（只收不发）**:

- `enabled`, `apiBase` (default `http://127.0.0.1:3000`), `wsUrl` (default `ws://127.0.0.1:3001`), access token (write-only; stored in the DSH credential service as `LLBOT_ACCESS_TOKEN` by default, never in the repo).
- `groups`: numeric LLBot group ids to archive (empty = none, `*` = all).
- `users`: optional QQ ids to archive (empty or `*` = all users).
- `messageTypes`: archive filter over `text`, `image`, `sticker`, `record`, `video`, `file`, `forward`, `other`; a message must contain at least one selected type.
- `groupMap`: official group openid -> LLBot numeric group id, one `openid=group` per line.
- `context`: `limit` (default 30), `maxChars` (default 12000), `includeMediaPaths` (default true).
- `dataDir` (default `<dshHome>/qq-bridge/llbot`), `maxMediaBytes` (default 20 MiB).
- Saved settings go to `<dshHome>/qq-bridge/llbot-settings.json`; saving restarts the LLBot ingest service only and does not touch the official QQ bot connection.

## Code map

- `src/adapters/llbot/normalize.ts`: OneBot 11 event/segment normalization (`message_sent`, stickers/mface, replies, media).
- `src/adapters/llbot/adapter.ts`: receive-only `LlbotAdapter` — ingest, immediate media download, SQLite archive, `buildContext()`. No send methods.
- `src/plugin/llbot-service.ts`: `LlbotService` — archive filter (`shouldArchiveLlbotMessage`), mapping (`resolveLlbotGroupId`), context lookup (`contextForOfficialChat`), prompt helper (`composeOfficialGroupPrompt`).
- `src/plugin/bridge.ts`: official bot turn path calls `contextForOfficialChat(chatId)` for mapped group messages and prefixes the transcript.
- `src/plugin/index.ts` / `client.ts`: Config schema, `/qq` API, settings page (zh/en strings in `STRINGS`).
- `src/cli/llbot-probe.ts` / `llbot-archive.ts`: readiness probe and standalone archive daemon.
- `src/tests/`: 23 mocked tests covering chunking, normalization, archive/context, media store, update check, adapter ingest/context, WS auth, settings normalization, archive filter, group map, labelled prompt composition, service context lookup and workspace history export.
- `src/plugin/bridge.ts` / `tenancy.ts`: per-chat workspace initialization (persona seed, private `people.md`/`records/`, read-only `chat-history/`), labelled prompts, `/new` and `sessionTurnLimit` (default 50) rotation preserving old sessions.

## Live verification checklist (after LLBot login)

1. Start LLBot and verify `get_login_info` through the probe.
2. Save the LLBot token, archive group ids, message types and group map in DSH settings; confirm status shows running with the LLBot QQ id and `lastError` empty.
3. Send real group messages (text and image) from another account; confirm rows/media are created and status `archived` increments; confirm excluded users/types increment `skipped`.
4. Obtain the official group's `group_openid` (from official bot logs/status or the official platform), map it to the numeric LLBot group, then @ the official bot in that group. Confirm the reply reflects messages previously seen only by LLBot and that status shows `lastContext`.
5. Verify `/new` in the group rotates the DSH session while the LLBot archive remains; verify unmapped groups and unmapped users get no LLBot context.
6. Verify the journal contains no token and that restarting `dsh-qq` reconnects the LLBot WS and official bot.

## Open items

- Live QQ traffic has not been observed yet (mocked tests only).
- Official group openid extraction/mapping UX may need refinement after the first live official bot event; the configured mapping is exact-string by design.
- LLBot's `reportSelfMessage` behavior affects whether the archive includes the bot's own messages; official replies are not sent through LLBot.
