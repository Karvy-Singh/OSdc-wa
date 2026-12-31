const { isContactJid, resolveMappedChatId } = require("./bridge-control");
const { RESTJSONErrorCodes } = require("discord.js");
const { fingerprint } = require("./message-map");
const { readWhatsAppMessage } = require("../whatsapp-to-discord");

const WHATSAPP_PIN_DURATION_SECONDS = 2_592_000;

// Each outgoing pin or reaction can echo once, even for repeated identical actions.
function expectEcho(echoes, key) {
  const queue = echoes.get(key) || new Set();
  function cancel() {
    clearTimeout(timer);
    queue.delete(cancel);
    if (!queue.size && echoes.get(key) === queue) echoes.delete(key);
  }
  const timer = setTimeout(cancel, 30_000).unref();
  queue.add(cancel);
  echoes.set(key, queue);
  return cancel;
}

function consumeEcho(echoes, key) {
  const cancel = echoes?.get(key)?.values().next().value;
  if (!cancel) return false;
  cancel();
  return true;
}

function createMessageActionHandlers({
  accountLinks,
  baileys,
  discord,
  discordGuildId,
  discordToWhatsApp,
  getContactAliases,
  getWhatsApp,
  messageMap,
  pushNames,
  routing,
  webhooks,
  whatsappToDiscord,
}) {
  const suppressedWhatsAppReactions = new Map();
  const forwardedDiscordReactions = new Map();
  const pendingReactions = new Map();
  const whatsappReactions = new Map();
  const pinRoutes = new Map();
  const whatsappPinSuppressions = new Map();
  refreshPinRoutes();

  function refreshPinRoutes() {
    for (const [channelId, route] of pinRoutes) {
      if (discordToWhatsApp.get(channelId) !== route.chatId) {
        pinRoutes.delete(channelId);
      }
    }
    for (const chatId of whatsappPinSuppressions.keys()) {
      if (!whatsappToDiscord.has(chatId)) whatsappPinSuppressions.delete(chatId);
    }
    for (const [channelId, chatId] of discordToWhatsApp) {
      if (pinRoutes.has(channelId)) continue;
      if (!whatsappPinSuppressions.has(chatId)) {
        whatsappPinSuppressions.set(chatId, new Map());
      }
      pinRoutes.set(channelId, { chatId, channelId, suppressedDiscord: new Map() });
    }
  }

  function isCurrentPinRoute(route) {
    return pinRoutes.get(route.channelId) === route &&
      discordToWhatsApp.get(route.channelId) === route.chatId;
  }

  async function forEachCopy(chatId, messageId, apply) {
    const channels = whatsappToDiscord.get(chatId) || [];
    await Promise.all(channels.map(async (channelId) => {
      // A slow webhook should only delay actions on its own copy.
      const pending = messageMap.pendingDelivery(chatId, messageId, channelId);
      if (pending) await pending;
      const id = messageMap.getDiscordMessageId(chatId, messageId, channelId);
      if (id) await apply(channelId, id);
    }));
  }

  function getMappedChatId(key) {
    return resolveMappedChatId(whatsappToDiscord, key, getContactAliases);
  }

  function getWhatsAppKey(chatId, messageId) {
    return `${chatId}:${messageId}`;
  }

  function getPinKey(messageId, isPinned) {
    return `${messageId}:${isPinned}`;
  }

  async function fetchDiscordMessage(channelId, discordMessageId) {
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
    refreshPinRoutes();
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

    const { chatId, channelId } = route;
    const suppressions = whatsappPinSuppressions.get(chatId);
    const whatsappMessages = messageMap
      .getWhatsAppMessages(discordMessageId)
      .filter(({ key }) => getMappedChatId(key) === chatId);
    if (!whatsappMessages.length) return;
    await routing.refreshGroup(chatId);
    for (const whatsappMessage of whatsappMessages) {
      if (!isCurrentPinRoute(route) || !routing.toWhatsApp(chatId, channelId)) return;
      const clearSuppression = expectEcho(suppressions, getPinKey(whatsappMessage.key.id, isPinned));
      try {
        await whatsapp.sendMessage(chatId, isPinned
          ? {
            pin: whatsappMessage.key,
            type: 1,
            time: WHATSAPP_PIN_DURATION_SECONDS,
          }
          : { pin: whatsappMessage.key, type: 2 });
      } catch (error) {
        clearSuppression();
        console.error("Discord -> WhatsApp pin failed:", error);
      }
    }
  }

  async function handleDiscordPinsUpdate(channel) {
    const route = pinRoutes.get(channel.id);
    if (!route || !channel.messages?.fetchPinned) return;
    const allowed = routing.acceptsDiscord(route.chatId, channel.id);

    try {
      if (route.loading) await route.loading;
      if (!isCurrentPinRoute(route)) return;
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
        if (consumeEcho(route.suppressedDiscord, suppressionKey)) {
          continue;
        }
        if (allowed) await forwardDiscordPin(route, discordMessageId, isPinned);
      }
    } catch (error) {
      console.error("Discord -> WhatsApp pin sync failed:", error);
    }
  }

  async function handleWhatsAppPin(whatsappMessage) {
    const content = baileys.normalizeMessageContent(whatsappMessage.message);
    const pin = content?.pinInChatMessage;
    if (!pin) return false;

    const chatId = getMappedChatId({
      remoteJid: pin.key?.remoteJid || whatsappMessage.key.remoteJid,
      remoteJidAlt: pin.key?.remoteJidAlt || whatsappMessage.key.remoteJidAlt,
    });
    const whatsappMessageId = pin.key?.id;
    const isPinned = pin.type === 1;
    if (!chatId || !whatsappMessageId || (!isPinned && pin.type !== 2)) {
      return true;
    }

    const whatsappSuppressionKey = getPinKey(whatsappMessageId, isPinned);
    if (
      whatsappMessage.key.fromMe &&
      consumeEcho(whatsappPinSuppressions.get(chatId), whatsappSuppressionKey)
    ) {
      return true;
    }

    await forEachCopy(chatId, whatsappMessageId, async (channelId, id) => {
      const route = pinRoutes.get(channelId);
      if (route?.chatId !== chatId || !routing.toDiscord(chatId, channelId)) return;
      let clearSuppression;
      try {
        const message = await fetchDiscordMessage(channelId, id);
        if (route.loading) await route.loading;
        if (!message || !isCurrentPinRoute(route) || !routing.toDiscord(chatId, channelId)) return;
        clearSuppression = expectEcho(route.suppressedDiscord, getPinKey(id, isPinned));
        if (isPinned) await message.pin("Mirrored WhatsApp pin");
        else await message.unpin("Mirrored WhatsApp unpin");
      } catch (error) {
        clearSuppression?.();
        console.error("WhatsApp -> Discord pin failed:", channelId, error);
      }
    });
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

  async function handleDiscordMessageDelete(message, allowed) {
    if (message.guildId !== discordGuildId) return;

    whatsappReactions.delete(message.id);
    const source = messageMap.getWhatsAppMessage(message.id);
    if (!source) return;
    if (!allowed) return messageMap.removeMirror(message.id);
    const chatId = messageMap.getChatId(message.id);
    await routing.refreshGroup(chatId);
    if (!source.key.fromMe) {
      // Wait for pending deliveries and protect the original only if another copy exists.
      let shared = false;
      await forEachCopy(chatId, source.key.id, (_, id) => {
        if (id !== message.id) shared = true;
      });
      if (shared || !routing.toWhatsApp(chatId, message.channelId)) {
        return messageMap.removeMirror(message.id);
      }
    }

    const whatsappMessages = messageMap.unlinkDiscordMessage(message.id);
    const whatsapp = getWhatsApp();
    if (!whatsapp) return;

    for (const whatsappMessage of whatsappMessages) {
      if (!routing.toWhatsApp(chatId, message.channelId)) continue;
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

      const { message, emoji } = reaction;
      const key = messageMap.getWhatsAppMessage(message.id)?.key;
      if (!key) return;
      const chatId = messageMap.getChatId(message.id);
      if (!routing.acceptsDiscord(chatId, message.channelId)) return;
      const target = getWhatsAppKey(chatId, key.id);

      // All Discord copies share the linked account's single WhatsApp reaction.
      const previous = pendingReactions.get(target) || Promise.resolve();
      const sending = previous.then(async () => {
        const last = forwardedDiscordReactions.get(target);
        if (isRemoval && (
          last?.messageId !== message.id || last.userId !== user.id || last.emoji !== emoji.name
        )) return;

        await routing.refreshGroup(chatId);
        const whatsapp = getWhatsApp();
        if (!whatsapp || !routing.toWhatsApp(chatId, message.channelId)) return;
        const text = isRemoval ? "" : emoji.name;
        const cancel = expectEcho(suppressedWhatsAppReactions, `${target}:${text}`);
        try {
          await whatsapp.sendMessage(key.remoteJid, { react: { text, key } });
          if (isRemoval) forwardedDiscordReactions.delete(target);
          else forwardedDiscordReactions.set(target, {
            messageId: message.id, userId: user.id, emoji: text,
          });
        } catch (error) {
          cancel();
          console.error("Discord -> WhatsApp reaction failed:", error);
        }
      });
      pendingReactions.set(target, sending);
      try {
        await sending;
      } finally {
        if (pendingReactions.get(target) === sending) pendingReactions.delete(target);
      }
    };
  }

  async function editDiscordCopy(chatId, channelId, id, reply, content, patch, isAllowed) {
    if (!isAllowed()) return;
    const webhook = webhooks.get(channelId);
    if (webhook && !reply) {
      try {
        await webhook.editMessage(id, {
          content,
          allowedMentions: { parse: [] },
          ...patch,
        });
        return;
      } catch (error) {
        if (reply === false || error.code === RESTJSONErrorCodes.UnknownMessage) throw error;
      }
    }

    const message = await fetchDiscordMessage(channelId, id);
    if (!isAllowed()) return;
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
      ...patch,
    });
  }

  function parseWhatsAppUpdate({ key, update }) {
    const wrapped = update.message?.editedMessage?.message;
    const protocol = (wrapped || update.message)?.protocolMessage;
    const edited = protocol?.editedMessage || wrapped;
    const chatId = getMappedChatId(key);
    const messageId = protocol?.key?.id || key.id;
    return { key, update, wrapped, protocol, edited, chatId, messageId };
  }

  async function handleWhatsAppMessageUpdates(updates, forwardNew) {
    const events = updates.map(parseWhatsAppUpdate)
      .filter(({ chatId, messageId }) => chatId && messageId);
    // Record the revocation even when every Discord delivery failed.
    for (const { edited, chatId, messageId, update } of events) {
      if (!edited && update.messageStubType === baileys.WAMessageStubType.REVOKE) {
        messageMap.markRevoked(chatId, messageId);
      }
    }

    for (const { key, update, wrapped, protocol, edited, chatId, messageId } of events) {
      if (edited) {
        if (key.fromMe) continue;
        await messageMap.run(getWhatsAppKey(chatId, messageId), async () => {
          if (messageMap.isRevoked(chatId, messageId)) return;

          const source = readWhatsAppMessage(baileys, { key: { ...key, id: messageId }, message: edited }, pushNames, accountLinks);
          if (!source) return;
          const digest = fingerprint(source.content);
          const timestamp = Number(protocol?.timestampMs) || Number(update.messageTimestamp) * 1000;
          let files;
          let found = false;

          await forEachCopy(chatId, messageId, (channelId, id) =>
            messageMap.run(id, async () => {
              const original = messageMap.getWhatsAppMessageById(chatId, messageId, channelId);
              if (!original) return;
              found = true;
              const previous = original.bridge || {};
              const revision = timestamp || previous.revision || 0;
              const isAllowed = () => !messageMap.isRevoked(chatId, messageId) &&
                routing.toDiscord(chatId, channelId);
              if (revision < previous.revision || previous.part || !isAllowed()) return;

              const previousMedia = previous.media || null;
              const media = source.hasMedia ? source.mediaId || previousMedia : null;
              const changedFile = media !== previousMedia;
              try {
                if (digest !== previous.digest || changedFile) {
                  const patch = {};
                  if (changedFile) {
                    patch.attachments = [];
                    if (media) patch.files = await (files ||= source.files());
                  }
                  await editDiscordCopy(chatId, channelId, id, previous.reply, source.content, patch, isAllowed);
                  if (!isAllowed()) return;
                  original.message = { ...edited, messageContextInfo: original.message?.messageContextInfo };
                } else if (revision === previous.revision) {
                  return;
                }
                original.bridge = { ...previous, digest, media, revision };
                messageMap.save(id);
              } catch (error) {
                if (error.code === RESTJSONErrorCodes.UnknownMessage) messageMap.removeMirror(id);
                else console.error("WhatsApp -> Discord edit failed:", channelId, error);
              }
            })
          );

          // Baileys can fold an edit into a new notification before delivery.
          if (!found && wrapped && !protocol && forwardNew && !messageMap.isRevoked(chatId, messageId)) {
            await forwardNew({ ...update, key, message: wrapped });
          }
        });
        continue;
      }

      if (update.messageStubType !== baileys.WAMessageStubType.REVOKE) continue;
      forwardedDiscordReactions.delete(getWhatsAppKey(chatId, messageId));
      await forEachCopy(chatId, messageId, (channelId, id) =>
        messageMap.run(id, async () => {
          const output = messageMap.getWhatsAppMessageById(chatId, messageId, channelId);
          if (!output) return;
          // Keep sibling links and mark a deleted part missing so an edit won't resend it.
          messageMap.unlinkOutput(id, output, Boolean(output.bridge?.part));
          if (!messageMap.getWhatsAppMessage(id)) whatsappReactions.delete(id);
          if (!routing.toDiscord(chatId, channelId)) return;
          const unlinkSource = () => {
            messageMap.unlinkDiscordMessage(id);
            whatsappReactions.delete(id);
          };
          try {
            const message = await fetchDiscordMessage(channelId, id);
            if (!message || !routing.toDiscord(chatId, channelId)) return;
            unlinkSource(); // Discord can echo the deletion before the request resolves.
            await message.delete();
          } catch (error) {
            if (error.code === RESTJSONErrorCodes.UnknownMessage) unlinkSource();
            else console.error("WhatsApp -> Discord delete failed:", channelId, error);
          }
        })
      );
    }
  }

  async function handleWhatsAppReactions(reactions) {
    for (const { key, reaction } of reactions) {
      const chatId = getMappedChatId(key);
      if (!chatId || !key.id) continue;

      const text = reaction.text || "";
      if (
        reaction.key?.fromMe &&
        consumeEcho(suppressedWhatsAppReactions, `${getWhatsAppKey(chatId, key.id)}:${text}`)
      ) {
        continue;
      }

      const rawSenderId = isContactJid(reaction.key?.remoteJid)
        ? reaction.key.remoteJidAlt || reaction.key.remoteJid
        : reaction.key?.participantAlt || reaction.key?.participant ||
          reaction.key?.remoteJidAlt || reaction.key?.remoteJid;
      const senderId =
        (isContactJid(rawSenderId) && getContactAliases?.(rawSenderId)?.[0]) ||
        rawSenderId ||
        "unknown";
      await forEachCopy(chatId, key.id, async (channelId, id) => {
        const isAllowed = () => routing.toDiscord(chatId, channelId);
        if (!isAllowed()) return;
        const bySender = whatsappReactions.get(id) || new Map();
        const previous = bySender.get(senderId);
        if (previous === text || (!text && !previous)) return;
        try {
          const message = await fetchDiscordMessage(channelId, id);
          if (!message || !isAllowed()) return;

          if (previous) {
            const shared = [...bySender].some(([sender, emoji]) =>
              sender !== senderId && emoji === previous
            );
            if (!shared) await removeDiscordReaction(message, previous);
            bySender.delete(senderId);
            if (!bySender.size) whatsappReactions.delete(id);
          }
          if (text && isAllowed()) {
            await message.react(text);
            bySender.set(senderId, text);
            whatsappReactions.set(id, bySender);
          }
        } catch (error) {
          console.error("WhatsApp -> Discord reaction failed:", channelId, error);
        }
      });
    }
  }

  return {
    handleDiscordPinsUpdate,
    handleDiscordMessageDelete(message) {
      const allowed = routing.acceptsDiscord(discordToWhatsApp.get(message.channelId), message.channelId);
      return messageMap.run(message.id, () => handleDiscordMessageDelete(message, allowed));
    },
    handleDiscordReactionAdd: createDiscordReactionHandler(),
    handleDiscordReactionRemove: createDiscordReactionHandler(true),
    handleWhatsAppMessageUpdates,
    handleWhatsAppPin,
    handleWhatsAppReactions,
    initializeDiscordPins,
  };
}

module.exports = { createMessageActionHandlers };
