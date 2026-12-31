const {
  isGroupJid,
  normalizeContactJid,
  resolveMappedChatId,
} = require("./helpers/bridge-control");
const { isLinkCommand } = require("./helpers/link-command");
const { isPollCommand, replyToPoll } = require("./helpers/poll-command");
const { fingerprint } = require("./helpers/message-map");
const { renderLottieGif } = require("./helpers/lottie");
const { whatsappToDiscordMarkdown } = require("./helpers/markdown");
const { renderWebpSticker } = require("./helpers/sticker");

const MEDIA_TYPES = new Set([
  "audioMessage",
  "documentMessage",
  "imageMessage",
  "ptvMessage",
  "stickerMessage",
  "videoMessage",
]);

function formatContactCard(contact) {
  const lines = typeof contact?.vcard === "string"
    ? contact.vcard.split(/\r?\n/)
    : [];
  const values = (property) => lines.flatMap((line) => {
    const match = line.match(/^([^:]+):(.*)$/);
    if (!match) return [];
    const field = match[1].split(";")[0].split(".").pop().toUpperCase();
    const value = match[2].trim();
    return field === property && value ? [value] : [];
  });
  const name = contact?.displayName || values("FN")[0] || "Unknown";
  return [
    `Contact: ${name}`,
    ...values("TEL").map((phone) => `Phone: ${phone}`),
    ...values("EMAIL").map((email) => `Email: ${email}`),
  ].join("\n");
}

function formatPoll(type, poll) {
  const isResult = type.startsWith("pollResultSnapshotMessage");
  const options = (isResult ? poll?.pollVotes : poll?.options) || [];
  const lines = options
    .filter((option) => option?.optionName)
    .map((option) => isResult
      ? `- ${option.optionName}: ${Number(option.optionVoteCount || 0)}`
      : `- ${option.optionName}`);
  const title = isResult ? "Poll results" : "Poll";
  const choice = !isResult && poll?.selectableOptionsCount === 1
    ? " (choose one)"
    : "";

  return [
    `📊 ${title}${choice}: ${poll?.name || "Untitled"}`,
    ...(lines.length ? lines : ["Options unavailable"]),
  ].join("\n");
}

// Returns nothing when the poll does not fit Discord's limits.
function toDiscordPoll(poll) {
  const options = (poll?.options || []).map((option) => option?.optionName);
  const fits = poll?.name && poll.name.length <= 300 &&
    options.length >= 2 && options.length <= 10 &&
    options.every((option) => option && option.length <= 55);
  if (!fits) return;

  return {
    question: { text: poll.name },
    answers: options.map((text) => ({ text })),
    duration: 48,
    allowMultiselect: poll.selectableOptionsCount !== 1,
  };
}

function readWhatsAppMessage(baileys, whatsappMessage, pushNames = new Map(), accountLinks) {
  let message = baileys.normalizeMessageContent(whatsappMessage.message);
  const isLottieSticker = Boolean(message?.lottieStickerMessage?.message);
  if (isLottieSticker) {
    message = baileys.normalizeMessageContent(message.lottieStickerMessage.message);
  }
  // Version 4 polls are wrapped in one more message layer.
  if (message?.pollCreationMessageV4?.message) {
    message = baileys.normalizeMessageContent(message.pollCreationMessageV4.message);
  }
  if (message?.reactionMessage || message?.encReactionMessage) return;
  const type = baileys.getContentType(message);
  if (!type) return;

  const body = message[type];
  const hasMedia = MEDIA_TYPES.has(type);
  let content = message.conversation ?? body?.text ?? body?.caption ??
    body?.selectedDisplayText ?? body?.title ?? "";
  if (type === "contactMessage" || type === "contactsArrayMessage") {
    const contacts = type === "contactMessage"
      ? [body]
      : Array.isArray(body?.contacts) ? body.contacts : [];
    content = contacts.map(formatContactCard).join("\n\n") || "Contact card unavailable";
  }
  if (/^poll(CreationMessage|ResultSnapshotMessage)/.test(type)) {
    content = formatPoll(type, body);
  }
  const mentions = new Map();
  for (const mentionedJid of body?.contextInfo?.mentionedJid || []) {
    // Discord shows a linked member by their name there. Nobody is pinged,
    // because every message is sent without allowed mentions.
    const discordId = accountLinks?.findDiscordId(mentionedJid);
    const pushName = pushNames.get(mentionedJid);
    if (discordId || pushName) {
      const number = mentionedJid.split("@")[0].split(":")[0];
      mentions.set(number, discordId ? `<@${discordId}>` : `@${pushName}`);
    }
  }
  // Look up whole numbers, so that @12345 does not match the start of @123456.
  content = content.replace(/@(\d+)/g, (mention, number) => mentions.get(number) ?? mention);
  if (!content && !hasMedia) return;

  const file = body?.fileSha256 || body?.fileEncSha256 ||
    (body?.directPath || body?.url)?.split("?")[0];
  return {
    body,
    content: whatsappToDiscordMarkdown(content),
    hasMedia,
    mediaId: hasMedia && file ? `${type}:${fingerprint(file)}` : undefined,
    async files() {
      const files = [];
      if (hasMedia) {
        let downloadMessage = isLottieSticker
          ? { ...whatsappMessage, message }
          : whatsappMessage;
        const downloadOptions = {};
        try {
          const mediaUrl = new URL(body.url);
          if (mediaUrl.hostname === "a.whatsapp.net") {
            downloadOptions.host = baileys.DEF_MEDIA_HOST;
            mediaUrl.hostname = baileys.DEF_MEDIA_HOST;
            downloadMessage = {
              ...whatsappMessage,
              message: {
                ...message,
                [type]: { ...body, url: mediaUrl.toString() },
              },
            };
          }
        } catch {
          // Missing and relative URLs are handled by Baileys through directPath.
        }
        const media = await baileys.downloadMediaMessage(
          downloadMessage,
          "buffer",
          downloadOptions
        );
        let attachment = media;
        let mimeType = body.mimetype?.split(";")[0] || "application/octet-stream";
        let extension = mimeType.split("/")[1] || "bin";
        let convertedSticker = false;

        if (isLottieSticker || body.isLottie) {
          try {
            attachment = await renderLottieGif(media);
            mimeType = "image/gif";
            extension = "gif";
            convertedSticker = true;
          } catch (error) {
            console.error("Could not render WhatsApp Lottie sticker:", error);
            if (body.pngThumbnail?.length) {
              attachment = Buffer.from(body.pngThumbnail);
              mimeType = "image/png";
              extension = "png";
              convertedSticker = true;
            }
          }
        } else if (type === "stickerMessage") {
          try {
            attachment = await renderWebpSticker(media, body.isAnimated);
            mimeType = body.isAnimated ? "image/gif" : "image/png";
            extension = body.isAnimated ? "gif" : "png";
            convertedSticker = true;
          } catch (error) {
            console.error("Could not convert WhatsApp WebP sticker:", error);
          }
        }
        files.push({
          attachment,
          contentType: mimeType,
          name:
            (!convertedSticker && body.fileName) ||
            `whatsapp-${whatsappMessage.key.id}.${extension}`,
        });
      }
      return files;
    },
  };
}

function createWhatsAppMessageHandler({
  baileys,
  discord,
  webhooks,
  whatsapp,
  whatsappToDiscord,
  routing,
  messageMap,
  pushNames = new Map(),
  invalidateDiscordSenderContext = () => { },
  getContactAliases,
  pollTracker,
  accountLinks,
  linkCommands,
}) {
  async function answerLinkCommand(whatsappMessage, content, chatId, channels) {
    const { fromMe, id, participant, participantAlt, remoteJid } = whatsappMessage.key;
    // The link may be saved under the account's other ID, so use every known one.
    const senderJids = (fromMe
      ? [whatsapp.user?.id, whatsapp.user?.lid]
      : [participant, participantAlt]
    ).flatMap((jid) => jid ? [jid, ...(getContactAliases?.(jid) || [])] : []);
    const text = fromMe
      ? linkCommands.handleOwnMessage(content, senderJids, id)
      : linkCommands.handleWhatsAppMessage(content, senderJids, id);
    if (!text) return;
    try {
      // Permissions are unknown after a restart. Do not post in a group where
      // the bridge may not send.
      await routing.refreshGroup(chatId);
      if (!channels.some((channelId) => routing.toWhatsApp(chatId, channelId))) return;
      await whatsapp.sendMessage(remoteJid, { text }, { quoted: whatsappMessage });
    } catch (error) {
      console.error("Could not answer a link command on WhatsApp:", error.message);
    }
  }

  return async function handleWhatsAppMessage(whatsappMessage) {
    const { remoteJid: rawChatId, id: whatsappMessageId } = whatsappMessage.key;
    const chatId = resolveMappedChatId(
      whatsappToDiscord,
      whatsappMessage.key,
      getContactAliases
    );
    if (!chatId || messageMap.isRevoked(chatId, whatsappMessageId)) return;
    const channels = whatsappToDiscord.get(chatId) || [];

    const isGroupChat =
      isGroupJid(rawChatId) ||
      (!normalizeContactJid(rawChatId) && Boolean(whatsappMessage.key.participant));

    if (whatsappMessage.pushName) {
      const senderJids = isGroupChat
        ? [whatsappMessage.key.participant, whatsappMessage.key.participantAlt]
        : !whatsappMessage.key.fromMe
          ? [
              rawChatId,
              whatsappMessage.key.remoteJidAlt,
              ...(getContactAliases?.(rawChatId) || []),
            ]
          : [];
      for (const jid of senderJids) {
        if (jid) pushNames.set(jid, whatsappMessage.pushName);
      }
    }

    if (whatsappMessage.key.fromMe) {
      if (!messageMap.wasForwarded(chatId, whatsappMessageId)) {
        invalidateDiscordSenderContext(chatId);
        const content = linkCommands && isGroupChat &&
          readWhatsAppMessage(baileys, whatsappMessage)?.content;
        if (content && isLinkCommand(content)) {
          await answerLinkCommand(whatsappMessage, content, chatId, channels);
        }
      }
      return;
    }

    const source = readWhatsAppMessage(baileys, whatsappMessage, pushNames, accountLinks);
    if (!source) return;
    const { body, content } = source;

    if (linkCommands && isGroupChat && isLinkCommand(content)) {
      return answerLinkCommand(whatsappMessage, content, chatId, channels);
    }

    // The command is answered here and never forwarded.
    if (pollTracker && isPollCommand(content)) {
      try {
        await routing.refreshGroup(chatId);
        const poll = pollTracker.find("whatsapp", body?.contextInfo?.stanzaId);
        await replyToPoll({ routing, chatId, channels, discord, pollTracker, poll },
          (text) => whatsapp.sendMessage(rawChatId, { text }, { quoted: whatsappMessage }));
      } catch (error) {
        console.error("Could not send poll results to WhatsApp:", error.message);
      }
      return;
    }

    const destinations = channels
      .filter((id) => routing.toDiscord(chatId, id))
      .map((channelId) => ({ channelId, webhook: webhooks.get(channelId) }))
      .filter(({ webhook }) => webhook);
    if (!destinations.length) {
      invalidateDiscordSenderContext(chatId);
      return;
    }

    const preparePayload = async () => {
      const contactAliases = !isGroupChat
        ? getContactAliases?.(rawChatId) || []
        : [];
      const preferredPnJid = [
        whatsappMessage.key.remoteJidAlt,
        rawChatId,
        chatId,
        ...contactAliases,
      ].find((jid) => jid?.endsWith("@s.whatsapp.net"));
      const senderId = isGroupChat
        ? whatsappMessage.key.participantAlt ||
          whatsappMessage.key.participant ||
          chatId
        : preferredPnJid ||
          whatsappMessage.key.remoteJidAlt ||
          rawChatId ||
          chatId;
      const aliasPushName = contactAliases
        .map((jid) => pushNames.get(jid))
        .find(Boolean);
      const senderName =
        whatsappMessage.pushName ||
        pushNames.get(senderId) ||
        pushNames.get(rawChatId) ||
        pushNames.get(chatId) ||
        aliasPushName ||
        senderId.split("@")[0] ||
        "Unknown";
      const avatarURL = await whatsapp
        .profilePictureUrl(senderId, "image")
        .catch(() => undefined);
      const messageTimestamp = Number(whatsappMessage.messageTimestamp);
      const timestamp = Number.isFinite(messageTimestamp) && messageTimestamp > 0
        ? new Date(messageTimestamp * 1000).toISOString()
        : undefined;

      return { senderName, avatarURL, timestamp, files: await source.files() };
    };

    let preparedPayload;
    async function sendCopy(channelId, webhook) {
      if (!preparedPayload) {
        invalidateDiscordSenderContext(chatId);
        preparedPayload = preparePayload();
      }
      const getCurrentWebhook = () => {
        if (messageMap.isRevoked(chatId, whatsappMessageId) ||
            !routing.toDiscord(chatId, channelId)) return;
        const currentWebhook = webhooks.get(channelId);
        if (currentWebhook === webhook || (webhook.url && webhook.url === currentWebhook?.url)) {
          return currentWebhook;
        }
      };

      try {
        const { senderName, avatarURL, timestamp, files } = await preparedPayload;
        const currentWebhook = getCurrentWebhook();
        if (!currentWebhook) return;

        const quotedWhatsAppMessageId = body?.contextInfo?.stanzaId;
        const quotedDiscordMessageId = quotedWhatsAppMessageId &&
          messageMap.getDiscordMessageId(chatId, quotedWhatsAppMessageId, channelId);
        const poll = quotedDiscordMessageId ? undefined : toDiscordPoll(body);
        let sentMessage;
        if (quotedDiscordMessageId) {
          const channel = await discord.channels.fetch(channelId);
          if (!getCurrentWebhook()) return;
          if (!channel?.isTextBased() || !channel.isSendable()) return;

          sentMessage = await channel.send({
            embeds: [{
              color: 0x25d366,
              author: {
                name: senderName,
                icon_url: avatarURL,
              },
              description: content,
              footer: { text: "Reply from WhatsApp" },
              timestamp,
            }],
            files,
            reply: {
              messageReference: quotedDiscordMessageId,
              failIfNotExists: false,
            },
          });
        } else {
          sentMessage = await currentWebhook.send({
            username: senderName.slice(0, 80),
            avatarURL,
            ...(poll ? { poll } : { content, files }),
            allowedMentions: { parse: [] },
          });
        }

        if (poll) {
          pollTracker?.track({
            chatId,
            discordId: sentMessage.id,
            whatsappId: whatsappMessageId,
            channelId,
            question: poll.question.text,
            postedAt: Number(whatsappMessage.messageTimestamp) * 1000 || undefined,
            secret: whatsappMessage.message?.messageContextInfo?.messageSecret ??
              baileys.normalizeMessageContent(whatsappMessage.message)
                ?.messageContextInfo?.messageSecret,
            creatorJids: [
              whatsappMessage.key.participant,
              whatsappMessage.key.participantAlt,
              whatsappMessage.key.remoteJid,
              whatsappMessage.key.remoteJidAlt,
            ],
            options: poll.answers.map((answer) => answer.text),
          });
        }

        // A direction change cannot undo a send Discord already accepted.
        const stillMapped = whatsappToDiscord.get(chatId)?.includes(channelId);
        if (stillMapped || messageMap.isRevoked(chatId, whatsappMessageId)) {
          messageMap.link(sentMessage.id, chatId, {
            ...whatsappMessage,
            bridge: {
              channelId,
              reply: Boolean(quotedDiscordMessageId),
              digest: fingerprint(content),
              media: source.hasMedia ? source.mediaId || "unknown" : null,
              revision: Number(whatsappMessage.messageTimestamp) * 1000 || 0,
            },
          }, channelId);
        }
      } catch (error) {
        console.error(`WhatsApp -> Discord failed for channel ${channelId}:`, error);
      }
    }

    await Promise.all(destinations.map(({ channelId, webhook }) =>
      messageMap.deliverOnce(chatId, whatsappMessageId, channelId, () => sendCopy(channelId, webhook))
    ));
  };
}

module.exports = { createWhatsAppMessageHandler, readWhatsAppMessage };

