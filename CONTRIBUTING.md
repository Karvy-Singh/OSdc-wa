# Contributing

OSdc-wa is a two-way bridge between WhatsApp and Discord. Keep changes focused on one behavior,
use synthetic message data, and do not use production account credentials in tests.

## Set up and test

Requirements: Node.js 22 or newer and npm.

```sh
npm ci
npm test
```

The test suite uses local fixtures and stubbed Discord/WhatsApp clients. It does not need a `.env`
file, a Discord bot, or a linked WhatsApp device. Add regression cases to the matching file in
`tests/`; run the complete `npm test` command before opening a pull request.

## Repository map

| Path | Responsibility |
| --- | --- |
| `src/index.js` | Loads configuration, creates the Discord and WhatsApp clients, connects event handlers, and starts the control socket |
| `src/discord-to-whatsapp.js` | Forwards Discord messages and media to their mapped WhatsApp group |
| `src/whatsapp-to-discord.js` | Forwards WhatsApp messages and media to their mapped Discord channel |
| `src/helpers/message-actions.js` | Mirrors edits, deletions, replies, reactions, and pin changes |
| `src/helpers/message-map.js` | Keeps the in-memory links between messages on both services |
| `src/helpers/` | Markdown, webhook, GIF, sticker, and Lottie helpers |
| `src/control-server.js` | Implements the local mapping-management HTTP API |
| `tests/` | Node.js tests, organized around the corresponding source module |

## Message flow

```mermaid
flowchart LR
  WhatsApp["WhatsApp groups<br/>(Baileys)"] -->|messages.upsert| W2D["whatsapp-to-discord.js"]
  W2D -->|mapped channel| Discord["Discord channel<br/>(webhook or reply)"]
  Discord -->|discord.js events| D2W["discord-to-whatsapp.js"]
  D2W -->|mapped group| WhatsApp
  W2D <--> Map["helpers/message-map.js"]
  D2W <--> Map
  Index["src/index.js"] --> W2D
  Index --> D2W
  Index --> Actions["helpers/message-actions.js"]
  Index --> Control["control-server.js"]
```

`src/index.js` loads the WhatsApp-to-Discord and Discord-to-WhatsApp mappings, then passes clients,
webhooks, and the message map to the handlers. The message-action handler uses the same mapping
and message links to mirror updates and other actions.

The message map links one Discord message ID to the WhatsApp message or messages produced from it,
and maps each WhatsApp chat/message ID back to its Discord message. These links are in memory,
bounded to the latest 10,000 Discord messages, and are cleared when the process restarts.

## Adding a helper or behavior

1. Put shared helper code in `src/helpers/` and export it using the repository's CommonJS style.
2. Keep external clients injectable where practical so tests can use stubs instead of live services.
3. Add a focused test in the matching `tests/` file. Use invented IDs, text, and media; do not make
   network requests to Discord or WhatsApp in unit tests.
4. Run `npm test` and describe the behavior and test result in the pull request.

## Local data and secrets

- `.env` contains Discord tokens, webhook URLs, and bridge mappings. Create it from `.env.example`;
  never commit it.
- `auth_info_baileys/` contains the linked WhatsApp device credentials and session data. Never
  commit or share its contents.
- `bridge-config.json` can be written by the mapping-management API and contains mappings and
  webhook URLs. Treat it as private local configuration; do not commit it.
- `control.sock` is the local Unix socket used by the control API. It is runtime state, not source.

Check `git status` before committing and make sure none of these local files are staged.

## Pull request checklist

- Keep the change limited to the issue or behavior being addressed.
- Add or update tests for behavior changes.
- Run `npm test` and include the result.
- Do not include `.env`, `auth_info_baileys/`, `bridge-config.json`, or runtime socket files.
- Explain the original behavior, the change, and any manual verification.
