const fs = require("node:fs");
const path = require("node:path");
const { serialize, deserialize } = require("node:v8");

function openMessageStore(file, restore, revoked, limit) {
  let db;
  try {
    const { DatabaseSync } = require("node:sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(file, "a", 0o600));
    if (process.platform !== "win32" && (fs.statSync(file).mode & 0o077)) {
      throw new Error("MESSAGE_MAP_PATH must be private to the bridge user");
    }
    db = new DatabaseSync(file);
    db.exec("CREATE TABLE IF NOT EXISTS links (id TEXT PRIMARY KEY, outputs BLOB NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS revoked (message_key TEXT PRIMARY KEY)");
    db.prepare("DELETE FROM revoked WHERE rowid IN (SELECT rowid FROM revoked ORDER BY rowid DESC LIMIT -1 OFFSET ?)").run(limit);
    for (const row of db.prepare("SELECT message_key FROM revoked ORDER BY rowid").all()) {
      revoked.add(row.message_key);
    }
    const revoke = db.prepare("INSERT OR IGNORE INTO revoked VALUES (?)");
    const expire = db.prepare("DELETE FROM revoked WHERE message_key = ?");
    const put = db.prepare(`
      INSERT INTO links VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET outputs = excluded.outputs
    `);
    const remove = db.prepare("DELETE FROM links WHERE id = ?");
    for (const { id, outputs } of db.prepare("SELECT * FROM links ORDER BY rowid").all()) {
      try {
        const row = outputs instanceof Uint8Array && deserialize(outputs);
        if (!Array.isArray(row) || row.some(([, item]) => !item?.key?.remoteJid || !item.key.id)) {
          throw new Error("Invalid message link");
        }
        for (const [key, item] of row) {
          const chatId = key.slice(0, -item.key.id.length - 1);
          restore(id, { ...item, chatId, restored: true }, item.channelId);
        }
      } catch {
        console.warn("Skipping a damaged message link");
      }
    }
    return {
      close: () => db.close(),
      revoke(key, oldest) {
        try {
          revoke.run(key);
          if (oldest) expire.run(oldest);
        } catch (error) {
          console.error("Could not save revocation:", error.message);
        }
      },
      save(id, messages, channelId) {
        try {
          if (!messages?.size) return remove.run(id);
          // Baileys needs the original message secret for later encrypted edits.
          const outputs = [...messages].map(([mapKey, { key, bridge, message, missing }]) => {
            const { remoteJid, remoteJidAlt, id, fromMe, participant } = key;
            const messageSecret = !bridge?.part && message?.messageContextInfo?.messageSecret;
            return [mapKey, {
              key: {
                remoteJid, id,
                ...(remoteJidAlt && { remoteJidAlt }),
                ...(fromMe != null && { fromMe }),
                ...(participant && { participant }),
              },
              bridge,
              channelId,
              missing,
              message: messageSecret ? { messageContextInfo: { messageSecret } } : undefined,
            }];
          });
          put.run(id, serialize(outputs));
        } catch (error) {
          console.error("Could not save message links:", error.message);
        }
      },
    };
  } catch (error) {
    db?.close();
    console.warn("Using in-memory message links:", error.message);
  }
}

module.exports = { openMessageStore };
