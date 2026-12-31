const test = require("node:test");
const assert = require("node:assert/strict");
const { createDiscordMessageHandler } = require("../src/discord-to-whatsapp");
const { createWhatsAppMessageHandler } = require("../src/whatsapp-to-discord");
const { createPollTracker } = require("../src/helpers/poll-tracker");

function trackPoll() {
  const pollTracker = createPollTracker();
  pollTracker.track({
    discordId: "d1",
    whatsappId: "w1",
    channelId: "c1",
    question: "Lunch?",
    options: ["Pizza", "Rice"],
  });
  return pollTracker;
}

const answers = new Map([[1, {
  voters: { fetch: async () => new Map([["alice", {}]]) },
}]]);
const discord = {
  channels: {
    fetch: async () => ({ messages: { fetch: async () => ({ poll: { answers } }) } }),
  },
};

test("answers the command on Discord without forwarding it", async () => {
  const sent = [];
  const replies = [];
  let allowReplies = true;
  const handler = createDiscordMessageHandler({
    discordGuildId: "g1",
    discordWebhookIds: new Set(),
    discordToWhatsApp: new Map([["c1", "chat-a"]]),
    routing: { toWhatsApp: () => true, toDiscord: () => allowReplies, refreshGroup: async () => {} },
    getWhatsApp: () => ({ sendMessage: async (...args) => sent.push(args) }),
    messageMap: { run: (id, work) => work() },
    pollTracker: trackPoll(),
  });

  const run = () => handler({
    id: "m1",
    guildId: "g1",
    channelId: "c1",
    author: { id: "u1" },
    client: discord,
    content: "!poll results",
    reference: { messageId: "d1" },
    attachments: new Map(),
    stickers: new Map(),
    embeds: [],
    reply: async (payload) => replies.push(payload),
  });

  await run();
  allowReplies = false;
  await run();
  assert.equal(replies.length, 1);
  assert.equal(sent.length, 0);
  assert.match(replies[0].content, /Pizza: 1/);
});

test("answers the command on WhatsApp without forwarding it", async () => {
  const sent = [];
  const forwarded = [];
  const pollTracker = trackPoll();
  let allowed = true;
  const handler = createWhatsAppMessageHandler({
    baileys: {
      normalizeMessageContent: (message) => message,
      getContentType: (message) => Object.keys(message)[0],
    },
    discord,
    webhooks: new Map([["c1", { send: async (payload) => forwarded.push(payload) }]]),
    whatsapp: { sendMessage: async (...args) => sent.push(args) },
    whatsappToDiscord: new Map([["chat-a", ["c1"]]]),
    routing: { toDiscord: () => true, toWhatsApp: (_, id) => allowed && id === "c1" },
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
  const pending = run();
  allowed = false;
  await pending;
  allowed = true;
  pollTracker.track({ discordId: "d2", whatsappId: "w1", channelId: "c2" });
  await run();
  assert.equal(sent.length, 1);
  assert.equal(forwarded.length, 0);
  assert.match(sent[0][1].text, /Pizza: 1/);
});

test("shows the last results of an ended poll without reading Discord", async () => {
  const { pollResultsText } = require("../src/helpers/poll-command");
  const pollTracker = createPollTracker();
  const poll = pollTracker.track({
    discordId: "d1",
    whatsappId: "w1",
    question: "Lunch?",
    options: ["Pizza"],
    postedAt: Date.UTC(2020, 0, 1, 10, 30),
  });
  poll.votes.discord.set("alice", new Set([0]));

  const text = await pollResultsText({ pollTracker, poll });

  assert.match(text, /Pizza: 1\nTracking ended. Last updated: 2020-01-01 10:30 UTC/);
});
