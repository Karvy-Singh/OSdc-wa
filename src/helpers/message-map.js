const MESSAGE_ID_CACHE_SIZE = 10_000;

function createMessageMap() {
  const discordToWhatsApp = new Map();
  const whatsappToDiscord = new Map();

  function getWhatsAppKey(chatId, messageId) {
    return `${chatId}:${messageId}`;
  }

  function unlinkDiscordMessage(discordMessageId) {
    const whatsappMessages = discordToWhatsApp.get(discordMessageId) || [];
    discordToWhatsApp.delete(discordMessageId);

    for (const whatsappMessage of whatsappMessages) {
      const chatIds = [
        whatsappMessage.key.remoteJid,
        whatsappMessage.key.remoteJidAlt,
      ].filter(Boolean);
      for (const chatId of chatIds) {
        const whatsappKey = getWhatsAppKey(chatId, whatsappMessage.key.id);
        if (whatsappToDiscord.get(whatsappKey) === discordMessageId) {
          whatsappToDiscord.delete(whatsappKey);
        }
      }
    }

    return whatsappMessages;
  }

  return {
    getWhatsAppMessage(discordMessageId) {
      return discordToWhatsApp.get(discordMessageId)?.[0];
    },

    getWhatsAppMessages(discordMessageId) {
      return [...(discordToWhatsApp.get(discordMessageId) || [])];
    },

    getWhatsAppMessageById(chatId, whatsappMessageId) {
      const discordMessageId = whatsappToDiscord.get(
        getWhatsAppKey(chatId, whatsappMessageId)
      );
      return discordToWhatsApp
        .get(discordMessageId)
        ?.find(({ key }) => key.id === whatsappMessageId);
    },

    getDiscordMessageId(chatId, whatsappMessageId) {
      return whatsappToDiscord.get(
        getWhatsAppKey(chatId, whatsappMessageId)
      );
    },

    link(discordMessageId, chatId, whatsappMessage) {
      let whatsappMessages = discordToWhatsApp.get(discordMessageId);
      if (!whatsappMessages) {
        whatsappMessages = [];
        discordToWhatsApp.set(discordMessageId, whatsappMessages);
      }

      const whatsappKey = getWhatsAppKey(chatId, whatsappMessage.key.id);
      const previousDiscordMessageId = whatsappToDiscord.get(whatsappKey);
      if (
        previousDiscordMessageId &&
        previousDiscordMessageId !== discordMessageId
      ) {
        const previousMessages = discordToWhatsApp.get(previousDiscordMessageId);
        const remainingMessages = previousMessages?.filter(
          ({ key }) => getWhatsAppKey(key.remoteJid, key.id) !== whatsappKey
        );
        if (remainingMessages?.length) {
          discordToWhatsApp.set(previousDiscordMessageId, remainingMessages);
        } else {
          discordToWhatsApp.delete(previousDiscordMessageId);
        }
      }

      if (
        !whatsappMessages.some(
          ({ key }) => getWhatsAppKey(key.remoteJid, key.id) === whatsappKey
        )
      ) {
        whatsappMessages.push(whatsappMessage);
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
