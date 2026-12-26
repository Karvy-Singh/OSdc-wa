const POLL_LIFETIME_MS = 48 * 60 * 60 * 1000;

function createPollTracker({ now = Date.now } = {}) {
  const polls = new Map();

  function removeExpired() {
    for (const [key, poll] of polls) {
      if (now() - poll.createdAt >= POLL_LIFETIME_MS) polls.delete(key);
    }
  }

  // Both message IDs point to the same poll.
  function track({ discordId, whatsappId, question, options }) {
    removeExpired();
    const poll = {
      discordId,
      whatsappId,
      question,
      options: [...options],
      createdAt: now(),
      votes: { discord: new Map(), whatsapp: new Map() },
    };
    polls.set(`discord:${discordId}`, poll);
    polls.set(`whatsapp:${whatsappId}`, poll);
    return poll;
  }

  function find(platform, messageId) {
    removeExpired();
    return polls.get(`${platform}:${messageId}`);
  }

  // A new vote replaces the voter's old one. An empty list removes it.
  function setVote(poll, platform, voterId, choices) {
    if (choices.length) poll.votes[platform].set(voterId, new Set(choices));
    else poll.votes[platform].delete(voterId);
  }

  function results(poll) {
    const counts = poll.options.map((name) => ({ name, votes: 0 }));
    for (const voters of Object.values(poll.votes)) {
      for (const choices of voters.values()) {
        for (const index of choices) {
          if (counts[index]) counts[index].votes += 1;
        }
      }
    }
    return counts;
  }

  return { track, find, setVote, results };
}

module.exports = { createPollTracker, POLL_LIFETIME_MS };