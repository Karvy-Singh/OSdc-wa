const { createHash } = require("node:crypto");

const hash = (text) => createHash("sha256").update(text).digest("hex");

// Returns nothing if no combination of creator and voter IDs can open the vote.
function decrypt(baileys, vote, poll, creators, voters) {
  for (const pollCreatorJid of creators) {
    for (const voterJid of voters) {
      try {
        return baileys.decryptPollVote(vote, {
          pollCreatorJid,
          pollMsgId: poll.whatsappId,
          pollEncKey: poll.secret,
          voterJid,
        });
      } catch {
        // WhatsApp may have used the phone number or the LID. Try the next.
      }
    }
  }
}

function recordWhatsAppVote({ baileys, pollTracker, message, me }) {
  const update = baileys.normalizeMessageContent(message.message)?.pollUpdateMessage;
  if (!update?.vote) return;
  const poll = pollTracker.find("whatsapp", update.pollCreationMessageKey?.id);
  if (!poll?.secret || pollTracker.isEnded(poll)) return;

  const { key } = message;
  const normalize = (jids) => jids.filter(Boolean).map((jid) => baileys.jidNormalizedUser(jid));
  const mine = [me?.id, me?.lid];
  const voters = normalize(key.fromMe
    ? mine
    : [key.participant, key.participantAlt, key.remoteJid, key.remoteJidAlt]);
  const creators = normalize(poll.createdByBridge ? mine : poll.creatorJids);

  const vote = decrypt(baileys, update.vote, poll, creators, voters);
  if (!vote) {
    console.error("Could not decrypt a WhatsApp poll vote");
    return;
  }

  // A delayed older vote must not replace a newer one.
  const voterId = key.fromMe ? "me" : voters[0];
  const time = Number(update.senderTimestampMs || 0);
  poll.voteTimes ??= new Map();
  if (time < (poll.voteTimes.get(voterId) || 0)) return;
  poll.voteTimes.set(voterId, time);

  const selected = new Set(
    (vote.selectedOptions || []).map((option) => Buffer.from(option).toString("hex"))
  );
  const choices = poll.options
    .map((name, index) => (selected.has(hash(name)) ? index : -1))
    .filter((index) => index >= 0);
  pollTracker.setVote(poll, "whatsapp", voterId, choices);
  poll.updatedAt = Date.now();
}

module.exports = { recordWhatsAppVote };
