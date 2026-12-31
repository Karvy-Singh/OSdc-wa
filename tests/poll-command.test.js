const test = require("node:test");
const assert = require("node:assert/strict");
const { createDiscordMessageHandler } = require("../src/discord-to-whatsapp");
const { createWhatsAppMessageHandler } = require("../src/whatsapp-to-discord");
const { createPollTracker } = require("../src/helpers/poll-tracker");
const { createRoutingPolicy } = require("../src/helpers/routing");

function trackPoll() {
  const pollTracker = createPollTracker();
  pollTracker.track({
    chatId: "chat-a",
    discordId: "d1",
    whatsappId: "w1",
    channelId: "c1",
    question: "Lunch?",
    options: ["Pizza", "Rice"],
  });
  const poll = pollTracker.track({ discordId: "d2", whatsappId: "w1", channelId: "c2" });
  pollTracker.setVote(poll, "whatsapp", "carol", [0]);
  return pollTracker;
}

const discord = {
  channels: {
    fetch: async (id) => {
      const voters = new Map([["alice", {}]]);
      if (id === "c2") voters.set("bob", {});
      const answers = new Map([[1, { voters: { fetch: async () => voters } }]]);
      return { messages: { fetch: async () => ({ poll: { answers } }) } };
    },
  },
};

test("each poll copy contributes and receives results in its own direction", async () => {
  const sent = [];
  const replies = [];
  const discordToWhatsApp = new Map([["c1", "chat-a"], ["c2", "chat-a"]]);
  const directions = new Map();
  const routing = createRoutingPolicy({ discordToWhatsApp, getDirection: (_, id) => directions.get(id) });
  routing.replaceGroups([{ id: "chat-a", announce: false, isCommunityAnnounce: false }]);
  const handler = createDiscordMessageHandler({
    discordGuildId: "g1",
    discordWebhookIds: new Set(),
    discordToWhatsApp,
    routing,
    getWhatsApp: () => ({ sendMessage: async (...args) => sent.push(args) }),
    messageMap: { run: (id, work) => work(), getChatId: () => undefined },
    pollTracker: trackPoll(),
  });

  const run = (channelId) => handler({
    id: "m1",
    guildId: "g1",
    channelId,
    author: { id: "u1" },
    client: discord,
    content: "!poll results",
    reference: { messageId: channelId === "c1" ? "d1" : "d2" },
    attachments: new Map(),
    stickers: new Map(),
    embeds: [],
    reply: async ({ content }) => replies.push(content),
  });

  // Carol voted on WhatsApp, Alice in both channels and Bob only in B.
  const receive = "whatsapp-to-discord";
  const send = "discord-to-whatsapp";
  const modes = ["both", receive, send];
  for (const a of modes) {
    for (const b of modes) {
      directions.set("c1", a);
      directions.set("c2", b);
      const total = b !== receive ? 3 : a !== receive ? 2 : 1;
      for (const [id, mode] of directions) {
        await run(id);
        const expected = mode === send ? [] : [`📊 Results: Lunch?\n- Pizza: ${total}\n- Rice: 0`];
        assert.deepEqual(replies.splice(0), expected, `${a}, ${b}, ${id}`);
      }
    }
  }
  discordToWhatsApp.set("c1", "other");
  directions.set("c1", "both");
  routing.updateGroups([{ id: "other", announce: false, isCommunityAnnounce: false }]);
  await run("c1");
  assert.equal(replies.length, 0);
  assert.equal(sent.length, 0);
});

test("WhatsApp rechecks each channel after fetching votes and never forwards the command", async () => {
  const sent = [];
  const forwarded = [];
  const webhook = { send: async (payload) => forwarded.push(payload) };
  const pollTracker = trackPoll();
  let allowed = true;
  let allowB = true;
  let onFetch;
  const handler = createWhatsAppMessageHandler({
    baileys: {
      normalizeMessageContent: (message) => message,
      getContentType: (message) => Object.keys(message)[0],
    },
    discord: { channels: { fetch(id) {
      onFetch?.(id);
      return discord.channels.fetch(id);
    } } },
    webhooks: new Map([["c1", webhook], ["c2", webhook]]),
    whatsapp: { sendMessage: async (...args) => sent.push(args) },
    whatsappToDiscord: new Map([["chat-a", ["c1", "c2"]]]),
    routing: {
      refreshGroup() {},
      toDiscord: (_, id) => id === "c1",
      toWhatsApp: (_, id) => allowed && (id === "c1" || allowB),
    },
    messageMap: { wasForwarded: () => false, isRevoked: () => false },
    pollTracker,
  });

  const run = () => handler({
    key: { id: "m2", remoteJid: "chat-a", fromMe: false },
    message: {
      extendedTextMessage: {
        text: "!poll results",
        contextInfo: { stanzaId: "w1" },
      },
    },
  });

  await run();
  // Change the route while the Discord votes are being fetched.
  onFetch = () => { allowed = false; };
  await run();
  assert.equal(sent.length, 1);
  allowed = true;
  onFetch = (id) => { if (id === "c2") allowB = false; };
  await run();
  onFetch = undefined;
  allowB = true;
  await run();
  assert.equal(sent.length, 3);
  assert.equal(forwarded.length, 0);
  assert.match(sent[0][1].text, /Pizza: 3/);
  assert.match(sent[1][1].text, /Pizza: 2/);
  assert.match(sent[2][1].text, /Pizza: 3/);
});

test("a send-only poll answers locally on WhatsApp without a webhook and checks group permissions", async () => {
  const chatId = "chat-a";
  let announce = false;
  const routing = createRoutingPolicy({
    discordToWhatsApp: new Map([["c1", chatId]]),
    getDirection: () => "discord-to-whatsapp",
    fetchGroup: async () => ({ id: chatId, announce, isCommunityAnnounce: false }),
  });
  const pollTracker = createPollTracker();
  pollTracker.track({ chatId, discordId: "d1", whatsappId: "w1", channelId: "c1", options: ["Pizza"] });
  const replies = [];
  const handler = createWhatsAppMessageHandler({
    baileys: { normalizeMessageContent: (m) => m, getContentType: (m) => Object.keys(m)[0] },
    discord, routing, pollTracker, webhooks: new Map(),
    whatsappToDiscord: new Map([[chatId, ["c1"]]]),
    whatsapp: { sendMessage: async (_, { text }) => replies.push(text) },
    messageMap: { isRevoked: () => false },
  });
  const run = () => handler({
    key: { remoteJid: chatId, id: "m3" },
    message: { extendedTextMessage: { text: "!poll results", contextInfo: { stanzaId: "w1" } } },
  });
  await run();
  assert.match(replies[0], /Pizza: 1/);
  announce = true;
  await run();
  assert.equal(replies.length, 1);
});

test("filters cached votes on ended polls without reading Discord", async () => {
  const { replyToPoll } = require("../src/helpers/poll-command");
  const pollTracker = createPollTracker();
  const poll = pollTracker.track({
    discordId: "d1",
    whatsappId: "w1",
    channelId: "c1",
    question: "Lunch?",
    options: ["Pizza"],
    postedAt: Date.UTC(2020, 0, 1, 10, 30),
  });
  pollTracker.track({ discordId: "d2", whatsappId: "w1", channelId: "c2" });
  poll.mirrors[0].votes.set("alice", new Set([0]));
  poll.mirrors[1].votes.set("bob", new Set([0]));
  const routing = { toWhatsApp: (_, id) => id === "c2", toDiscord: (_, id) => id !== "c2" };
  const run = (channelId) => replyToPoll({
    pollTracker, poll, routing, chatId: "chat-a", channelId,
  }, (text) => text);
  assert.match(await run("c1"), /Pizza: 1\nTracking ended. Last updated: 2020-01-01 10:30 UTC/);
  assert.equal(await run("c2"), undefined);
  assert.equal(await run("unrelated"), undefined);
});
