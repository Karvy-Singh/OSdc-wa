const test = require("node:test");
const assert = require("node:assert/strict");

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createMessageMap } = require("../src/helpers/message-map");

function whatsappMessage(chatId, id) {
  return { key: { remoteJid: chatId, id } };
}

test("links one Discord message to all of its WhatsApp messages", () => {
  const map = createMessageMap();
  const first = whatsappMessage("chat-a", "wa-1");
  const second = whatsappMessage("chat-a", "wa-2");

  map.link("discord-1", "chat-a", first);
  map.link("discord-1", "chat-a", second);
  map.link("discord-1", "chat-a", first);

  assert.equal(map.getWhatsAppMessage("discord-1"), first);
  assert.deepEqual(map.getWhatsAppMessages("discord-1"), [first, second]);
  assert.equal(map.getWhatsAppMessageById("chat-a", "wa-2"), second);
  assert.equal(map.getDiscordMessageId("chat-a", "wa-1"), "discord-1");
  assert.equal(map.getDiscordMessageId("chat-a", "wa-2"), "discord-1");
});

test("keeps identical WhatsApp IDs in different chats distinct", () => {
  const map = createMessageMap();
  const first = whatsappMessage("chat-a", "same-id");
  const second = whatsappMessage("chat-b", "same-id");

  map.link("discord-1", "chat-a", first);
  map.link("discord-1", "chat-b", second);

  assert.deepEqual(map.getWhatsAppMessages("discord-1"), [first, second]);
  assert.equal(map.getDiscordMessageId("chat-a", "same-id"), "discord-1");
  assert.equal(map.getDiscordMessageId("chat-b", "same-id"), "discord-1");
  assert.equal(map.getWhatsAppMessageById("chat-b", "same-id"), second);
  map.unlinkOutput("discord-1", first);
  assert.deepEqual(map.getWhatsAppMessages("discord-1"), [second]);
  assert.equal(map.getDiscordMessageId("chat-a", "same-id"), undefined);
});

test("returns a defensive copy and unlinks in both directions", () => {
  const map = createMessageMap();
  const linked = whatsappMessage("chat-a", "wa-1");
  map.link("discord-1", "chat-a", linked);

  map.getWhatsAppMessages("discord-1").length = 0;
  assert.equal(map.getWhatsAppMessage("discord-1"), linked);
  assert.deepEqual(map.unlinkDiscordMessage("discord-1"), [linked]);
  assert.equal(map.getWhatsAppMessage("discord-1"), undefined);
  assert.equal(map.getDiscordMessageId("chat-a", "wa-1"), undefined);
});

test("relinking a WhatsApp message removes its stale forward mapping", () => {
  const map = createMessageMap();
  const linked = whatsappMessage("chat-a", "wa-1");

  map.link("discord-old", "chat-a", linked);
  map.link("discord-new", "chat-a", linked);

  assert.deepEqual(map.getWhatsAppMessages("discord-old"), []);
  assert.equal(map.getWhatsAppMessage("discord-new"), linked);
  assert.equal(map.getDiscordMessageId("chat-a", "wa-1"), "discord-new");
  map.unlinkDiscordMessage("discord-old");
  assert.equal(map.getDiscordMessageId("chat-a", "wa-1"), "discord-new");
});

test("unlinking by a WhatsApp ID removes every output for that Discord message", () => {
  const map = createMessageMap();
  map.link("discord-1", "chat-a", whatsappMessage("chat-a", "wa-1"));
  map.link("discord-1", "chat-a", whatsappMessage("chat-a", "wa-2"));

  assert.equal(map.unlinkWhatsAppMessage("chat-a", "wa-2"), "discord-1");
  assert.deepEqual(map.getWhatsAppMessages("discord-1"), []);
  assert.equal(map.getDiscordMessageId("chat-a", "wa-1"), undefined);
});

test("a corrupt row does not hide later links or undo deletions on restart", (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
  const file = path.join(dir, "links.sqlite");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let map = createMessageMap(file);
  for (const id of ["bad", "removed", "good"]) {
    map.link(id, "chat-a", whatsappMessage("chat-a", id));
  }
  map.unlinkDiscordMessage("removed");
  map.close();
  const db = new DatabaseSync(file);
  db.exec("UPDATE links SET outputs = X'00' WHERE id = 'bad'");
  db.close();

  const warnings = t.mock.method(console, "warn", () => {});
  map = createMessageMap(file);
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(map.getWhatsAppMessage("bad"), undefined);
  assert.equal(map.getWhatsAppMessage("removed"), undefined);
  assert.equal(map.getDiscordMessageId("chat-a", "good"), "good");
  map.close();
});

test("a restored link stays with the mapped contact when the message came from its LID", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
  const file = path.join(dir, "links.sqlite");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let map = createMessageMap(file);
  map.link("discord-1", "123@s.whatsapp.net", whatsappMessage("456@lid", "wa-1"));
  map.close();

  map = createMessageMap(file);
  assert.equal(map.getDiscordMessageId("123@s.whatsapp.net", "wa-1"), "discord-1");
  assert.equal(map.getWhatsAppMessage("discord-1").key.remoteJid, "456@lid");
  map.close();
});

test("evicts the oldest Discord message after 10,000 entries", () => {
  const map = createMessageMap();
  for (let index = 0; index <= 10_000; index += 1) {
    map.link(
      `discord-${index}`,
      "chat-a",
      whatsappMessage("chat-a", `wa-${index}`)
    );
  }

  assert.equal(map.getWhatsAppMessage("discord-0"), undefined);
  assert.equal(map.getDiscordMessageId("chat-a", "wa-0"), undefined);
  assert.equal(map.wasForwarded("chat-a", "wa-0"), false);
  assert.equal(map.getDiscordMessageId("chat-a", "wa-10000"), "discord-10000");
});

test("relinking or dropping one destination preserves the other copy", () => {
  const map = createMessageMap();
  const source = whatsappMessage("chat", "wa");
  map.link("old", "chat", source, "a");
  map.link("second", "chat", source, "b");
  map.link("first", "chat", source, "a");

  assert.equal(map.getWhatsAppMessage("old"), undefined);
  assert.equal(map.getDiscordMessageId("chat", "wa", "a"), "first");
  assert.equal(map.getDiscordMessageId("chat", "wa", "b"), "second");
  assert.equal(map.getDiscordMessageId("chat", "wa", "other"), undefined);

  map.unlinkChannel("chat", "a");
  assert.equal(map.getWhatsAppMessage("first"), undefined);
  assert.equal(map.getDiscordMessageId("chat", "wa", "a"), undefined);
  assert.equal(map.getWhatsAppMessageById("chat", "wa"), source);
  assert.equal(map.getWhatsAppMessage("second"), source);
});

test("evicting the oldest copy keeps its sibling linked", () => {
  const map = createMessageMap();
  const source = whatsappMessage("chat", "wa");
  map.link("first", "chat", source, "a");
  map.link("second", "chat", source, "b");
  for (let i = 1; i < 10_000; i++) {
    map.link(String(i), "chat", whatsappMessage("chat", String(i)), "a");
  }
  assert.equal(map.getDiscordMessageId("chat", "wa", "a"), undefined);
  assert.equal(map.getDiscordMessageId("chat", "wa", "b"), "second");
});

test("revocation markers are bounded, chat-specific and cover every destination", () => {
  const map = createMessageMap();
  for (let i = 0; i <= 10_000; i++) map.markRevoked("chat-a", String(i));
  assert.equal(map.isRevoked("chat-a", "0"), false);
  assert.equal(map.isRevoked("chat-a", "1"), true);
  assert.equal(map.wasDelivered("chat-a", "10000", "new-channel"), true);
  assert.equal(map.wasDelivered("chat-b", "10000", "new-channel"), false);
});

test("restart preserves separate mirrors, local removals and revokes without links", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-fanout-"));
  const file = path.join(dir, "links.sqlite");
  let map = createMessageMap(file);
  t.after(() => {
    map.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const channel of ["a", "b"]) {
    map.link(channel, "chat", whatsappMessage("chat", "keep"), channel);
    map.link(channel + "-2", "chat", whatsappMessage("chat", "local"), channel);
  }
  map.removeMirror("a-2");
  map.markRevoked("chat", "failed-everywhere");
  map.close();
  map = createMessageMap(file);
  for (const channel of ["a", "b"]) {
    assert.equal(map.getDiscordMessageId("chat", "keep", channel), channel);
    assert.equal(map.wasDelivered("chat", "failed-everywhere", channel), true);
  }
  assert.equal(map.getDiscordMessageId("chat", "local", "a"), undefined);
  assert.equal(map.wasDelivered("chat", "local", "a"), true);
  assert.equal(map.getDiscordMessageId("chat", "local", "b"), "b-2");
});
