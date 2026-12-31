const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { StickerFormatType } = require("discord.js");
const sharp = require("sharp");

const { createDiscordMessageHandler } = require("../src/discord-to-whatsapp");
const { createMessageMap } = require("../src/helpers/message-map");
const { createRoutingPolicy } = require("../src/helpers/routing");
const { createWhatsAppMessageHandler } = require("../src/whatsapp-to-discord");

function createHarness(overrides = {}) {
  const calls = [];
  const links = [];
  const quoted = { key: { remoteJid: "chat-a", id: "quoted-wa" } };
  const whatsapp = {
    async sendMessage(chatId, payload, options) {
      calls.push({ chatId, payload, options });
      return {
        key: { remoteJid: chatId, id: `sent-${calls.length}` },
        message: payload.text
          ? { extendedTextMessage: { text: payload.text } }
          : undefined,
      };
    },
  };
  const messageMap = createMessageMap();
  messageMap.link("reply-target", "chat-a", quoted, "channel-a");
  const link = messageMap.link;
  messageMap.link = (...args) => {
    links.push(args);
    link(...args);
  };
  const discordToWhatsApp = overrides.discordToWhatsApp || new Map([["channel-a", "chat-a"]]);
  const handler = createDiscordMessageHandler({
    discordGuildId: "guild-a",
    discordWebhookIds: new Set(["bridge-webhook"]),
    discordToWhatsApp,
    getWhatsApp: () => whatsapp,
    messageMap,
    ...overrides,
    routing: {
      acceptsDiscord: (chatId, channelId) => !!chatId && discordToWhatsApp.get(channelId) === chatId,
      refreshGroup() {},
      toWhatsApp: (chatId, channelId) => discordToWhatsApp.get(channelId) === chatId,
      ...overrides.routing,
    },
  });
  return { calls, handler, links, quoted, whatsapp };
}

function discordMessage(overrides = {}) {
  return {
    id: "discord-1",
    author: { id: "user-a", bot: false, displayName: "Fallback" },
    member: { displayName: "Alice" },
    guildId: "guild-a",
    channelId: "channel-a",
    content: "hello",
    cleanContent: "hello",
    createdTimestamp: 1_000,
    reference: null,
    attachments: new Map(),
    stickers: new Map(),
    ...overrides,
  };
}

test("ignores bridge messages, other guilds, empty messages, unmapped channels, and disconnects", async (t) => {
  const refreshGroup = t.mock.fn();
  const { calls, handler } = createHarness({
    routing: { refreshGroup, toWhatsApp: () => true },
  });
  await handler(discordMessage({
    author: { id: "bridge-bot", bot: true },
    client: { user: { id: "bridge-bot" } },
  }));
  await handler(discordMessage({
    author: { id: "bridge-webhook", bot: true },
    webhookId: "bridge-webhook",
  }));
  await handler.handleUpdate(null, discordMessage({ webhookId: "bridge-webhook" }));
  await handler(discordMessage({ guildId: "other" }));
  await handler(discordMessage({ content: "", cleanContent: "" }));
  await handler(discordMessage({ channelId: "other" }));

  const disconnected = createHarness({ getWhatsApp: () => undefined });
  await disconnected.handler(discordMessage());

  assert.equal(calls.length, 0);
  assert.equal(disconnected.calls.length, 0);
  assert.equal(refreshGroup.mock.callCount(), 0);
});

test("both channels route back to one chat without echoing to sibling channels", async () => {
  const messageMap = createMessageMap();
  const channels = ["channel-a", "channel-b"];
  const discordToWhatsApp = new Map(channels.map((id) => [id, "chat-a"]));
  const { handler, calls } = createHarness({
    messageMap,
    discordToWhatsApp,
    discordWebhookIds: new Set(["hook-a", "hook-b"]),
  });
  const mirrored = [];
  const handleWhatsApp = createWhatsAppMessageHandler({
    messageMap,
    whatsappToDiscord: new Map([["chat-a", channels]]),
    routing: { toDiscord: () => true },
    webhooks: new Map(channels.map((id) => [id, { send: () => mirrored.push(id) }])),
    invalidateDiscordSenderContext: () => assert.fail("unexpected sender reset"),
  });

  for (const channelId of channels) {
    const id = "source-" + channelId;
    await handler(discordMessage({ channelId, id }));
    const sent = messageMap.getWhatsAppMessage(id);
    assert.equal(messageMap.getDiscordMessageId("chat-a", sent.key.id, channelId), id);
    await handleWhatsApp({ ...sent, key: { ...sent.key, fromMe: true } });
    await handler(discordMessage({ channelId, webhookId: "hook-a" }));
    await handler(discordMessage({ channelId, webhookId: "hook-b" }));
  }
  assert.deepEqual(calls.map(({ chatId }) => chatId), ["chat-a", "chat-a"]);
  assert.deepEqual(mirrored, []);
});

test("removing a route during a Discord send cannot restore stale links", async () => {
  const messageMap = createMessageMap();
  const discordToWhatsApp = new Map([["channel-a", "chat-a"]]);
  const { handler } = createHarness({
    messageMap, discordToWhatsApp,
    getWhatsApp: () => ({
      async sendMessage() {
        discordToWhatsApp.delete("channel-a");
        return { key: { remoteJid: "chat-a", id: "out" } };
      },
    }),
  });
  await handler(discordMessage());
  assert.equal(messageMap.getWhatsAppMessage("discord-1"), undefined);
});

test("forwards messages from other bots and webhooks", async () => {
  const { calls, handler } = createHarness();

  await handler(discordMessage({
    author: { id: "other-bot", bot: true, displayName: "Helper Bot" },
    member: { displayName: "Helper Bot" },
  }));
  await handler(discordMessage({
    id: "discord-2",
    author: { id: "other-webhook", bot: true, displayName: "News Hook" },
    member: null,
    webhookId: "other-webhook",
    content: "an update",
    cleanContent: "an update",
    createdTimestamp: 2_000,
  }));

  assert.deepEqual(calls.map(({ payload }) => payload.text), [
    "_*Helper Bot*_\nhello",
    "_*News Hook*_\nan update",
  ]);
});

test("forwards text with sender grouping and records each sent message", async () => {
  const { calls, handler, links } = createHarness();

  await handler(discordMessage());
  await handler(discordMessage({ id: "discord-2", content: "again", cleanContent: "again", createdTimestamp: 30_999 }));
  await handler(discordMessage({ id: "discord-3", content: "later", cleanContent: "later", createdTimestamp: 31_000 }));

  assert.deepEqual(calls.map(({ payload }) => payload), [
    { text: "_*Alice*_\nhello" },
    { text: "again" },
    { text: "later" },
  ]);
  assert.deepEqual(links.map(([discordId, chatId]) => [discordId, chatId]), [
    ["discord-1", "chat-a"],
    ["discord-2", "chat-a"],
    ["discord-3", "chat-a"],
  ]);
  assert.deepEqual(links.map((link) => link[3]), Array(3).fill("channel-a"));
});

test("converts Discord Markdown before forwarding text", async () => {
  const { calls, handler } = createHarness();

  await handler(discordMessage({
    content: "**bold** *italic* ~~gone~~",
    cleanContent: "**bold** *italic* ~~gone~~",
  }));

  assert.equal(calls[0].payload.text, "_*Alice*_\n*bold* _italic_ ~gone~");
});

function mappedText(message, header = true) {
  const messageMap = createMessageMap();
  messageMap.link("discord-1", "chat-a", { ...message, bridge: { part: "text", header } }, "channel-a");
  return messageMap;
}

test("forwards Discord edits to the mapped WhatsApp message", async () => {
  const mapped = {
    key: { remoteJid: "chat-a", id: "wa-text" },
    message: { extendedTextMessage: { text: "_*Alice*_\nhello" } },
  };
  const { calls, handler } = createHarness({
    messageMap: mappedText(mapped),
  });

  await handler.handleUpdate(null, discordMessage({
    cleanContent: "edited **text**",
    content: "edited **text**",
  }));

  assert.deepEqual(calls, [{
    chatId: "chat-a",
    payload: {
      text: "_*Alice*_\nedited *text*",
      edit: mapped.key,
    },
    options: undefined,
  }]);
});

test("Discord messages and edits follow a direction changed at runtime", async () => {
  let direction = "both";
  const discordToWhatsApp = new Map([["channel-a", "chat-a"]]);
  const routing = createRoutingPolicy({ discordToWhatsApp, getDirection: () => direction });
  routing.replaceGroups([{ id: "chat-a", announce: false, isCommunityAnnounce: false }]);
  const { handler, calls } = createHarness({ discordToWhatsApp, routing });
  const original = discordMessage();
  await handler(original);
  assert.equal(calls.length, 1);

  direction = "whatsapp-to-discord";
  const blockedEdit = { ...original, content: "blocked", cleanContent: "blocked", editedTimestamp: 2000 };
  await handler(discordMessage({ id: "blocked" }));
  await handler.handleUpdate(original, blockedEdit);
  assert.equal(calls.length, 1);

  const pending = handler(discordMessage({ id: "blocked-before-queue" }));
  direction = "discord-to-whatsapp";
  await pending;
  await handler(original); // replay of the already linked message
  const allowedEdit = { ...original, content: "changed", cleanContent: "changed", editedTimestamp: 3000 };
  await handler.handleUpdate(blockedEdit, allowedEdit);
  await handler(discordMessage({ id: "allowed" }));
  assert.equal(calls.length, 3);
  assert.equal(calls[1].payload.edit.id, "sent-1");
  assert.match(calls[1].payload.text, /changed$/);
  assert.equal(calls[2].payload.edit, undefined);
});

test("replaying a caption edit after restart does not resend the attachment", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
  const file = path.join(dir, "links.sqlite");
  let messageMap = createMessageMap(file);
  t.after(() => {
    messageMap.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { handler, calls, whatsapp } = createHarness({ messageMap });
  const photo = { id: "1", url: "https://example.test/1.png", contentType: "image/png" };
  const original = discordMessage({ attachments: new Map([[photo.id, photo]]) });
  const edit = { ...original, content: "today", cleanContent: "today", editedTimestamp: 3000 };
  await handler(original);
  await handler.handleUpdate(original, edit);
  messageMap.close();

  messageMap = createMessageMap(file);
  const restarted = createHarness({ messageMap, getWhatsApp: () => whatsapp });
  await restarted.handler.handleUpdate(null, edit);
  await restarted.handler.handleUpdate(null, { ...original, editedTimestamp: 2000 });
  const next = { ...edit, content: "tomorrow", cleanContent: "tomorrow", editedTimestamp: 4000 };
  await restarted.handler.handleUpdate(null, next);

  const key = { remoteJid: "chat-a", id: "sent-1" };
  assert.deepEqual(calls.map(({ payload }) => payload), [
    { text: "_*Alice*_\nhello" },
    { image: { url: photo.url }, mimetype: "image/png" },
    { text: "_*Alice*_\ntoday", edit: key },
    { text: "_*Alice*_\ntomorrow", edit: key },
  ]);
  assert.equal(messageMap.getDiscordMessageId("chat-a", "sent-2"), original.id);
});

test("concurrent Discord updates send only the new attachment and revoke the old one", async () => {
  const messageMap = createMessageMap();
  const { handler, calls } = createHarness({ messageMap });
  const photo = (id) => [id, { contentType: "image/png", url: `https://example.test/${id}` }];
  const before = discordMessage({ attachments: new Map([photo("a"), photo("b")]) });
  const after = { ...before, attachments: new Map([photo("b"), photo("c")]), editedTimestamp: 2000 };
  await handler(before);
  await Promise.all([
    handler.handleUpdate(before, { id: before.id, channelId: before.channelId, partial: true, fetch: async () => after }),
    handler.handleUpdate(before, after),
  ]);

  const updates = calls.slice(3).map(({ payload }) => payload);
  assert.equal(updates.length, 2);
  assert.equal(updates.find((payload) => payload.delete).delete.id, "sent-2");
  assert.equal(updates.find((payload) => payload.image).image.url, "https://example.test/c");
  assert.equal(messageMap.getDiscordMessageId("chat-a", "sent-2"), undefined);
  assert.equal(messageMap.getDiscordMessageId("chat-a", "sent-3"), before.id);
});

test("the bridge's own revoke doesn't look like a deletion on WhatsApp", async (t) => {
  const messageMap = createMessageMap();
  const { handler, whatsapp } = createHarness({ messageMap });
  const photo = ["a", { contentType: "image/png", url: "https://example.test/a" }];
  const before = discordMessage({ attachments: new Map([photo]) });
  const after = { ...before, attachments: new Map(), editedTimestamp: 2000 };
  await handler(before);
  const linked = () => messageMap.getDiscordMessageId("chat-a", "sent-2");
  t.mock.method(console, "error", () => {});

  const seen = [];
  whatsapp.sendMessage = async () => { seen.push(linked()); throw new Error("offline"); };
  await handler.handleUpdate(before, after);
  assert.equal(linked(), before.id);
  whatsapp.sendMessage = async () => { seen.push(linked()); };
  await handler.handleUpdate(before, after);
  assert.deepEqual(seen, [undefined, undefined]);
  assert.equal(linked(), undefined);
});

test("a grouped photo gets its own caption without editing or revoking the photo", async () => {
  const messageMap = createMessageMap();
  const { handler, calls } = createHarness({ messageMap });
  await handler(discordMessage());
  const photo = discordMessage({
    id: "photo", content: "", cleanContent: "",
    attachments: new Map([["a", { contentType: "image/png", url: "https://example.test/a" }]]),
  });
  await handler(photo);
  const caption = { ...photo, content: "hi", cleanContent: "hi" };
  await handler.handleUpdate(photo, caption);
  await handler.handleUpdate(caption, photo);
  await handler.handleUpdate(photo, caption);
  assert.deepEqual(calls.slice(2).map(({ payload }) => payload), [
    { text: "hi" }, { delete: { remoteJid: "chat-a", id: "sent-3" } }, { text: "hi" },
  ]);
  assert.equal(messageMap.getWhatsAppMessage("photo").key.id, "sent-2");
});

test("a failed replacement can be retried on a media-only message", async (t) => {
  const { handler, calls, whatsapp } = createHarness();
  const photo = (id) => discordMessage({
    id: "photo", content: "", cleanContent: "",
    attachments: new Map([[id, { contentType: "image/png", url: `https://example.test/${id}` }]]),
  });
  await handler(discordMessage());
  await handler(photo("a"));
  t.mock.method(console, "error", () => {});
  const send = whatsapp.sendMessage;
  whatsapp.sendMessage = (chat, payload) => {
    if (payload.image) throw new Error("offline");
    return send(chat, payload);
  };
  await handler.handleUpdate(photo("a"), photo("b"));
  whatsapp.sendMessage = send;
  await handler.handleUpdate(photo("a"), photo("b"));
  assert.deepEqual(calls.filter(({ payload }) => payload.image).map(({ payload }) => payload.image.url), [
    "https://example.test/a", "https://example.test/b",
  ]);
});

test("a preview of the same Discord file does not upload it twice", async () => {
  const { handler, calls } = createHarness();
  const url = "https://cdn.discordapp.com/attachments/22/99/one.png";
  const original = discordMessage({
    attachments: new Map([["99", { url, contentType: "image/png" }]]),
  });
  await handler(original);
  const enriched = { ...original, embeds: [{ image: { url: `${url}?ex=123` } }] };
  await handler.handleUpdate(original, enriched);
  await handler.handleUpdate(null, enriched);
  assert.equal(calls.length, 2);
});

const lateGifLink = "https://media.discordapp.net/attachments/1/2/hush.gif";
const lateGifEmbed = {
  url: lateGifLink,
  data: { type: "image", thumbnail: { content_type: "image/gif" } },
  thumbnail: { url: lateGifLink },
};

test("sends a GIF preview Discord adds after the message as a WhatsApp GIF", async () => {
  const mapped = {
    key: { remoteJid: "chat-a", id: "wa-text" },
    message: { extendedTextMessage: { text: `_*Alice*_\n${lateGifLink}` } },
  };
  const { calls, handler } = createHarness({
    convertGif,
    messageMap: mappedText(mapped),
  });
  const posted = discordMessage({ content: lateGifLink, cleanContent: lateGifLink, embeds: [] });

  await withGifFetch(() =>
    handler.handleUpdate(posted, { ...posted, embeds: [lateGifEmbed] })
  );
  await handler.handleUpdate(
    { ...posted, embeds: [lateGifEmbed] },
    { ...posted, embeds: [lateGifEmbed] }
  );

  assert.deepEqual(calls.map(({ payload }) => payload), [
    convertedGif,
    { text: "_*Alice*_", edit: mapped.key },
  ]);
});

test("waits for the text to reach WhatsApp before applying an early GIF preview", async () => {
  let releaseText;
  const textSent = new Promise((resolve) => {
    releaseText = resolve;
  });
  const { calls, handler, whatsapp } = createHarness({
    convertGif,
    messageMap: createMessageMap(),
  });
  const send = whatsapp.sendMessage;
  whatsapp.sendMessage = async (...args) => {
    if (calls.length === 0) await textSent;
    return send(...args);
  };
  const posted = discordMessage({ content: lateGifLink, cleanContent: lateGifLink, embeds: [] });

  await withGifFetch(async () => {
    const created = handler(posted);
    const updated = handler.handleUpdate(posted, { ...posted, embeds: [lateGifEmbed] });
    releaseText();
    await Promise.all([created, updated]);
  });

  assert.deepEqual(calls.map(({ payload }) => payload), [
    { text: `_*Alice*_\n${lateGifLink}` },
    convertedGif,
    { text: "_*Alice*_", edit: { remoteJid: "chat-a", id: "sent-1" } },
  ]);
});

test("deletes a link-only WhatsApp message once its GIF preview arrives", async () => {
  const mapped = {
    key: { remoteJid: "chat-a", id: "wa-text" },
    message: { extendedTextMessage: { text: lateGifLink } },
  };
  const { calls, handler } = createHarness({
    convertGif,
    messageMap: mappedText(mapped, false),
  });
  const posted = discordMessage({ content: lateGifLink, cleanContent: lateGifLink, embeds: [] });

  await withGifFetch(() =>
    handler.handleUpdate(posted, { ...posted, embeds: [lateGifEmbed] })
  );

  assert.deepEqual(calls.map(({ payload }) => payload), [
    convertedGif,
    { delete: mapped.key },
  ]);
});

test("uses the Discord user display name for mentions on WhatsApp", async () => {
  const { calls, handler } = createHarness();
  const mentionedUser = { id: "123456789012345678", displayName: "Global Name" };
  const mentionedMember = { displayName: "Server Nickname" };

  await handler(discordMessage({
    content: "hello <@123456789012345678>",
    cleanContent: "hello @Server Nickname",
    mentions: {
      users: new Map([[mentionedUser.id, mentionedUser]]),
      members: new Map([[mentionedUser.id, mentionedMember]]),
    },
  }));

  assert.equal(calls[0].payload.text, "_*Alice*_\nhello @Global Name");
});

test("starts a new sender group after 30 seconds or a sender change", async () => {
  const { calls, handler } = createHarness();
  await handler(discordMessage());
  await handler(discordMessage({ id: "discord-2", content: "late", cleanContent: "late", createdTimestamp: 31_000 }));
  await handler(discordMessage({
    id: "discord-3",
    author: { id: "user-b", bot: false, displayName: "Bob" },
    member: null,
    content: "hi",
    cleanContent: "hi",
    createdTimestamp: 31_002,
  }));

  assert.deepEqual(calls.map(({ payload }) => payload.text), [
    "_*Alice*_\nhello",
    "_*Alice*_\nlate",
    "_*Bob*_\nhi",
  ]);
});

test("starts a new sender group after WhatsApp activity or a display-name change", async () => {
  const { calls, handler } = createHarness();
  await handler(discordMessage());
  handler.invalidateSenderContext("chat-a");
  await handler(discordMessage({ id: "discord-2", content: "after WA", cleanContent: "after WA", createdTimestamp: 2_000 }));
  await handler(discordMessage({
    id: "discord-3",
    content: "renamed",
    cleanContent: "renamed",
    createdTimestamp: 3_000,
    member: { displayName: "Alicia" },
  }));

  assert.deepEqual(calls.map(({ payload }) => payload.text), [
    "_*Alice*_\nhello",
    "_*Alice*_\nafter WA",
    "_*Alicia*_\nrenamed",
  ]);
});

test("does not retain sender context when delivery fails", async () => {
  const calls = [];
  let attempt = 0;
  const whatsapp = {
    async sendMessage(chatId, payload) {
      calls.push({ chatId, payload });
      attempt += 1;
      if (attempt === 1) throw new Error("offline");
      return { key: { remoteJid: chatId, id: "sent" } };
    },
  };
  const { handler } = createHarness({ getWhatsApp: () => whatsapp });
  const originalError = console.error;
  console.error = () => {};
  try {
    await handler(discordMessage());
    await handler(discordMessage({ id: "discord-2", content: "retry", cleanContent: "retry", createdTimestamp: 2_000 }));
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(calls.map(({ payload }) => payload.text), [
    "_*Alice*_\nhello",
    "_*Alice*_\nretry",
  ]);
});

test("an in-flight Discord delivery cannot restore invalidated context", async () => {
  const calls = [];
  let releaseFirstSend;
  const firstSend = new Promise((resolve) => {
    releaseFirstSend = resolve;
  });
  const firstStarted = Promise.withResolvers();
  const whatsapp = {
    async sendMessage(chatId, payload) {
      calls.push({ chatId, payload });
      if (calls.length === 1) {
        firstStarted.resolve();
        await firstSend;
      }
      return { key: { remoteJid: chatId, id: `sent-${calls.length}` } };
    },
  };
  const { handler } = createHarness({ getWhatsApp: () => whatsapp });

  const pending = handler(discordMessage());
  await firstStarted.promise;
  handler.invalidateSenderContext("chat-a");
  releaseFirstSend();
  await pending;
  await handler(discordMessage({ id: "discord-2", content: "after WA", cleanContent: "after WA", createdTimestamp: 2_000 }));

  assert.deepEqual(calls.map(({ payload }) => payload.text), [
    "_*Alice*_\nhello",
    "_*Alice*_\nafter WA",
  ]);
});

test("quotes the mapped WhatsApp message when forwarding a Discord reply", async () => {
  const { calls, handler, quoted } = createHarness();
  await handler(discordMessage({ reference: { messageId: "reply-target" } }));
  assert.deepEqual(calls[0].options, { quoted });
});

test("replies use the mapped contact while preserving the original WhatsApp address", async () => {
  const chatId = "15550000123@s.whatsapp.net";
  const quoted = { key: { remoteJid: "12345@lid", id: "wa-1" } };
  const messageMap = createMessageMap();
  messageMap.link("reply-target", chatId, quoted, "channel-a");
  const { calls, handler } = createHarness({
    messageMap,
    discordToWhatsApp: new Map([["channel-a", chatId]]),
  });
  await handler(discordMessage({ reference: { messageId: "reply-target" } }));
  assert.equal(calls[0].chatId, chatId);
  assert.deepEqual(calls[0].options, { quoted });
});

test("forwards Discord message snapshots as new WhatsApp messages", async () => {
  const { calls, handler } = createHarness();
  await handler(discordMessage({
    content: "",
    cleanContent: "",
    reference: { messageId: "reply-target" },
    messageSnapshots: new Map([["source", {
      content: "forwarded text",
      cleanContent: "forwarded text",
      attachments: new Map([["image", {
        url: "https://example.test/forwarded.png",
        contentType: "image/png",
        name: "forwarded.png",
      }]]),
      embeds: [{
        data: { type: "gifv", video: { content_type: "video/mp4" } },
        video: { url: "https://example.test/forwarded.mp4" },
      }],
      stickers: new Map(),
    }]]),
  }));

  assert.deepEqual(calls, [
    {
      chatId: "chat-a",
      payload: { text: "_*Alice*_\nforwarded text" },
      options: undefined,
    },
    {
      chatId: "chat-a",
      payload: {
        video: { url: "https://example.test/forwarded.mp4" },
        mimetype: "video/mp4",
        gifPlayback: true,
      },
      options: undefined,
    },
    {
      chatId: "chat-a",
      payload: {
        image: { url: "https://example.test/forwarded.png" },
        mimetype: "image/png",
      },
      options: undefined,
    },
  ]);
});

async function withGifFetch(run) {
  const originalFetch = global.fetch;
  const requestedURLs = [];
  global.fetch = async (url) => {
    requestedURLs.push(url);
    return new Response(Buffer.from("GIF89a"));
  };
  try {
    await run();
  } finally {
    global.fetch = originalFetch;
  }
  return requestedURLs;
}

const convertGif = async (gif) => Buffer.concat([Buffer.from("mp4:"), gif]);
const convertedGif = {
  video: Buffer.from("mp4:GIF89a"),
  mimetype: "video/mp4",
  gifPlayback: true,
};

test("blocked Discord creates and edits skip media preparation", async (t) => {
  const mapped = {
    key: { remoteJid: "chat-a", id: "wa-text" },
    message: { conversation: "original" },
  };
  const { calls, handler } = createHarness({
    routing: { refreshGroup() {}, toWhatsApp: () => false },
    convertGif,
    messageMap: mappedText(mapped),
  });
  const posted = discordMessage();
  const update = { ...posted, embeds: [lateGifEmbed] };
  const fetch = t.mock.fn(async () => update);
  const requestedURLs = await withGifFetch(async () => {
    await handler(update);
    await handler.handleUpdate(posted, update);
    await handler.handleUpdate(posted, {
      ...update,
      partial: true,
      fetch,
    });
  });

  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(requestedURLs, []);
  assert.deepEqual(calls, []);
  assert.equal(mapped.message.conversation, "original");
});

test("a Discord GIF is skipped if forwarding is disabled during conversion", async () => {
  let enabled = true;
  const { calls, handler } = createHarness({
    routing: { refreshGroup() {}, toWhatsApp: () => enabled },
    convertGif: async () => {
      enabled = false;
      return convertedGif.video;
    },
  });
  const requestedURLs = await withGifFetch(() => handler(discordMessage({
    content: lateGifLink,
    cleanContent: lateGifLink,
    embeds: [lateGifEmbed],
  })));

  assert.deepEqual(requestedURLs, [lateGifLink]);
  assert.deepEqual(calls.map(({ payload }) => payload), [{ text: "_*Alice*_" }]);
});

test("renders Discord GIF embeds as WhatsApp GIFs and hides the GIF link", async () => {
  const { calls, handler } = createHarness({ convertGif });
  const requestedURLs = await withGifFetch(() => handler(discordMessage({
    content: "look https://tenor.example/animation https://gifs.example/fallback",
    cleanContent: "look https://tenor.example/animation https://gifs.example/fallback",
    embeds: [
      {
        url: "https://tenor.example/animation",
        data: { type: "gifv", video: { content_type: "video/mp4" } },
        video: {
          url: "https://media.example/animation.mp4",
          proxyURL: "https://proxy.example/animation.mp4",
        },
      },
      {
        data: { image: { content_type: "image/png" } },
        image: {
          url: "https://media.example/image.png",
          proxyURL: "https://proxy.example/image.png",
        },
      },
      {
        url: "https://gifs.example/fallback",
        data: { image: { content_type: "image/gif" } },
        image: {
          url: "https://media.example/fallback.gif",
          proxyURL: "https://proxy.example/fallback.gif",
        },
      },
    ],
  })));

  assert.deepEqual(requestedURLs, ["https://proxy.example/fallback.gif"]);
  assert.deepEqual(calls.map(({ payload }) => payload), [
    { text: "_*Alice*_\nlook" },
    {
      video: { url: "https://proxy.example/animation.mp4" },
      mimetype: "video/mp4",
      gifPlayback: true,
    },
    {
      image: { url: "https://proxy.example/image.png" },
      mimetype: "image/png",
    },
    convertedGif,
  ]);
});

test("sends a GIF as a file when it cannot be converted", async () => {
  const { calls, handler } = createHarness({
    convertGif: async () => {
      throw new Error("ffmpeg missing");
    },
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await withGifFetch(() => handler(discordMessage({
      content: "",
      cleanContent: "",
      attachments: new Map([
        ["gif", { url: "https://example.test/a.gif", contentType: "image/gif", name: "a.gif" }],
      ]),
    })));
  } finally {
    console.warn = originalWarn;
  }

  assert.deepEqual(calls.map(({ payload }) => payload), [
    { text: "_*Alice*_" },
    { document: { url: "https://example.test/a.gif" }, mimetype: "image/gif", fileName: "a.gif" },
  ]);
});

test("forwards embed-only Discord images", async () => {
  const { calls, handler } = createHarness();
  await handler(discordMessage({
    content: "",
    cleanContent: "",
    embeds: [{ image: { url: "https://example.test/embed.jpg" } }],
  }));

  assert.deepEqual(calls.map(({ payload }) => payload), [
    { text: "_*Alice*_" },
    {
      image: { url: "https://example.test/embed.jpg" },
      mimetype: "image/jpeg",
    },
  ]);
});

test("routes Discord attachments to the matching WhatsApp media payload", async () => {
  const { calls, handler } = createHarness({ convertGif });
  const attachments = new Map([
    ["image", { url: "https://example.test/a.png", contentType: "image/png", name: "a.png" }],
    ["gif", { url: "https://example.test/a.gif", contentType: "image/gif", name: "a.gif" }],
    ["video", { url: "https://example.test/a.mp4", contentType: "video/mp4", name: "a.mp4" }],
    ["audio", { url: "https://example.test/a.ogg", contentType: "audio/ogg", name: "a.ogg" }],
    ["file", { url: "https://example.test/a.pdf", contentType: "application/pdf", name: "a.pdf" }],
  ]);

  await withGifFetch(() =>
    handler(discordMessage({ content: "", cleanContent: "", attachments }))
  );

  assert.deepEqual(calls.map(({ payload }) => payload), [
    { text: "_*Alice*_" },
    { image: { url: "https://example.test/a.png" }, mimetype: "image/png" },
    convertedGif,
    { video: { url: "https://example.test/a.mp4" }, mimetype: "video/mp4" },
    { audio: { url: "https://example.test/a.ogg" }, mimetype: "audio/ogg", ptt: false },
    { document: { url: "https://example.test/a.pdf" }, mimetype: "application/pdf", fileName: "a.pdf" },
  ]);
});

test("converts custom Discord emoji to a WhatsApp WebP sticker", async () => {
  const { calls, handler } = createHarness();
  const png = await sharp({
    create: { width: 8, height: 8, channels: 4, background: "#00ff00" },
  }).png().toBuffer();
  const originalFetch = global.fetch;
  const requestedURLs = [];
  global.fetch = async (url) => {
    requestedURLs.push(url);
    return new Response(png);
  };

  try {
    await handler(discordMessage({
      content: "<:wave:12345>",
      cleanContent: ":wave:",
    }));
  } finally {
    global.fetch = originalFetch;
  }

  assert.deepEqual(requestedURLs, [
    "https://cdn.discordapp.com/emojis/12345.png?size=512&quality=lossless",
  ]);
  assert.equal(calls[0].payload.text, "_*Alice*_");
  assert.ok(Buffer.isBuffer(calls[1].payload.sticker));
  const convertedSticker = sharp(calls[1].payload.sticker);
  const metadata = await convertedSticker.metadata();
  const { data, info } = await convertedSticker
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  assert.equal(metadata.format, "webp");
  assert.equal(metadata.width, 512);
  assert.equal(metadata.height, 512);
  assert.equal(info.channels, 4);
  assert.ok(data[3] > 250);
});

function lottieSticker(id) {
  return [id, {
    format: StickerFormatType.Lottie,
    name: id,
    url: `https://cdn.discordapp.com/stickers/${id}.json`,
  }];
}

function lottieJSON({ w = 32, h = 32, op = 4, fr = 60, opacity = 100 } = {}) {
  // A red rectangle moves across a transparent canvas.
  const start = [0, h / 4, 0];
  const end = [w, h / 4, 0];
  return JSON.stringify({
    v: "5.5.7", fr, ip: 0, op, w, h,
    layers: [{
      ty: 1, ind: 1, ip: 0, op, st: 0, sw: w / 2, sh: h / 2, sc: "#ff0000",
      ks: {
        p: { a: 1, k: [
          { t: 0, s: start, e: end, i: { x: [1], y: [1] }, o: { x: [0], y: [0] } },
          { t: op, s: end },
        ] },
        a: { a: 0, k: [0, 0, 0] },
        s: { a: 0, k: [100, 100, 100] },
        r: { a: 0, k: 0 },
        o: { a: 0, k: opacity },
      },
    }],
  });
}

async function forwardLottie(t, json) {
  const { calls, handler } = createHarness();
  const download = t.mock.method(global, "fetch", async () => new Response(json));
  await handler(discordMessage({
    content: "", cleanContent: "", stickers: new Map([lottieSticker("123")]),
  }));

  assert.equal(download.mock.callCount(), 1);
  const [url, options] = download.mock.calls[0].arguments;
  assert.equal(url, "https://cdn.discordapp.com/stickers/123.json");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].payload, { text: "_*Alice*_" });
  const { sticker, isAnimated } = calls[1].payload;
  assert.ok(Buffer.isBuffer(sticker) && sticker.length <= (isAnimated ? 500 : 100) * 1024);
  const webp = sharp(sticker, { animated: true });
  const meta = await webp.metadata();
  assert.equal(meta.format, "webp");
  assert.equal(meta.width, 512);
  assert.equal(meta.pageHeight ?? meta.height, 512);
  assert.ok(meta.hasAlpha);
  assert.equal(isAnimated, meta.pages > 1);
  return { webp, meta };
}

test("forwards a Lottie sticker as a moving transparent WhatsApp WebP", async (t) => {
  const { webp, meta } = await forwardLottie(t, lottieJSON());
  assert.equal(meta.pages, 2);
  assert.deepEqual(meta.delay, [33, 34]);
  assert.equal(meta.loop, 0);
  const pixels = await webp.raw().toBuffer();
  const offset = (frame, x) => ((frame * 512 + 256) * 512 + x) * 4;
  assert.ok(pixels[offset(0, 128)] > 240);
  assert.ok(pixels[offset(0, 128) + 3] > 240);
  assert.equal(pixels[offset(0, 384) + 3], 0);
  assert.equal(pixels[offset(1, 128) + 3], 0);
  assert.ok(pixels[offset(1, 384) + 3] > 240);
});

test("samples long Lottie stickers within the frame budget", async (t) => {
  const { meta } = await forwardLottie(t, lottieJSON({ w: 512, h: 512, op: 120, fr: 30 }));
  assert.equal(meta.pages, 90);
  assert.equal(meta.delay.reduce((sum, delay) => sum + delay, 0), 4000);
});

test("fits detailed Lottie motion into the WebP budget without cutting the loop short", async (t) => {
  const animation = JSON.parse(lottieJSON({ w: 256, h: 256, op: 60, fr: 30 }));
  // Many independently moving shapes make full-rate WebP exceed 500 KiB.
  animation.layers = Array.from({ length: 96 }, (_, i) => {
    const layer = structuredClone(animation.layers[0]);
    layer.ind = i + 1;
    layer.sw = layer.sh = 16;
    layer.sc = ["#fd4646", "#36ca52", "#126cef"][i % 3];
    const [from, to] = layer.ks.p.k;
    from.s = [(i * 53) % 240, (i * 79) % 240, 0];
    from.e = to.s = [(i * 89) % 240, (i * 31) % 240, 0];
    return layer;
  });
  const { meta } = await forwardLottie(t, JSON.stringify(animation));
  assert.ok(meta.pages > 1 && meta.pages < 60);
  assert.equal(meta.delay.reduce((sum, delay) => sum + delay, 0), 2000);
});

test("sends a single Lottie frame as a transparent padded static sticker", async (t) => {
  const { webp, meta } = await forwardLottie(t, lottieJSON({ op: 1, w: 64, opacity: 50 }));
  assert.equal(meta.pages ?? 1, 1);
  const pixels = await webp.raw().toBuffer();
  assert.equal(pixels[(100 * 512 + 64) * 4 + 3], 0);
  assert.ok(Math.abs(pixels[(256 * 512 + 64) * 4 + 3] - 128) <= 1);
});

test("failed Lottie downloads and renders leave the rest of a quoted message intact", async (t) => {
  const { calls, handler, links, quoted } = createHarness();
  const errors = t.mock.method(console, "error", () => {});
  const png = await sharp({
    create: { width: 8, height: 8, channels: 4, background: "#00ff00" },
  }).png().toBuffer();
  const failures = [
    [new Response(null, { status: 404 }), /404/],
    [new Response("{}", { headers: { "content-length": "524289" } }), /too large/i],
    [new Response(" ".repeat(512 * 1024) + lottieJSON()), /too large/i],
    [new Response("{private-data"), /^Invalid Discord Lottie JSON$/],
    [new Response(lottieJSON({ fr: 0 })), /invalid/i],
    [new Response(lottieJSON({ op: 601 })), /10 seconds/],
  ];
  const responses = [...failures.map(([response]) => response), new Response(lottieJSON()), new Response(png)];
  t.mock.method(global, "fetch", async () => responses.shift());
  await handler(discordMessage({
    reference: { messageId: "reply-target" },
    stickers: new Map([
      ...failures.map((_, i) => lottieSticker(String(i))),
      lottieSticker("123"),
      ["png", { format: StickerFormatType.PNG, name: "png", url: "https://example.test/8.png" }],
    ]),
    attachments: new Map([["photo", { url: "https://example.test/a.png", contentType: "image/png" }]]),
  }));
  assert.equal(errors.mock.callCount(), failures.length);
  errors.mock.calls.forEach(({ arguments: [message, error] }, i) => {
    assert.ok(message.includes("sticker " + i));
    assert.match(error.message, failures[i][1]);
  });
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[0].payload, { text: "_*Alice*_\nhello" });
  assert.equal(calls[1].payload.isAnimated, true);
  assert.ok(Buffer.isBuffer(calls[2].payload.sticker));
  assert.deepEqual(calls[3].payload, {
    image: { url: "https://example.test/a.png" }, mimetype: "image/png",
  });
  assert.equal(links.length, calls.length);
  calls.forEach(({ options }, i) => {
    assert.deepEqual(options, { quoted });
    const [id, chat, sent] = links[i];
    assert.deepEqual([id, chat, sent.key.id], ["discord-1", "chat-a", "sent-" + (i + 1)]);
  });
});

test("forwards Discord polls as WhatsApp polls", async () => {
  const { calls, handler } = createHarness();
  await handler(discordMessage({
    content: "",
    cleanContent: "",
    poll: {
      question: { text: "Lunch?" },
      answers: new Map([
        [1, { text: "Pizza", emoji: null }],
        [2, { text: "Rice", emoji: { id: null, name: "🍚" } }],
      ]),
      allowMultiselect: false,
    },
  }));

  assert.deepEqual(calls.at(-1).payload, {
    poll: { name: "Lunch?", values: ["Pizza", "🍚 Rice"], selectableCount: 1 },
  });
});
