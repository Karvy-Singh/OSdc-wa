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
  if (file) store = openMessageStore(file, linkKey);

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
    const whatsappMessages = discordToWhatsApp.get(discordMessageId);
    if (!whatsappMessages) return [];
    discordToWhatsApp.delete(discordMessageId);

    for (const whatsappKey of whatsappMessages.keys()) {
      if (whatsappToDiscord.get(whatsappKey) === discordMessageId) {
        whatsappToDiscord.delete(whatsappKey);
      }
    }

    save(discordMessageId);
    return [...whatsappMessages.values()];
  }

  function unlinkOutput(discordId, output, missing = false) {
    const outputs = discordToWhatsApp.get(discordId);
    const key = [...(outputs || [])].find(([, item]) => item === output)?.[0];
    if (!key) return;
    if (whatsappToDiscord.get(key) === discordId) whatsappToDiscord.delete(key);
    // A deleted destination must not reappear on the next caption edit.
    if (missing) output.missing = true;
    else outputs.delete(key);
    if (![...outputs.values()].some((item) => !item.missing)) discordToWhatsApp.delete(discordId);
    save(discordId);
  }

  // The mapped chat can differ from key.remoteJid when a contact has a LID alias.
  function linkKey(discordId, key, message) {
    const previousId = whatsappToDiscord.get(key);
    if (previousId === discordId) return;
    if (previousId) unlinkOutput(previousId, discordToWhatsApp.get(previousId).get(key));

    const outputs = discordToWhatsApp.get(discordId) || new Map();
    outputs.set(key, message);
    discordToWhatsApp.set(discordId, outputs);
    if (!message.missing) whatsappToDiscord.set(key, discordId);
    if (discordToWhatsApp.size > MESSAGE_ID_CACHE_SIZE) {
      unlinkDiscordMessage(discordToWhatsApp.keys().next().value);
    }
    save(discordId);
  }

  function getWhatsAppMessages(discordMessageId, includeMissing = false) {
    const outputs = [...(discordToWhatsApp.get(discordMessageId)?.values() || [])];
    return outputs.filter((message) => includeMissing || !message.missing);
  }

  return {
    run,
    save,
    close: () => store?.close(),
    unlinkOutput,
    getWhatsAppMessages,

    link(discordMessageId, chatId, whatsappMessage) {
      linkKey(
        discordMessageId,
        getWhatsAppKey(chatId, whatsappMessage.key.id),
        whatsappMessage
      );
    },

    getWhatsAppMessage(discordMessageId) {
      return getWhatsAppMessages(discordMessageId)[0];
    },

    getWhatsAppMessageById(chatId, whatsappMessageId) {
      const whatsappKey = getWhatsAppKey(chatId, whatsappMessageId);
      const discordMessageId = whatsappToDiscord.get(whatsappKey);
      return discordToWhatsApp.get(discordMessageId)?.get(whatsappKey);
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
