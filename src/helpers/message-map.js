const MESSAGE_ID_CACHE_SIZE = 10_000;

function createMessageMap() {
  const discordToWhatsApp = new Map();
  const whatsappToDiscord = new Map();

  function getWhatsAppKey(chatId, messageId) {
    return `${chatId}:${messageId}`;
  }

  function unlinkDiscordMessage(discordMessageId) {
    const whatsappMessages = discordToWhatsApp.get(discordMessageId);
    if (!whatsappMessages) return [];
    discordToWhatsApp.delete(discordMessageId);

    for (const [whatsappKey, whatsappMessage] of whatsappMessages) {
      if (whatsappToDiscord.get(whatsappKey) === discordMessageId) {
        whatsappToDiscord.delete(whatsappKey);
      }
      const chatIds = [
        whatsappMessage.key.remoteJid,
        whatsappMessage.key.remoteJidAlt,
      ].filter(Boolean);
      for (const chatId of chatIds) {
        const aliasKey = getWhatsAppKey(chatId, whatsappMessage.key.id);
        if (whatsappToDiscord.get(aliasKey) === discordMessageId) {
          whatsappToDiscord.delete(aliasKey);
        }
      }
    }

    return [...whatsappMessages.values()];
  }

  return {
    getWhatsAppMessage(discordMessageId) {
      return discordToWhatsApp.get(discordMessageId)?.values().next().value;
    },

    getWhatsAppMessages(discordMessageId) {
      return [...(discordToWhatsApp.get(discordMessageId)?.values() || [])];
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

    link(discordMessageId, chatId, whatsappMessage) {
      let whatsappMessages = discordToWhatsApp.get(discordMessageId);
      if (!whatsappMessages) {
        whatsappMessages = new Map();
        discordToWhatsApp.set(discordMessageId, whatsappMessages);
      }

      const whatsappKey = getWhatsAppKey(chatId, whatsappMessage.key.id);
      const previousDiscordMessageId = whatsappToDiscord.get(whatsappKey);
      if (
        previousDiscordMessageId &&
        previousDiscordMessageId !== discordMessageId
      ) {
        const previousMessages = discordToWhatsApp.get(previousDiscordMessageId);
        previousMessages?.delete(whatsappKey);
        if (previousMessages && previousMessages.size === 0) {
          discordToWhatsApp.delete(previousDiscordMessageId);
        }
      }

      if (!whatsappMessages.has(whatsappKey)) {
        whatsappMessages.set(whatsappKey, whatsappMessage);
      }
      whatsappToDiscord.set(whatsappKey, discordMessageId);

      if (discordToWhatsApp.size > MESSAGE_ID_CACHE_SIZE) {
        unlinkDiscordMessage(discordToWhatsApp.keys().next().value);
      }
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

module.exports = { createMessageMap };
