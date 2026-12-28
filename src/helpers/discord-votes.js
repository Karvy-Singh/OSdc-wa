const SYNC_INTERVAL_MS = 5 * 60 * 1000;
const PAGE_SIZE = 100;
const { POLL_LIFETIME_MS } = require("./poll-tracker");

async function addMirrorVotes(discord, { channelId, discordId }, votes) {
  const channel = await discord.channels.fetch(channelId);
  // force skips the cache so that the answers are current.
  const message = await channel.messages.fetch({ message: discordId, force: true });
  const answers = [...message.poll.answers.values()];

  for (const [index, answer] of answers.entries()) {
    let after;
    let page;
    do {
      page = await answer.voters.fetch({ limit: PAGE_SIZE, after });
      for (const userId of page.keys()) {
        if (!votes.has(userId)) votes.set(userId, new Set());
        votes.get(userId).add(index);
        after = userId;
      }
    } while (page.size === PAGE_SIZE);
  }
}

// A person who votes on two copies of a poll counts once per option.
async function fetchDiscordVotes(discord, poll) {
  const votes = new Map();
  for (const mirror of poll.mirrors) {
    await addMirrorVotes(discord, mirror, votes);
  }
  return votes;
}

// The old votes are kept if Discord cannot be read.
async function refreshDiscordVotes(discord, poll) {
  try {
    poll.votes.discord = await fetchDiscordVotes(discord, poll);
    poll.updatedAt = Date.now();
  } catch (error) {
    console.error("Could not read Discord poll votes:", error.message);
  }
}

function startDiscordVoteSync(discord, pollTracker) {
  const timer = setInterval(async () => {
    for (const poll of pollTracker.list()) {
      await refreshDiscordVotes(discord, poll);

      // Read once more just before tracking ends.
      const remaining = poll.createdAt + POLL_LIFETIME_MS - Date.now();
      if (remaining <= SYNC_INTERVAL_MS) {
        setTimeout(() => refreshDiscordVotes(discord, poll), Math.max(remaining - 1000, 0)).unref();
      }
    }
  }, SYNC_INTERVAL_MS);
  // The timer alone should not keep the process running.
  timer.unref();
  return timer;
}

module.exports = { refreshDiscordVotes, startDiscordVoteSync };
