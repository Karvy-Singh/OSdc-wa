const test = require("node:test");
const assert = require("node:assert/strict");
const { createPollTracker } = require("../src/helpers/poll-tracker");
const { refreshDiscordVotes } = require("../src/helpers/discord-votes");

function fakeDiscord(votersByAnswer) {
  const answers = new Map(votersByAnswer.map((ids, index) => [index + 1, {
    voters: { fetch: async () => new Map(ids.map((id) => [id, { id }])) },
  }]));
  const channel = { messages: { fetch: async () => ({ poll: { answers } }) } };
  return { channels: { fetch: async () => channel } };
}

function trackPoll() {
  return createPollTracker().track({
    discordId: "d1",
    whatsappId: "w1",
    channelId: "c1",
    question: "Lunch?",
    options: ["Pizza", "Rice"],
  });
}

test("reads every voter's choices from Discord", async () => {
  const poll = trackPoll();
  await refreshDiscordVotes(fakeDiscord([["alice", "bob"], ["bob"]]), poll);

  assert.deepEqual([...poll.mirrors[0].votes.get("alice")], [0]);
  assert.deepEqual([...poll.mirrors[0].votes.get("bob")], [0, 1]);
});

test("keeps the old votes when Discord fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const poll = trackPoll();
  poll.mirrors[0].votes.set("alice", new Set([0]));
  const discord = { channels: { fetch: async () => { throw new Error("offline"); } } };
  await refreshDiscordVotes(discord, poll);

  assert.equal(poll.mirrors[0].votes.size, 1);
});
