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

test("keeps an ended poll, counting 48 hours from when it was posted", () => {
  let time = 5000;
  const tracker = createPollTracker({ now: () => time });
  const tracked = tracker.track({ ...poll, postedAt: 1000 });
  tracker.setVote(tracked, "discord", "alice", [0]);
  time = 1000 + POLL_LIFETIME_MS;

  assert.equal(tracker.isEnded(tracked), true);
  assert.equal(tracker.find("whatsapp", "w1"), tracked);
  assert.equal(tracker.results(tracked)[0].votes, 1);
  assert.equal(tracker.list().length, 0);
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
