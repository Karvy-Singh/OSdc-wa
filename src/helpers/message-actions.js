const { RESTJSONErrorCodes } = require("discord.js");
const { fingerprint } = require("./message-map");
const { readWhatsAppMessage } = require("../whatsapp-to-discord");

const REACTION_SUPPRESSION_MS = 30_000;
const PIN_SUPPRESSION_MS = 30_000;
const WHATSAPP_PIN_DURATION_SECONDS = 2_592_000;

function createMessageActionHandlers({
  baileys,
  discord,
  discordGuildId,
  getWhatsApp,
  messageMap,
  pushNames,
  webhooks,
  whatsappToDiscord,
}) {
  const suppressedWhatsAppReactions = new Map();
  const forwardedDiscordReactions = new Map();
  const whatsappReactions = new Map();
  const discordPinnedMessages = new Map();
  const suppressedDiscordPins = new Map();
  const suppressedWhatsAppPins = new Map();
  const discordToWhatsApp = new Map(
    [...whatsappToDiscord].map(([chatId, channelId]) => [channelId, chatId])
  );

  function getWhatsAppKey(chatId, messageId) {
    return `${chatId}:${messageId}`;
  }

  function getPinKey(containerId, messageId, isPinned) {
    return `${containerId}:${messageId}:${isPinned}`;
  }

  function suppressPin(suppressions, key) {
    suppressions.set(key, Date.now() + PIN_SUPPRESSION_MS);
  }

  function consumeSuppressedPin(suppressions, key) {
    const expiresAt = suppressions.get(key);
    suppressions.delete(key);
    return Boolean(expiresAt && expiresAt > Date.now());
  }

  function suppressWhatsAppReaction(chatId, messageId, text) {
    const key = getWhatsAppKey(chatId, messageId);
    const pending = suppressedWhatsAppReactions.get(key) || [];
    pending.push({ text, expiresAt: Date.now() + REACTION_SUPPRESSION_MS });
    suppressedWhatsAppReactions.set(key, pending);
  }

  function consumeSuppressedWhatsAppReaction(chatId, messageId, text) {
    const key = getWhatsAppKey(chatId, messageId);
    const now = Date.now();
    const pending = (suppressedWhatsAppReactions.get(key) || []).filter(
      ({ expiresAt }) => expiresAt > now
    );
    const index = pending.findIndex((reaction) => reaction.text === text);

    if (index === -1) {
      if (pending.length) suppressedWhatsAppReactions.set(key, pending);
      else suppressedWhatsAppReactions.delete(key);
      return false;
    }

    pending.splice(index, 1);
    if (pending.length) suppressedWhatsAppReactions.set(key, pending);
    else suppressedWhatsAppReactions.delete(key);
    return true;
  }

  async function fetchDiscordMessage(chatId, discordMessageId) {
    const channelId = whatsappToDiscord.get(chatId);
    if (!channelId) return undefined;

    const channel = await discord.channels.fetch(channelId);
    if (!channel?.isTextBased() || !channel.messages) return undefined;
    return channel.messages.fetch(discordMessageId);
  }

  async function initializeDiscordPins() {
    for (const channelId of new Set(whatsappToDiscord.values())) {
      try {
        const channel = await discord.channels.fetch(channelId);
        if (!channel?.isTextBased() || !channel.messages?.fetchPinned) continue;
        const pinned = await channel.messages.fetchPinned();
        discordPinnedMessages.set(channelId, new Set(pinned.keys()));
      } catch (error) {
        console.error("Could not initialize Discord pins:", error);
      }
    }
  }

  async function forwardDiscordPin(chatId, discordMessageId, isPinned) {
    const whatsapp = getWhatsApp();
    if (!whatsapp) return;

    const whatsappMessages = messageMap
      .getWhatsAppMessages(discordMessageId)
      .filter(({ key }) => key.remoteJid === chatId);
    for (const whatsappMessage of whatsappMessages) {
      const suppressionKey = getPinKey(
        chatId,
        whatsappMessage.key.id,
        isPinned
      );
      suppressPin(suppressedWhatsAppPins, suppressionKey);
      try {
        await whatsapp.sendMessage(chatId, isPinned
          ? {
            pin: whatsappMessage.key,
            type: 1,
            time: WHATSAPP_PIN_DURATION_SECONDS,
          }
          : { pin: whatsappMessage.key, type: 2 });
      } catch (error) {
        consumeSuppressedPin(suppressedWhatsAppPins, suppressionKey);
        console.error("Discord -> WhatsApp pin failed:", error);
      }
    }
  }

  async function handleDiscordPinsUpdate(channel) {
    const chatId = discordToWhatsApp.get(channel.id);
    if (!chatId || !channel.messages?.fetchPinned) return;

    try {
      const pinned = await channel.messages.fetchPinned();
      const current = new Set(pinned.keys());
      const previous = discordPinnedMessages.get(channel.id);
      discordPinnedMessages.set(channel.id, current);
      if (!previous) return;

      for (const discordMessageId of new Set([...previous, ...current])) {
        const wasPinned = previous.has(discordMessageId);
        const isPinned = current.has(discordMessageId);
        if (wasPinned === isPinned) continue;

        const suppressionKey = getPinKey(
          channel.id,
          discordMessageId,
          isPinned
        );
        if (consumeSuppressedPin(suppressedDiscordPins, suppressionKey)) {
          continue;
        }
        await forwardDiscordPin(chatId, discordMessageId, isPinned);
      }
    } catch (error) {
      console.error("Discord -> WhatsApp pin sync failed:", error);
    }
  }

  async function handleWhatsAppPin(whatsappMessage) {
    const content = baileys.normalizeMessageContent(whatsappMessage.message);
    const pin = content?.pinInChatMessage;
    if (!pin) return false;

    const chatId = pin.key?.remoteJid || whatsappMessage.key.remoteJid;
    const whatsappMessageId = pin.key?.id;
    const isPinned = pin.type === 1;
    if (!chatId || !whatsappMessageId || (!isPinned && pin.type !== 2)) {
      return true;
    }

    const whatsappSuppressionKey = getPinKey(
      chatId,
      whatsappMessageId,
      isPinned
    );
    if (
      whatsappMessage.key.fromMe &&
      consumeSuppressedPin(suppressedWhatsAppPins, whatsappSuppressionKey)
    ) {
      return true;
    }

    const discordMessageId = messageMap.getDiscordMessageId(
      chatId,
      whatsappMessageId
    );
    if (!discordMessageId) return true;

    const channelId = whatsappToDiscord.get(chatId);
    const discordSuppressionKey = getPinKey(
      channelId,
      discordMessageId,
      isPinned
    );
    suppressPin(suppressedDiscordPins, discordSuppressionKey);
    try {
      const message = await fetchDiscordMessage(chatId, discordMessageId);
      if (!message) {
        consumeSuppressedPin(suppressedDiscordPins, discordSuppressionKey);
        return true;
      }
      if (isPinned) await message.pin("Mirrored WhatsApp pin");
      else await message.unpin("Mirrored WhatsApp unpin");
    } catch (error) {
      consumeSuppressedPin(suppressedDiscordPins, discordSuppressionKey);
      console.error("WhatsApp -> Discord pin failed:", error);
    }
    return true;
  }

  async function removeDiscordReaction(message, emoji) {
    const reaction = [...message.reactions.cache.values()].find(
      ({ emoji: discordEmoji }) =>
        !discordEmoji.id && discordEmoji.name === emoji
    );
    if (reaction && discord.user) {
      await reaction.users.remove(discord.user.id);
    }
  }

  function isCurrentRoute(key, message) {
    return message.channelId && whatsappToDiscord.get(key.remoteJid) === message.channelId;
  }

  async function handleDiscordMessageDelete(message) {
    if (message.guildId !== discordGuildId) return;

    const whatsappMessages = messageMap.getWhatsAppMessages(message.id);
    if (!whatsappMessages.length) return;
    messageMap.unlinkDiscordMessage(message.id);
    const whatsapp = getWhatsApp();
    if (!whatsapp) return;

    for (const whatsappMessage of whatsappMessages) {
      if (whatsappMessage.bridge?.channelId) continue;
      if (whatsappMessage.restored && !isCurrentRoute(whatsappMessage.key, message)) continue;
      try {
        await whatsapp.sendMessage(whatsappMessage.key.remoteJid, {
          delete: whatsappMessage.key,
        });
      } catch (error) {
        console.error("Discord -> WhatsApp delete failed:", error);
      }
    }
  }

  function createDiscordReactionHandler(isRemoval = false) {
    return async function handleDiscordReaction(reaction, user) {
      if (user.bot || reaction.message.guildId !== discordGuildId) return;
      if (reaction.emoji.id) {
        console.warn("Cannot forward custom Discord emoji reactions to WhatsApp");
        return;
      }

      const whatsappMessage = messageMap.getWhatsAppMessage(
        reaction.message.id
      );
      const whatsapp = getWhatsApp();
      if (!whatsappMessage || !whatsapp) return;
      if (whatsappMessage.restored && !isCurrentRoute(whatsappMessage.key, reaction.message)) return;

      const stateKey = getWhatsAppKey(
        whatsappMessage.key.remoteJid,
        whatsappMessage.key.id
      );
      const emoji = reaction.emoji.name;
      const previousForwarded = forwardedDiscordReactions.get(stateKey);
      if (isRemoval) {
        if (
          previousForwarded?.userId !== user.id ||
          previousForwarded.emoji !== emoji
        ) {
          return;
        }
        forwardedDiscordReactions.delete(stateKey);
      } else {
        forwardedDiscordReactions.set(stateKey, { userId: user.id, emoji });
      }

      const whatsappText = isRemoval ? "" : emoji;
      suppressWhatsAppReaction(
        whatsappMessage.key.remoteJid,
        whatsappMessage.key.id,
        whatsappText
      );

      try {
        await whatsapp.sendMessage(whatsappMessage.key.remoteJid, {
          react: { text: whatsappText, key: whatsappMessage.key },
        });
      } catch (error) {
        if (previousForwarded) {
          forwardedDiscordReactions.set(stateKey, previousForwarded);
        } else {
          forwardedDiscordReactions.delete(stateKey);
        }
        consumeSuppressedWhatsAppReaction(
          whatsappMessage.key.remoteJid,
          whatsappMessage.key.id,
          whatsappText
        );
        console.error("Discord -> WhatsApp reaction failed:", error);
      }
    };
  }

  async function editDiscordMessage(chatId, id, reply, content, files) {
    const webhook = webhooks.get(whatsappToDiscord.get(chatId));
    if (webhook && !reply) {
      try {
        await webhook.editMessage(id, {
          content,
          allowedMentions: { parse: [] },
          ...files,
        });
        return;
      } catch (error) {
        if (reply === false || error.code === RESTJSONErrorCodes.UnknownMessage) throw error;
      }
    }

    const message = await fetchDiscordMessage(chatId, id);
    if (!message || message.webhookId) throw new Error("Cannot edit Discord reply");
    const embed = message.embeds[0];
    await message.edit({
      embeds: [{
        color: 0x25d366,
        author: embed?.toJSON?.().author || embed?.author,
        description: content || undefined,
        footer: { text: "Reply from WhatsApp" },
        timestamp: embed?.timestamp,
      }],
      ...files,
    });
  }

  async function applyWhatsAppEdit(id, original, message, timestamp) {
    const { remoteJid } = original.key;
    const previous = original.bridge || {};
    const revision = timestamp || previous.revision || 0;
    if (revision < previous.revision || previous.part) return;
    const channelId = whatsappToDiscord.get(remoteJid);
    if (!channelId || (previous.channelId && previous.channelId !== channelId)) return;

    const source = readWhatsAppMessage(baileys, { key: original.key, message }, pushNames);
    if (!source) return;
    const digest = fingerprint(source.content);
    // A caption-only media update may omit the file hash and download path.
    const previousMedia = previous.media || null;
    const media = source.hasMedia ? source.mediaId || previousMedia : null;
    const changedFile = media !== previousMedia;
    if (digest !== previous.digest || changedFile) {
      const patch = {};
      if (changedFile) {
        patch.attachments = [];
        if (media) patch.files = await source.files();
      }
      await editDiscordMessage(remoteJid, id, previous.reply, source.content, patch);
      original.message = { ...message, messageContextInfo: original.message?.messageContextInfo };
    } else if (revision === previous.revision) {
      return;
    }
    original.bridge = { ...previous, digest, media, revision };
    messageMap.save(id);
  }

  async function handleWhatsAppMessageUpdates(updates, forwardNew) {
    for (const { key, update } of updates) {
      const wrapped = update.message?.editedMessage?.message;
      const protocol = (wrapped || update.message)?.protocolMessage;
      const edited = protocol?.editedMessage || wrapped;
      const chatId = key.remoteJid;
      const messageId = protocol?.key?.id || key.id;
      if (!chatId || !messageId) continue;
      if (edited && key.fromMe) continue;
      if (!edited && update.messageStubType !== baileys.WAMessageStubType.REVOKE) continue;

      await messageMap.run(getWhatsAppKey(chatId, messageId), async () => {
        const id = messageMap.getDiscordMessageId(chatId, messageId);
        const original = messageMap.getWhatsAppMessageById(chatId, messageId);
        if (!id || !original) {
          // Baileys can fold an edit into a new notification before delivery.
          if (wrapped && !protocol && forwardNew) await forwardNew({ ...update, key, message: wrapped });
          return;
        }
        try {
          if (edited) {
            const timestamp = Number(protocol?.timestampMs) || Number(update.messageTimestamp) * 1000;
            await applyWhatsAppEdit(id, original, edited, timestamp);
          } else if (original.bridge?.part) {
            messageMap.unlinkOutput(id, original, true);
          } else {
            messageMap.unlinkDiscordMessage(id);
            const message = await fetchDiscordMessage(chatId, id);
            await message?.delete();
          }
        } catch (error) {
          if (error.code === RESTJSONErrorCodes.UnknownMessage) messageMap.unlinkDiscordMessage(id);
          else console.error("WhatsApp -> Discord update failed:", error.message);
        }
      });
    }
  }

  async function handleWhatsAppReactions(reactions) {
    for (const { key, reaction } of reactions) {
      if (!key.remoteJid || !key.id) continue;

      const text = reaction.text || "";
      if (
        reaction.key?.fromMe &&
        consumeSuppressedWhatsAppReaction(key.remoteJid, key.id, text)
      ) {
        continue;
      }

      const discordMessageId = messageMap.getDiscordMessageId(
        key.remoteJid,
        key.id
      );
      if (!discordMessageId) continue;

      const stateKey = getWhatsAppKey(key.remoteJid, key.id);
      const reactionsBySender = whatsappReactions.get(stateKey) || new Map();
      const senderId =
        reaction.key?.participantAlt ||
        reaction.key?.participant ||
        reaction.key?.remoteJidAlt ||
        reaction.key?.remoteJid ||
        "unknown";
      const previousText = reactionsBySender.get(senderId);

      try {
        const message = await fetchDiscordMessage(
          key.remoteJid,
          discordMessageId
        );
        if (!message) continue;

        if (text && previousText && previousText !== text) {
          reactionsBySender.delete(senderId);
          if (![...reactionsBySender.values()].includes(previousText)) {
            await removeDiscordReaction(message, previousText);
          }
        }

        if (text) {
          reactionsBySender.set(senderId, text);
          whatsappReactions.set(stateKey, reactionsBySender);
          await message.react(text);
        } else if (previousText) {
          reactionsBySender.delete(senderId);
          if (reactionsBySender.size) {
            whatsappReactions.set(stateKey, reactionsBySender);
          } else {
            whatsappReactions.delete(stateKey);
          }
          if (![...reactionsBySender.values()].includes(previousText)) {
            await removeDiscordReaction(message, previousText);
          }
        }
      } catch (error) {
        console.error("WhatsApp -> Discord reaction failed:", error);
      }
    }
  }

  return {
    handleDiscordPinsUpdate,
    handleDiscordMessageDelete: (message) =>
      messageMap.run(message.id, () => handleDiscordMessageDelete(message)),
    handleDiscordReactionAdd: createDiscordReactionHandler(),
    handleDiscordReactionRemove: createDiscordReactionHandler(true),
    handleWhatsAppMessageUpdates,
    handleWhatsAppPin,
    handleWhatsAppReactions,
    initializeDiscordPins,
  };
}

module.exports = { createMessageActionHandlers };
