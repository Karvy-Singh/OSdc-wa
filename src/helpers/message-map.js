const { createHash } = require("node:crypto");
const { openMessageStore } = require("./message-store");

const MESSAGE_ID_CACHE_SIZE = 10_000;

function fingerprint(value) {
  return createHash("sha256").update(value).digest("base64url");
}

function createMessageMap(file) {
  const discordToWhatsApp = new Map();
  const whatsappToDiscord = new Map();
  const pending = new Map();
  let store;
  if (file) store = openMessageStore(file, link);

  function save(id) {
    store?.save(id, discordToWhatsApp.get(id));
  }

  // The gateway can deliver a second edit before the first send resolves.
  async function run(id, task) {
    const previous = pending.get(id) || Promise.resolve();
    const current = previous.then(task, task);
    pending.set(id, current);
    try {
      return await current;
    } finally {
      if (pending.get(id) === current) pending.delete(id);
    }
  }

  function getWhatsAppKey(chatId, messageId) {
    return `${chatId}:${messageId}`;
  }

  function unlinkDiscordMessage(discordMessageId) {
    const whatsappMessages = discordToWhatsApp.get(discordMessageId) || [];
    discordToWhatsApp.delete(discordMessageId);

    for (const whatsappMessage of whatsappMessages) {
      const whatsappKey = getWhatsAppKey(
        whatsappMessage.key.remoteJid,
        whatsappMessage.key.id
      );
      if (whatsappToDiscord.get(whatsappKey) === discordMessageId) {
        whatsappToDiscord.delete(whatsappKey);
      }
    }

    save(discordMessageId);
    return whatsappMessages;
  }

  function unlinkOutput(discordId, output, missing = false) {
    const outputs = discordToWhatsApp.get(discordId);
    const index = outputs?.indexOf(output) ?? -1;
    if (index === -1) return;
    const key = getWhatsAppKey(output.key.remoteJid, output.key.id);
    if (whatsappToDiscord.get(key) === discordId) whatsappToDiscord.delete(key);
    // A deleted destination must not reappear on the next caption edit.
    if (missing) output.missing = true;
    else outputs.splice(index, 1);
    if (!outputs.some((item) => !item.missing)) discordToWhatsApp.delete(discordId);
    save(discordId);
  }

  function link(discordId, chatId, message) {
    const key = getWhatsAppKey(chatId, message.key.id);
    const previousId = whatsappToDiscord.get(key);
    if (previousId === discordId) return;
    if (previousId) unlinkOutput(previousId, getWhatsAppMessageById(chatId, message.key.id));

    const outputs = discordToWhatsApp.get(discordId) || [];
    outputs.push(message);
    discordToWhatsApp.set(discordId, outputs);
    if (!message.missing) whatsappToDiscord.set(key, discordId);
    if (discordToWhatsApp.size > MESSAGE_ID_CACHE_SIZE) {
      unlinkDiscordMessage(discordToWhatsApp.keys().next().value);
    }
    save(discordId);
  }

  function getWhatsAppMessageById(chatId, id) {
    const discordId = whatsappToDiscord.get(getWhatsAppKey(chatId, id));
    return discordToWhatsApp.get(discordId)?.find(
      ({ key }) => key.remoteJid === chatId && key.id === id
    );
  }

  return {
    run,
    save,
    close: () => store?.close(),
    link,
    unlinkOutput,
    getWhatsAppMessageById,

    getWhatsAppMessage(discordMessageId) {
      return discordToWhatsApp.get(discordMessageId)?.find((message) => !message.missing);
    },

    getWhatsAppMessages(discordMessageId, includeMissing = false) {
      const outputs = discordToWhatsApp.get(discordMessageId) || [];
      return outputs.filter((message) => includeMissing || !message.missing);
    },

    getDiscordMessageId(chatId, whatsappMessageId) {
      return whatsappToDiscord.get(
        getWhatsAppKey(chatId, whatsappMessageId)
      );
    },

    unlinkDiscordMessage,

    unlinkWhatsAppMessage(chatId, whatsappMessageId) {
      const discordMessageId = whatsappToDiscord.get(
        getWhatsAppKey(chatId, whatsappMessageId)
      );
      if (!discordMessageId) return undefined;

      unlinkDiscordMessage(discordMessageId);
      return discordMessageId;
    },
  };
}

module.exports = { createMessageMap, fingerprint };
