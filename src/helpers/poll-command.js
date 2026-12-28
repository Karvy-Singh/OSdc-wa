const { refreshDiscordVotes } = require("./discord-votes");

function isPollCommand(text) {
  return text?.trim().toLowerCase() === "!poll results";
}

function formatTime(time) {
  return `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

// platform and messageId identify the poll the command replied to.
async function pollResultsText({ discord, pollTracker, platform, messageId }) {
  const poll = messageId && pollTracker.find(platform, messageId);
  if (!poll) return "Reply to a tracked poll with !poll results.";

  const ended = pollTracker.isEnded(poll);
  if (!ended) await refreshDiscordVotes(discord, poll);
  return [
    `📊 Results: ${poll.question}`,
    ...pollTracker.results(poll).map(({ name, votes }) => `- ${name}: ${votes}`),
    ...(ended ? [`Tracking ended. Last updated: ${formatTime(poll.updatedAt)}`] : []),
  ].join("\n");
}

module.exports = { isPollCommand, pollResultsText };
