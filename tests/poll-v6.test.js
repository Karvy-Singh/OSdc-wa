const test = require("node:test");
const assert = require("node:assert/strict");
const { supportPollV6 } = require("../src/helpers/poll-v6");

test("reads a version 6 WhatsApp poll", async () => {
  const { proto } = await import("@whiskeysockets/baileys");
  const bytes = proto.Message.encode({
    pollCreationMessageV3: { name: "Lunch?", options: [{ optionName: "Pizza" }] },
  }).finish();
  bytes.set([0xba, 0x07], 0);

  supportPollV6(proto);
  const message = proto.Message.decode(bytes);

  assert.equal(message.pollCreationMessageV3.name, "Lunch?");
  assert.equal(message.pollCreationMessageV3.options[0].optionName, "Pizza");
}); 