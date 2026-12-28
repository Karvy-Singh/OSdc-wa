const POLL_LIFETIME_MS = 48 * 60 * 60 * 1000;

function createPollTracker({ now = Date.now } = {}) {
  const polls = new Map();

  // An ended poll is kept with its last results, but no longer updated.
  function isEnded(poll) {
    return now() - poll.createdAt >= POLL_LIFETIME_MS;
  }

  // Both message IDs point to the same poll.
  function track({ options, postedAt, ...details }) {
    const mirror = { discordId: details.discordId, channelId: details.channelId };
    const existing = polls.get(`whatsapp:${details.whatsappId}`);
    if (existing) {
      existing.mirrors.push(mirror);
      polls.set(`discord:${mirror.discordId}`, existing);
      return existing;
    }
    const poll = {
      mirrors: [mirror],
      ...details,
      options: [...options],
      createdAt: postedAt || now(),
      updatedAt: postedAt || now(),
      votes: { discord: new Map(), whatsapp: new Map() },
    };
    polls.set(`discord:${poll.discordId}`, poll);
    polls.set(`whatsapp:${poll.whatsappId}`, poll);
    return poll;
  }

  function find(platform, messageId) {
    return polls.get(`${platform}:${messageId}`);
  }

  // A new vote replaces the voter's old one. An empty list removes it.
  function setVote(poll, platform, voterId, choices) {
    if (choices.length) poll.votes[platform].set(voterId, new Set(choices));
    else poll.votes[platform].delete(voterId);
  }

  // Only the polls that still collect votes.
  function list() {
    return [...new Set(polls.values())].filter((poll) => !isEnded(poll));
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

  return { track, find, list, isEnded, setVote, results };
}

module.exports = { createPollTracker, POLL_LIFETIME_MS };