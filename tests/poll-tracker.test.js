const test = require("node:test");
const assert = require("node:assert/strict");
const { createPollTracker, POLL_LIFETIME_MS } = require("../src/helpers/poll-tracker");

const poll = {
  discordId: "d1",
  whatsappId: "w1",
  question: "Lunch?",
  options: ["Pizza", "Rice"],
};

test("counts votes from both platforms as one poll", () => {
  const tracker = createPollTracker();
  tracker.track(poll);
  tracker.setVote(tracker.find("discord", "d1"), "discord", "alice", [0]);
  tracker.setVote(tracker.find("whatsapp", "w1"), "whatsapp", "bob", [0]);
  tracker.setVote(tracker.find("whatsapp", "w1"), "whatsapp", "bob", [1]);

  assert.deepEqual(tracker.results(tracker.find("discord", "d1")), [
    { name: "Pizza", votes: 1 },
    { name: "Rice", votes: 1 },
  ]);
});

test("removes a withdrawn vote", () => {
  const tracker = createPollTracker();
  const tracked = tracker.track(poll);
  tracker.setVote(tracked, "discord", "alice", [0]);
  tracker.setVote(tracked, "discord", "alice", []);

  assert.equal(tracker.results(tracked)[0].votes, 0);
});

test("forgets polls after 48 hours", () => {
  let time = 0;
  const tracker = createPollTracker({ now: () => time });
  tracker.track(poll);
  time = POLL_LIFETIME_MS;

  assert.equal(tracker.find("discord", "d1"), undefined);
  assert.equal(tracker.find("whatsapp", "w1"), undefined);
});
test("counts copies in several channels as one poll", () => {
  const tracker = createPollTracker();
  const first = tracker.track(poll);
  const second = tracker.track({ ...poll, discordId: "d2" });

  assert.equal(second, first);
  assert.equal(tracker.find("discord", "d2"), first);
  assert.equal(first.mirrors.length, 2);
  assert.equal(tracker.list().length, 1);
});
