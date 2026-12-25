const MESSAGE_ID_CACHE_SIZE = 10_000;

function createMessageMap() {
  const discordToWhatsApp = new Map();
  const whatsappToDiscord = new Map();
  const sourceToWhatsApp = new Map();

  function getWhatsAppKey(chatId, messageId) {
    return `${chatId}:${messageId}`;
  }

  function unlinkDiscordMessage(discordMessageId) {
    const whatsappMessages = discordToWhatsApp.get(discordMessageId) || [];
    discordToWhatsApp.delete(discordMessageId);
    for (const [sourceKey, mapping] of sourceToWhatsApp) {
      if (mapping.discordMessageId === discordMessageId) {
        sourceToWhatsApp.delete(sourceKey);
      }
    }

    for (const whatsappMessage of whatsappMessages) {
      const whatsappKey = getWhatsAppKey(
        whatsappMessage.key.remoteJid,
        whatsappMessage.key.id
      );
      if (whatsappToDiscord.get(whatsappKey) === discordMessageId) {
        whatsappToDiscord.delete(whatsappKey);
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

    getWhatsAppSourceIds(discordMessageId) {
      return (discordToWhatsApp.get(discordMessageId) || [])
        .map(({ _bridgeSourceId }) => _bridgeSourceId)
        .filter((sourceId) => sourceId !== undefined);
    },

    getDiscordMessageRevision(discordMessageId) {
      return Math.max(
        0,
        ...(discordToWhatsApp.get(discordMessageId) || [])
          .map(({ _bridgeEditedTimestamp }) => _bridgeEditedTimestamp || 0)
      );
    },

    setDiscordMessageRevision(discordMessageId, editedTimestamp) {
      const messages = discordToWhatsApp.get(discordMessageId);
      if (!messages) return;
      discordToWhatsApp.set(
        discordMessageId,
        messages.map((message) => ({
          ...message,
          _bridgeEditedTimestamp: editedTimestamp,
        }))
      );
    },

    getWhatsAppMessageById(chatId, whatsappMessageId) {
      const discordMessageId = whatsappToDiscord.get(
        getWhatsAppKey(chatId, whatsappMessageId)
      );
      return discordToWhatsApp
        .get(discordMessageId)
        ?.find(({ key }) => key.id === whatsappMessageId);
    },

    getWhatsAppMessageRevision(chatId, whatsappMessageId) {
      return this.getWhatsAppMessageById(chatId, whatsappMessageId)
        ?._bridgeEditedTimestamp || 0;
    },

    setWhatsAppMessageRevision(chatId, whatsappMessageId, editedTimestamp) {
      const discordMessageId = whatsappToDiscord.get(
        getWhatsAppKey(chatId, whatsappMessageId)
      );
      const messages = discordToWhatsApp.get(discordMessageId);
      const index = messages?.findIndex(({ key }) =>
        key.id === whatsappMessageId &&
        getWhatsAppKey(key.remoteJid, key.id) ===
        getWhatsAppKey(chatId, whatsappMessageId)
      ) ?? -1;
      if (index < 0) return;
      messages[index] = {
        ...messages[index],
        _bridgeEditedTimestamp: editedTimestamp,
      };
    },

    getWhatsAppMessageBySource(discordMessageId, sourceId) {
      const sourceKey = `${discordMessageId}:${sourceId}`;
      const messages = discordToWhatsApp.get(discordMessageId) || [];
      const mapping = sourceToWhatsApp.get(sourceKey);
      return (mapping
        ? messages.find(({ key }) =>
          getWhatsAppKey(key.remoteJid, key.id) === mapping.whatsappKey
        )
        : undefined) || messages.find((message) =>
        message._bridgeSourceId === sourceId
      );
    },

    unlinkWhatsAppSource(discordMessageId, sourceId) {
      const sourceKey = `${discordMessageId}:${sourceId}`;
      const mapping = sourceToWhatsApp.get(sourceKey);
      const messages = discordToWhatsApp.get(discordMessageId);
      const index = mapping
        ? messages?.findIndex(({ key }) =>
          getWhatsAppKey(key.remoteJid, key.id) === mapping.whatsappKey
        ) ?? -1
        : messages?.findIndex((message) =>
          message._bridgeSourceId === sourceId
        ) ?? -1;
      if (index < 0) return undefined;

      sourceToWhatsApp.delete(sourceKey);
      const [whatsappMessage] = messages.splice(index, 1);
      const whatsappKey = getWhatsAppKey(
        whatsappMessage.key.remoteJid, whatsappMessage.key.id
      );
      if (whatsappToDiscord.get(whatsappKey) === discordMessageId) {
        whatsappToDiscord.delete(whatsappKey);
      }
      if (messages.length === 0) {
        discordToWhatsApp.delete(discordMessageId);
      }
      for (const [otherSourceKey, otherMapping] of sourceToWhatsApp) {
        if (
          otherMapping.discordMessageId === discordMessageId &&
          otherMapping.whatsappKey === whatsappKey
        ) {
          sourceToWhatsApp.delete(otherSourceKey);
        }
      }
      return whatsappMessage;
    },

    getDiscordMessageId(chatId, whatsappMessageId) {
      return whatsappToDiscord.get(
        getWhatsAppKey(chatId, whatsappMessageId)
      );
    },

    link(discordMessageId, chatId, whatsappMessage, sourceId) {
      let whatsappMessages = discordToWhatsApp.get(discordMessageId);
      if (!whatsappMessages) {
        whatsappMessages = [];
        discordToWhatsApp.set(discordMessageId, whatsappMessages);
      }

      const whatsappKey = getWhatsAppKey(chatId, whatsappMessage.key.id);
      const existingIndex = whatsappMessages.findIndex(
        ({ key }) => getWhatsAppKey(key.remoteJid, key.id) === whatsappKey
      );
      const previousSourceId = whatsappMessages[existingIndex]?._bridgeSourceId;
      const previousEditedTimestamp =
        whatsappMessages[existingIndex]?._bridgeEditedTimestamp;
      if (previousSourceId !== undefined && previousSourceId !== sourceId) {
        sourceToWhatsApp.delete(`${discordMessageId}:${previousSourceId}`);
      }
      const linkedMessage = sourceId !== undefined
        ? {
          ...whatsappMessage,
          _bridgeSourceId: sourceId,
          ...(previousEditedTimestamp === undefined
            ? {}
            : { _bridgeEditedTimestamp: previousEditedTimestamp }),
        }
        : previousSourceId !== undefined
          ? {
            ...whatsappMessage,
            _bridgeSourceId: previousSourceId,
            ...(previousEditedTimestamp === undefined
              ? {}
              : { _bridgeEditedTimestamp: previousEditedTimestamp }),
          }
          : previousEditedTimestamp !== undefined
            ? { ...whatsappMessage, _bridgeEditedTimestamp: previousEditedTimestamp }
          : whatsappMessage;
      if (sourceId !== undefined) {
        sourceToWhatsApp.set(`${discordMessageId}:${sourceId}`, {
          discordMessageId,
          whatsappKey,
        });
      }
      const previousDiscordMessageId = whatsappToDiscord.get(whatsappKey);
      if (
        previousDiscordMessageId &&
        previousDiscordMessageId !== discordMessageId
      ) {
        const previousMessages = discordToWhatsApp.get(previousDiscordMessageId);
        const remainingMessages = previousMessages?.filter(
          ({ key }) => getWhatsAppKey(key.remoteJid, key.id) !== whatsappKey
        );
        for (const [sourceKey, mapping] of sourceToWhatsApp) {
          if (
            mapping.discordMessageId === previousDiscordMessageId &&
            mapping.whatsappKey === whatsappKey
          ) {
            sourceToWhatsApp.delete(sourceKey);
          }
        }
        if (remainingMessages?.length) {
          discordToWhatsApp.set(previousDiscordMessageId, remainingMessages);
        } else {
          discordToWhatsApp.delete(previousDiscordMessageId);
        }
      }

      if (existingIndex < 0) {
        whatsappMessages.push(linkedMessage);
      } else {
        whatsappMessages[existingIndex] = linkedMessage;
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
