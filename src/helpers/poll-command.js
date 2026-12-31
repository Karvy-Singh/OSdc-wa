const { refreshDiscordVotes } = require("./discord-votes");

function isPollCommand(text) {
  return text?.trim().toLowerCase() === "!poll results";
}

function formatTime(time) {
  return `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

async function replyToPoll({ routing, chatId, channelId, channels = [], discord, pollTracker, poll }, reply) {
  if (poll?.chatId && poll.chatId !== chatId) return;
  if (channelId && poll && !poll.mirrors.some((m) => m.channelId === channelId)) return;

  // The command stays local. Votes flow to WhatsApp, results to the requester.
  const canVote = (mirror) => routing.toWhatsApp(chatId, mirror.channelId);
  const canReply = (copies) => channelId
    ? routing.toDiscord(chatId, channelId)
    : copies.length > 0;
  const mirrors = (poll?.mirrors ?? channels.map((channelId) => ({ channelId }))).filter(canVote);
  if (!canReply(mirrors)) return;
  if (!poll) return reply("Reply to a tracked poll with !poll results.");

  const ended = pollTracker.isEnded(poll);
  if (!ended) await refreshDiscordVotes(discord, poll, mirrors);

  // A direction may have changed while Discord was fetching the votes.
  const current = mirrors.filter(canVote);
  if (!canReply(current)) return;
  const results = pollTracker.results(poll, current);
  return reply([
    `📊 Results: ${poll.question}`,
    ...results.map(({ name, votes }) => `- ${name}: ${votes}`),
    ...(ended ? [`Tracking ended. Last updated: ${formatTime(poll.updatedAt)}`] : []),
  ].join("\n"));
}

module.exports = { isPollCommand, replyToPoll };
