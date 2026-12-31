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

test("Discord A still gets WhatsApp and A votes when B becomes receive-only", async () => {
  const sent = [];
  const replies = [];
  let allowReplies = true;
  let allowB = true;
  const handler = createDiscordMessageHandler({
    discordGuildId: "g1",
    discordWebhookIds: new Set(),
    discordToWhatsApp: new Map([["c1", "chat-a"], ["c2", "chat-a"]]),
    routing: {
      toWhatsApp: (_, id) => id === "c1" || allowB,
      toDiscord: (_, id) => id === "c2" || allowReplies,
      refreshGroup: async () => {},
    },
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
  allowB = false;
  await run();
  allowB = true;
  allowReplies = false;
  await run();
  assert.equal(replies.length, 2);
  assert.equal(sent.length, 0);
  assert.match(replies[0].content, /Pizza: 3/);
  assert.match(replies[1].content, /Pizza: 2/);
});

test("WhatsApp rechecks each channel after fetching votes and never forwards the command", async () => {
  const sent = [];
  const forwarded = [];
  const webhook = { send: async (payload) => forwarded.push(payload) };
  const pollTracker = trackPoll();
  let allowed = true;
  let allowB = true;
  const handler = createWhatsAppMessageHandler({
    baileys: {
      normalizeMessageContent: (message) => message,
      getContentType: (message) => Object.keys(message)[0],
    },
    discord,
    webhooks: new Map([["c1", webhook], ["c2", webhook]]),
    whatsapp: { sendMessage: async (...args) => sent.push(args) },
    whatsappToDiscord: new Map([["chat-a", ["c1", "c2"]]]),
    routing: { toDiscord: () => true, toWhatsApp: (_, id) => allowed && (id === "c1" || allowB) },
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
  assert.equal(sent.length, 1);
  allowed = true;
  const changing = run();
  allowB = false;
  await changing;
  allowB = true;
  await run();
  assert.equal(sent.length, 3);
  assert.equal(forwarded.length, 0);
  assert.match(sent[0][1].text, /Pizza: 3/);
  assert.match(sent[1][1].text, /Pizza: 2/);
  assert.match(sent[2][1].text, /Pizza: 3/);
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
  const routing = { toWhatsApp: () => true, toDiscord: (_, id) => id !== "c2" };
  const run = (channelId) => replyToPoll({
    pollTracker, poll, routing, chatId: "chat-a", routes: [{ channelId }],
  }, (text) => text);
  assert.match(await run("c1"), /Pizza: 1\nTracking ended. Last updated: 2020-01-01 10:30 UTC/);
  assert.equal(await run("c2"), undefined);
  assert.equal(await run("unrelated"), undefined);
});
