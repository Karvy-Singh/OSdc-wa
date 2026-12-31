const test = require("node:test");
const assert = require("node:assert/strict");

const { createDiscordMessageHandler } = require("../src/discord-to-whatsapp");
const { cleanContent } = require("discord.js");
const { createLinkCommands } = require("../src/helpers/link-command");
const { createMessageMap } = require("../src/helpers/message-map");
const { createRoutingPolicy } = require("../src/helpers/routing");
const { createWhatsAppMessageHandler } = require("../src/whatsapp-to-discord");

const GROUP = "120000000000000000@g.us";
const users = {
  "111111111111111111": { id: "111111111111111111", displayName: "Alice" },
  "222222222222222222": { id: "222222222222222222", displayName: "Bob" },
  "333333333333333333": { id: "333333333333333333", displayName: "Carol" },
};
const [ALICE, BOB, CAROL] = Object.keys(users);
const ALICE_LID = "999888777@lid";
const ALICE_PHONE = "15551234567@s.whatsapp.net";
const BOB_PHONE = "15557654321@s.whatsapp.net";

// Alice and Bob are in the group. Carol is linked, but she is not a member.
function setup({ linked = true, linkCommands } = {}) {
  const calls = [];
  const links = new Map(linked ? [
    [ALICE, [ALICE_LID, ALICE_PHONE]],
    [BOB, [BOB_PHONE]],
    [CAROL, ["15550001111@s.whatsapp.net"]],
  ] : []);
  const discordToWhatsApp = new Map([["channel-a", GROUP]]);
  const messageMap = createMessageMap();
  const whatsapp = {
    async sendMessage(chatId, payload) {
      calls.push(payload);
      return { key: { remoteJid: chatId, id: `sent-${calls.length}` } };
    },
  };
  const handler = createDiscordMessageHandler({
    discordGuildId: "guild-a",
    discordToWhatsApp,
    routing: createRoutingPolicy({
      discordToWhatsApp,
      fetchGroup: async () => ({
        id: GROUP,
        announce: false,
        isCommunityAnnounce: false,
        participants: [{ id: ALICE_LID }, { id: "5551@lid", phoneNumber: BOB_PHONE }],
      }),
    }),
    getWhatsApp: () => whatsapp,
    messageMap,
    accountLinks: links,
    linkCommands,
  });
  return { calls, handler, links, messageMap };
}

function message(content, overrides = {}) {
  const ids = [...content.matchAll(/<@!?(\d+)>/g)].map(([, id]) => id);
  return {
    id: "discord-1",
    guildId: "guild-a",
    channelId: "channel-a",
    channel: {
      guild: { members: { cache: new Map() }, roles: { cache: new Map([["444444444444444444", { name: "mods" }]]) } },
      client: { users: { cache: new Map(Object.entries(users)) }, channels: { cache: new Map() } },
    },
    author: { id: "user-a", displayName: "Dave" },
    content,
    get cleanContent() {
      return this.content.replace(/<@!?(\d+)>/g, (match, id) => users[id] ? `@${users[id].displayName}` : match);
    },
    mentions: { users: new Map(ids.filter((id) => users[id]).map((id) => [id, users[id]])) },
    createdTimestamp: 1_000,
    attachments: new Map(),
    stickers: new Map(),
    ...overrides,
  };
}

async function send(content, options) {
  const { calls, handler } = setup(options);
  await handler(message(content));
  return calls[0];
}

test("a linked member becomes a real WhatsApp mention", async () => {
  assert.deepEqual(await send(`hi <@${ALICE}>, **look**`), {
    text: "_*Dave*_\nhi @999888777, *look*",
    mentions: [ALICE_LID],
  });
});

test("the group's own ID for a member is used, not the saved phone number", async () => {
  assert.deepEqual(await send(`<@!${BOB}>`), { text: "_*Dave*_\n@5551", mentions: ["5551@lid"] });
});

test("several and repeated mentions keep their order and list each person once", async () => {
  assert.deepEqual(await send(`<@${BOB}> <@${ALICE}><@${ALICE}> <@&444444444444444444> <@${BOB}>`), {
    text: "_*Dave*_\n@5551 @999888777@999888777 @mods @5551",
    mentions: ["5551@lid", ALICE_LID],
  });
});

test("people who are not linked or not in the group stay as plain text", async () => {
  assert.deepEqual(await send(`<@${ALICE}> <@${BOB}>`, { linked: false }), { text: "_*Dave*_\n@Alice @Bob" });
  assert.deepEqual(await send(`<@${CAROL}>`), { text: "_*Dave*_\n@Carol" });
  assert.deepEqual(await send(`<@${CAROL}> and <@${ALICE}>`), {
    text: "_*Dave*_\n@Carol and @999888777",
    mentions: [ALICE_LID],
  });
});

test("IDs and numbers typed as text cannot reach a WhatsApp account", async () => {
  for (const content of [
    "<@15551234567>", "@15551234567", "@999888777", `<@${ALICE_PHONE}>`, "<@555555555555555555>",
  ]) {
    assert.equal((await send(content)).mentions, undefined, content);
  }
});

test("escaped mentions and mentions in code are not real mentions", async () => {
  for (const content of [`\\<@${ALICE}>`, `\`<@${ALICE}>\``, `\`\`\`\n<@${ALICE}>\n\`\`\``]) {
    const payload = await send(content);
    assert.equal(payload.mentions, undefined, content);
    assert.match(payload.text, /@Alice/);
  }
  assert.deepEqual(await send(`\`<@${ALICE}>\` is <@${ALICE}>`), {
    text: "_*Dave*_\n`@Alice` is @999888777",
    mentions: [ALICE_LID],
  });
});

test("a forwarded message does not mention anyone again", async () => {
  const { calls, handler } = setup();
  await handler(message("", { messageSnapshots: new Map([["1", message(`hi <@${ALICE}>`)]]) }));
  assert.deepEqual(calls, [{ text: "_*Dave*_\nhi @Alice" }]);
});

test("an edit updates the mentions, but linking an account later does not cause one", async () => {
  const { calls, handler, links } = setup();
  links.delete(ALICE);
  await handler(message(`hi <@${ALICE}>`));

  links.set(ALICE, [ALICE_LID]);
  await handler.handleUpdate(null, message(`hi <@${ALICE}>`, { editedTimestamp: 2_000 }));
  assert.equal(calls.length, 1);

  await handler.handleUpdate(null, message(`hi <@${BOB}>`, { editedTimestamp: 3_000 }));
  assert.deepEqual(calls[1], {
    text: "_*Dave*_\nhi @5551",
    mentions: ["5551@lid"],
    edit: { remoteJid: GROUP, id: "sent-1" },
  });
});

test("an edit between two people with the same name moves the mention", async (t) => {
  const { displayName } = users[BOB];
  t.after(() => { users[BOB].displayName = displayName; });
  users[BOB].displayName = "Alice";
  const { calls, handler } = setup();
  await handler(message(`hi <@${ALICE}>`));
  await handler.handleUpdate(null, message(`hi <@${BOB}>`, { editedTimestamp: 2_000 }));
  assert.deepEqual(calls.map(({ mentions }) => mentions), [[ALICE_LID], ["5551@lid"]]);
});

test("linking someone does not edit old messages, whatever their names look like", async (t) => {
  const { displayName } = users[ALICE];
  t.after(() => { users[ALICE].displayName = displayName; });
  for (const [name, nickname] of [["Alice", "Ally"], ["**Al** *x*", "~~Ally~~"], ["a_b_c", "`Al`"]]) {
    users[ALICE].displayName = name;
    const { calls, handler, links } = setup();
    const written = (editedTimestamp) => {
      const result = message(`hi <@${ALICE}>, **look**`, { editedTimestamp });
      const member = { displayName: nickname };
      result.channel.guild.members.cache.set(ALICE, member);
      result.mentions.members = new Map([[ALICE, member]]);
      return Object.defineProperty(result, "cleanContent", { value: cleanContent(result.content, result.channel) });
    };
    links.delete(ALICE);
    await handler(written(null));
    links.set(ALICE, [ALICE_LID]);
    await handler.handleUpdate(null, written(2_000));
    assert.equal(calls.length, 1, name);
  }
});

test("a code typed on Discord is cancelled and never forwarded", async () => {
  const replies = [];
  const cancelled = [];
  const { calls, handler } = setup({
    linkCommands: {
      handleDiscordMessage({ author }) {
        cancelled.push(author.id);
        return "not here";
      },
    },
  });
  await handler(message("!link ABCD2345", { reply: async (reply) => replies.push(reply) }));
  assert.deepEqual([calls, cancelled], [[], ["user-a"]]);
  assert.deepEqual(replies, [{ content: "not here", allowedMentions: { parse: [] } }]);
});

test("link commands on WhatsApp use the real sender and are not forwarded", async () => {
  const seen = [];
  const sent = [];
  const forwarded = [];
  const routing = { refreshGroup() {}, toDiscord: () => true, toWhatsApp: () => true };
  const handler = createWhatsAppMessageHandler({
    baileys: { normalizeMessageContent: (content) => content, getContentType: (content) => Object.keys(content)[0] },
    webhooks: new Map([["channel-a", { send: async (payload) => { forwarded.push(payload); return { id: "1" }; } }]]),
    whatsapp: { sendMessage: async (...args) => sent.push(args), profilePictureUrl: async () => undefined },
    whatsappToDiscord: new Map([[GROUP, ["channel-a"]]]),
    routing,
    messageMap: createMessageMap(),
    linkCommands: {
      handleWhatsAppMessage: (...args) => { seen.push(args); return "done"; },
      handleOwnMessage: () => "own account",
    },
  });
  const command = (key = {}) => ({
    key: { remoteJid: GROUP, id: "in-1", participant: ALICE_LID, participantAlt: ALICE_PHONE, ...key },
    message: { conversation: "!link ABCD2345" },
  });

  // The bridge's own account never reaches the code check.
  await handler(command({ fromMe: true, id: "own" }));
  assert.deepEqual([seen, sent.map(([, { text }]) => text)], [[], ["own account"]]);
  sent.length = 0;

  await handler(command());
  assert.deepEqual(seen, [["!link ABCD2345", [ALICE_LID, ALICE_PHONE], "in-1"]]);
  assert.deepEqual(sent, [[GROUP, { text: "done" }, { quoted: command() }]]);

  routing.toWhatsApp = () => false;
  await handler(command());
  assert.equal(sent.length, 1, "no reply where the bridge may not post");
  assert.deepEqual(forwarded, []);
});

test("the first link command after a restart gets a reply", async () => {
  // Group permissions are unknown until the bridge asks for them.
  const sent = [];
  let announce = false;
  const discordToWhatsApp = new Map([["channel-a", GROUP]]);
  const handler = createWhatsAppMessageHandler({
    baileys: { normalizeMessageContent: (content) => content, getContentType: (content) => Object.keys(content)[0] },
    webhooks: new Map([["channel-a", { send: () => assert.fail("a command was forwarded") }]]),
    whatsapp: { sendMessage: async (chatId, { text }) => sent.push(text) },
    whatsappToDiscord: new Map([[GROUP, ["channel-a"]]]),
    routing: createRoutingPolicy({
      discordToWhatsApp,
      fetchGroup: async () => ({ id: GROUP, announce, isCommunityAnnounce: false, participants: [] }),
    }),
    messageMap: createMessageMap(),
    linkCommands: { handleWhatsAppMessage: () => "done", handleOwnMessage: () => "own account" },
  });
  const write = (id, key) => handler({
    key: { remoteJid: GROUP, id, participant: ALICE_LID, ...key },
    message: { conversation: "!link ABCD2345" },
  });

  await write("in-1");
  await write("in-2", { fromMe: true });
  assert.deepEqual(sent, ["done", "own account"]);
  announce = true;
  await write("in-3");
  assert.equal(sent.length, 2, "no reply where only admins can post");
});

test("a link can be removed from the same account's other WhatsApp ID", async () => {
  // Saved by phone number only, as when the file was edited by hand.
  const links = new Map([[ALICE, [ALICE_PHONE]], [BOB, [BOB_PHONE]]]);
  const sent = [];
  const handler = createWhatsAppMessageHandler({
    baileys: { normalizeMessageContent: (content) => content, getContentType: (content) => Object.keys(content)[0] },
    webhooks: new Map([["channel-a", { send: () => assert.fail("a command was forwarded") }]]),
    whatsapp: { sendMessage: async (chatId, { text }) => sent.push(text) },
    whatsappToDiscord: new Map([[GROUP, ["channel-a"]]]),
    routing: { refreshGroup() {}, toDiscord: () => true, toWhatsApp: () => true },
    messageMap: createMessageMap(),
    getContactAliases: (jid) => jid === ALICE_LID ? [ALICE_LID, ALICE_PHONE] : [],
    linkCommands: createLinkCommands({
      accountLinks: {
        unlinkWhatsApp(jids) {
          const found = [...links].find(([, linked]) => linked.some((jid) => jids.includes(jid)));
          return Boolean(found) && links.delete(found[0]);
        },
      },
      discordGuildId: "guild-a",
    }),
  });
  const unlink = (id, participant) => handler({
    key: { remoteJid: GROUP, id, participant },
    message: { conversation: "!unlink" },
  });

  await unlink("in-1", "404@lid");
  assert.deepEqual([...links.keys()], [ALICE, BOB]);
  await unlink("in-2", ALICE_LID);
  assert.deepEqual([...links.keys()], [BOB]);
  assert.match(sent[0], /no linked/);
  assert.match(sent[1], /no longer linked/);
});

test("different commands both run, and a repeated one gets no reply", async () => {
  const sent = [];
  const links = new Map([[ALICE, [ALICE_LID]]]);
  const handler = createWhatsAppMessageHandler({
    baileys: { normalizeMessageContent: (content) => content, getContentType: (content) => Object.keys(content)[0] },
    webhooks: new Map([["channel-a", { send: () => assert.fail("a command was forwarded") }]]),
    whatsapp: { sendMessage: async (chatId, { text }) => sent.push(text) },
    whatsappToDiscord: new Map([[GROUP, ["channel-a"]]]),
    routing: { refreshGroup() {}, toDiscord: () => true, toWhatsApp: () => true },
    messageMap: createMessageMap(),
    linkCommands: createLinkCommands({
      accountLinks: { unlinkWhatsApp: () => links.delete(ALICE) },
      discordGuildId: "guild-a",
    }),
  });
  const command = (id, conversation) => handler({
    key: { remoteJid: GROUP, id, participant: ALICE_LID },
    message: { conversation },
  });
  await command("in-1", "!link ABCD2345");
  await command("in-2", "!unlink");
  await command("in-2", "!unlink");
  assert.equal(sent.length, 2);
  assert.match(sent[0], /wrong or has expired/);
  assert.match(sent[1], /no longer linked/);
});

test("WhatsApp gets the mention data for new messages and edits", async () => {
  const { generateWAMessageContent } = await import("@whiskeysockets/baileys");
  const mentions = [ALICE_LID];
  const sent = await generateWAMessageContent({ text: "@999888777", mentions }, {});
  assert.deepEqual(sent.extendedTextMessage.contextInfo.mentionedJid, mentions);

  const edit = { remoteJid: GROUP, id: "sent-1" };
  const edited = await generateWAMessageContent({ text: "@999888777", mentions, edit }, {});
  assert.deepEqual(
    edited.protocolMessage.editedMessage.extendedTextMessage.contextInfo.mentionedJid, mentions
  );
});
