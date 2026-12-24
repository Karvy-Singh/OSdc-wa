const { isContactJid, resolveMappedChatId } = require("./bridge-control");
const { whatsappToDiscordMarkdown } = require("./markdown");

const REACTION_SUPPRESSION_MS = 30_000;
const PIN_SUPPRESSION_MS = 30_000;
const WHATSAPP_PIN_DURATION_SECONDS = 2_592_000;

function createMessageActionHandlers({
  baileys,
  discord,
  discordGuildId,
  getWhatsApp,
  messageMap,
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

  async function handleDiscordMessageDelete(message) {
    if (message.guildId !== discordGuildId) return;

    const whatsappMessages = messageMap.getWhatsAppMessages(message.id);
    const whatsapp = getWhatsApp();
    if (!whatsappMessages.length || !whatsapp) return;
    messageMap.unlinkDiscordMessage(message.id);

    for (const whatsappMessage of whatsappMessages) {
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

  async function handleWhatsAppMessageUpdates(updates) {
    for (const { key, update } of updates) {
      const chatId =
        resolveMappedChatId(whatsappToDiscord, key, getContactAliases) ||
        key.remoteJid;
      const editedContent =
        update.message?.editedMessage?.message ||
        update.message?.protocolMessage?.editedMessage;
      if (editedContent) {
        if (key.fromMe) {
          console.info("Ignoring WhatsApp edit from the linked account", {
            chatId,
            messageId: key.id,
          });
          continue;
        }
        if (!chatId || !key.id) {
          console.warn("Ignoring WhatsApp edit without a complete message key", {
            chatId,
            messageId: key.id,
          });
          continue;
        }

        const discordMessageId = messageMap.getDiscordMessageId(
          chatId,
          key.id
        );
        const message = baileys.normalizeMessageContent(editedContent);
        const type = baileys.getContentType(message);
        const body = message?.[type];
        const content = whatsappToDiscordMarkdown(
          message?.conversation ||
          body?.text ||
          body?.caption ||
          body?.selectedDisplayText ||
          body?.title ||
          ""
        );

        if (!discordMessageId) {
          console.warn("Could not map WhatsApp edit to a Discord message", {
            chatId,
            messageId: key.id,
          });
        } else if (!content) {
          console.warn("Ignoring WhatsApp edit without text content", {
            chatId,
            messageId: key.id,
          });
        } else {
          try {
            const webhook = webhooks.get(whatsappToDiscord.get(chatId));
            if (!webhook) throw new Error("No webhook configured for channel");
            await webhook.editMessage(discordMessageId, {
              content,
              allowedMentions: { parse: [] },
            });
          } catch (webhookError) {
            try {
              const discordMessage = await fetchDiscordMessage(
                chatId,
                discordMessageId
              );
              if (!discordMessage || discordMessage.webhookId) {
                throw webhookError;
              }
              await discordMessage.edit({
                embeds: [{
                  color: 0x25d366,
                  author: discordMessage.embeds[0]?.author,
                  description: content,
                  footer: { text: "Reply from WhatsApp" },
                  timestamp: discordMessage.embeds[0]?.timestamp,
                }],
              });
            } catch (error) {
              console.error("WhatsApp -> Discord edit failed:", error);
            }
          }
        }
        continue;
      }

      if (
        update.messageStubType !== baileys.WAMessageStubType.REVOKE ||
        !chatId ||
        !key.id
      ) {
        continue;
      }

      const discordMessageId = messageMap.unlinkWhatsAppMessage(
        chatId,
        key.id
      );
      if (!discordMessageId) continue;

      try {
        const message = await fetchDiscordMessage(
          chatId,
          discordMessageId
        );
        await message?.delete();
      } catch (error) {
        console.error("WhatsApp -> Discord delete failed:", error);
      }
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
    handleDiscordMessageDelete,
    handleDiscordReactionAdd: createDiscordReactionHandler(),
    handleDiscordReactionRemove: createDiscordReactionHandler(true),
    handleWhatsAppMessageUpdates,
    handleWhatsAppPin,
    handleWhatsAppReactions,
    initializeDiscordPins,
  };
}

module.exports = { createMessageActionHandlers };
