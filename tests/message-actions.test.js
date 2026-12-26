const test = require("node:test");
const assert = require("node:assert/strict");

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createMessageActionHandlers } = require("../src/helpers/message-actions");
const { createMessageMap } = require("../src/helpers/message-map");
const { createWhatsAppMessageHandler } = require("../src/whatsapp-to-discord");

function waMessage(id = "wa-1") {
  return { key: { remoteJid: "chat-a", id } };
}

function createHarness(messageMap = createMessageMap()) {
  const downloads = [];
  const sent = [];
  const deleted = [];
  const reacted = [];
  const removed = [];
  const pinned = [];
  const unpinned = [];
  const edited = [];
  const webhookEdits = [];
  const fetched = [];
  const pinnedIds = new Set();
  const discordMessage = {
    webhookId: "webhook-1",
    embeds: [],
    async delete() { deleted.push("discord-1"); },
    async edit(payload) { edited.push(payload); },
    async react(emoji) { reacted.push(emoji); },
    async pin(reason) { pinned.push(reason); },
    async unpin(reason) { unpinned.push(reason); },
    reactions: {
      cache: new Map([
        ["thumb", {
          emoji: { id: null, name: "👍" },
          users: { remove: async (id) => removed.push(id) },
        }],
      ]),
    },
  };
  const whatsapp = {
    profilePictureUrl: async () => undefined,
    async sendMessage(chatId, payload) {
      sent.push({ chatId, payload });
    },
  };
  const channel = {
    id: "channel-a",
    isTextBased: () => true,
    messages: {
      fetch: async (id) => {
        fetched.push(id);
        return discordMessage;
      },
      fetchPinned: async () => new Map(
        [...pinnedIds].map((id) => [id, { id }])
      ),
    },
  };
  const webhook = {
    send: async () => ({ id: "discord-1" }),
    async editMessage(id, payload) { webhookEdits.push({ id, payload }); },
  };
  const options = {
    baileys: {
      async downloadMediaMessage({ message }) {
        downloads.push(message);
        return Buffer.from("photo");
      },
      WAMessageStubType: { REVOKE: 1 },
      normalizeMessageContent: (message) => message,
      getContentType: (message) => Object.keys(message || {})[0],
    },
    discord: {
      user: { id: "bridge-bot" },
      channels: {
        fetch: async () => channel,
      },
    },
    discordGuildId: "guild-a",
    getWhatsApp: () => whatsapp,
    messageMap,
    webhooks: new Map([["channel-a", webhook]]),
    whatsappToDiscord: new Map([["chat-a", "channel-a"]]),
  };
  const handlers = createMessageActionHandlers(options);
  const forward = createWhatsAppMessageHandler({ ...options, whatsapp });
  return {
    channel,
    downloads,
    forward,
    deleted,
    discordMessage,
    edited,
    fetched,
    handlers,
    messageMap,
    pinned,
    pinnedIds,
    reacted,
    removed,
    sent,
    unpinned,
    webhook,
    webhookEdits,
  };
}

test("Discord deletion revokes every linked WhatsApp output", async () => {
  const { handlers, messageMap, sent } = createHarness();
  const first = waMessage("wa-1");
  const second = waMessage("wa-2");
  messageMap.link("discord-1", "chat-a", first);
  messageMap.link("discord-1", "chat-a", second);

  await handlers.handleDiscordMessageDelete({ id: "discord-1", guildId: "guild-a" });

  assert.deepEqual(sent, [
    { chatId: "chat-a", payload: { delete: first.key } },
    { chatId: "chat-a", payload: { delete: second.key } },
  ]);
  assert.deepEqual(messageMap.getWhatsAppMessages("discord-1"), []);
});

test("deleting the Discord copy revokes a message that came from WhatsApp", async () => {
  const { forward, handlers, sent } = createHarness();
  const message = waMessage();
  await forward({ ...message, message: { conversation: "hello" } });

  await handlers.handleDiscordMessageDelete({ id: "discord-1", guildId: "guild-a" });

  assert.deepEqual(sent, [{ chatId: "chat-a", payload: { delete: message.key } }]);
});

test("deleting one WhatsApp part of a Discord message deletes the source", async () => {
  const { handlers, messageMap, deleted } = createHarness();
  const photo = waMessage("wa-2");
  messageMap.link("discord-1", "chat-a", { ...waMessage(), bridge: { part: "text" } });
  messageMap.link("discord-1", "chat-a", { ...photo, bridge: { part: "file:a" } });

  await handlers.handleWhatsAppMessageUpdates([
    { key: { ...photo.key, participant: "admin" }, update: { messageStubType: 1 } },
  ]);

  assert.deepEqual(deleted, ["discord-1"]);
  assert.deepEqual(messageMap.getWhatsAppMessages("discord-1"), []);
});

test("a restarted bridge revokes a contact message before it knows the LID alias", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
  const file = path.join(dir, "links.sqlite");
  let map = createMessageMap(file);
  t.after(() => {
    map.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const key = { remoteJid: "456@lid", id: "wa-1" };
  map.link("discord-1", "chat-a", { key });
  map.close();
  map = createMessageMap(file);
  const { handlers, sent } = createHarness(map);

  await handlers.handleDiscordMessageDelete({
    id: "discord-1", guildId: "guild-a", channelId: "channel-a",
  });
  assert.deepEqual(sent, [{ chatId: "456@lid", payload: { delete: key } }]);
});

test("WhatsApp revocation deletes and unlinks the mapped Discord message", async () => {
  const { deleted, handlers, messageMap } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());

  await handlers.handleWhatsAppMessageUpdates([
    { key: { remoteJid: "chat-a", id: "wa-1" }, update: { messageStubType: 1 } },
    { key: { remoteJid: "chat-a", id: "ignored" }, update: { messageStubType: 2 } },
  ]);

  assert.deepEqual(deleted, ["discord-1"]);
  assert.equal(messageMap.getDiscordMessageId("chat-a", "wa-1"), undefined);
});

test("forwards WhatsApp edits to webhook messages", async () => {
  const { fetched, handlers, messageMap, webhookEdits } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());

  await handlers.handleWhatsAppMessageUpdates([{
    key: { remoteJid: "chat-a", id: "wa-1", fromMe: false },
    update: {
      message: { editedMessage: { message: { conversation: "edited text" } } },
    },
  }]);

  assert.deepEqual(webhookEdits, [{
    id: "discord-1",
    payload: {
      content: "edited text",
      allowedMentions: { parse: [] },
    },
  }]);
  assert.deepEqual(fetched, []);
});

test("forwards raw WhatsApp protocol edit updates", async () => {
  const { handlers, messageMap, webhookEdits } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());

  await handlers.handleWhatsAppMessageUpdates([{
    key: { remoteJid: "chat-a", id: "wa-1", fromMe: false },
    update: {
      message: {
        protocolMessage: {
          editedMessage: {
            extendedTextMessage: { text: "raw edited text" },
          },
        },
      },
    },
  }]);

  assert.deepEqual(webhookEdits, [{
    id: "discord-1",
    payload: {
      content: "raw edited text",
      allowedMentions: { parse: [] },
    },
  }]);
});

function edit(message, messageTimestamp) {
  return {
    key: waMessage().key,
    update: { messageTimestamp, message: { editedMessage: { message } } },
  };
}

test("a folded notification creates one post, later edits only patch it", async () => {
  const { forward, handlers, webhookEdits, webhook } = createHarness();
  const posts = [];
  webhook.send = async ({ content }) => { posts.push(content); return { id: "discord-1" }; };
  const first = edit({ conversation: "one" }, 1);
  await handlers.handleWhatsAppMessageUpdates([first], forward);
  await handlers.handleWhatsAppMessageUpdates([edit({ conversation: "two" }, 2)], forward);
  await handlers.handleWhatsAppMessageUpdates([first], forward);
  assert.deepEqual(posts, ["one"]);
  assert.deepEqual(webhookEdits.map(({ payload }) => payload.content), ["two"]);
});

test("a caption clear keeps the file, a replacement downloads once, and a text edit drops it", async () => {
  const { downloads, forward, handlers, webhookEdits } = createHarness();
  const image = { mimetype: "image/jpeg", directPath: "/one", caption: "first" };
  await forward({ ...waMessage(), message: { imageMessage: image } });
  const update = handlers.handleWhatsAppMessageUpdates;
  const clear = edit({ imageMessage: { caption: "" } }, 2);
  await Promise.all([update([clear]), update([clear])]);
  const next = { imageMessage: { ...image, directPath: "/two", caption: "*next*" } };
  await update([edit(next, 4), edit(next, 4), edit({ imageMessage: image }, 3)]);
  await update([edit({ conversation: "text only" }, 5)]);

  assert.deepEqual(downloads, [{ imageMessage: image }, next]);
  assert.deepEqual(webhookEdits.map(({ payload }) => payload.content), ["", "**next**", "text only"]);
  assert.equal(webhookEdits[0].payload.attachments, undefined);
  assert.equal(webhookEdits[0].payload.files, undefined);
  assert.deepEqual(webhookEdits[1].payload.attachments, []);
  assert.equal(webhookEdits[1].payload.files[0].name, "whatsapp-wa-1.jpeg");
  assert.deepEqual(webhookEdits[2].payload.attachments, []);
});

test("a restarted bridge edits the original photo without downloading it again", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
  const file = path.join(dir, "links.sqlite");
  let map = createMessageMap(file);
  t.after(() => {
    map.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const photo = { caption: "private caption", fileSha256: Buffer.from("same file") };
  await createHarness(map).forward({
    ...waMessage(),
    message: { imageMessage: photo, messageContextInfo: { messageSecret: new Uint8Array(32) } },
  });
  map.close();
  assert.equal(fs.readFileSync(file).includes(photo.caption), false);

  map = createMessageMap(file);
  const { downloads, handlers, webhookEdits } = createHarness(map);
  const changed = { imageMessage: { ...photo, caption: "changed" } };
  await handlers.handleWhatsAppMessageUpdates([{
    key: waMessage("envelope").key,
    update: { message: { protocolMessage: { key: waMessage().key, timestampMs: 2200, editedMessage: changed } } },
  }, edit(changed, 2), edit({ imageMessage: photo }, 1)]);
  assert.deepEqual(downloads, []);
  assert.deepEqual(webhookEdits, [{
    id: "discord-1", payload: { content: "changed", allowedMentions: { parse: [] } },
  }]);
  const original = map.getWhatsAppMessage("discord-1").message;
  assert.ok(original.messageContextInfo.messageSecret instanceof Uint8Array);
});

test("retry a failed edit but don't recreate a deleted Discord message", async (t) => {
  const { handlers, messageMap, forward, webhook, webhookEdits } = createHarness();
  t.mock.method(console, "error", () => {});
  await forward({ ...waMessage(), message: { conversation: "before" } });
  const send = webhook.editMessage;
  const change = edit({ conversation: "edited" }, 2);
  webhook.editMessage = async () => { throw new Error("offline"); };
  await handlers.handleWhatsAppMessageUpdates([change]);
  webhook.editMessage = send;
  await handlers.handleWhatsAppMessageUpdates([change, change]);
  assert.equal(webhookEdits.length, 1);

  webhook.editMessage = async () => { throw Object.assign(new Error("Unknown Message"), { code: 10008 }); };
  await handlers.handleWhatsAppMessageUpdates([edit({ conversation: "gone" }, 3)]);
  assert.equal(messageMap.getWhatsAppMessage("discord-1"), undefined);
  assert.equal(messageMap.getDiscordMessageId("chat-a", "wa-1"), undefined);
});

const revoke = { key: waMessage().key, update: { messageStubType: 1 } };
const deletions = {
  "on Discord": ({ handlers }) =>
    handlers.handleDiscordMessageDelete({ id: "discord-1", guildId: "guild-a" }),
  "on WhatsApp": ({ handlers }) => handlers.handleWhatsAppMessageUpdates([revoke]),
  "on both sides": ({ channel, handlers }) => {
    channel.messages.fetch = async () => {
      throw Object.assign(new Error("Unknown Message"), { code: 10008 });
    };
    return handlers.handleWhatsAppMessageUpdates([revoke]);
  },
};
for (const [where, remove] of Object.entries(deletions)) {
  test(`a replay doesn't bring back a message deleted ${where}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
    const file = path.join(dir, "links.sqlite");
    let map = createMessageMap(file);
    t.after(() => {
      map.close();
      fs.rmSync(dir, { force: true, recursive: true });
    });
    const original = { ...waMessage(), messageTimestamp: 1, message: { conversation: "hello" } };
    const replay = async ({ forward, handlers, webhook }) => {
      const send = t.mock.method(webhook, "send");
      await handlers.handleWhatsAppMessageUpdates([edit({ conversation: "edited" }, 2)], forward);
      await forward(original);
      assert.equal(send.mock.callCount(), 0);
    };

    const bridge = createHarness(map);
    await bridge.forward(original);
    await remove(bridge);
    assert.equal(map.getDiscordMessageId("chat-a", "wa-1"), undefined);
    await replay(bridge);

    map.close();
    map = createMessageMap(file);
    await replay(createHarness(map));
  });
}

test("ignores the WhatsApp echo of a Discord edit", async () => {
  const { edited, handlers, messageMap, webhookEdits } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());

  await handlers.handleWhatsAppMessageUpdates([{
    key: { remoteJid: "chat-a", id: "wa-1", fromMe: true },
    update: {
      message: { editedMessage: { message: { conversation: "echo" } } },
    },
  }]);

  assert.deepEqual(edited, []);
  assert.deepEqual(webhookEdits, []);
});

test("forwards WhatsApp reply edits to Discord embeds", async () => {
  const {
    discordMessage,
    edited,
    fetched,
    handlers,
    messageMap,
    webhook,
  } = createHarness();
  const author = { name: "Alice", iconURL: "https://example.test/a.png" };
  const timestamp = "2023-11-14T22:13:20.000Z";
  discordMessage.webhookId = null;
  discordMessage.embeds = [{ author, timestamp }];
  webhook.editMessage = async () => { throw new Error("Not a webhook message"); };
  messageMap.link("discord-1", "chat-a", waMessage());

  await handlers.handleWhatsAppMessageUpdates([{
    key: { remoteJid: "chat-a", id: "wa-1", fromMe: false },
    update: {
      message: {
        editedMessage: {
          message: { extendedTextMessage: { text: "edited *reply*\nsecond line" } },
        },
      },
    },
  }]);

  assert.deepEqual(edited, [{
    embeds: [{
      color: 0x25d366,
      author,
      description: "edited **reply**\nsecond line",
      footer: { text: "Reply from WhatsApp" },
      timestamp,
    }],
  }]);
  assert.deepEqual(fetched, ["discord-1"]);
});

test("forwards Unicode Discord reaction adds and matching removals", async () => {
  const { handlers, messageMap, sent } = createHarness();
  const linked = waMessage();
  messageMap.link("discord-1", "chat-a", linked);
  const reaction = {
    emoji: { id: null, name: "👍" },
    message: { id: "discord-1", guildId: "guild-a" },
  };
  const user = { id: "user-a", bot: false };

  await handlers.handleDiscordReactionAdd(reaction, user);
  await handlers.handleDiscordReactionRemove(reaction, { id: "other", bot: false });
  await handlers.handleDiscordReactionRemove(reaction, user);

  assert.deepEqual(sent, [
    { chatId: "chat-a", payload: { react: { text: "👍", key: linked.key } } },
    { chatId: "chat-a", payload: { react: { text: "", key: linked.key } } },
  ]);
});

test("ignores custom Discord emoji reactions", async () => {
  const { handlers, messageMap, sent } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await handlers.handleDiscordReactionAdd({
      emoji: { id: "custom", name: "party" },
      message: { id: "discord-1", guildId: "guild-a" },
    }, { id: "user-a", bot: false });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(sent.length, 0);
});

test("keeps a shared WhatsApp reaction until its final sender removes it", async () => {
  const { handlers, messageMap, reacted, removed } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());
  const update = (sender, text) => ({
    key: { remoteJid: "chat-a", id: "wa-1" },
    reaction: { text, key: { participant: sender } },
  });

  await handlers.handleWhatsAppReactions([update("alice", "👍")]);
  await handlers.handleWhatsAppReactions([update("bob", "👍")]);
  await handlers.handleWhatsAppReactions([update("alice", "")]);
  assert.deepEqual(removed, []);
  await handlers.handleWhatsAppReactions([update("bob", "")]);

  assert.deepEqual(reacted, ["👍", "👍"]);
  assert.deepEqual(removed, ["bridge-bot"]);
});

test("suppresses the WhatsApp echo of a forwarded Discord reaction", async () => {
  const { handlers, messageMap, reacted } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());
  await handlers.handleDiscordReactionAdd({
    emoji: { id: null, name: "👍" },
    message: { id: "discord-1", guildId: "guild-a" },
  }, { id: "user-a", bot: false });

  await handlers.handleWhatsAppReactions([{
    key: { remoteJid: "chat-a", id: "wa-1" },
    reaction: { text: "👍", key: { fromMe: true, remoteJid: "me" } },
  }]);

  assert.deepEqual(reacted, []);
});

test("forwards Discord pin and unpin changes to every linked WhatsApp message", async () => {
  const { channel, handlers, messageMap, pinnedIds, sent } = createHarness();
  const first = waMessage("wa-1");
  const second = waMessage("wa-2");
  messageMap.link("discord-1", "chat-a", first);
  messageMap.link("discord-1", "chat-a", second);
  await handlers.initializeDiscordPins();

  pinnedIds.add("discord-1");
  await handlers.handleDiscordPinsUpdate(channel);
  pinnedIds.delete("discord-1");
  await handlers.handleDiscordPinsUpdate(channel);

  assert.deepEqual(sent, [
    {
      chatId: "chat-a",
      payload: { pin: first.key, type: 1, time: 2_592_000 },
    },
    {
      chatId: "chat-a",
      payload: { pin: second.key, type: 1, time: 2_592_000 },
    },
    { chatId: "chat-a", payload: { pin: first.key, type: 2 } },
    { chatId: "chat-a", payload: { pin: second.key, type: 2 } },
  ]);
});

function pinMessage(type, fromMe = false) {
  return {
    key: { remoteJid: "chat-a", id: `pin-${type}`, fromMe },
    message: { pinInChatMessage: { key: waMessage().key, type } },
  };
}

test("forwards WhatsApp pin and unpin messages to Discord", async () => {
  const { handlers, messageMap, pinned, unpinned } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());

  assert.equal(await handlers.handleWhatsAppPin(pinMessage(1)), true);
  assert.equal(await handlers.handleWhatsAppPin(pinMessage(2)), true);

  assert.deepEqual(pinned, ["Mirrored WhatsApp pin"]);
  assert.deepEqual(unpinned, ["Mirrored WhatsApp unpin"]);
});

test("overlapping reloads finish one pin snapshot before mirroring a pin", async (t) => {
  const { channel, discordMessage, handlers, messageMap } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());
  const calls = [];
  t.mock.method(channel.messages, "fetchPinned", async () => {
    await new Promise(setImmediate);
    calls.push("snapshot");
    return new Map();
  });
  t.mock.method(discordMessage, "pin", async () => calls.push("pin"));

  await Promise.all([
    handlers.initializeDiscordPins(),
    handlers.initializeDiscordPins(),
    handlers.handleWhatsAppPin(pinMessage(1)),
  ]);
  assert.deepEqual(calls, ["snapshot", "pin"]);
});

test("reloading preserves pending changes and suppresses both echoes", async (t) => {
  const { channel, handlers, messageMap, pinned, pinnedIds, sent } = createHarness();
  const fetchPins = t.mock.method(channel.messages, "fetchPinned");
  await handlers.initializeDiscordPins();
  messageMap.link("discord-1", "chat-a", waMessage());
  pinnedIds.add("discord-1");
  await handlers.initializeDiscordPins();
  assert.equal(fetchPins.mock.callCount(), 1);

  await handlers.handleDiscordPinsUpdate(channel);
  await handlers.initializeDiscordPins();
  await handlers.handleWhatsAppPin(pinMessage(1, true));
  assert.deepEqual(pinned, []);

  await handlers.handleWhatsAppPin(pinMessage(2));
  await handlers.initializeDiscordPins();
  pinnedIds.clear();
  await handlers.handleDiscordPinsUpdate(channel);
  assert.equal(sent.length, 1);
});

test("suppresses the Discord echo of a forwarded WhatsApp pin", async () => {
  const { channel, handlers, messageMap, pinnedIds, sent } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());
  await handlers.initializeDiscordPins();

  await handlers.handleWhatsAppPin(pinMessage(1));
  pinnedIds.add("discord-1");
  await handlers.handleDiscordPinsUpdate(channel);

  assert.deepEqual(sent, []);
});

test("suppresses the WhatsApp echo of a forwarded Discord pin", async () => {
  const {
    channel,
    handlers,
    messageMap,
    pinned,
    pinnedIds,
  } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());
  await handlers.initializeDiscordPins();
  pinnedIds.add("discord-1");
  await handlers.handleDiscordPinsUpdate(channel);

  await handlers.handleWhatsAppPin(pinMessage(1, true));

  assert.deepEqual(pinned, []);
});
