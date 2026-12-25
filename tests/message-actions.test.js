const test = require("node:test");
const assert = require("node:assert/strict");

const { createMessageActionHandlers } = require("../src/helpers/message-actions");
const { createMessageMap } = require("../src/helpers/message-map");

function waMessage(id = "wa-1") {
  return { key: { remoteJid: "chat-a", id } };
}

function createHarness() {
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
    attachments: new Map(),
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
  const messageMap = createMessageMap();
  const whatsapp = {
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
    async editMessage(id, payload) { webhookEdits.push({ id, payload }); },
  };
  const mediaDownloads = [];
  const handlers = createMessageActionHandlers({
    baileys: {
      WAMessageStubType: { REVOKE: 1 },
      normalizeMessageContent: (message) => message,
      getContentType: (message) => Object.keys(message || {})[0],
      async downloadMediaMessage(...args) {
        mediaDownloads.push(args);
        return Buffer.from("edited media");
      },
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
  });
  return {
    channel,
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
    mediaDownloads,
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
      files: [],
      attachments: [],
      allowedMentions: { parse: [] },
    },
  }]);
  assert.deepEqual(fetched, ["discord-1"]);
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
      files: [],
      attachments: [],
      allowedMentions: { parse: [] },
    },
  }]);
});

test("updates WhatsApp captions from a restored mapping without reuploading media", async () => {
  const { handlers, messageMap, webhookEdits, mediaDownloads } = createHarness();
  const fileSha256 = Buffer.from("same media");
  messageMap.link("discord-1", "chat-a", {
    ...waMessage(),
    message: {
      imageMessage: {
        caption: "old caption",
        mimetype: "image/jpeg",
        fileSha256,
      },
    },
  });
  const key = { remoteJid: "chat-a", id: "wa-1", fromMe: false };

  await handlers.handleWhatsAppMessageUpdates([{
    key,
    update: {
      message: {
        editedMessage: {
          message: {
            imageMessage: {
              caption: "new caption",
              mimetype: "image/jpeg",
              fileSha256,
            },
          },
        },
      },
    },
  }]);

  assert.equal(webhookEdits[0].payload.content, "new caption");
  assert.deepEqual(webhookEdits[0].payload.files, []);
  assert.deepEqual(mediaDownloads, []);
  assert.equal(
    messageMap.getWhatsAppMessageById("chat-a", "wa-1").message.imageMessage.caption,
    "new caption"
  );
});

test("removes Discord attachments when a WhatsApp edit removes its media", async () => {
  const { handlers, messageMap, webhookEdits } = createHarness();
  messageMap.link("discord-1", "chat-a", {
    ...waMessage(),
    message: {
      imageMessage: {
        caption: "caption",
        mimetype: "image/jpeg",
        fileSha256: Buffer.from("media"),
      },
    },
  });

  await handlers.handleWhatsAppMessageUpdates([{
    key: { remoteJid: "chat-a", id: "wa-1", fromMe: false },
    update: {
      message: { editedMessage: { message: { conversation: "text only" } } },
    },
  }]);

  assert.deepEqual(webhookEdits[0].payload.attachments, []);
  assert.deepEqual(webhookEdits[0].payload.files, []);
});

test("forwards a changed WhatsApp attachment once and preserves its mapping", async () => {
  const {
    handlers,
    mediaDownloads,
    messageMap,
    webhookEdits,
  } = createHarness();
  messageMap.link("discord-1", "chat-a", {
    ...waMessage(),
    message: {
      imageMessage: {
        caption: "before",
        mimetype: "image/jpeg",
        fileSha256: Buffer.from("old media"),
      },
    },
  });
  const update = {
    key: { remoteJid: "chat-a", id: "wa-1", fromMe: false },
    update: {
      message: {
        editedMessage: {
          message: {
            imageMessage: {
              caption: "after",
              mimetype: "image/png",
              fileSha256: Buffer.from("new media"),
            },
          },
        },
      },
    },
  };

  await handlers.handleWhatsAppMessageUpdates([update]);
  await handlers.handleWhatsAppMessageUpdates([update]);

  assert.equal(mediaDownloads.length, 1);
  assert.equal(mediaDownloads[0][1], "buffer");
  assert.deepEqual(webhookEdits.map(({ payload }) => payload.files), [
    [{
      attachment: Buffer.from("edited media"),
      contentType: "image/png",
      name: "whatsapp-wa-1.png",
    }],
  ]);
  assert.equal(
    messageMap.getWhatsAppMessageById("chat-a", "wa-1").message.imageMessage.caption,
    "after"
  );
});

test("replaces only the mapped Discord attachment when filenames collide", async () => {
  const {
    discordMessage,
    handlers,
    messageMap,
    webhook,
    webhookEdits,
  } = createHarness();
  const keptAttachment = { id: "kept", name: "same.png" };
  const replacedAttachment = { id: "replaced", name: "same.png" };
  const newAttachment = { id: "new", name: "same.png" };
  discordMessage.attachments = new Map([
    [keptAttachment.id, keptAttachment],
    [replacedAttachment.id, replacedAttachment],
  ]);
  webhook.editMessage = async (id, payload) => {
    webhookEdits.push({ id, payload });
    return {
      attachments: new Map([
        [keptAttachment.id, keptAttachment],
        [newAttachment.id, newAttachment],
      ]),
    };
  };
  messageMap.link("discord-1", "chat-a", {
    ...waMessage(),
    _bridgeDiscordAttachmentId: replacedAttachment.id,
    message: {
      imageMessage: {
        caption: "before",
        mimetype: "image/png",
        fileName: "same.png",
        fileSha256: Buffer.from("old media"),
      },
    },
  });

  await handlers.handleWhatsAppMessageUpdates([{
    key: { remoteJid: "chat-a", id: "wa-1", fromMe: false },
    update: {
      message: { editedMessage: { message: {
        imageMessage: {
          caption: "after",
          mimetype: "image/png",
          fileName: "same.png",
          fileSha256: Buffer.from("new media"),
        },
      } } },
    },
  }]);

  assert.deepEqual(webhookEdits[0].payload.attachments, [
    { id: "kept", filename: "same.png", description: undefined },
  ]);
  assert.equal(
    messageMap.getWhatsAppMessageById("chat-a", "wa-1")
      ._bridgeDiscordAttachmentId,
    "new"
  );
});

test("unlinks WhatsApp edits whose Discord destination was deleted", async () => {
  const { channel, handlers, messageMap, webhookEdits } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage());
  channel.messages.fetch = async () => {
    const error = new Error("Unknown Message");
    error.code = "10008";
    throw error;
  };

  await assert.doesNotReject(() =>
    handlers.handleWhatsAppMessageUpdates([{
      key: { remoteJid: "chat-a", id: "wa-1", fromMe: false },
      update: {
        message: { editedMessage: { message: { conversation: "edited" } } },
      },
    }])
  );
  assert.equal(messageMap.getDiscordMessageId("chat-a", "wa-1"), undefined);
  assert.deepEqual(webhookEdits, []);
});

test("ignores WhatsApp edits whose mapping is unavailable after restart", async () => {
  const { fetched, handlers, webhookEdits } = createHarness();
  await assert.doesNotReject(() =>
    handlers.handleWhatsAppMessageUpdates([{
      key: { remoteJid: "chat-a", id: "wa-unknown", fromMe: false },
      update: {
        message: { editedMessage: { message: { conversation: "edited" } } },
      },
    }])
  );
  assert.deepEqual(fetched, []);
  assert.deepEqual(webhookEdits, []);
});

test("ignores stale WhatsApp edit events", async () => {
  const { handlers, messageMap, webhookEdits } = createHarness();
  messageMap.link("discord-1", "chat-a", {
    ...waMessage(),
    message: { conversation: "original" },
  });
  const key = { remoteJid: "chat-a", id: "wa-1", fromMe: false };
  await handlers.handleWhatsAppMessageUpdates([{
    key,
    update: {
      message: {
        protocolMessage: {
          timestampMs: 200,
          editedMessage: { conversation: "latest" },
        },
      },
    },
  }]);
  await handlers.handleWhatsAppMessageUpdates([{
    key,
    update: {
      message: {
        protocolMessage: {
          timestampMs: 100,
          editedMessage: { conversation: "stale" },
        },
      },
    },
  }]);

  assert.equal(webhookEdits.length, 1);
  assert.equal(webhookEdits[0].payload.content, "latest");
  assert.equal(messageMap.getWhatsAppMessageById("chat-a", "wa-1").message.conversation,
    "latest");
});

test("deduplicates identical WhatsApp edits but applies conflicting equal-timestamp edits in arrival order", async () => {
  const { handlers, messageMap, webhookEdits } = createHarness();
  messageMap.link("discord-1", "chat-a", {
    ...waMessage(),
    message: { conversation: "original" },
  });
  const update = (text) => ({
    key: { remoteJid: "chat-a", id: "wa-1", fromMe: false },
    update: {
      message: {
        protocolMessage: {
          timestampMs: 200,
          editedMessage: { conversation: text },
        },
      },
    },
  });

  await handlers.handleWhatsAppMessageUpdates([update("first")]);
  await handlers.handleWhatsAppMessageUpdates([update("first")]);
  await handlers.handleWhatsAppMessageUpdates([update("second")]);

  assert.deepEqual(webhookEdits.map(({ payload }) => payload.content), [
    "first",
    "second",
  ]);
  assert.equal(
    messageMap.getWhatsAppMessageById("chat-a", "wa-1").message.conversation,
    "second"
  );
});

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
    files: [],
    attachments: [],
    allowedMentions: { parse: [] },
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
