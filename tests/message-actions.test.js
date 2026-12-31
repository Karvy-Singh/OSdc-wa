const test = require("node:test");
const assert = require("node:assert/strict");

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createMessageActionHandlers } = require("../src/helpers/message-actions");
const { createMessageMap } = require("../src/helpers/message-map");
const { createRoutingPolicy } = require("../src/helpers/routing");
const { createWhatsAppMessageHandler } = require("../src/whatsapp-to-discord");

function waMessage(id = "wa-1") {
  return { key: { remoteJid: "chat-a", id } };
}

function createHarness(messageMap = createMessageMap(), getDirection, accountLinks) {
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
  const channels = new Map([["channel-a", channel]]);
  const webhooks = new Map([["channel-a", webhook]]);
  const whatsappToDiscord = new Map([["chat-a", ["channel-a"]]]);
  const discordToWhatsApp = new Map([["channel-a", "chat-a"]]);
  const routing = createRoutingPolicy({ discordToWhatsApp, getDirection });
  routing.replaceGroups([{ id: "chat-a", announce: false, isCommunityAnnounce: false }]);
  const options = {
    accountLinks,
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
        fetch: async (id) => channels.get(id),
      },
    },
    discordGuildId: "guild-a",
    getWhatsApp: () => whatsapp,
    messageMap,
    routing,
    webhooks,
    whatsappToDiscord,
    discordToWhatsApp,
  };
  const handlers = createMessageActionHandlers(options);
  const forward = createWhatsAppMessageHandler({ ...options, whatsapp });
  return {
    whatsapp,
    channel,
    downloads,
    forward,
    channels,
    webhooks,
    whatsappToDiscord,
    discordToWhatsApp,
    deleted,
    discordMessage,
    edited,
    fetched,
    handlers,
    messageMap,
    pinned,
    pinnedIds,
    reacted,
    routing,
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
  messageMap.link("discord-1", "chat-a", first, "channel-a");
  messageMap.link("discord-1", "chat-a", second, "channel-a");

  await handlers.handleDiscordMessageDelete({ id: "discord-1", channelId: "channel-a", guildId: "guild-a" });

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

  await handlers.handleDiscordMessageDelete({ id: "discord-1", guildId: "guild-a", channelId: "channel-a" });

  assert.deepEqual(sent, [{ chatId: "chat-a", payload: { delete: message.key } }]);
});

test("adding a send-only channel still lets the only Discord copy revoke WhatsApp spam", async () => {
  const { forward, handlers, sent, discordToWhatsApp, whatsappToDiscord, webhooks, webhook, messageMap } =
    createHarness(undefined, (_, id) => id === "announcements" ? "discord-to-whatsapp" : "both");
  const remove = async (id) => {
    const { key } = waMessage(id);
    webhook.send = async () => ({ id: "mod-" + id });
    await forward({ key, message: { conversation: "spam" } });
    assert.equal(messageMap.getDiscordMessageId("chat-a", id, "channel-a"), "mod-" + id);
    assert.equal(messageMap.getDiscordMessageId("chat-a", id, "announcements"), undefined);
    await handlers.handleDiscordMessageDelete({ id: "mod-" + id, channelId: "channel-a", guildId: "guild-a" });
  };
  await remove("first");
  discordToWhatsApp.set("announcements", "chat-a");
  whatsappToDiscord.get("chat-a").push("announcements");
  webhooks.set("announcements", { send: async () => ({ id: "discord-2" }) });
  await remove("second");
  assert.deepEqual(sent.map(({ payload }) => payload.delete.id), ["first", "second"]);
});

test("deleting one WhatsApp part of a Discord message deletes the source", async () => {
  const { handlers, messageMap, deleted, sent } = createHarness();
  const photo = waMessage("wa-2");
  messageMap.link("discord-1", "chat-a", { ...waMessage(), bridge: { part: "text" } }, "channel-a");
  messageMap.link("discord-1", "chat-a", { ...photo, bridge: { part: "file:a" } }, "channel-a");

  await handlers.handleWhatsAppMessageUpdates([
    { key: { ...photo.key, participant: "admin" }, update: { messageStubType: 1 } },
  ]);

  assert.deepEqual(deleted, ["discord-1"]);
  assert.deepEqual(messageMap.getWhatsAppMessages("discord-1"), []);
  await handlers.handleDiscordMessageDelete({ id: "discord-1", channelId: "channel-a", guildId: "guild-a" });
  assert.deepEqual(sent, []);
});

for (const when of ["before", "during"]) {
  test(`a reverse delete blocked ${when} the Discord fetch keeps other WhatsApp parts linked`, async () => {
    let direction = when === "before" ? "discord-to-whatsapp" : "both";
    const { channel, handlers, messageMap, deleted, sent } = createHarness(undefined, () => direction);
    const text = { ...waMessage(), bridge: { part: "text" } };
    const photo = { ...waMessage("wa-2"), bridge: { part: "file:a" } };
    messageMap.link("discord-1", "chat-a", text, "channel-a");
    messageMap.link("discord-1", "chat-a", photo, "channel-a");
    const fetch = channel.messages.fetch;
    channel.messages.fetch = async (id) => {
      direction = "discord-to-whatsapp";
      return fetch(id);
    };

    await handlers.handleWhatsAppMessageUpdates([{ key: photo.key, update: { messageStubType: 1 } }]);
    assert.deepEqual(deleted, []);
    assert.deepEqual(messageMap.getWhatsAppMessages("discord-1"), [text]);
    assert.equal(messageMap.getDiscordMessageId("chat-a", "wa-2", "channel-a"), undefined);
    assert.equal(messageMap.getWhatsAppMessages("discord-1", true)[1].missing, true);

    await handlers.handleDiscordMessageDelete({ id: "discord-1", channelId: "channel-a", guildId: "guild-a" });
    assert.deepEqual(sent, [{ chatId: "chat-a", payload: { delete: text.key } }]);
  });
}

test("a restarted bridge revokes a contact message before it knows the LID alias", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
  const file = path.join(dir, "links.sqlite");
  let map = createMessageMap(file);
  t.after(() => {
    map.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const key = { remoteJid: "456@lid", id: "wa-1" };
  map.link("discord-1", "chat-a", { key }, "channel-a");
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
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");

  await handlers.handleWhatsAppMessageUpdates([
    { key: { remoteJid: "chat-a", id: "wa-1" }, update: { messageStubType: 1 } },
    { key: { remoteJid: "chat-a", id: "ignored" }, update: { messageStubType: 2 } },
  ]);

  assert.deepEqual(deleted, ["discord-1"]);
  assert.equal(messageMap.getDiscordMessageId("chat-a", "wa-1"), undefined);
});

test("forwards WhatsApp edits to webhook messages", async () => {
  const { fetched, handlers, messageMap, webhookEdits } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");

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
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");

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

test("an edited WhatsApp message shows a linked member as a silent Discord mention", async () => {
  const jid = "105252938350827@lid";
  const { forward, handlers, webhookEdits } = createHarness(undefined, undefined, {
    findDiscordId: (mentioned) => mentioned === jid ? "123456789012345678" : undefined,
  });
  await forward({ ...waMessage(), message: { conversation: "before" } });
  await handlers.handleWhatsAppMessageUpdates([edit({
    extendedTextMessage: { text: "hi @105252938350827", contextInfo: { mentionedJid: [jid] } },
  }, 2)]);
  assert.deepEqual(webhookEdits.map(({ payload }) => payload), [
    { content: "hi <@123456789012345678>", allowedMentions: { parse: [] } },
  ]);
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
    handlers.handleDiscordMessageDelete({ id: "discord-1", guildId: "guild-a", channelId: "channel-a" }),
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
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");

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
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");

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
  messageMap.link("discord-1", "chat-a", linked, "channel-a");
  const reaction = {
    emoji: { id: null, name: "👍" },
    message: { id: "discord-1", channelId: "channel-a", guildId: "guild-a" },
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
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await handlers.handleDiscordReactionAdd({
      emoji: { id: "custom", name: "party" },
      message: { id: "discord-1", channelId: "channel-a", guildId: "guild-a" },
    }, { id: "user-a", bot: false });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(sent.length, 0);
});

test("keeps a shared WhatsApp reaction until its final sender removes it", async () => {
  const { handlers, messageMap, reacted, removed } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");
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
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");
  await handlers.handleDiscordReactionAdd({
    emoji: { id: null, name: "👍" },
    message: { id: "discord-1", channelId: "channel-a", guildId: "guild-a" },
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
  messageMap.link("discord-1", "chat-a", first, "channel-a");
  messageMap.link("discord-1", "chat-a", second, "channel-a");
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
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");
  assert.equal(await handlers.handleWhatsAppPin(pinMessage(1)), true);
  assert.equal(await handlers.handleWhatsAppPin(pinMessage(2)), true);

  assert.deepEqual(pinned, ["Mirrored WhatsApp pin"]);
  assert.deepEqual(unpinned, ["Mirrored WhatsApp unpin"]);
});

test("overlapping reloads finish one pin snapshot before mirroring a pin", async (t) => {
  const { channel, discordMessage, handlers, messageMap } = createHarness();
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");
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
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");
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
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");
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
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");
  await handlers.initializeDiscordPins();
  pinnedIds.add("discord-1");
  await handlers.handleDiscordPinsUpdate(channel);

  await handlers.handleWhatsAppPin(pinMessage(1, true));

  assert.deepEqual(pinned, []);
});

function fanOutHarness(getDirection) {
  const a = createHarness(undefined, getDirection);
  const b = createHarness();
  b.channel.id = "channel-b";
  a.channels.set("channel-b", b.channel);
  a.webhooks.set("channel-b", b.webhook);
  a.whatsappToDiscord.set("chat-a", ["channel-a", "channel-b"]);
  a.discordToWhatsApp.set("channel-b", "chat-a");
  const source = waMessage();
  a.messageMap.link("discord-1", "chat-a", source, "channel-a");
  a.messageMap.link("discord-2", "chat-a", source, "channel-b");
  return { a, b, handlers: a.handlers, key: source.key };
}

for (const action of ["edit", "delete"]) {
  test(`a WhatsApp ${action} reaches a slow mirror without holding up the fast one`, async () => {
    const { a, b, handlers } = fanOutHarness();
    const slow = Promise.withResolvers();
    a.webhook.send = async () => ({ id: "fast" });
    b.webhook.send = () => slow.promise;
    const deliver = createWhatsAppMessageHandler({
      ...a,
      baileys: {
        normalizeMessageContent: (message) => message,
        getContentType: () => "conversation",
      },
      whatsapp: { profilePictureUrl: async () => undefined },
    });
    const { key } = waMessage("new");
    const sending = deliver({ key, message: { conversation: "original" } });
    await new Promise(setImmediate);
    const update = action === "edit"
      ? { message: { editedMessage: { message: { conversation: "changed" } } } }
      : { messageStubType: 1 };
    const applying = handlers.handleWhatsAppMessageUpdates([{ key, update }]);
    await new Promise(setImmediate);
    const affected = (mirror) => action === "edit"
      ? mirror.webhookEdits.map(({ id }) => id)
      : mirror.fetched;
    assert.deepEqual(affected(a), ["fast"]);
    assert.deepEqual(affected(b), []);
    slow.resolve({ id: "slow" });
    await Promise.all([sending, applying]);
    assert.deepEqual(affected(b), ["slow"]);
    if (action === "delete") assert.equal(a.messageMap.getWhatsAppMessage("slow"), undefined);
  });
}

test("WhatsApp revocation blocks replay to both a delivered copy and a failed destination", async (t) => {
  t.mock.method(console, "error", () => {});
  const { a, b, handlers } = fanOutHarness();
  const original = { ...waMessage("new"), message: { conversation: "original" } };
  let failedAttempts = 0;
  a.webhook.send = async () => ({ id: "new-a" });
  b.webhook.send = async () => {
    failedAttempts++;
    if (failedAttempts === 1) throw new Error("offline");
    return { id: "replayed-b" };
  };

  await a.forward(original);
  await handlers.handleWhatsAppMessageUpdates([
    { key: original.key, update: { messageStubType: 1 } },
  ], a.forward);
  await a.forward(original);
  await handlers.handleWhatsAppMessageUpdates([{
    key: original.key,
    update: { message: { editedMessage: { message: original.message } } },
  }], a.forward);

  assert.deepEqual(a.fetched, ["new-a"]);
  assert.equal(a.messageMap.getDiscordMessageId("chat-a", "new", "channel-a"), undefined);
  assert.equal(a.messageMap.getDiscordMessageId("chat-a", "new", "channel-b"), undefined);
  assert.equal(failedAttempts, 1);
});

test("edits and revocations use the matching webhook and message in every channel", async () => {
  const { a, b, handlers, key } = fanOutHarness();
  await handlers.handleWhatsAppMessageUpdates([{
    key, update: { message: { editedMessage: { message: { conversation: "new" } } } },
  }]);
  assert.deepEqual(a.webhookEdits.map(({ id }) => id), ["discord-1"]);
  assert.deepEqual(b.webhookEdits.map(({ id }) => id), ["discord-2"]);

  const revoke = { key, update: { messageStubType: 1 } };
  await handlers.handleWhatsAppMessageUpdates([revoke, revoke]);
  assert.deepEqual(a.fetched, ["discord-1"]);
  assert.deepEqual(b.fetched, ["discord-2"]);
  assert.equal(a.deleted.length, 1);
  assert.equal(b.deleted.length, 1);
  const sends = [];
  for (const mirror of [a, b]) mirror.webhook.send = async () => sends.push("replayed");
  await a.forward({ key, message: { conversation: "original" } });
  assert.deepEqual(sends, []);
  for (const [id, channelId] of [["discord-1", "channel-a"], ["discord-2", "channel-b"]]) {
    assert.equal(a.messageMap.getWhatsAppMessage(id), undefined);
    await handlers.handleDiscordMessageDelete({ id, channelId, guildId: "guild-a" });
  }
  assert.deepEqual(a.sent, []);
});

test("a second copy linked during the group check protects the WhatsApp original", async () => {
  const { a, handlers } = fanOutHarness();
  a.messageMap.unlinkChannel("chat-a", "channel-b");
  a.routing.refreshGroup = async () => {
    a.messageMap.link("discord-2", "chat-a", waMessage(), "channel-b");
  };
  await handlers.handleDiscordMessageDelete({ id: "discord-1", channelId: "channel-a", guildId: "guild-a" });
  assert.deepEqual(a.sent, []);
  assert.ok(a.messageMap.getWhatsAppMessage("discord-2"));
});

test("a channel switched to send-only still holds its earlier copy", async () => {
  let direction = "both";
  const { a, handlers, key } = fanOutHarness((_, id) => id === "channel-b" ? direction : "both");
  direction = "discord-to-whatsapp";
  await handlers.handleDiscordMessageDelete({ id: "discord-1", channelId: "channel-a", guildId: "guild-a" });
  assert.deepEqual(a.sent, []);
  assert.equal(a.messageMap.getDiscordMessageId("chat-a", key.id, "channel-b"), "discord-2");
});

test("a removed copy does not block the last moderator, and receive-only cannot revoke", async () => {
  const { a, handlers, key } = fanOutHarness((_, id) => id === "channel-b" ? "whatsapp-to-discord" : "both");
  await handlers.handleDiscordMessageDelete({ id: "discord-2", channelId: "channel-b", guildId: "guild-a" });
  assert.deepEqual(a.sent, []);
  await handlers.handleDiscordMessageDelete({ id: "discord-1", channelId: "channel-a", guildId: "guild-a" });
  assert.deepEqual(a.sent, [{ chatId: "chat-a", payload: { delete: key } }]);
});

test("the only copy cannot revoke after switching to receive-only", async () => {
  let direction = "both";
  const { handlers, messageMap, sent } = createHarness(undefined, () => direction);
  messageMap.link("discord-1", "chat-a", waMessage(), "channel-a");
  direction = "whatsapp-to-discord";
  await handlers.handleDiscordMessageDelete({ id: "discord-1", channelId: "channel-a", guildId: "guild-a" });
  assert.deepEqual(sent, []);
  assert.equal(messageMap.getWhatsAppMessage("discord-1"), undefined);
});

test("deleting a mirror leaves the other copy linked and the original intact", async () => {
  const { a, b, handlers, key } = fanOutHarness();
  await handlers.handleDiscordMessageDelete({ id: "discord-1", channelId: "channel-a", guildId: "guild-a" });
  assert.deepEqual(a.sent, []);
  assert.equal(a.messageMap.getWhatsAppMessage("discord-1"), undefined);
  assert.equal(a.messageMap.getWhatsAppMessage("discord-2").key, key);
  await handlers.handleWhatsAppMessageUpdates([{ key, update: { messageStubType: 1 } }]);
  assert.deepEqual(a.fetched, []);
  assert.deepEqual(b.fetched, ["discord-2"]);

  const outgoing = waMessage("out");
  outgoing.key.fromMe = true;
  a.messageMap.link("source", "chat-a", outgoing, "channel-a");
  await handlers.handleDiscordMessageDelete({ id: "source", channelId: "channel-a", guildId: "guild-a" });
  assert.deepEqual(a.sent, [{ chatId: "chat-a", payload: { delete: outgoing.key } }]);
});

test("an inaccessible channel does not block actions or reaction retries in another", async (t) => {
  const { a, b, handlers, key } = fanOutHarness();
  t.mock.method(console, "error", () => {});
  a.channels.delete("channel-a");
  a.webhook.editMessage = async () => { throw new Error("missing webhook"); };
  await handlers.handleWhatsAppMessageUpdates([{
    key, update: { message: { protocolMessage: { editedMessage: { conversation: "hi" } } } },
  }]);
  assert.equal(b.webhookEdits[0].payload.content, "hi");

  const reaction = (text) => ({ key, reaction: { text, key: { participant: "alice" } } });
  await handlers.handleWhatsAppReactions([reaction("ok")]);
  a.channels.set("channel-a", a.channel);
  await handlers.handleWhatsAppReactions([reaction("ok")]);
  assert.deepEqual(a.reacted, ["ok"]);
  assert.deepEqual(b.reacted, ["ok"]);

  a.channels.delete("channel-a");
  await handlers.handleWhatsAppMessageUpdates([{ key, update: { messageStubType: 1 } }]);
  assert.equal(b.deleted.length, 1);
});

test("pin changes reach both mirrors and suppress each copy's echo", async () => {
  const { a, b, handlers, key } = fanOutHarness();
  await handlers.initializeDiscordPins();
  const pin = (type, fromMe = false) => ({
    key: { remoteJid: "chat-a", fromMe },
    message: { pinInChatMessage: { key, type } },
  });
  await handlers.handleWhatsAppPin(pin(1));
  assert.equal(a.pinned.length, 1);
  assert.equal(b.pinned.length, 1);
  a.pinnedIds.add("discord-1");
  b.pinnedIds.add("discord-2");
  await handlers.handleDiscordPinsUpdate(a.channel);
  await handlers.handleDiscordPinsUpdate(b.channel);
  assert.deepEqual(a.sent, []);
  b.pinnedIds.clear();
  await handlers.handleDiscordPinsUpdate(b.channel);
  assert.deepEqual(a.sent, [{ chatId: "chat-a", payload: { pin: key, type: 2 } }]);
  await handlers.handleWhatsAppPin(pin(2, true));
  assert.deepEqual(a.unpinned, []);
  assert.deepEqual(b.unpinned, []);
});

test("removing a Discord route preserves its pending pin echoes for the live sibling", async () => {
  const { a, b, handlers } = fanOutHarness();
  await handlers.initializeDiscordPins();
  a.pinnedIds.add("discord-1");
  b.pinnedIds.add("discord-2");
  await handlers.handleDiscordPinsUpdate(a.channel);
  await handlers.handleDiscordPinsUpdate(b.channel);
  assert.deepEqual(a.sent.map(({ payload }) => payload.type), [1, 1]);

  a.whatsappToDiscord.set("chat-a", ["channel-b"]);
  a.discordToWhatsApp.delete("channel-a");
  await handlers.initializeDiscordPins();
  await handlers.handleWhatsAppPin(pinMessage(1, true));
  await handlers.handleWhatsAppPin(pinMessage(1, true));
  assert.deepEqual(b.pinned, []);
});

test("only the Discord copy that set the latest reaction can remove it", async () => {
  const { a, handlers, key } = fanOutHarness();
  const user = { id: "alice" };
  const react = (id, channelId) => ({
    emoji: { name: "ok" }, message: { id, channelId, guildId: "guild-a" },
  });
  await handlers.handleDiscordReactionAdd(react("discord-1", "channel-a"), user);
  await handlers.handleDiscordReactionAdd(react("discord-2", "channel-b"), user);
  await handlers.handleDiscordReactionRemove(react("discord-1", "channel-a"), user);
  await handlers.handleWhatsAppReactions([{ key, reaction: { key: { fromMe: true }, text: "ok" } }]);
  assert.deepEqual(a.fetched, []);
  await handlers.handleDiscordReactionRemove(react("discord-2", "channel-b"), user);
  assert.deepEqual(a.sent.map(({ payload }) => payload.react.text), ["ok", "ok", ""]);
});

test("a failed reaction in A cannot erase the newer reaction from B", async (t) => {
  const { a, handlers } = fanOutHarness();
  t.mock.method(console, "error", () => {});
  const first = Promise.withResolvers();
  const send = a.whatsapp.sendMessage;
  a.whatsapp.sendMessage = (chatId, payload) =>
    payload.react.text === "👍" ? first.promise : send(chatId, payload);
  const user = { id: "alice" };
  const react = (id, channelId, name) => ({
    emoji: { name }, message: { id, channelId, guildId: "guild-a" },
  });
  const second = react("discord-2", "channel-b", "🎉");
  const addA = handlers.handleDiscordReactionAdd(react("discord-1", "channel-a", "👍"), user);
  const addB = handlers.handleDiscordReactionAdd(second, user);
  await new Promise(setImmediate);
  first.reject(new Error("failed to send A"));
  await Promise.all([addA, addB]);
  await handlers.handleDiscordReactionRemove(second, user);
  assert.deepEqual(a.sent.map(({ payload }) => payload.react.text), ["🎉", ""]);
});

test("WhatsApp actions skip a Discord-only mirror and still reach its sibling", async () => {
  let direction = "both";
  const { a, b, handlers, key } = fanOutHarness(
    (chatId, channelId) => channelId === "channel-a" ? direction : "whatsapp-to-discord"
  );
  await handlers.initializeDiscordPins();
  direction = "discord-to-whatsapp";
  const react = (text) => ({ key, reaction: { text, key: { participant: "alice" } } });

  await handlers.handleWhatsAppMessageUpdates([{
    key, update: { message: { editedMessage: { message: { conversation: "new" } } } },
  }]);
  await handlers.handleWhatsAppPin(pinMessage(1));
  await handlers.handleWhatsAppPin(pinMessage(2));
  await handlers.handleWhatsAppReactions([react("👍"), react("")]);
  await handlers.handleWhatsAppMessageUpdates([{ key, update: { messageStubType: 1 } }]);

  assert.deepEqual(a.webhookEdits, []);
  assert.deepEqual(a.fetched, []);
  assert.deepEqual(b.webhookEdits.map(({ id }) => id), ["discord-2"]);
  assert.equal(b.pinned.length, 1);
  assert.equal(b.unpinned.length, 1);
  assert.deepEqual(b.reacted, ["👍"]);
  assert.deepEqual(b.removed, ["bridge-bot"]);
  assert.equal(b.deleted.length, 1);
  assert.equal(a.messageMap.getWhatsAppMessage("discord-1"), undefined);
  assert.equal(a.messageMap.getWhatsAppMessage("discord-2"), undefined);
});

test("Discord actions honor one-way mappings and blocked deletes unlink locally", async () => {
  let direction = "both";
  const { a, b, handlers, key } = fanOutHarness(
    (chatId, channelId) => channelId === "channel-a" ? direction : "discord-to-whatsapp"
  );
  await handlers.initializeDiscordPins();
  const user = { id: "alice" };
  const react = (id, channelId) => ({
    emoji: { name: "👍" },
    message: { id, channelId, guildId: "guild-a" },
  });
  const reactionA = react("discord-1", "channel-a");
  const reactionB = react("discord-2", "channel-b");
  await handlers.handleDiscordReactionAdd(reactionA, user);
  a.sent.length = 0;
  direction = "whatsapp-to-discord";

  a.pinnedIds.add("discord-1");
  await handlers.handleDiscordPinsUpdate(a.channel);
  a.pinnedIds.clear();
  await handlers.handleDiscordPinsUpdate(a.channel);
  await handlers.handleDiscordReactionRemove(reactionA, user);
  await handlers.handleDiscordReactionAdd(reactionA, user);
  const outgoing = waMessage("out");
  outgoing.key.fromMe = true;
  a.messageMap.link("source", "chat-a", outgoing, "channel-a");
  await handlers.handleDiscordMessageDelete({
    id: "source", channelId: "channel-a", guildId: "guild-a",
  });
  assert.deepEqual(a.sent, []);
  assert.equal(a.messageMap.getWhatsAppMessage("source"), undefined);

  b.pinnedIds.add("discord-2");
  await handlers.handleDiscordPinsUpdate(b.channel);
  await handlers.handleWhatsAppPin(pinMessage(1, true));
  await handlers.handleDiscordReactionAdd(reactionB, user);
  await handlers.handleDiscordReactionRemove(reactionB, user);
  await handlers.handleWhatsAppReactions([
    { key, reaction: { text: "👍", key: { fromMe: true } } },
    { key, reaction: { text: "", key: { fromMe: true } } },
  ]);
  assert.deepEqual(a.pinned, []);
  assert.deepEqual(b.pinned, []);
  assert.deepEqual(a.reacted, []);
  assert.deepEqual(b.reacted, []);
  assert.deepEqual(a.sent.map(({ payload }) => payload.type ?? payload.react.text), [1, "👍", ""]);

  const sent = waMessage("sent-b");
  sent.key.fromMe = true;
  a.messageMap.link("source-b", "chat-a", sent, "channel-b");
  await handlers.handleDiscordMessageDelete({
    id: "source-b", channelId: "channel-b", guildId: "guild-a",
  });
  assert.deepEqual(a.sent.at(-1), { chatId: "chat-a", payload: { delete: sent.key } });
});

test("WhatsApp actions recheck the route after fetching Discord messages", async (t) => {
  for (const [actionName, act, outputName] of [
    ["edit", (handlers, key) => handlers.handleWhatsAppMessageUpdates([{
      key, update: { message: { editedMessage: { message: { conversation: "new" } } } },
    }]), "edited"],
    ["delete", (handlers, key) => handlers.handleWhatsAppMessageUpdates([
      { key, update: { messageStubType: 1 } },
    ]), "deleted"],
    ["pin", (handlers) => handlers.handleWhatsAppPin(pinMessage(1)), "pinned"],
    ["reaction", (handlers, key) => handlers.handleWhatsAppReactions([
      { key, reaction: { text: "👍", key: { participant: "alice" } } },
    ]), "reacted"],
  ]) {
    await t.test(actionName, async () => {
      const { a, b, handlers, key } = fanOutHarness();
      await handlers.initializeDiscordPins();
      for (const mirror of [a, b]) {
        mirror.webhook.editMessage = async () => { throw new Error("Fetch reply embed"); };
        mirror.discordMessage.webhookId = null;
      }
      const fetching = Promise.withResolvers();
      const fetched = Promise.withResolvers();
      a.channel.messages.fetch = () => {
        fetching.resolve();
        return fetched.promise;
      };

      const pending = act(handlers, key);
      await fetching.promise;
      a.routing.toDiscord = (chatId, channelId) => chatId === "chat-a" && channelId === "channel-b";
      fetched.resolve(a.discordMessage);
      await pending;
      assert.equal(a[outputName].length, 0);
      assert.equal(b[outputName].length, 1);
    });
  }
});
