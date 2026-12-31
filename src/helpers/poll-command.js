const { refreshDiscordVotes } = require("./discord-votes");

function isPollCommand(text) {
  return text?.trim().toLowerCase() === "!poll results";
}

function formatTime(time) {
  return `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

// Combined vote totals must not expose results from a one-way sibling.
function canReplyToPoll(routing, chatId, routes, poll) {
  const twoWay = ({ channelId }) =>
    routing.toDiscord(chatId, channelId) && routing.toWhatsApp(chatId, channelId);
  return routes.some(twoWay) && (!poll || poll.mirrors.every(twoWay));
}

async function pollResultsText({ discord, pollTracker, poll }) {
  if (!poll) return "Reply to a tracked poll with !poll results.";

  const ended = pollTracker.isEnded(poll);
  if (!ended) await refreshDiscordVotes(discord, poll);
  return [
    `📊 Results: ${poll.question}`,
    ...pollTracker.results(poll).map(({ name, votes }) => `- ${name}: ${votes}`),
    ...(ended ? [`Tracking ended. Last updated: ${formatTime(poll.updatedAt)}`] : []),
  ].join("\n");
}

module.exports = { isPollCommand, canReplyToPoll, pollResultsText };
