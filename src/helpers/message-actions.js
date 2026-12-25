const { RESTJSONErrorCodes } = require("discord.js");
const { isContactJid, resolveMappedChatId } = require("./bridge-control");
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
  getContactAliases,
}) {
  const suppressedWhatsAppReactions = new Map();
  const forwardedDiscordReactions = new Map();
  const whatsappReactions = new Map();
  let pinRoutes = buildPinRoutes();

  function buildPinRoutes(previous) {
    const routes = new Map();
    for (const [chatId, channelId] of whatsappToDiscord) {
      const route = previous?.get(channelId);
      routes.set(channelId, route?.chatId === chatId ? route : {
        chatId,
        channelId,
        suppressedDiscord: new Map(),
        suppressedWhatsApp: new Map(),
      });
    }
    return routes;
  }

  function isCurrentPinRoute(route, chatId = route.chatId) {
    return (
      pinRoutes.get(route.channelId) === route &&
      whatsappToDiscord.get(chatId) === route.channelId
    );
  }

  function getWhatsAppKey(chatId, messageId) {
    return `${chatId}:${messageId}`;
  }

  function getPinKey(messageId, isPinned) {
    return `${messageId}:${isPinned}`;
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

  async function loadDiscordPins(route) {
    try {
      const channel = await discord.channels.fetch(route.channelId);
      if (!channel?.isTextBased() || !channel.messages?.fetchPinned) return;
      if (!isCurrentPinRoute(route)) return;
      const pinned = await channel.messages.fetchPinned();
      route.pinnedIds = new Set(pinned.keys());
    } catch (error) {
      console.error("Could not initialize Discord pins:", error);
    }
  }

  async function initializeDiscordPins() {
    pinRoutes = buildPinRoutes(pinRoutes);
    const pending = [];
    for (const route of pinRoutes.values()) {
      if (route.pinnedIds) continue;
      route.loading ??= loadDiscordPins(route).finally(() => {
        route.loading = undefined;
      });
      pending.push(route.loading);
    }
    await Promise.all(pending);
  }

  async function forwardDiscordPin(route, discordMessageId, isPinned) {
    const whatsapp = getWhatsApp();
    if (!whatsapp) return;

    const { chatId, suppressedWhatsApp } = route;
    const whatsappMessages = messageMap
      .getWhatsAppMessages(discordMessageId)
      .filter(
        ({ key }) =>
          key.remoteJid === chatId ||
          key.remoteJidAlt === chatId ||
          resolveMappedChatId(whatsappToDiscord, key, getContactAliases) ===
            chatId
      );
    for (const whatsappMessage of whatsappMessages) {
      if (!isCurrentPinRoute(route)) return;
      const suppressionKey = getPinKey(whatsappMessage.key.id, isPinned);
      suppressPin(suppressedWhatsApp, suppressionKey);
      try {
        await whatsapp.sendMessage(chatId, isPinned
          ? {
            pin: whatsappMessage.key,
            type: 1,
            time: WHATSAPP_PIN_DURATION_SECONDS,
          }
          : { pin: whatsappMessage.key, type: 2 });
      } catch (error) {
        consumeSuppressedPin(suppressedWhatsApp, suppressionKey);
        console.error("Discord -> WhatsApp pin failed:", error);
      }
    }
  }

  async function handleDiscordPinsUpdate(channel) {
    const route = pinRoutes.get(channel.id);
    if (!route || !channel.messages?.fetchPinned) return;

    try {
      if (route.loading) await route.loading;
      const pinned = await channel.messages.fetchPinned();
      if (!isCurrentPinRoute(route)) return;
      const current = new Set(pinned.keys());
      const previous = route.pinnedIds;
      route.pinnedIds = current;
      if (!previous) return;

      for (const discordMessageId of new Set([...previous, ...current])) {
        const wasPinned = previous.has(discordMessageId);
        const isPinned = current.has(discordMessageId);
        if (wasPinned === isPinned) continue;

        const suppressionKey = getPinKey(discordMessageId, isPinned);
        if (consumeSuppressedPin(route.suppressedDiscord, suppressionKey)) {
          continue;
        }
        await forwardDiscordPin(route, discordMessageId, isPinned);
      }
    } catch (error) {
      console.error("Discord -> WhatsApp pin sync failed:", error);
    }
  }

  async function handleWhatsAppPin(whatsappMessage) {
    const content = baileys.normalizeMessageContent(whatsappMessage.message);
    const pin = content?.pinInChatMessage;
    if (!pin) return false;

    const rawChatId = pin.key?.remoteJid || whatsappMessage.key.remoteJid;
    const chatId =
      resolveMappedChatId(
        whatsappToDiscord,
        {
          remoteJid: rawChatId,
          remoteJidAlt: pin.key?.remoteJidAlt || whatsappMessage.key.remoteJidAlt,
        },
        getContactAliases
      ) || rawChatId;
    const whatsappMessageId = pin.key?.id;
    const isPinned = pin.type === 1;
    if (!chatId || !whatsappMessageId || (!isPinned && pin.type !== 2)) {
      return true;
    }

    const route = pinRoutes.get(whatsappToDiscord.get(chatId));
    if (!route) return true;

    const whatsappSuppressionKey = getPinKey(whatsappMessageId, isPinned);
    if (
      whatsappMessage.key.fromMe &&
      route.chatId === chatId &&
      consumeSuppressedPin(route.suppressedWhatsApp, whatsappSuppressionKey)
    ) {
      return true;
    }

    const discordMessageId = messageMap.getDiscordMessageId(
      chatId,
      whatsappMessageId
    );
    if (!discordMessageId) return true;

    const discordSuppressionKey = getPinKey(discordMessageId, isPinned);
    try {
      const message = await fetchDiscordMessage(chatId, discordMessageId);
      if (route.loading) await route.loading;
      if (!message || !isCurrentPinRoute(route, chatId)) return true;
      suppressPin(route.suppressedDiscord, discordSuppressionKey);
      if (isPinned) await message.pin("Mirrored WhatsApp pin");
      else await message.unpin("Mirrored WhatsApp unpin");
    } catch (error) {
      consumeSuppressedPin(route.suppressedDiscord, discordSuppressionKey);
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

  function isCurrentRoute({ chatId, key }, message) {
    // A contact's LID alias may not be known yet after a restart.
    const chatIds = [chatId, resolveMappedChatId(whatsappToDiscord, key, getContactAliases)];
    return message.channelId &&
      chatIds.some((id) => whatsappToDiscord.get(id) === message.channelId);
  }

  async function handleDiscordMessageDelete(message) {
    if (message.guildId !== discordGuildId) return;

    const whatsappMessages = messageMap.getWhatsAppMessages(message.id);
    if (!whatsappMessages.length) return;
    messageMap.unlinkDiscordMessage(message.id);
    const whatsapp = getWhatsApp();
    if (!whatsapp) return;

    for (const whatsappMessage of whatsappMessages) {
      if (whatsappMessage.restored && !isCurrentRoute(whatsappMessage, message)) continue;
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
      if (whatsappMessage.restored && !isCurrentRoute(whatsappMessage, reaction.message)) return;

      const chatId =
        resolveMappedChatId(
          whatsappToDiscord,
          whatsappMessage.key,
          getContactAliases
        ) || whatsappMessage.key.remoteJid;
      const stateKey = getWhatsAppKey(chatId, whatsappMessage.key.id);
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
        chatId,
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
          chatId,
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

  async function applyWhatsAppEdit(chatId, id, original, message, timestamp) {
    const previous = original.bridge || {};
    const revision = timestamp || previous.revision || 0;
    if (revision < previous.revision || previous.part) return;
    const channelId = whatsappToDiscord.get(chatId);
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
      await editDiscordMessage(chatId, id, previous.reply, source.content, patch);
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
      const chatId =
        resolveMappedChatId(whatsappToDiscord, key, getContactAliases) ||
        key.remoteJid;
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
            await applyWhatsAppEdit(chatId, id, original, edited, timestamp);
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
      const chatId =
        resolveMappedChatId(whatsappToDiscord, key, getContactAliases) ||
        key.remoteJid;
      if (!chatId || !key.id) continue;

      const text = reaction.text || "";
      if (
        reaction.key?.fromMe &&
        consumeSuppressedWhatsAppReaction(chatId, key.id, text)
      ) {
        continue;
      }

      const discordMessageId = messageMap.getDiscordMessageId(
        chatId,
        key.id
      );
      if (!discordMessageId) continue;

      const stateKey = getWhatsAppKey(chatId, key.id);
      const reactionsBySender = whatsappReactions.get(stateKey) || new Map();
      const rawSenderId = isContactJid(reaction.key?.remoteJid)
        ? reaction.key?.remoteJidAlt || reaction.key?.remoteJid
        : reaction.key?.participantAlt ||
          reaction.key?.participant ||
          reaction.key?.remoteJidAlt ||
          reaction.key?.remoteJid;
      const senderId =
        (isContactJid(rawSenderId) && getContactAliases?.(rawSenderId)?.[0]) ||
        rawSenderId ||
        "unknown";
      const previousText = reactionsBySender.get(senderId);

      try {
        const message = await fetchDiscordMessage(
          chatId,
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
