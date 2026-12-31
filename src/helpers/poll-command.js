const { refreshDiscordVotes } = require("./discord-votes");

function isPollCommand(text) {
  return text?.trim().toLowerCase() === "!poll results";
}

function formatTime(time) {
  return `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

async function replyToPoll({ routing, chatId, routes, discord, pollTracker, poll }, reply) {
  const twoWay = ({ channelId }) =>
    routing.toDiscord(chatId, channelId) && routing.toWhatsApp(chatId, channelId);
  const channels = new Set(routes.map(({ channelId }) => channelId));
  const isCommandChannel = ({ channelId }) => channels.has(channelId);
  const mirrors = (poll?.mirrors ?? routes).filter(twoWay);
  if (!mirrors.some(isCommandChannel)) return;
  if (!poll) return reply("Reply to a tracked poll with !poll results.");

  const ended = pollTracker.isEnded(poll);
  if (!ended) await refreshDiscordVotes(discord, poll, mirrors);

  // A direction may have changed while Discord was fetching the votes.
  const current = mirrors.filter(twoWay);
  if (!current.some(isCommandChannel)) return;
  const results = pollTracker.results(poll, current);
  return reply([
    `📊 Results: ${poll.question}`,
    ...results.map(({ name, votes }) => `- ${name}: ${votes}`),
    ...(ended ? [`Tracking ended. Last updated: ${formatTime(poll.updatedAt)}`] : []),
  ].join("\n"));
}

module.exports = { isPollCommand, replyToPoll };
