const { refreshDiscordVotes } = require("./discord-votes");

function isPollCommand(text) {
  return text?.trim().toLowerCase() === "!poll results";
}

// platform and messageId identify the poll the command replied to.
async function pollResultsText({ discord, pollTracker, platform, messageId }) {
  const poll = messageId && pollTracker.find(platform, messageId);
  if (!poll) return "Reply to a tracked poll (under 48 hours old) with !poll results.";

  await refreshDiscordVotes(discord, poll);
  return [
    `📊 Results: ${poll.question}`,
    ...pollTracker.results(poll).map(({ name, votes }) => `- ${name}: ${votes}`),
    "WhatsApp votes are not counted yet.",
  ].join("\n");
}

module.exports = { isPollCommand, pollResultsText };
