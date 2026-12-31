# OSdc-wa

A self-hosted, configurable bridge between WhatsApp groups or one-to-one contact chats and Discord channels.

WhatsApp is connected as a linked device through
[Baileys](https://github.com/WhiskeySockets/Baileys). Discord uses a bot for
receiving messages and performing message actions, plus a webhook so WhatsApp
messages appear with the sender's name and profile picture.

P.S. Originally was made for the Discord server of my community of nerds and open source lovers :P :
https://discord.gg/uBTF3yrrV
as the name and about of the repo suggests, but it **works on any discord server and whatsapp group/contact**

## Features

- Two-way bridging by default, with optional one-way forwarding per channel
- One or more Discord channels per WhatsApp group or direct chat
- Sender names and profile pictures on Discord, with Discord display names on
  WhatsApp and 30-second grouping for consecutive messages from the same sender
- Text and common bold, italic, bold-italic, and strikethrough formatting in
  both directions
- Images, video, audio, and document attachments in both directions
- WhatsApp contact cards forwarded to Discord with available names, phone
  numbers, and email addresses, including multiple contacts in one message
- WhatsApp video notes to Discord, plus Discord embeds and forwarded-message
  snapshots to WhatsApp
- Replies in both directions while preserving the original message reference
- Text and caption edits, attachment changes, message deletions, and WhatsApp
  revocations in both directions
- Unicode reaction additions and removals in both directions
- Pin and unpin changes in both directions
- WhatsApp mentions displayed with known contact names when available
- Discord mentions as real WhatsApp mentions, for people who choose to
  [link their accounts](#linking-accounts-for-whatsapp-mentions)
- Static, animated, and Lottie WhatsApp stickers converted to PNG or GIF for
  Discord when possible
- Discord custom emoji and non-Lottie stickers converted to WhatsApp stickers
- Loop prevention for messages and actions created by the bridge
- Persistent WhatsApp linked-device authentication between restarts
- Polls in both directions, with votes from both platforms counted together

Few Snippets of how it looks:

<img width="439" height="476" alt="image" src="https://github.com/user-attachments/assets/3b5260e5-1e8c-412a-9896-811bc2f2178f" />
<img width="925" height="756" alt="image" src="https://github.com/user-attachments/assets/8273a08e-dc18-4e51-a1a6-f308f0986157" />

<img width="580" height="195" alt="image" src="https://github.com/user-attachments/assets/fb7e4295-16c5-4a1c-ad6f-a5f24a5fba4e" />
<img width="497" height="445" alt="image" src="https://github.com/user-attachments/assets/540ec54a-0161-422e-a8cf-8b2f9e07e01e" />
<img width="543" height="379" alt="image" src="https://github.com/user-attachments/assets/9b3d22af-703b-4da4-ac94-18706cae933f" />






## Requirements

- Node.js 22 or newer
- ffmpeg with libx264 (`sudo apt install ffmpeg`) so Discord GIFs play as GIFs on WhatsApp; without it they arrive as files
- A Discord server where you can add a bot and create webhooks
- A WhatsApp account that can join the group or message the contact being bridged
- A machine that can remain running and connected to the internet

## Discord setup

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Open **Bot**, create the bot, and copy its token. Keep this token private.
3. Under **Privileged Gateway Intents**, enable **Message Content Intent**.
4. Use **OAuth2 > URL Generator** to invite the bot to your server with the
   `bot` scope.
5. Give the bot access to the channel being bridged. It needs **View Channel**,
   **Send Messages**, **Read Message History**, **Attach Files**,
   **Add Reactions**, and **Manage Messages**. Manage Messages is needed to
   mirror pins and remove reactions.
6. In each target Discord channel, open **Edit Channel > Integrations >
   Webhooks**, create a webhook, and copy its URL.
7. Enable Discord Developer Mode under **User Settings > Advanced**, then
   right-click the server and target channel to copy their IDs.

Each webhook must belong to the Discord channel assigned to it. This is what
ensures messages from each WhatsApp group appear in the correct channel.

## Installation

Clone the repository and install its dependencies:

```bash
git clone https://github.com/Karvy-Singh/OSdc-wa.git
cd OSdc-wa
npm install
```

Create your local configuration from the example:

```bash
cp .env.example .env
```

Fill in the Discord values first. Leave `BRIDGE_MAP` empty and use an empty
webhook map for the initial WhatsApp connection:

```dotenv
DISCORD_TOKEN=your_discord_bot_token
DISCORD_GUILD_ID=123456789012345678
DISCORD_WEBHOOK_URLS={}
BRIDGE_MAP=
```

Start the bridge:

```bash
npm start
```

A QR code will appear in the terminal. In WhatsApp, open **Settings > Linked
devices > Link a device** and scan it. After connecting, the terminal prints
every group name and its WhatsApp chat ID:

```text
WhatsApp connected
My Group 120000000000000000@g.us
```

Stop the process with `Ctrl+C`. Set each WhatsApp chat's destination to a
single Discord channel ID or an array of IDs. Give each channel its own
webhook. This example links a group to two channels and a contact to a third:

```dotenv
BRIDGE_MAP={"120000000000000000@g.us":["111111111111111111","222222222222222222"],"15551234567@s.whatsapp.net":"333333333333333333"}
DISCORD_WEBHOOK_URLS={"111111111111111111":"https://discord.com/api/webhooks/111/token-a","222222222222222222":"https://discord.com/api/webhooks/222/token-b","333333333333333333":"https://discord.com/api/webhooks/333/token-c"}
```

Both group JIDs (`@g.us`) and one-to-one contact JIDs (`@s.whatsapp.net` or `@lid`)
are supported. You can also manage mappings at runtime through the private
control socket (`CONTROL_SOCKET_PATH`): `GET /v1/state` lists discovered
`groups` and `contacts` separately alongside current `mappings`, `POST /v1/mappings`
accepts a discovered group or contact `chatId` with a Discord `channelId`, and
`DELETE /v1/mappings/:chatId` removes all mappings for that chat. Unknown or malformed JIDs are
rejected.

Both values must be valid JSON, with double quotes around every ID and URL.
Each Discord channel needs an entry in `DISCORD_WEBHOOK_URLS` to receive
WhatsApp messages. A missing entry disables WhatsApp-to-Discord forwarding only
for that pair. The legacy `DISCORD_WEBHOOK_URL` fallback works only when
there is a single target. Repeated channel IDs within a chat count once.
A channel cannot belong to two WhatsApp chats, and two channels cannot share a webhook.

Start the bridge again with `npm start`. A successful startup prints both connection
messages:

```text
WhatsApp connected
Discord connected as MyBridgeBot#0000
```

WhatsApp credentials are saved in `auth_info_baileys/`, so the QR code normally
only needs to be scanned once. This directory and `.env` are ignored by Git.
Treat both as secrets and include the credentials directory when backing up or
moving the service.

## One-way mappings

A channel ID on its own means `both`. For a one-way link, replace that ID
with an object containing `channelId` and `direction`. This works for groups
and contacts. Here the first channel receives WhatsApp posts, the second
can only send to WhatsApp, and the third stays two-way.

```dotenv
BRIDGE_MAP={"120000000000000000@g.us":[{"channelId":"111111111111111111","direction":"whatsapp-to-discord"},{"channelId":"222222222222222222","direction":"discord-to-whatsapp"},"333333333333333333"]}
```

Messages, replies, edits, reactions, pins, unpins and deletes follow the
direction of the action. For example, deleting a Discord copy on a
`whatsapp-to-discord` link leaves the WhatsApp message intact. Changing
direction keeps existing message links and does not replay missed events.
Invalid directions or conflicting entries for the same channel reject the
configuration. On reload, the previous settings stay active.

## Announcement groups

The bridge treats WhatsApp Community announcement groups and groups where
only admins can post as **WhatsApp → Discord only**, even when the linked
account is an admin. This also applies to existing single-channel mappings.
Discord messages, replies, edits, deletions, reactions and pins stay on Discord.
WhatsApp posts still reach channels that allow them. A `discord-to-whatsapp`
link to an announcement group therefore passes no messages in either direction.

The bridge checks WhatsApp's `announce` and `isCommunityAnnounce` flags before
forwarding Discord activity. Concurrent checks for the same group share one
request. If a check fails or either flag is unknown, the bridge skips the
action. Refreshing the dashboard cannot override these checks. No new
configuration is required.

## Multiple Discord channels

For a regular WhatsApp group with two-way links to channels A and B, the
bridge handles each destination separately.

- A WhatsApp message goes to A and B. If delivery to B fails, A still receives
  its copy. If WhatsApp repeats the event while the links are cached, only
  missing destinations are attempted again.
- A message sent in A or B goes to WhatsApp once. The bridge ignores its own
  output, so the message does not reappear in the other Discord channel.
- WhatsApp replies quote the matching message in each channel. Without a
  local match, the reply appears as a regular message. A reply to either
  mirror on Discord quotes the same WhatsApp original.
- WhatsApp text edits, revocations, reactions and pins apply to all linked
  copies. Deleting a Discord copy leaves the WhatsApp original intact while
  another linked copy exists. Deleting the last copy requests deletion on
  WhatsApp only if the channel can send to that chat.
  Replayed events skip locally removed copies while their links are cached.
  Deleting a Discord author's original
  post still revokes its WhatsApp outputs.
  Existing single-channel mappings keep their two-way delete behaviour.
- Discord reactions and pins go to WhatsApp. The bridge suppresses their
  echoes, so they do not propagate to sibling channels.

### Manage mappings through the control API

Use the private Unix socket configured by `CONTROL_SOCKET_PATH` (default
`control.sock` in the working directory). Inspect `/v1/state` for available
groups, contacts, channels and one `mappings` entry per pair. To add a second channel,
POST the same chat ID with a different channel ID. The bridge only creates
a missing webhook if the channel can receive WhatsApp messages. Creating
one requires **Manage Webhooks**. Each entry in `/v1/state`
shows its configured `direction`. POST the same pair with a new `direction`
to update it in place. Omit it to keep the current setting, or pass `both`
to restore two-way forwarding.

```bash
socket=control.sock
curl --unix-socket "$socket" http://localhost/v1/state
curl --unix-socket "$socket" -H 'Content-Type: application/json' \
  -d '{"chatId":"120000000000000000@g.us","channelId":"222222222222222222"}' \
  http://localhost/v1/mappings

# Make the second channel receive-only
curl --unix-socket "$socket" -H 'Content-Type: application/json' \
  -d '{"chatId":"120000000000000000@g.us","channelId":"222222222222222222","direction":"whatsapp-to-discord"}' \
  http://localhost/v1/mappings

# Remove only the second channel
curl --unix-socket "$socket" -X DELETE \
  http://localhost/v1/mappings/120000000000000000%40g.us/222222222222222222
```

`DELETE /v1/mappings/{chatId}` removes **all** targets for that chat.
Removing a pair drops its message links and stops forwarding. Existing
Discord messages and the channel's webhook remain in place.

Existing single-ID maps and unversioned config files load without conversion
on disk. A control API change saves `version: 2` with arrays in `bridgeMap`
and per-channel URLs in `webhookUrls`. The saved file (`BRIDGE_CONFIG_PATH`,
default `bridge-config.json`) takes precedence over `.env` on restart and
reload. Keep it private because it contains webhook tokens.

## Linking accounts for WhatsApp mentions

By default, mentioning someone on Discord sends their name to WhatsApp as plain
text. People can link their own accounts to get a real WhatsApp mention instead.
This is off until you choose a private file for the links in `.env` and restart:

```dotenv
ACCOUNT_LINKS_PATH=auth_info_baileys/account-links.json
```

1. A member uses `/link` on Discord. Only they can see the reply, which contains
   a code that works once and expires after 5 minutes.
2. They send `!link CODE` from their own WhatsApp account in a bridged group.
   This proves that the account is theirs. The message is not forwarded.
3. Mentioning them on Discord now mentions them in WhatsApp groups they are in.

`/unlink` on Discord or `!unlink` in a bridged group removes the link. Linking
again replaces the old one, and each account can only have one link.

It also works the other way: when someone mentions a linked member on WhatsApp,
Discord shows them as a Discord mention, but does not notify them.

People stay as plain text if they are not linked, or not in that WhatsApp group.
So do mentions in code blocks, escaped mentions, and forwarded messages. IDs in a
Discord message are only used to look up saved links, so they can never reach
another WhatsApp account. Contact chats do not support linking.

The WhatsApp account that runs the bridge cannot use `!link`, because messages
from Discord are sent by that account too. It can be added to the file by hand, but
its owner gets no notification, since the bridge sends the mention itself.

**Privacy:** the file holds Discord user IDs with their WhatsApp IDs, which can
contain phone numbers. It is never sent to either platform or written to the
logs. Keep it private like the session itself. Linking does show the group that
both accounts belong to the same person: the reply to `!link` includes their
Discord name, and a WhatsApp mention shows the member the same way as a mention
typed in that group.

The file can also be edited by hand while the bridge is stopped. Invalid entries
are skipped:

```json
{ "links": { "123456789012345678": ["15551234567@s.whatsapp.net"] } }
```

If the commands do not appear on Discord, invite the bot again with the
`applications.commands` scope as well as `bot`.

## Edits and restarts

Discord text and files arrive as separate WhatsApp messages. Editing the
caption updates the text, not the file. WhatsApp cannot replace a file in
place, so the bridge sends new attachments and embed previews first, then
tries to revoke the removed ones. WhatsApp may refuse old edits or revokes.

A WhatsApp caption edit updates the Discord post or reply embed without
uploading the file again. An empty caption clears the text. A different file
replaces the attachment; a text-only replacement removes it. Repeated updates
and older revisions are ignored. Edits with the same timestamp are processed
in arrival order, so a late preview can still be added.

The last 10,000 Discord message links stay in memory by default. To keep
edits working after restart, set `MESSAGE_MAP_PATH=auth_info_baileys/message-map.sqlite`
in `.env` on Node.js 22.13+ with built-in SQLite. Use one private database
per bridge. It holds IDs, edit fingerprints, and the per-message secrets
Baileys needs for encrypted edits, **not** captions or files. Protect it like
the session itself (owner-only `0600` on Unix, private directory on Windows).
The bridge falls back to memory if it cannot open the store. Restored links
do not include the message body needed for WhatsApp quote previews.

The bridge remembers the last 10,000 WhatsApp revocations by chat and message
ID, separately from Discord links. Replaying a revoked message or its edits
cannot recreate it in any channel while that record is kept, even if delivery
originally failed there. Set `MESSAGE_MAP_PATH` to retain these records across
restarts.

## Limitations

Discord custom emoji reactions cannot be represented by WhatsApp. In addition,
all Discord users act through the one connected WhatsApp account, and WhatsApp
allows that account one reaction per message. The latest reaction forwarded
from Discord therefore replaces the previous one.

### Contact chats, privacy, and identity limitations

- **Contact discovery:** Unlike groups (which are fetched via
  `groupFetchAllParticipating()`), WhatsApp does not expose a single full
  address-book fetch API to linked devices. Contacts are discovered from
  Baileys history sync, contact/chat events, and direct messages observed while
  the bridge is connected. A contact must be discovered before it can be mapped
  through the control API.
- **JID variants (`@s.whatsapp.net` vs `@lid`):** WhatsApp may identify a
  contact by phone-number JID (`<number>@s.whatsapp.net`) or a
  privacy-preserving LID (`<id>@lid`). Control state exposes each discovered
  contact's canonical `id` along with any known `phoneNumber` or `lid` alias.
  Broadcast (`@broadcast`), newsletter (`@newsletter`), device-suffixed,
  unknown, and malformed JIDs are rejected.
- **Single linked WhatsApp identity:** Every Discord user posting in a channel
  mapped to a one-to-one contact chat sends through the single linked WhatsApp
  account (with their Discord display name prepended). Messages sent directly
  from the linked WhatsApp account (`fromMe`) are ignored by
  WhatsApp-to-Discord forwarding to prevent loops, so self-chat ("Message
  Yourself") is not supported for two-way bridging.
- **Privacy settings:** Contact display names and profile pictures depend on
  what the contact's WhatsApp privacy settings share with linked devices. When
  unavailable, the bridge falls back to the contact's push name or JID user
  part and omits the avatar.
- **Group-only features:** Group metadata and participant-specific behavior
  (such as `participantCount` and group participant resolution) apply only to
  `@g.us` groups and are not applied to one-to-one contact chats.

Reply to a poll with `!poll results`. The command stays in the chat where
you sent it. The total includes WhatsApp votes and votes from each copy
that can send to WhatsApp. A Discord user counts once per option across copies.

| Discord channel direction | Its votes count | Can see combined results on Discord |
| --- | --- | --- |
| Both | Yes | Yes |
| WhatsApp → Discord | No | Yes |
| Discord → WhatsApp | Yes | No |

WhatsApp can get results if at least one copy can send to that chat.
Changing direction affects existing copies too. It doesn't create new ones.
Votes are collected for 48 hours from when the poll is posted.
After that `!poll results` shows the last counts,
marked as ended. Polls are kept in memory, so they are lost on restart. WhatsApp polls with more than 10 options, or an
option over 55 characters, arrive on Discord as text. Someone who votes on both
platforms is counted twice.

## Running continuously

When running under the included systemd unit, you can add or remove bridge
groups without restarting the WhatsApp or Discord connections. Edit the saved
config file if present, or `BRIDGE_MAP` and matching webhook entries in `.env`,
then reload the service:

```bash
sudo systemctl reload osdc-wa
sudo journalctl -u osdc-wa -n 20 --no-pager
```

The reload keeps the current configuration if the JSON is invalid. A mapped
channel with no webhook configured only stops forwarding WhatsApp messages to
that channel.

For a server, use a process manager so the bridge restarts after a crash or
reboot. One option is [PM2](https://pm2.keymetrics.io/):

```bash
npm install --global pm2
pm2 start src/index.js --name osdc-wa
pm2 save
pm2 startup
```

Run the command printed by `pm2 startup` to finish enabling startup for your
operating system. View runtime output with `pm2 logs osdc-wa` and restart after
configuration changes with `pm2 restart osdc-wa`.

## Testing

Run the Node.js test suite with:

```bash
npm test
```

The tests cover message routing, media and sticker conversion, Markdown,
message mapping, edits, deletions, reactions, and pins.

## Troubleshooting

**The bot starts but Discord messages are not forwarded**

Check that Message Content Intent is enabled, the bot is in the server, the
guild and channel IDs are correct, and the bot can read the mapped channel.

**WhatsApp messages appear in the wrong Discord channel**

The webhook determines where ordinary WhatsApp messages are posted. Verify that
the channel ID in `DISCORD_WEBHOOK_URLS` matches `BRIDGE_MAP` and that its
webhook was created in that channel.

**The QR code appears on every start**

Ensure `auth_info_baileys/` is writable and is not deleted between runs. In a
container or ephemeral host, mount that directory as persistent storage.

**WhatsApp reports that the device was logged out**

Stop the bridge, delete `auth_info_baileys/`, start it again, and scan the new
QR code. Deleting this directory intentionally removes the saved session.

**Edits, replies, reactions, or pins do not mirror for an older message**

Check `MESSAGE_MAP_PATH` and the startup logs. Messages sent before storage
was enabled, evicted links, and deleted messages cannot be recovered.
