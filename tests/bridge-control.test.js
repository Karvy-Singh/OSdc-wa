const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createBridgeMappings } = require("../src/helpers/bridge-mappings");
const { createRoutingPolicy } = require("../src/helpers/routing");
const http = require("node:http");
const test = require("node:test");

const { createControlServer } = require("../src/control-server");
const { createDiscordMessageHandler } = require("../src/discord-to-whatsapp");
const {
  createBridgeController,
  getChatType,
  isContactJid,
  isGroupJid,
  normalizeContactJid,
} = require("../src/helpers/bridge-control");
const { createMessageActionHandlers } = require("../src/helpers/message-actions");
const { createMessageMap } = require("../src/helpers/message-map");
const { createWhatsAppMessageHandler } = require("../src/whatsapp-to-discord");

function httpJson(port, method, requestPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const outgoing = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers: payload
          ? {
              "Content-Length": Buffer.byteLength(payload),
              "Content-Type": "application/json",
            }
          : undefined,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            statusCode: response.statusCode,
          })
        );
      }
    );
    outgoing.on("error", reject);
    if (payload) outgoing.write(payload);
    outgoing.end();
  });
}

async function startControlHarness(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "osdc-control-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const ensuredWebhooks = [];
  const bridgeMappings = createBridgeMappings({
    configPath: path.join(directory, "bridge-config.json"),
    readEnvironment: () => ({
      BRIDGE_MAP: JSON.stringify(Object.fromEntries(overrides.initialMappings || [])),
      DISCORD_WEBHOOK_URLS: JSON.stringify(Object.fromEntries(
        (overrides.initialMappings || []).map(([, id]) => [id, `https://example.test/${id}`])
      )),
    }),
    createChannelWebhook: async (channelId) => {
      ensuredWebhooks.push(channelId);
      return { channelId, url: `https://example.test/${channelId}` };
    },
    createWebhook: (url) => ({ id: url.split("/").pop(), url }),
    onChange() {},
    unlinkChannel() {},
  });
  const { whatsappToDiscord, discordToWhatsApp } = bridgeMappings;
  const pushNames = new Map();
  let groupFetchCount = 0;

  const groupsInventory = overrides.groupsInventory || {
    "120000000000000000@g.us": {
      id: "120000000000000000@g.us",
      subject: "OSDC Core",
      participants: [
        { id: "15550000001@s.whatsapp.net", notify: "Member One" },
        { id: "15550000002@s.whatsapp.net", notify: "Member Two" },
      ],
    },
  };

  const channels = overrides.channels || [
    { id: "111111111111111111", name: "general", parentName: "Bridge" },
    { id: "222222222222222222", name: "alice-dm", parentName: "Bridge" },
    { id: "333333333333333333", name: "bob-dm", parentName: "Bridge" },
  ];

  const controller = createBridgeController({
    bridgeMappings,
    getDiscordChannels: async () => channels,
    isDiscordReady: () => true,
    isWhatsAppConnected: () => true,
    fetchGroups: async () => {
      groupFetchCount += 1;
      return groupsInventory;
    },
    getSelfJids: () => [
      "15559990000:1@s.whatsapp.net",
      "999000000000000@lid",
    ],
    rememberPushNames: (contacts) => {
      for (const contact of contacts || []) {
        if (!contact?.notify) continue;
        for (const jid of [contact.id, contact.lid, contact.phoneNumber]) {
          if (jid) pushNames.set(jid, contact.notify);
        }
      }
    },
    logger: { log: () => {}, error: () => {} },
    ...overrides.controllerOptions,
  });

  const server = createControlServer({
    addMapping: controller.addMapping,
    getState: controller.getControlState,
    removeMapping: controller.removeMapping,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  t.after(() => server.close());

  return {
    controller,
    discordToWhatsApp,
    ensuredWebhooks,
    getDirection: bridgeMappings.getDirection,
    getGroupFetchCount: () => groupFetchCount,
    port,
    pushNames,
    whatsappToDiscord,
  };
}

test("validates and classifies group and contact JIDs strictly", () => {
  assert.equal(isGroupJid("120000000000000000@g.us"), true);
  assert.equal(isGroupJid("1234567890-1600000000@g.us"), true);
  assert.equal(isGroupJid("15551234567@s.whatsapp.net"), false);
  assert.equal(isGroupJid("bad@g.us"), false);

  assert.equal(isContactJid("15551234567@s.whatsapp.net"), true);
  assert.equal(isContactJid("105252938350827@lid"), true);
  assert.equal(isContactJid("15551234567:2@s.whatsapp.net"), false);
  assert.equal(isContactJid("15551234567@c.us"), false);
  assert.equal(isContactJid("status@broadcast"), false);
  assert.equal(isContactJid("120363000000000000@newsletter"), false);
  assert.equal(isContactJid("120000000000000000@g.us"), false);

  assert.equal(
    normalizeContactJid("15551234567:4@s.whatsapp.net"),
    "15551234567@s.whatsapp.net"
  );
  assert.equal(normalizeContactJid("105252938350827:1@lid"), "105252938350827@lid");
  assert.equal(normalizeContactJid("status@broadcast"), null);
  assert.equal(normalizeContactJid("120000000000000000@g.us"), null);

  assert.equal(getChatType("120000000000000000@g.us"), "group");
  assert.equal(getChatType("15551234567@s.whatsapp.net"), "contact");
  assert.equal(getChatType("105252938350827@lid"), "contact");
  assert.equal(getChatType("status@broadcast"), null);
  assert.equal(getChatType("not-a-jid"), null);
});

test("control API exposes groups and contacts separately and deduplicates contact aliases", async (t) => {
  const { controller, port } = await startControlHarness(t);

  controller.rememberContacts([
    {
      id: "15551234567:0@s.whatsapp.net",
      lid: "105252938350827@lid",
      name: "Alice",
      notify: "Alice Push",
    },
    {
      id: "105252938350827@lid",
      notify: "Alice Updated Push",
    },
    {
      id: "200000000000000@lid",
      notify: "Bob",
    },
    {
      id: "15559990000@s.whatsapp.net",
      name: "Self Account",
    },
    {
      id: "120000000000000000@g.us",
      name: "Should Not Appear In Contacts",
    },
    {
      id: "status@broadcast",
      name: "Status",
    },
  ]);

  controller.rememberChats([
    { id: "15557778888@s.whatsapp.net", name: "Carol" },
    { id: "120000000000000000@g.us", name: "OSDC Core" },
    { id: "120363000000000000@newsletter", name: "Announcements" },
  ]);

  controller.rememberDirectMessageContact({
    pushName: "Dave",
    key: {
      remoteJid: "15554443333@s.whatsapp.net",
      remoteJidAlt: "300000000000000@lid",
      fromMe: false,
    },
  });
  controller.rememberDirectMessageContact({
    pushName: "Linked Account Own Name",
    key: {
      remoteJid: "15554443333@s.whatsapp.net",
      fromMe: true,
    },
  });
  controller.rememberDirectMessageContact({
    pushName: "Group Sender",
    key: {
      remoteJid: "120000000000000000@g.us",
      participant: "15551112222@s.whatsapp.net",
      fromMe: false,
    },
  });

  const state = await httpJson(port, "GET", "/v1/state");
  assert.equal(state.statusCode, 200);
  assert.deepEqual(state.body.groups, [
    {
      id: "120000000000000000@g.us",
      name: "OSDC Core",
      participantCount: 2,
    },
  ]);
  assert.deepEqual(state.body.contacts, [
    {
      id: "15551234567@s.whatsapp.net",
      name: "Alice",
      phoneNumber: "15551234567@s.whatsapp.net",
      lid: "105252938350827@lid",
    },
    {
      id: "200000000000000@lid",
      name: "Bob",
      phoneNumber: null,
      lid: "200000000000000@lid",
    },
    {
      id: "15557778888@s.whatsapp.net",
      name: "Carol",
      phoneNumber: "15557778888@s.whatsapp.net",
      lid: null,
    },
    {
      id: "15554443333@s.whatsapp.net",
      name: "Dave",
      phoneNumber: "15554443333@s.whatsapp.net",
      lid: "300000000000000@lid",
    },
  ]);
  for (const contact of state.body.contacts) {
    assert.equal("participantCount" in contact, false);
  }
});

test("control API maps discovered contacts without invoking group fetch and rejects unknown or malformed JIDs", async (t) => {
  const { controller, ensuredWebhooks, getGroupFetchCount, port } =
    await startControlHarness(t);

  controller.rememberContacts([
    {
      id: "15551234567@s.whatsapp.net",
      lid: "105252938350827@lid",
      name: "Alice",
    },
    {
      id: "200000000000000@lid",
      notify: "Bob",
    },
  ]);

  const pnAdded = await httpJson(port, "POST", "/v1/mappings", {
    chatId: "15551234567@s.whatsapp.net",
    channelId: "222222222222222222",
  });
  assert.equal(pnAdded.statusCode, 201);
  assert.deepEqual(pnAdded.body, {
    chatId: "15551234567@s.whatsapp.net",
    channelId: "222222222222222222",
  });
  assert.equal(getGroupFetchCount(), 0);
  assert.deepEqual(ensuredWebhooks, ["222222222222222222"]);

  const lidAdded = await httpJson(port, "POST", "/v1/mappings", {
    chatId: "200000000000000@lid",
    channelId: "333333333333333333",
  });
  assert.equal(lidAdded.statusCode, 201);
  assert.equal(getGroupFetchCount(), 0);

  const groupAdded = await httpJson(port, "POST", "/v1/mappings", {
    chatId: "120000000000000000@g.us",
    channelId: "111111111111111111",
  });
  assert.equal(groupAdded.statusCode, 201);
  assert.equal(getGroupFetchCount(), 1);

  const conflict = await httpJson(port, "POST", "/v1/mappings", {
    chatId: "200000000000000@lid",
    channelId: "222222222222222222",
  });
  assert.equal(conflict.statusCode, 409);

  for (const invalidChatId of [
    "19999999999@s.whatsapp.net",
    "120000000000000099@g.us",
    "105252938350827@lid",
    "15551234567:1@s.whatsapp.net",
    "15551234567@c.us",
    "status@broadcast",
    "120363000000000000@newsletter",
    "not-a-jid",
    "",
  ]) {
    const rejected = await httpJson(port, "POST", "/v1/mappings", {
      chatId: invalidChatId,
      channelId: "111111111111111111",
    });
    assert.equal(
      rejected.statusCode,
      400,
      `expected 400 for ${JSON.stringify(invalidChatId)}`
    );
  }

  const state = await httpJson(port, "GET", "/v1/state");
  assert.deepEqual(state.body.mappings, [
    {
      chatId: "15551234567@s.whatsapp.net",
      direction: "both",
      chatType: "contact",
      channelId: "222222222222222222",
      chatName: "Alice",
      groupName: null,
      contactName: "Alice",
      channelName: "alice-dm",
    },
    {
      chatId: "200000000000000@lid",
      direction: "both",
      chatType: "contact",
      channelId: "333333333333333333",
      chatName: "Bob",
      groupName: null,
      contactName: "Bob",
      channelName: "bob-dm",
    },
    {
      chatId: "120000000000000000@g.us",
      direction: "both",
      chatType: "group",
      channelId: "111111111111111111",
      chatName: "OSDC Core",
      groupName: "OSDC Core",
      contactName: null,
      channelName: "general",
    },
  ]);

  const removed = await httpJson(
    port,
    "DELETE",
    `/v1/mappings/${encodeURIComponent("15551234567@s.whatsapp.net")}`
  );
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(removed.body, { chatId: "15551234567@s.whatsapp.net" });
});

test("POST updates one direction in place and rejects invalid values", async (t) => {
  const { port, ensuredWebhooks } = await startControlHarness(t);
  const pair = { chatId: "120000000000000000@g.us", channelId: "111111111111111111" };
  const set = (direction) => httpJson(port, "POST", "/v1/mappings", { ...pair, direction });
  const state = async () => (await httpJson(port, "GET", "/v1/state")).body.mappings[0];
  for (const direction of ["discord-to-whatsapp", "whatsapp-to-discord", "both"]) {
    assert.equal((await set(direction)).statusCode, 201);
    await set();
    assert.equal((await state()).direction, direction);
    if (direction === "discord-to-whatsapp") assert.deepEqual(ensuredWebhooks, []);
  }
  for (const invalid of ["", null, "unknown", ["both"]]) {
    assert.equal((await set(invalid)).statusCode, 400);
  }
  assert.equal((await state()).direction, "both");
  assert.deepEqual(ensuredWebhooks, [pair.channelId]);
});

test("removing one channel keeps the other mapping for the same contact", async (t) => {
  const { controller, port, whatsappToDiscord } = await startControlHarness(t);
  const chatId = "15551234567@s.whatsapp.net";
  controller.rememberContacts([{ id: chatId, name: "Alice" }]);
  const channels = ["222222222222222222", "333333333333333333"];
  for (const channelId of channels) {
    const added = await httpJson(port, "POST", "/v1/mappings", { chatId, channelId });
    assert.equal(added.statusCode, 201);
  }
  const state = await httpJson(port, "GET", "/v1/state");
  assert.deepEqual(
    state.body.mappings.map(({ channelId, contactName }) => [channelId, contactName]),
    channels.map((id) => [id, "Alice"])
  );
  const removed = await httpJson(
    port, "DELETE", `/v1/mappings/${encodeURIComponent(chatId)}/${channels[0]}`
  );
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(whatsappToDiscord.get(chatId), [channels[1]]);
});

test("contact mappings route two-way messages, edits, reactions, and pins without group participant logic", async () => {
  const contactJid = "15551234567@s.whatsapp.net";
  const contactLid = "105252938350827@lid";
  const channelId = "222222222222222222";
  const whatsappToDiscord = new Map([[contactJid, [channelId]]]);
  const discordToWhatsApp = new Map([[channelId, contactJid]]);
  const messageMap = createMessageMap();
  const pushNames = new Map([[contactJid, "Alice"]]);
  const webhookSends = [];
  const webhookEdits = [];
  const whatsappSends = [];
  const reactionsAdded = [];
  let deletedDiscordMessage = false;
  let pinnedDiscordMessage = false;

  const webhook = {
    async send(payload) {
      webhookSends.push(payload);
      return { id: `discord-${webhookSends.length}` };
    },
    async editMessage(id, payload) {
      webhookEdits.push({ id, payload });
    },
  };
  const discordMessageRecord = {
    id: "discord-1",
    reactions: { cache: new Map() },
    async react(emoji) {
      reactionsAdded.push(emoji);
    },
    async pin() {
      pinnedDiscordMessage = true;
    },
    async delete() {
      deletedDiscordMessage = true;
    },
  };
  const discord = {
    user: { id: "bridge-bot" },
    channels: {
      fetch: async () => ({
        isTextBased: () => true,
        isSendable: () => true,
        messages: {
          fetch: async () => discordMessageRecord,
        },
      }),
    },
  };
  const whatsapp = {
    profilePictureUrl: async (jid) => `https://example.test/${jid}.png`,
    async sendMessage(chatId, payload, options) {
      whatsappSends.push({ chatId, payload, options });
      return {
        key: { remoteJid: chatId, id: `wa-out-${whatsappSends.length}` },
        message: payload.text
          ? { extendedTextMessage: { text: payload.text } }
          : undefined,
      };
    },
  };
  const baileys = {
    WAMessageStubType: { REVOKE: 1 },
    normalizeMessageContent: (message) => message,
    getContentType: (message) => Object.keys(message || {})[0],
  };

  const routing = createRoutingPolicy({ discordToWhatsApp });
  const handleWhatsAppMessage = createWhatsAppMessageHandler({
    routing,
    baileys,
    discord,
    webhooks: new Map([[channelId, webhook]]),
    whatsapp,
    whatsappToDiscord,
    messageMap,
    pushNames,
  });
  const handleDiscordMessage = createDiscordMessageHandler({
    routing,
    discordGuildId: "guild-1",
    discordWebhookIds: new Set(["bridge-webhook"]),
    discordToWhatsApp,
    getWhatsApp: () => whatsapp,
    messageMap,
  });
  const actions = createMessageActionHandlers({
    routing,
    discordToWhatsApp,
    baileys,
    discord,
    discordGuildId: "guild-1",
    getWhatsApp: () => whatsapp,
    messageMap,
    webhooks: new Map([[channelId, webhook]]),
    whatsappToDiscord,
  });

  // Own message in 1:1 chat must not overwrite the contact's pushName.
  await handleWhatsAppMessage({
    pushName: "My Own Name",
    message: { conversation: "ignored own" },
    key: { id: "wa-own", remoteJid: contactJid, fromMe: true },
  });
  assert.equal(pushNames.get(contactJid), "Alice");

  // Incoming 1:1 message arriving via LID with PN in remoteJidAlt; stray participant must be ignored.
  await handleWhatsAppMessage({
    messageTimestamp: 1700000000,
    message: { conversation: "hello from dm" },
    key: {
      id: "wa-1",
      remoteJid: contactLid,
      remoteJidAlt: contactJid,
      participant: "15550009999@s.whatsapp.net",
      fromMe: false,
    },
  });

  assert.equal(webhookSends.length, 1);
  assert.equal(webhookSends[0].username, "Alice");
  assert.equal(webhookSends[0].avatarURL, `https://example.test/${contactJid}.png`);
  assert.equal(webhookSends[0].content, "hello from dm");

  // WhatsApp edit, reaction, pin, and revoke arriving via LID/remoteJidAlt resolve to the mapped contact chat.
  await actions.handleWhatsAppMessageUpdates([
    {
      key: { id: "wa-1", remoteJid: contactLid, remoteJidAlt: contactJid, fromMe: false },
      update: {
        message: {
          editedMessage: { message: { conversation: "edited dm" } },
        },
      },
    },
  ]);
  assert.deepEqual(webhookEdits, [
    {
      id: "discord-1",
      payload: { content: "edited dm", allowedMentions: { parse: [] } },
    },
  ]);

  await actions.handleWhatsAppReactions([
    {
      key: { id: "wa-1", remoteJid: contactLid, remoteJidAlt: contactJid },
      reaction: {
        text: "👍",
        key: { remoteJid: contactLid, remoteJidAlt: contactJid, fromMe: false },
      },
    },
  ]);
  assert.deepEqual(reactionsAdded, ["👍"]);

  const handledPin = await actions.handleWhatsAppPin({
    key: { remoteJid: contactLid, remoteJidAlt: contactJid, fromMe: false },
    message: {
      pinInChatMessage: {
        type: 1,
        key: { id: "wa-1", remoteJid: contactLid, remoteJidAlt: contactJid },
      },
    },
  });
  assert.equal(handledPin, true);
  assert.equal(pinnedDiscordMessage, true);

  await actions.handleWhatsAppMessageUpdates([
    {
      key: { id: "wa-1", remoteJid: contactLid, remoteJidAlt: contactJid, fromMe: false },
      update: { messageStubType: baileys.WAMessageStubType.REVOKE },
    },
  ]);
  assert.equal(deletedDiscordMessage, true);

  // Discord -> WhatsApp forwarding sends directly to the mapped contact JID.
  await handleDiscordMessage({
    id: "discord-out-1",
    author: { id: "user-1", bot: false, displayName: "Sam" },
    member: { displayName: "Sam" },
    guildId: "guild-1",
    channelId,
    content: "hey Alice",
    cleanContent: "hey Alice",
    createdTimestamp: 1_000,
    reference: null,
    attachments: new Map(),
    stickers: new Map(),
  });
  assert.deepEqual(whatsappSends, [
    {
      chatId: contactJid,
      payload: { text: "_*Sam*_\nhey Alice" },
      options: undefined,
    },
  ]);
});

test("routes LID-only events and message actions through discovered PN/LID aliases", async (t) => {
  const contactJid = "15551234567@s.whatsapp.net";
  const contactLid = "105252938350827@lid";
  const lidOnlyChat = "200000000000000@lid";
  const lidOnlyPn = "15558889999@s.whatsapp.net";
  const channelId = "222222222222222222";
  const bobChannelId = "333333333333333333";

  const { controller, pushNames, whatsappToDiscord, discordToWhatsApp, getDirection, port } =
    await startControlHarness(t, {
      initialMappings: [
        [contactJid, channelId],
        [lidOnlyChat, bobChannelId],
      ],
    });

  controller.rememberContacts([
    {
      id: contactJid,
      lid: contactLid,
      name: "Alice",
      notify: "Alice",
    },
    {
      id: lidOnlyChat,
      phoneNumber: lidOnlyPn,
      notify: "Bob",
    },
  ]);

  const messageMap = createMessageMap();
  const webhookSends = [];
  const webhookEdits = [];
  const whatsappSends = [];
  const reactionsAdded = [];
  const reactionsRemoved = [];
  const pinnedIds = new Set();
  let pinnedDiscordMessage = false;
  let deletedDiscordMessage = false;

  const webhook = {
    async send(payload) {
      webhookSends.push(payload);
      return { id: `discord-${webhookSends.length}` };
    },
    async editMessage(id, payload) {
      webhookEdits.push({ id, payload });
    },
  };
  const discordMessageRecord = {
    id: "discord-1",
    reactions: {
      cache: new Map([
        [
          "thumbsup",
          {
            emoji: { id: null, name: "👍" },
            users: { remove: async (id) => reactionsRemoved.push(id) },
          },
        ],
      ]),
    },
    async react(emoji) {
      reactionsAdded.push(emoji);
    },
    async pin() {
      pinnedDiscordMessage = true;
    },
    async delete() {
      deletedDiscordMessage = true;
    },
  };
  const channel = {
    id: channelId,
    isTextBased: () => true,
    isSendable: () => true,
    messages: {
      fetch: async () => discordMessageRecord,
      fetchPinned: async () =>
        new Map([...pinnedIds].map((id) => [id, { id }])),
    },
  };
  const bobChannel = {
    id: bobChannelId,
    isTextBased: () => true,
    isSendable: () => true,
    messages: {
      fetch: async () => discordMessageRecord,
      fetchPinned: async () => new Map(),
    },
  };
  const discord = {
    user: { id: "bridge-bot" },
    channels: {
      fetch: async (id) => (id === bobChannelId ? bobChannel : channel),
    },
  };
  const whatsapp = {
    profilePictureUrl: async (jid) => `https://example.test/${jid}.png`,
    async sendMessage(chatId, payload, options) {
      whatsappSends.push({ chatId, payload, options });
      return { key: { remoteJid: chatId, id: `wa-out-${whatsappSends.length}` } };
    },
  };
  const baileys = {
    WAMessageStubType: { REVOKE: 1 },
    normalizeMessageContent: (message) => message,
    getContentType: (message) => Object.keys(message || {})[0],
  };

  const routing = createRoutingPolicy({ discordToWhatsApp, getDirection });
  const handleWhatsAppMessage = createWhatsAppMessageHandler({
    routing,
    baileys,
    discord,
    webhooks: new Map([
      [channelId, webhook],
      [bobChannelId, webhook],
    ]),
    whatsapp,
    whatsappToDiscord,
    messageMap,
    pushNames,
    getContactAliases: controller.getContactAliases,
  });
  const actions = createMessageActionHandlers({
    routing,
    discordToWhatsApp,
    baileys,
    discord,
    discordGuildId: "guild-1",
    getWhatsApp: () => whatsapp,
    messageMap,
    webhooks: new Map([
      [channelId, webhook],
      [bobChannelId, webhook],
    ]),
    whatsappToDiscord,
    getContactAliases: controller.getContactAliases,
  });
  await actions.initializeDiscordPins();

  // LID-only incoming message (no remoteJidAlt) resolves to PN-mapped channel.
  await handleWhatsAppMessage({
    messageTimestamp: 1700000000,
    message: { conversation: "hello via lid only" },
    key: { id: "wa-lid-1", remoteJid: contactLid, fromMe: false },
  });
  assert.equal(webhookSends.length, 1);
  assert.equal(webhookSends[0].username, "Alice");
  assert.equal(
    webhookSends[0].avatarURL,
    `https://example.test/${contactJid}.png`
  );
  assert.equal(webhookSends[0].content, "hello via lid only");
  assert.equal(messageMap.getDiscordMessageId(contactJid, "wa-lid-1"), "discord-1");

  // The control API changes the live route, including aliases and existing message links.
  const setDirection = (direction) => httpJson(port, "POST", "/v1/mappings", {
    chatId: contactJid, channelId, direction,
  });
  await setDirection("discord-to-whatsapp");
  await handleWhatsAppMessage({
    message: { conversation: "blocked" },
    key: { id: "wa-blocked", remoteJid: contactLid, fromMe: false },
  });
  await actions.handleWhatsAppMessageUpdates([{
    key: { id: "wa-lid-1", remoteJid: contactLid, fromMe: false },
    update: { message: { editedMessage: { message: { conversation: "blocked edit" } } } },
  }]);
  await setDirection("both");
  assert.equal(webhookSends.length, 1);
  assert.equal(webhookEdits.length, 0);

  // LID-only edit resolves to the mapped contact chat.
  await actions.handleWhatsAppMessageUpdates([
    {
      key: { id: "wa-lid-1", remoteJid: contactLid, fromMe: false },
      update: {
        message: { editedMessage: { message: { conversation: "edited via lid" } } },
      },
    },
  ]);
  assert.deepEqual(webhookEdits, [
    {
      id: "discord-1",
      payload: { content: "edited via lid", allowedMentions: { parse: [] } },
    },
  ]);

  // LID-only reaction add and PN-only removal share the canonical sender identity.
  await actions.handleWhatsAppReactions([
    {
      key: { id: "wa-lid-1", remoteJid: contactLid },
      reaction: { text: "👍", key: { remoteJid: contactLid, fromMe: false } },
    },
  ]);
  await actions.handleWhatsAppReactions([
    {
      key: { id: "wa-lid-1", remoteJid: contactLid },
      reaction: { text: "", key: { remoteJid: contactJid, fromMe: false } },
    },
  ]);
  assert.deepEqual(reactionsAdded, ["👍"]);
  assert.deepEqual(reactionsRemoved, ["bridge-bot"]);

  // Discord reaction -> WhatsApp echo coming back on LID is suppressed cleanly.
  await actions.handleDiscordReactionAdd(
    {
      emoji: { id: null, name: "🔥" },
      message: { id: "discord-1", guildId: "guild-1", channelId },
    },
    { id: "user-1", bot: false }
  );
  await actions.handleWhatsAppReactions([
    {
      key: { id: "wa-lid-1", remoteJid: contactLid },
      reaction: { text: "🔥", key: { remoteJid: contactLid, fromMe: true } },
    },
  ]);
  assert.deepEqual(reactionsAdded, ["👍"]);

  // Discord pin forwards for the LID-only WhatsApp message, and LID-only WhatsApp pin forwards to Discord.
  pinnedIds.add("discord-1");
  await actions.handleDiscordPinsUpdate(channel);
  assert.equal(whatsappSends.at(-1).chatId, contactJid);
  assert.equal(whatsappSends.at(-1).payload.pin.id, "wa-lid-1");

  const handledPin = await actions.handleWhatsAppPin({
    key: { remoteJid: contactLid, fromMe: false },
    message: {
      pinInChatMessage: {
        type: 1,
        key: { id: "wa-lid-1", remoteJid: contactLid },
      },
    },
  });
  assert.equal(handledPin, true);
  assert.equal(pinnedDiscordMessage, true);

  // LID-only revoke deletes and unlinks the mapped Discord message.
  await actions.handleWhatsAppMessageUpdates([
    {
      key: { id: "wa-lid-1", remoteJid: contactLid, fromMe: false },
      update: { messageStubType: baileys.WAMessageStubType.REVOKE },
    },
  ]);
  assert.equal(deletedDiscordMessage, true);
  assert.equal(messageMap.getDiscordMessageId(contactJid, "wa-lid-1"), undefined);

  // Reverse direction: PN-only event routes to LID-mapped contact chat.
  await handleWhatsAppMessage({
    messageTimestamp: 1700000001,
    message: { conversation: "hello via pn only" },
    key: { id: "wa-pn-1", remoteJid: lidOnlyPn, fromMe: false },
  });
  assert.equal(webhookSends.length, 2);
  assert.equal(webhookSends[1].username, "Bob");
  assert.equal(webhookSends[1].content, "hello via pn only");
});
