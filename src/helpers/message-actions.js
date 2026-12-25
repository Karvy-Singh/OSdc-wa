const crypto = require("node:crypto");
const { whatsappToDiscordMarkdown } = require("./markdown");

const MEDIA_TYPES = new Set([
  "audioMessage",
  "documentMessage",
  "imageMessage",
  "ptvMessage",
  "stickerMessage",
  "videoMessage",
]);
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
}) {
  const suppressedWhatsAppReactions = new Map();
  const forwardedDiscordReactions = new Map();
  const whatsappReactions = new Map();
  let whatsappUpdateQueue = Promise.resolve();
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
      .filter(({ key }) => key.remoteJid === chatId);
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

    const chatId = pin.key?.remoteJid || whatsappMessage.key.remoteJid;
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

  async function processWhatsAppMessageUpdates(updates) {
    for (const { key, update } of updates) {
      const editedContent =
        update.message?.editedMessage?.message ||
        update.message?.protocolMessage?.editedMessage;
      if (editedContent) {
        if (key.fromMe) {
          console.info("Ignoring WhatsApp edit from the linked account", {
            chatId: key.remoteJid,
            messageId: key.id,
          });
          continue;
        }
        if (!key.remoteJid || !key.id) {
          console.warn("Ignoring WhatsApp edit without a complete message key", {
            chatId: key.remoteJid,
            messageId: key.id,
          });
          continue;
        }

        const timestampValue =
          update.message?.protocolMessage?.timestampMs ??
          update.message?.editedMessage?.timestampMs ??
          editedContent?.messageContextInfo?.messageTimestamp;
        const editedTimestamp = Number(
          timestampValue?.toNumber?.() ?? timestampValue
        );
        if (
          Number.isFinite(editedTimestamp) &&
          editedTimestamp > 0 &&
          editedTimestamp <
            (messageMap.getWhatsAppMessageRevision?.(key.remoteJid, key.id) || 0)
        ) continue;

        const discordMessageId = messageMap.getDiscordMessageId(
          key.remoteJid,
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
            chatId: key.remoteJid,
            messageId: key.id,
          });
        } else if (!content) {
          if (!MEDIA_TYPES.has(type)) {
            console.warn("Ignoring WhatsApp edit without text or media content", {
              chatId: key.remoteJid,
              messageId: key.id,
            });
            continue;
          }
        }

        if (discordMessageId) {
          try {
            let discordMessage;
            try {
              discordMessage = await fetchDiscordMessage(
                key.remoteJid,
                discordMessageId
              );
            } catch (error) {
              if (Number(error.code) !== 10008) throw error;
            }
            if (!discordMessage) {
              messageMap.unlinkWhatsAppMessage(key.remoteJid, key.id);
              console.warn("Could not edit missing Discord destination message", {
                chatId: key.remoteJid,
                messageId: key.id,
                discordMessageId,
              });
              continue;
            }

            const original = messageMap.getWhatsAppMessageById(
              key.remoteJid, key.id
            );
            const originalMessage = baileys.normalizeMessageContent(original?.message);
            const originalType = baileys.getContentType(originalMessage);
            const originalBody = originalMessage?.[originalType];
            const hasMedia = MEDIA_TYPES.has(type);
            const originalHasMedia = MEDIA_TYPES.has(originalType);
            const originalContent = whatsappToDiscordMarkdown(
              originalMessage?.conversation ||
              originalBody?.text ||
              originalBody?.caption ||
              originalBody?.selectedDisplayText ||
              originalBody?.title ||
              ""
            );
            const files = [];
            let mediaHash;
            let editedForMapping = editedContent;
            const bodyMediaHash = body?.fileSha256?.toString("base64");
            const originalMediaHash =
              originalBody?.fileSha256?.toString("base64") ||
              originalBody?._bridgeMediaHash ||
              original?._bridgeMediaHash;
            let sameMedia = hasMedia && originalHasMedia &&
              bodyMediaHash &&
              originalMediaHash === bodyMediaHash;
            let media;
            if (hasMedia && !sameMedia) {
              media = await baileys.downloadMediaMessage(
                { key, message: editedContent },
                "buffer"
              );
              mediaHash = crypto.createHash("sha256").update(media).digest("base64");
              sameMedia = hasMedia && originalHasMedia &&
                originalBody?._bridgeMediaHash === mediaHash;
            }
            if (hasMedia && !sameMedia) {
              const mimeType = body.mimetype?.split(";")[0] ||
                "application/octet-stream";
              const extension = mimeType.split("/")[1] || "bin";
              files.push({
                attachment: media,
                contentType: mimeType,
                name: body.fileName || `whatsapp-${key.id}.${extension}`,
              });
            }
            if (hasMedia && mediaHash) {
              editedForMapping = {
                ...editedContent,
                [type]: { ...body, _bridgeMediaHash: mediaHash },
              };
            }
            if (
              original &&
              content === originalContent &&
              (sameMedia || (!hasMedia && !originalHasMedia))
            ) {
              if (Number.isFinite(editedTimestamp) && editedTimestamp > 0) {
                messageMap.setWhatsAppMessageRevision?.(
                  key.remoteJid, key.id, editedTimestamp
                );
              }
              continue;
            }

            const currentAttachments = [
              ...(discordMessage.attachments?.values() || []),
            ];
            let replacedAttachmentId = original?._bridgeDiscordAttachmentId;
            const replacingMedia = originalHasMedia && (!hasMedia || !sameMedia);
            if (replacingMedia && !replacedAttachmentId) {
              const originalFileName = originalBody?.fileName;
              const matchingAttachments = currentAttachments.filter(({ name }) =>
                originalFileName
                  ? name === originalFileName
                  : String(name || "").startsWith(`whatsapp-${key.id}.`)
              );
              if (matchingAttachments.length === 1) {
                replacedAttachmentId = matchingAttachments[0].id;
              } else if (matchingAttachments.length > 1) {
                console.warn("Could not identify the original Discord attachment uniquely", {
                  discordMessageId,
                  fileName: originalFileName,
                });
              }
            }
            const attachments = currentAttachments
              .filter(({ id }) =>
                !replacingMedia || !replacedAttachmentId || id !== replacedAttachmentId
              )
              .map(({ id, name, description }) => ({ id, filename: name, description }));
            const previousAttachmentIds = new Set(
              currentAttachments.map(({ id }) => id)
            );
            const editPayload = {
              content,
              files,
              attachments,
              allowedMentions: { parse: [] },
            };
            const webhook = webhooks.get(whatsappToDiscord.get(key.remoteJid));
            let updatedDiscordMessage;
            if (webhook && discordMessage.webhookId) {
              updatedDiscordMessage = await webhook.editMessage(
                discordMessageId, editPayload
              );
            } else {
              updatedDiscordMessage = await discordMessage.edit({
                embeds: [{
                  color: 0x25d366,
                  author: discordMessage.embeds[0]?.author,
                  description: content,
                  footer: { text: "Reply from WhatsApp" },
                  timestamp: discordMessage.embeds[0]?.timestamp,
                }],
                files,
                attachments,
                allowedMentions: { parse: [] },
              });
            }
            if (original) {
              let bridgeAttachmentId = original._bridgeDiscordAttachmentId;
              if (!hasMedia) {
                bridgeAttachmentId = undefined;
              } else if (files.length) {
                bridgeAttachmentId = undefined;
                const newAttachments = [
                  ...(updatedDiscordMessage?.attachments?.values() || []),
                ].filter(({ id }) => !previousAttachmentIds.has(id));
                if (newAttachments.length === 1) {
                  bridgeAttachmentId = newAttachments[0].id;
                }
              }
              messageMap.link(discordMessageId, key.remoteJid, {
                ...original,
                message: editedForMapping,
                ...(mediaHash ? { _bridgeMediaHash: mediaHash } : {}),
                _bridgeDiscordAttachmentId: bridgeAttachmentId,
              });
            }
            if (Number.isFinite(editedTimestamp) && editedTimestamp > 0) {
              messageMap.setWhatsAppMessageRevision?.(
                  key.remoteJid, key.id, editedTimestamp
              );
            }
          } catch (error) {
            if (Number(error.code) === 10008) {
              messageMap.unlinkWhatsAppMessage(key.remoteJid, key.id);
              console.warn("Could not edit deleted Discord destination message", {
                chatId: key.remoteJid,
                messageId: key.id,
                discordMessageId,
              });
            } else {
              console.error("WhatsApp -> Discord edit failed:", error);
            }
          }
        }
        continue;
      }

      if (
        update.messageStubType !== baileys.WAMessageStubType.REVOKE ||
        !key.remoteJid ||
        !key.id
      ) {
        continue;
      }

      const discordMessageId = messageMap.unlinkWhatsAppMessage(
        key.remoteJid,
        key.id
      );
      if (!discordMessageId) continue;

      try {
        const message = await fetchDiscordMessage(
          key.remoteJid,
          discordMessageId
        );
        await message?.delete();
      } catch (error) {
        console.error("WhatsApp -> Discord delete failed:", error);
      }
    }
  }

  function handleWhatsAppMessageUpdates(updates) {
    const current = whatsappUpdateQueue.then(() =>
      processWhatsAppMessageUpdates(updates)
    );
    whatsappUpdateQueue = current.catch(() => {});
    return current;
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
