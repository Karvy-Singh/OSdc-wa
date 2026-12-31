const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");

const { rememberOwnName } = require("../src/helpers/bridge-control");
const { createMessageMap } = require("../src/helpers/message-map");
const { createRoutingPolicy } = require("../src/helpers/routing");
const { createWhatsAppMessageHandler } = require("../src/whatsapp-to-discord");

function createHarness({
  disabledChannels = new Set(), getContactAliases, routing, pushNames, accountLinks,
} = {}) {
  const webhookCalls = [];
  const channelCalls = [];
  const links = [];
  const downloads = [];
  const invalidatedChats = [];
  const avatarLookups = [];
  const whatsappToDiscord = new Map([["chat-a", ["channel-a"]]]);
  const channel = {
    isTextBased: () => true,
    isSendable: () => true,
    async send(payload) {
      channelCalls.push(payload);
      return { id: `channel-${channelCalls.length}` };
    },
  };
  const baileys = {
    DEF_MEDIA_HOST: "mmg.whatsapp.net",
    normalizeMessageContent: (message) => message,
    getContentType(message) {
      return Object.keys(message || {})[0];
    },
    async downloadMediaMessage(...args) {
      downloads.push(args);
      return Buffer.from("media");
    },
  };
  const messageMap = createMessageMap();
  const quoted = whatsappMessage({ conversation: "source" }, { key: { id: "quoted-wa" } });
  messageMap.link("quoted-discord", "chat-a", quoted, "channel-a");
  const link = messageMap.link;
  messageMap.link = (...args) => {
    const [id, chat, { bridge, ...message }, channel] = args;
    if (bridge) assert.equal(bridge.channelId, channel);
    links.push([id, chat, message, channel]);
    link(...args);
  };
  const webhooks = new Map([["channel-a", {
    async send(payload) {
      webhookCalls.push(payload);
      return { id: `webhook-${webhookCalls.length}` };
    },
  }]]);
  const whatsapp = {
    async profilePictureUrl(...args) {
      avatarLookups.push(args);
      return "https://example.test/avatar.png";
    },
  };
  const discord = { channels: { fetch: async () => channel } };
  const handler = createWhatsAppMessageHandler({
    baileys,
    discord,
    webhooks,
    whatsapp,
    whatsappToDiscord,
    getContactAliases,
    routing: routing || {
      toDiscord(chatId, channelId) {
        const mapping = whatsappToDiscord.get(chatId);
        return mapping?.includes(channelId) && !disabledChannels.has(channelId);
      },
    },
    messageMap,
    pushNames,
    accountLinks,
    invalidateDiscordSenderContext: (chatId) => invalidatedChats.push(chatId),
  });
  return {
    avatarLookups, channelCalls, discord, downloads, handler, invalidatedChats,
    links, messageMap, webhookCalls, webhooks, whatsapp, whatsappToDiscord,
  };
}

function whatsappMessage(message, overrides = {}) {
  return {
    pushName: "Alice",
    messageTimestamp: 1700000000,
    message,
    ...overrides,
    key: {
      id: "wa-1",
      remoteJid: "chat-a",
      participant: "alice@s.whatsapp.net",
      fromMe: false,
      ...overrides.key,
    },
  };
}

test("only manual own messages invalidate context among ignored messages", async () => {
  const { handler, invalidatedChats, links, webhookCalls } = createHarness();
  await handler(whatsappMessage({ conversation: "own" }, { key: { fromMe: true } }));
  await handler(whatsappMessage({ conversation: "bridge output" }, { key: { fromMe: true, id: "quoted-wa" } }));
  await handler(whatsappMessage({ conversation: "other" }, { key: { remoteJid: "other" } }));
  await handler(whatsappMessage({ reactionMessage: { text: "👍" } }));
  await handler(whatsappMessage({ extendedTextMessage: {} }));
  await handler(whatsappMessage({ locationMessage: { degreesLatitude: 1 } }));

  assert.equal(webhookCalls.length, 0);
  assert.equal(links.length, 0);
  assert.deepEqual(invalidatedChats, ["chat-a"]);
});

test("manual WhatsApp activity resets sender grouping even without a Discord webhook", async () => {
  const { handler, webhooks, invalidatedChats } = createHarness();
  webhooks.clear();
  await handler(whatsappMessage({ conversation: "hello" }));
  await handler(whatsappMessage({ conversation: "own" }, { key: { fromMe: true } }));
  assert.deepEqual(invalidatedChats, ["chat-a", "chat-a"]);
});

test("mirrors a WhatsApp contact alias once to each configured Discord channel", async () => {
  const phoneJid = "12345@s.whatsapp.net";
  const lid = "67890@lid";
  const harness = createHarness({
    getContactAliases: (jid) => jid === lid ? [phoneJid] : [],
  });
  const { avatarLookups, handler, messageMap, webhookCalls, webhooks, whatsappToDiscord } = harness;
  whatsappToDiscord.set(phoneJid, ["channel-a", "channel-b"]);
  const secondCalls = [];
  webhooks.set("channel-b", {
    async send(payload) {
      secondCalls.push(payload);
      return { id: "second-mirror" };
    },
  });
  const incoming = whatsappMessage({ conversation: "from the contact" }, {
    key: { remoteJid: lid, participant: "99999@s.whatsapp.net" },
  });

  await handler(incoming);
  await handler(incoming);

  assert.deepEqual(avatarLookups, [[phoneJid, "image"]]);
  assert.equal(webhookCalls.length, 1);
  assert.equal(secondCalls.length, 1);
  assert.deepEqual(secondCalls[0], webhookCalls[0]);
  assert.equal(messageMap.getDiscordMessageId(phoneJid, "wa-1", "channel-a"), "webhook-1");
  assert.equal(messageMap.getDiscordMessageId(phoneJid, "wa-1", "channel-b"), "second-mirror");
});

test("forwards converted text through the webhook with sender identity and safe mentions", async () => {
  const { handler, invalidatedChats, links, webhookCalls } = createHarness();
  const incoming = whatsappMessage({ conversation: "hello *everyone* @everyone" });

  await handler(incoming);

  assert.deepEqual(webhookCalls, [{
    username: "Alice",
    avatarURL: "https://example.test/avatar.png",
    content: "hello **everyone** @everyone",
    files: [],
    allowedMentions: { parse: [] },
  }]);
  assert.deepEqual(links[0], ["webhook-1", "chat-a", incoming, "channel-a"]);
  assert.deepEqual(invalidatedChats, ["chat-a"]);
});

test("a direction change during a send blocks new messages but keeps the delivered copy linked", async () => {
  let direction = "both";
  const routing = createRoutingPolicy({
    discordToWhatsApp: new Map([["channel-a", "chat-a"]]),
    getDirection: () => direction,
  });
  const { handler, webhookCalls, webhooks } = createHarness({ routing });
  const webhook = webhooks.get("channel-a");
  const send = webhook.send;
  webhook.send = async (payload) => {
    const sent = await send(payload);
    if (payload.content === "first") direction = "discord-to-whatsapp";
    return sent;
  };
  const deliver = (id) => handler(whatsappMessage({ conversation: id }, { key: { id } }));

  await deliver("first");
  await deliver("blocked");
  direction = "whatsapp-to-discord";
  await deliver("first"); // replay after reopening
  await deliver("last");

  assert.deepEqual(webhookCalls.map(({ content }) => content), ["first", "last"]);
});

test("routes each WhatsApp chat through its channel webhook", async () => {
  const calls = [];
  const handler = createWhatsAppMessageHandler({
    baileys: {
      normalizeMessageContent: (message) => message,
      getContentType: () => "conversation",
    },
    discord: { channels: { fetch: async () => undefined } },
    webhooks: new Map([
      ["channel-a", { send: async () => ({ id: "discord-a" }) }],
      ["channel-b", { send: async (payload) => {
        calls.push(payload);
        return { id: "discord-b" };
      } }],
    ]),
    whatsapp: { profilePictureUrl: async () => undefined },
    whatsappToDiscord: new Map([
      ["chat-a", ["channel-a"]],
      ["chat-b", ["channel-b"]],
    ]),
    routing: { toDiscord: () => true },
    messageMap: createMessageMap(),
  });

  await handler(whatsappMessage(
    { conversation: "second channel" },
    { key: { remoteJid: "chat-b" } }
  ));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].content, "second channel");
});

test("shows WhatsApp mentions using observed push names", async () => {
  const { handler, webhookCalls } = createHarness();
  await handler(whatsappMessage(
    { conversation: "first message" },
    {
      pushName: "Karvy",
      key: { participant: "105252938350827@lid" },
    }
  ));

  await handler(whatsappMessage({
    extendedTextMessage: {
      text: "hello @105252938350827",
      contextInfo: { mentionedJid: ["105252938350827@lid"] },
    },
  }, { key: { id: "wa-2" } }));

  assert.equal(webhookCalls[1].content, "hello @Karvy");
  assert.deepEqual(webhookCalls[1].allowedMentions, { parse: [] });
});

test("shows the bridge account by name without having seen a message from it", async () => {
  const pushNames = new Map();
  // WhatsApp adds the device number here, but not to the mention.
  rememberOwnName(pushNames, { id: "15551234567:7@s.whatsapp.net", lid: "105252938350827:7@lid", name: "Bridge" });
  rememberOwnName(pushNames, undefined);
  rememberOwnName(pushNames, { id: "15551234567:7@s.whatsapp.net", lid: "105252938350827:7@lid" });

  const { handler, webhookCalls } = createHarness({ pushNames });
  for (const [index, number] of ["105252938350827@lid", "15551234567@s.whatsapp.net"].entries()) {
    await handler(whatsappMessage({
      extendedTextMessage: {
        text: `hello @${number.split("@")[0]}`,
        contextInfo: { mentionedJid: [number] },
      },
    }, { key: { id: `wa-${index}` } }));
  }
  assert.deepEqual(webhookCalls.map(({ content }) => content), ["hello @Bridge", "hello @Bridge"]);
});

test("shows a linked member as a silent Discord mention, whatever their WhatsApp name", async () => {
  const linked = "105252938350827@lid";
  const other = "205252938350828@lid";
  const { handler, webhookCalls } = createHarness({
    pushNames: new Map([[linked, "Nishi"], [other, "Karvy"]]),
    accountLinks: { findDiscordId: (jid) => jid === linked ? "123456789012345678" : undefined },
  });
  await handler(whatsappMessage({
    extendedTextMessage: {
      text: "*hi* @105252938350827 and @205252938350828",
      contextInfo: { mentionedJid: [linked, other] },
    },
  }));
  assert.equal(webhookCalls[0].content, "**hi** <@123456789012345678> and @Karvy");
  assert.deepEqual(webhookCalls[0].allowedMentions, { parse: [] });
});

test("a mention only replaces its own whole number", async () => {
  const { handler, webhookCalls } = createHarness({
    // One name looks like another person's mention.
    pushNames: new Map([["12345@lid", "Short"], ["777@lid", "@12345"]]),
    accountLinks: { findDiscordId: (jid) => jid === "123456@lid" ? "123456789012345678" : undefined },
  });
  const cases = [
    ["@12345 @123456", ["12345@lid", "123456@lid"], "@Short <@123456789012345678>"],
    ["@123456 @12345", ["123456@lid", "12345@lid"], "<@123456789012345678> @Short"],
    ["@123456 is not mentioned", ["12345@lid"], "@123456 is not mentioned"],
    ["@777, @12345@12345!", ["777@lid", "12345@lid"], "@@12345, @Short@Short!"],
  ];
  for (const [index, [text, mentionedJid]] of cases.entries()) {
    await handler(whatsappMessage({
      extendedTextMessage: { text, contextInfo: { mentionedJid } },
    }, { key: { id: `wa-${index}` } }));
  }
  assert.deepEqual(webhookCalls.map(({ content }) => content), cases.map(([, , expected]) => expected));
});

test("sends mapped replies through the channel with an embed and reply reference", async () => {
  const { channelCalls, handler, webhookCalls } = createHarness();
  await handler(whatsappMessage({
    extendedTextMessage: {
      text: "reply *text*\nsecond line",
      contextInfo: { stanzaId: "quoted-wa" },
    },
  }));

  assert.equal(webhookCalls.length, 0);
  assert.deepEqual(channelCalls, [{
    embeds: [{
      color: 0x25d366,
      author: { name: "Alice", icon_url: "https://example.test/avatar.png" },
      description: "reply **text**\nsecond line",
      footer: { text: "Reply from WhatsApp" },
      timestamp: "2023-11-14T22:13:20.000Z",
    }],
    files: [],
    reply: { messageReference: "quoted-discord", failIfNotExists: false },
  }]);
});

test("blocked WhatsApp media skips avatar and attachment preparation", async () => {
  const harness = createHarness({ disabledChannels: new Set(["channel-a"]) });
  await harness.handler(whatsappMessage({
    imageMessage: { caption: "photo", mimetype: "image/jpeg" },
  }));

  assert.deepEqual(harness.avatarLookups, []);
  assert.deepEqual(harness.downloads, []);
  assert.deepEqual(harness.webhookCalls, []);
});

test("a disabled Discord destination is omitted from WhatsApp media fan-out", async (t) => {
  const harness = createHarness({ disabledChannels: new Set(["channel-b"]) });
  harness.whatsappToDiscord.set("chat-a", ["channel-a", "channel-b"]);
  const send = t.mock.fn(async () => ({ id: "blocked-message" }));
  harness.webhooks.set("channel-b", { send });
  const incoming = whatsappMessage({
    imageMessage: { caption: "photo", mimetype: "image/jpeg" },
  });

  await harness.handler(incoming);

  assert.equal(harness.downloads.length, 1);
  assert.equal(harness.webhookCalls.length, 1);
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(harness.links, [["webhook-1", "chat-a", incoming, "channel-a"]]);
});

test("downloads media and preserves its filename and MIME type", async () => {
  const { downloads, handler, webhookCalls } = createHarness();
  const incoming = whatsappMessage({
    documentMessage: {
      caption: "document caption",
      mimetype: "application/pdf; charset=binary",
      fileName: "report.pdf",
    },
  });

  await handler(incoming);

  assert.equal(downloads.length, 1);
  assert.equal(downloads[0][0], incoming);
  assert.deepEqual(downloads[0].slice(1), ["buffer", {}]);
  assert.deepEqual(webhookCalls[0].files, [{
    attachment: Buffer.from("media"),
    contentType: "application/pdf",
    name: "report.pdf",
  }]);
});

test("forwards images using the media URL host", async () => {
  const { downloads, handler, webhookCalls } = createHarness();
  const incoming = whatsappMessage({
    imageMessage: {
      mimetype: "image/jpeg",
      url: "https://media.example.test/image.enc",
    },
  });

  await handler(incoming);

  assert.deepEqual(downloads[0], [incoming, "buffer", {}]);
  assert.equal(webhookCalls[0].files[0].contentType, "image/jpeg");
  assert.equal(webhookCalls[0].files[0].name, "whatsapp-wa-1.jpeg");
});

test("replaces the unresolvable a.whatsapp.net media alias", async () => {
  const { downloads, handler } = createHarness();
  const incoming = whatsappMessage({
    imageMessage: {
      mimetype: "image/jpeg",
      url: "https://a.whatsapp.net/image.enc?token=abc",
      directPath: "/image.enc",
    },
  });

  await handler(incoming);

  assert.equal(
    downloads[0][0].message.imageMessage.url,
    "https://mmg.whatsapp.net/image.enc?token=abc"
  );
  assert.deepEqual(downloads[0].slice(1), [
    "buffer",
    { host: "mmg.whatsapp.net" },
  ]);
});

test("forwards WhatsApp video notes", async () => {
  const { downloads, handler, webhookCalls } = createHarness();
  const incoming = whatsappMessage({
    ptvMessage: { mimetype: "video/mp4" },
  });

  await handler(incoming);

  assert.deepEqual(downloads[0], [incoming, "buffer", {}]);
  assert.equal(webhookCalls[0].files[0].contentType, "video/mp4");
  assert.equal(webhookCalls[0].files[0].name, "whatsapp-wa-1.mp4");
});

test("continues without an avatar when profile lookup fails", async () => {
  const harness = createHarness();
  const handler = createWhatsAppMessageHandler({
    baileys: {
      DEF_MEDIA_HOST: "host",
      normalizeMessageContent: (message) => message,
      getContentType: () => "conversation",
    },
    discord: { channels: { fetch: async () => undefined } },
    webhooks: new Map([["channel-a", { send: async (payload) => {
      harness.webhookCalls.push(payload);
      return { id: "sent" };
    } }]]),
    whatsapp: { profilePictureUrl: async () => { throw new Error("private"); } },
    whatsappToDiscord: new Map([["chat-a", ["channel-a"]]]),
    routing: { toDiscord: () => true },
    messageMap: createMessageMap(),
  });

  await handler(whatsappMessage({ conversation: "hello" }));
  assert.equal(harness.webhookCalls[0].avatarURL, undefined);
});

test("converts a static WhatsApp WebP sticker to a Discord PNG", async () => {
  const harness = createHarness();
  const webp = await sharp({
    create: { width: 8, height: 8, channels: 4, background: "#0000ff80" },
  }).webp().toBuffer();
  harness.handler = createWhatsAppMessageHandler({
    baileys: {
      DEF_MEDIA_HOST: "host",
      normalizeMessageContent: (message) => message,
      getContentType: () => "stickerMessage",
      downloadMediaMessage: async () => webp,
    },
    discord: { channels: { fetch: async () => undefined } },
    webhooks: new Map([["channel-a", { send: async (payload) => {
      harness.webhookCalls.push(payload);
      return { id: "sent" };
    } }]]),
    whatsapp: { profilePictureUrl: async () => undefined },
    whatsappToDiscord: new Map([["chat-a", ["channel-a"]]]),
    routing: { toDiscord: () => true },
    messageMap: createMessageMap(),
  });

  await harness.handler(whatsappMessage({
    stickerMessage: { mimetype: "image/webp", isAnimated: false },
  }));

  const [file] = harness.webhookCalls[0].files;
  assert.equal(file.contentType, "image/png");
  assert.equal(file.name, "whatsapp-wa-1.png");
  assert.equal((await sharp(file.attachment).metadata()).format, "png");
});

test("uses the thumbnail when a WhatsApp Lottie sticker cannot render", async () => {
  const harness = createHarness();
  const thumbnail = await sharp({
    create: { width: 2, height: 2, channels: 4, background: "#ffffff" },
  }).png().toBuffer();
  const baileys = {
    DEF_MEDIA_HOST: "host",
    normalizeMessageContent: (message) => message,
    getContentType: () => "stickerMessage",
    downloadMediaMessage: async () => Buffer.from("invalid lottie"),
  };
  const handler = createWhatsAppMessageHandler({
    baileys,
    discord: { channels: { fetch: async () => undefined } },
    webhooks: new Map([["channel-a", { send: async (payload) => {
      harness.webhookCalls.push(payload);
      return { id: "sent" };
    } }]]),
    whatsapp: { profilePictureUrl: async () => undefined },
    whatsappToDiscord: new Map([["chat-a", ["channel-a"]]]),
    routing: { toDiscord: () => true },
    messageMap: createMessageMap(),
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    await handler(whatsappMessage({
      stickerMessage: {
        mimetype: "application/was",
        isLottie: true,
        pngThumbnail: thumbnail,
      },
    }));
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(harness.webhookCalls[0].files, [{
    attachment: thumbnail,
    contentType: "image/png",
    name: "whatsapp-wa-1.png",
  }]);
});

test("forwards a single contact with phone and email", async () => {
  const { handler, webhookCalls, links } = createHarness();
  const incoming = whatsappMessage({
    contactMessage: {
      displayName: "Ali Khan",
      vcard: "BEGIN:VCARD\nVERSION:3.0\nFN:Ali Khan\nTEL:+9253454353545\nEMAIL:ali@example.com\nEND:VCARD",
    },
  });

  await handler(incoming);

  assert.equal(webhookCalls.length, 1);
  assert.equal(webhookCalls[0].content,
    "Contact: Ali Khan\nPhone: +9253454353545\nEmail: ali@example.com");
  assert.deepEqual(links[0], ["webhook-1", "chat-a", incoming, "channel-a"]);
});

test("forwards all contacts in an array", async () => {
  const { handler, webhookCalls } = createHarness();
  await handler(whatsappMessage({
    contactsArrayMessage: {
      contacts: [
        { displayName: "Ali", vcard: "BEGIN:VCARD\nFN:Ali\nTEL:123\nEND:VCARD" },
        { displayName: "Sara", vcard: "BEGIN:VCARD\nFN:Sara\nEMAIL:sara@example.com\nEND:VCARD" },
      ],
    },
  }));

  assert.equal(webhookCalls.length, 1);
  assert.equal(webhookCalls[0].content,
    "Contact: Ali\nPhone: 123\n\nContact: Sara\nEmail: sara@example.com");
});

test("forwards partial contact cards using available details", async () => {
  const { handler, webhookCalls } = createHarness();
  await handler(whatsappMessage({
    contactMessage: { displayName: "Sara", vcard: "incomplete" },
  }));
  assert.equal(webhookCalls.length, 1);
  assert.equal(webhookCalls[0].content, "Contact: Sara");
});

test("forwards a quoted contact as a reply", async () => {
  const { handler, channelCalls } = createHarness();
  await handler(whatsappMessage({
    contactMessage: {
      displayName: "Ali",
      vcard: "BEGIN:VCARD\nFN:Ali\nTEL:123\nEND:VCARD",
      contextInfo: { stanzaId: "quoted-wa" },
    },
  }));
  assert.equal(channelCalls.length, 1);
  assert.equal(channelCalls[0].embeds[0].description, "Contact: Ali\nPhone: 123");
  assert.equal(channelCalls[0].reply.messageReference, "quoted-discord");
});
test("forwards WhatsApp polls natively and results as text", async () => {
  const { handler, webhookCalls } = createHarness();
  await handler(whatsappMessage({
    pollCreationMessageV3: {
      name: "Lunch?",
      options: [{ optionName: "Pizza" }, { optionName: "Rice" }],
      selectableOptionsCount: 1,
    },
  }));
  await handler(whatsappMessage({
    pollResultSnapshotMessage: {
      name: "Lunch?",
      pollVotes: [{ optionName: "Pizza", optionVoteCount: 2 }],
    },
  }, { key: { id: "wa-2" } }));

  assert.deepEqual(webhookCalls[0].poll, {
    question: { text: "Lunch?" },
    answers: [{ text: "Pizza" }, { text: "Rice" }],
    duration: 48,
    allowMultiselect: false,
  });
  assert.equal(webhookCalls[1].content, "📊 Poll results: Lunch?\n- Pizza: 2");
});

test("keeps polls that are too large for Discord as text", async () => {
  const { handler, webhookCalls } = createHarness();
  await handler(whatsappMessage({
    pollCreationMessage: {
      name: "Long",
      options: [{ optionName: "a".repeat(56) }, { optionName: "b" }],
    },
  }));

  assert.equal(webhookCalls[0].poll, undefined);
  assert.match(webhookCalls[0].content, /Poll: Long/);
});

test("fans out distinct destinations, shares media preparation, and routes quotes locally", async () => {
  const harness = createHarness();
  const siblingCalls = [];
  harness.whatsappToDiscord.set("chat-a", ["channel-a", "channel-b", "channel-a"]);
  harness.webhooks.set("channel-b", {
    async send(payload) {
      siblingCalls.push(payload);
      return { id: "sibling-message" };
    },
  });
  const incoming = whatsappMessage({
    imageMessage: {
      caption: "photo reply",
      mimetype: "image/jpeg",
      contextInfo: { stanzaId: "quoted-wa" },
    },
  });

  await harness.handler(incoming);

  assert.equal(harness.downloads.length, 1);
  assert.equal(harness.avatarLookups.length, 1);
  assert.equal(harness.webhookCalls.length, 0);
  assert.equal(harness.channelCalls.length, 1);
  assert.equal(harness.channelCalls[0].reply.messageReference, "quoted-discord");
  assert.equal(siblingCalls.length, 1);
  assert.equal(siblingCalls[0].content, "photo reply");
  assert.deepEqual(siblingCalls[0].files, harness.channelCalls[0].files);
  assert.deepEqual(harness.links.sort(), [
    ["channel-1", "chat-a", incoming, "channel-a"],
    ["sibling-message", "chat-a", incoming, "channel-b"],
  ]);
});

test("joins concurrent duplicates and retries only failed destinations", async (t) => {
  const harness = createHarness();
  const error = new Error("unavailable");
  const sendStarted = Promise.withResolvers();
  const firstAttempt = Promise.withResolvers();
  let attempts = 0;
  t.mock.method(console, "error", () => {});
  harness.whatsappToDiscord.set("chat-a", ["channel-a", "channel-b"]);
  harness.webhooks.set("channel-b", {
    async send() {
      attempts += 1;
      if (attempts === 1) {
        sendStarted.resolve();
        await firstAttempt.promise;
        throw error;
      }
      return { id: "sibling-message" };
    },
  });
  const incoming = whatsappMessage({ conversation: "retry me" });

  const first = harness.handler(incoming);
  await sendStarted.promise;
  const duplicate = harness.handler(incoming);
  firstAttempt.resolve();
  await Promise.all([first, duplicate]);

  assert.equal(harness.webhookCalls.length, 1);
  assert.equal(harness.avatarLookups.length, 1);
  assert.equal(attempts, 1);
  assert.equal(harness.links.length, 1);

  await harness.handler(incoming);
  await harness.handler(incoming);

  assert.equal(attempts, 2);
  assert.equal(harness.webhookCalls.length, 1);
  assert.equal(harness.avatarLookups.length, 2);
  assert.deepEqual(harness.links[1], ["sibling-message", "chat-a", incoming, "channel-b"]);
});

test("revocation during preparation skips every destination and blocks replay", async (t) => {
  const harness = createHarness();
  const preparing = Promise.withResolvers();
  const avatar = Promise.withResolvers();
  const send = t.mock.fn(async () => ({ id: "unexpected-mirror" }));
  harness.whatsappToDiscord.set("chat-a", ["channel-a", "channel-b"]);
  for (const channelId of harness.whatsappToDiscord.get("chat-a")) {
    harness.webhooks.set(channelId, { send });
  }
  harness.whatsapp.profilePictureUrl = () => {
    preparing.resolve();
    return avatar.promise;
  };

  const incoming = whatsappMessage({ conversation: "revoked before delivery" });
  const delivery = harness.handler(incoming);
  await preparing.promise;
  harness.messageMap.markRevoked("chat-a", incoming.key.id);
  avatar.resolve(undefined);
  await delivery;
  await harness.handler(incoming);

  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(harness.links, []);
});

test("skips removed and changed destinations during preparation and uses matching replacement clients", async (t) => {
  const harness = createHarness();
  const avatar = Promise.withResolvers();
  const staleWebhook = {
    url: "https://example.test/old",
    send: t.mock.fn(async () => ({ id: "stale-webhook" })),
  };
  const oldClient = {
    url: "https://example.test/keep",
    send: t.mock.fn(async () => ({ id: "old-client" })),
  };
  harness.whatsapp.profilePictureUrl = () => avatar.promise;
  harness.whatsappToDiscord.set("chat-a", ["channel-a", "channel-b", "channel-c"]);
  harness.webhooks.set("channel-b", staleWebhook);
  harness.webhooks.set("channel-c", oldClient);

  const incoming = whatsappMessage({ conversation: "hello" });
  const delivery = harness.handler(incoming);
  harness.whatsappToDiscord.set("chat-a", ["channel-b", "channel-c"]);
  const changedWebhook = {
    url: "https://example.test/new",
    send: t.mock.fn(async () => ({ id: "changed-webhook" })),
  };
  harness.webhooks.set("channel-b", changedWebhook);
  harness.webhooks.set("channel-c", {
    url: oldClient.url,
    send: async () => ({ id: "same-webhook" }),
  });
  avatar.resolve();
  await delivery;

  assert.equal(harness.webhookCalls.length, 0);
  assert.equal(staleWebhook.send.mock.callCount(), 0);
  assert.equal(changedWebhook.send.mock.callCount(), 0);
  assert.equal(oldClient.send.mock.callCount(), 0);
  assert.deepEqual(harness.links, [["same-webhook", "chat-a", incoming, "channel-c"]]);
});

test("skips a quoted reply if its destination is removed during channel fetch", async (t) => {
  const harness = createHarness();
  const fetchStarted = Promise.withResolvers();
  const fetchedChannel = Promise.withResolvers();
  harness.discord.channels.fetch = async () => {
    fetchStarted.resolve();
    return fetchedChannel.promise;
  };

  const delivery = harness.handler(whatsappMessage({
    extendedTextMessage: { text: "reply", contextInfo: { stanzaId: "quoted-wa" } },
  }));
  await fetchStarted.promise;
  harness.whatsappToDiscord.delete("chat-a");
  const send = t.mock.fn(async () => ({ id: "removed-channel" }));
  fetchedChannel.resolve({
    isTextBased: () => true,
    isSendable: () => true,
    send,
  });
  await delivery;

  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(harness.links, []);
});

test("skips a WhatsApp reply if forwarding is disabled during channel fetch", async (t) => {
  const disabledChannels = new Set();
  const harness = createHarness({ disabledChannels });
  const send = t.mock.fn(async () => ({ id: "blocked-reply" }));
  harness.discord.channels.fetch = async () => {
    disabledChannels.add("channel-a");
    return { isTextBased: () => true, isSendable: () => true, send };
  };

  await harness.handler(whatsappMessage({
    extendedTextMessage: { text: "reply", contextInfo: { stanzaId: "quoted-wa" } },
  }));

  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(harness.links, []);
});

test("does not link a sent message if its route is removed during the send", async () => {
  const harness = createHarness();
  const sendStarted = Promise.withResolvers();
  const sentMessage = Promise.withResolvers();
  harness.webhooks.set("channel-a", {
    async send() {
      sendStarted.resolve();
      return sentMessage.promise;
    },
  });

  const delivery = harness.handler(whatsappMessage({ conversation: "hello" }));
  await sendStarted.promise;
  harness.whatsappToDiscord.delete("chat-a");
  sentMessage.resolve({ id: "removed-channel" });
  await delivery;

  assert.deepEqual(harness.links, []);
});

test("a repeated WhatsApp event does not recreate a locally deleted mirror", async () => {
  const { handler, messageMap, whatsappToDiscord, webhooks, links } = createHarness();
  whatsappToDiscord.set("chat-a", ["channel-a", "channel-b"]);
  webhooks.set("channel-b", { send: async () => ({ id: "second" }) });
  const incoming = whatsappMessage({ conversation: "hello" });
  await handler(incoming);
  messageMap.removeMirror("webhook-1");
  await handler(incoming);
  assert.equal(links.length, 2);
  assert.equal(messageMap.getDiscordMessageId("chat-a", "wa-1", "channel-a"), undefined);
  assert.equal(messageMap.getDiscordMessageId("chat-a", "wa-1", "channel-b"), "second");
  messageMap.unlinkChannel("chat-a", "channel-a");
  assert.equal(messageMap.wasDelivered("chat-a", "wa-1", "channel-a"), false);
});

test("replies select each channel's own Discord message for the same quote", async () => {
  const { discord, handler, messageMap, webhooks, whatsappToDiscord } = createHarness();
  const replies = [];
  whatsappToDiscord.set("chat-a", ["channel-a", "channel-b"]);
  webhooks.set("channel-b", { send: () => assert.fail("expected a local reply") });
  const source = messageMap.getWhatsAppMessage("quoted-discord");
  messageMap.link("quoted-b", "chat-a", source, "channel-b");
  discord.channels.fetch = async (channelId) => ({
    isTextBased: () => true,
    isSendable: () => true,
    async send({ reply }) {
      replies.push([channelId, reply.messageReference]);
      return { id: "reply-" + channelId };
    },
  });

  await handler(whatsappMessage({
    extendedTextMessage: { text: "reply", contextInfo: { stanzaId: "quoted-wa" } },
  }));
  assert.deepEqual(replies.sort(), [
    ["channel-a", "quoted-discord"],
    ["channel-b", "quoted-b"],
  ]);
});
