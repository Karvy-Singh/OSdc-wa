const test = require("node:test");
const assert = require("node:assert/strict");
const { createCipheriv, createHash, createHmac, randomBytes } = require("node:crypto");
const { createPollTracker } = require("../src/helpers/poll-tracker");
const { recordWhatsAppVote } = require("../src/helpers/whatsapp-votes");

const creator = "111@s.whatsapp.net";
const voter = "222@lid";
const secret = randomBytes(32);

// Encrypts a vote the same way a WhatsApp client does.
function voteMessage(baileys, choices, time) {
  const hmac = (data, key) => createHmac("sha256", key).update(data).digest();
  const sign = Buffer.concat(
    ["w1", creator, voter, "Poll Vote", "\u0001"].map((part) => Buffer.from(part))
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", hmac(sign, hmac(secret, Buffer.alloc(32))), iv);
  cipher.setAAD(Buffer.from("w1\u0000" + voter));
  const vote = baileys.proto.Message.PollVoteMessage.encode({
    selectedOptions: choices.map((name) => createHash("sha256").update(name).digest()),
  }).finish();
  const encPayload = Buffer.concat([cipher.update(vote), cipher.final(), cipher.getAuthTag()]);

  return {
    key: { remoteJid: "1@g.us", participant: voter, fromMe: false },
    message: {
      pollUpdateMessage: {
        pollCreationMessageKey: { id: "w1" },
        vote: { encPayload, encIv: iv },
        senderTimestampMs: time,
      },
    },
  };
}

test("counts, changes and withdraws a WhatsApp vote", async () => {
  const baileys = await import("@whiskeysockets/baileys");
  const pollTracker = createPollTracker();
  const poll = pollTracker.track({
    discordId: "d1",
    whatsappId: "w1",
    options: ["Pizza", "Rice"],
    secret,
    creatorJids: [creator],
  });
  const record = (choices, time) => recordWhatsAppVote({
    baileys, pollTracker, message: voteMessage(baileys, choices, time),
  });
  const counts = () => pollTracker.results(poll).map(({ votes }) => votes);

  record(["Pizza"], 1);
  assert.deepEqual(counts(), [1, 0]);
  record(["Rice"], 3);
  record(["Pizza"], 2);
  assert.deepEqual(counts(), [0, 1]);
  record([], 4);
  assert.deepEqual(counts(), [0, 0]);
});
