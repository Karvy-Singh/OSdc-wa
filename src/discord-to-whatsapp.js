const { StickerFormatType } = require("discord.js");
const sharp = require("sharp");
const { discordToWhatsAppMarkdown } = require("./helpers/markdown");
const { gifToMp4 } = require("./helpers/gif");
const { renderLottieWebp } = require("./helpers/lottie");

const MESSAGE_GROUP_WINDOW_MS = 30_000;
const MAX_LOTTIE_BYTES = 512 * 1024;

async function readLottie(response) {
  if (Number(response.headers.get("content-length")) > MAX_LOTTIE_BYTES) {
    await response.body.cancel();
    throw new Error("Discord Lottie sticker is too large");
  }

  // Content-Length can be absent or describe the compressed response.
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_LOTTIE_BYTES) throw new Error("Discord Lottie sticker is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function getCleanContent(message, customEmojis) {
  let cleanContent = message.cleanContent || "";
  for (const [, userId] of (message.content || "").matchAll(/<@!?(\d+)>/g)) {
    const user = message.mentions?.users.get(userId);
    const member =
      message.mentions?.members?.get(userId) ||
      message.guild?.members.cache.get(userId);
    if (user && member && user.displayName !== member.displayName) {
      cleanContent = cleanContent.replace(
        `@${member.displayName}`,
        `@${user.displayName}`
      );
    }
  }
  return customEmojis
    .reduce((text, [, , name]) => text.replace(`:${name}:`, ""), cleanContent)
    .trim();
}

function getUrlMimeType(url) {
  try {
    const extension = new URL(url).pathname.split(".").pop()?.toLowerCase();
    return {
      avif: "image/avif",
      gif: "image/gif",
      jpeg: "image/jpeg",
      jpg: "image/jpeg",
      mov: "video/quicktime",
      mp4: "video/mp4",
      png: "image/png",
      webm: "video/webm",
      webp: "image/webp",
    }[extension];
  } catch {
    return undefined;
  }
}

function getEmbedMediaPayload(embed) {
  const embedType = embed.data?.type || embed.type;
  const video = embed.video;
  if (video?.url) {
    const url = video.proxyURL || video.proxy_url || video.url;
    const mimetype =
      embed.data?.video?.content_type ||
      video.contentType ||
      video.content_type ||
      getUrlMimeType(video.url);
    if (embedType === "gifv" || mimetype?.startsWith("video/")) {
      return {
        video: { url },
        mimetype: mimetype?.startsWith("video/") ? mimetype : "video/mp4",
        ...(embedType === "gifv" ? { gifPlayback: true } : {}),
      };
    }
  }

  const image = embed.image || embed.thumbnail;
  if (!image?.url) return undefined;

  const url = image.proxyURL || image.proxy_url || image.url;
  const mimetype =
    embed.data?.image?.content_type ||
    embed.data?.thumbnail?.content_type ||
    image.contentType ||
    image.content_type ||
    getUrlMimeType(image.url) ||
    "image/jpeg";
  if (mimetype === "image/gif") return { gif: url, fileName: "discord-embed.gif" };

  return { image: { url }, mimetype };
}

function getPollPayload(poll) {
  const values = [...poll.answers.values()].map((answer) => {
    // Custom Discord emoji have an id and cannot be shown in WhatsApp text.
    const emoji = answer.emoji && !answer.emoji.id ? answer.emoji.name : "";
    return [emoji, answer.text].filter(Boolean).join(" ") || answer.emoji?.name;
  });

  return {
    poll: {
      name: poll.question.text,
      values,
      // 0 lets WhatsApp users pick any number of options.
      selectableCount: poll.allowMultiselect ? 0 : 1,
    },
  };
}

function getGifLinks(embeds) {
  return embeds
    .filter((embed) => {
      const payload = getEmbedMediaPayload(embed);
      return payload?.gif || payload?.gifPlayback;
    })
    .map((embed) => embed.url || embed.data?.url)
    .filter(Boolean);
}

function getContent(message) {
  const customEmojis = [
    ...(message.content || "").matchAll(/<(a?):(\w+):(\d+)>/g),
  ];
  const text = getGifLinks(message.embeds || []).reduce(
    (result, link) => result.replace(link, ""),
    getCleanContent(message, customEmojis)
  );
  return { customEmojis, content: discordToWhatsAppMarkdown(text.trim()) };
}

function createDiscordMessageHandler({
  discordWebhookIds = new Set(),
  discordGuildId,
  discordToWhatsApp,
  getWhatsApp,
  messageMap,
  convertGif = gifToMp4,
}) {
  const lastSenderByChat = new Map();
  const senderGenerationByChat = new Map();

  async function toGifPlayback({ gif, fileName }) {
    try {
      const response = await fetch(gif);
      if (!response.ok) throw new Error(`download failed (${response.status})`);
      const video = await convertGif(Buffer.from(await response.arrayBuffer()));
      return { video, mimetype: "video/mp4", gifPlayback: true };
    } catch (error) {
      console.warn(`Could not convert GIF, sending it as a file: ${error.message}`);
      return { document: { url: gif }, mimetype: "image/gif", fileName };
    }
  }

  async function sendMessage(chatId, discordMessageId, payload, options) {
    if (payload.gif) payload = await toGifPlayback(payload);
    const sentMessage = await getWhatsApp().sendMessage(chatId, payload, options);
    messageMap.link(discordMessageId, chatId, sentMessage);
  }

  async function sendSticker(chatId, discordMessageId, { url, format }, options) {
    const lottie = format === StickerFormatType.Lottie;
    const response = await fetch(url, lottie ? { signal: AbortSignal.timeout(10_000) } : undefined);
    if (!response.ok || (lottie && !response.body)) {
      await response.body?.cancel();
      throw new Error(`Could not download Discord sticker (${response.status})`);
    }

    if (lottie) {
      const payload = await renderLottieWebp(await readLottie(response));
      return sendMessage(chatId, discordMessageId, payload, options);
    }

    const input = Buffer.from(await response.arrayBuffer());
    const sticker = await sharp(input, { animated: true })
      .resize(512, 512, {
        fit: "contain",
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .webp({ quality: 80 })
      .toBuffer();

    await sendMessage(chatId, discordMessageId, { sticker }, options);
  }

  const deliveries = new Map();

  async function handleDiscordMessage(message) {
    const delivery = forwardDiscordMessage(message);
    deliveries.set(message.id, delivery);
    try {
      await delivery;
    } finally {
      deliveries.delete(message.id);
    }
  }

  async function forwardDiscordMessage(message) {
    if (
      message.author.id === message.client?.user?.id ||
      discordWebhookIds.has(message.webhookId) ||
      message.author.username?.toLowerCase().includes("steamdb")
    ) return;
    if (message.guildId !== discordGuildId) return;
    const forwardedMessage = message.messageSnapshots?.values().next().value;
    const sourceMessage = forwardedMessage || message;
    const embedMedia = (sourceMessage.embeds || [])
      .map(getEmbedMediaPayload)
      .filter(Boolean);
    if (
      !sourceMessage.content &&
      !sourceMessage.poll &&
      embedMedia.length === 0 &&
      sourceMessage.attachments.size === 0 &&
      sourceMessage.stickers.size === 0
    )
      return;

    const chatId = discordToWhatsApp.get(message.channelId);
    if (!chatId || !getWhatsApp()) return;

    try {
      const senderGeneration = senderGenerationByChat.get(chatId) || 0;
      const quoted = forwardedMessage
        ? undefined
        : messageMap.getWhatsAppMessage(message.reference?.messageId);
      const sendOptions = quoted ? { quoted } : undefined;
      const { customEmojis, content } = getContent(sourceMessage);
      const previousMessage = lastSenderByChat.get(chatId);
      const senderName = message.member?.displayName || message.author.displayName;
      const showSenderName =
        !previousMessage ||
        previousMessage.senderId !== message.author.id ||
        previousMessage.senderName !== senderName ||
        message.createdTimestamp - previousMessage.timestamp >=
        MESSAGE_GROUP_WINDOW_MS;

      const text = showSenderName
        ? `_*${senderName}*_${content ? `\n${content}` : ""}`
        : content;
      let forwarded = false;

      if (text) {
        await sendMessage(chatId, message.id, { text }, sendOptions);
        forwarded = true;
      }

      for (const [, animated, , id] of customEmojis) {
        const extension = animated ? "gif" : "png";
        try {
          const url = `https://cdn.discordapp.com/emojis/${id}.${extension}?size=512&quality=lossless`;
          await sendSticker(chatId, message.id, { url }, sendOptions);
          forwarded = true;
        } catch (error) {
          console.error(`Could not forward Discord emoji ${id}:`, error);
        }
      }

      for (const sticker of sourceMessage.stickers.values()) {
        try {
          await sendSticker(chatId, message.id, sticker, sendOptions);
          forwarded = true;
        } catch (error) {
          console.error(`Could not forward Discord sticker ${sticker.name}:`, error);
        }
      }

      for (const payload of embedMedia) {
        await sendMessage(chatId, message.id, payload, sendOptions);
        forwarded = true;
      }

      if (sourceMessage.poll) {
        await sendMessage(chatId, message.id, getPollPayload(sourceMessage.poll), sendOptions);
        forwarded = true;
      }

      for (const attachment of sourceMessage.attachments.values()) {
        const media = { url: attachment.url };
        const mimeType = attachment.contentType || "application/octet-stream";
        let payload;

        if (mimeType === "image/gif") {
          payload = { gif: attachment.url, fileName: attachment.name || "attachment.gif" };
        } else if (mimeType.startsWith("image/")) {
          payload = { image: media, mimetype: mimeType };
        } else if (mimeType.startsWith("video/")) {
          payload = { video: media, mimetype: mimeType };
        } else if (mimeType.startsWith("audio/")) {
          payload = { audio: media, mimetype: mimeType, ptt: false };
        } else {
          payload = {
            document: media,
            mimetype: mimeType,
            fileName: attachment.name || "attachment",
          };
        }

        await sendMessage(chatId, message.id, payload, sendOptions);
        forwarded = true;
      }

      const currentMessage = lastSenderByChat.get(chatId);
      if (
        forwarded &&
        (senderGenerationByChat.get(chatId) || 0) === senderGeneration &&
        (!currentMessage || message.createdTimestamp >= currentMessage.timestamp)
      ) {
        lastSenderByChat.set(chatId, {
          senderId: message.author.id,
          senderName,
          timestamp: message.createdTimestamp,
        });
      }
    } catch (error) {
      console.error("Discord -> WhatsApp failed:", error);
    }
  }

  async function handleDiscordMessageUpdate(oldMessage, message) {
    if (message.partial) {
      try {
        message = await message.fetch();
      } catch (error) {
        console.error("Could not fetch edited Discord message:", error);
        return;
      }
    }
    if (
      message.author?.id === message.client?.user?.id ||
      discordWebhookIds.has(message.webhookId) ||
      message.author?.username?.toLowerCase().includes("steamdb") ||
      message.guildId !== discordGuildId
    ) return;

    await deliveries.get(message.id);
    const whatsappMessage = messageMap.getWhatsAppMessage(message.id);
    const whatsapp = getWhatsApp();
    if (!whatsappMessage || !whatsapp) return;

    const { content } = getContent(message);
    const previousText =
      whatsappMessage.message?.conversation ||
      whatsappMessage.message?.extendedTextMessage?.text ||
      "";
    const senderHeader = previousText.match(/^_\*.+\*_(?=\n|$)/)?.[0];
    const text = senderHeader
      ? `${senderHeader}${content ? `\n${content}` : ""}`
      : content;
    const chatId = whatsappMessage.key.remoteJid;
    const oldEmbeds = oldMessage && !oldMessage.partial ? oldMessage.embeds || [] : null;
    const lateMedia = oldEmbeds
      ? (message.embeds || [])
        .filter((embed) => !oldEmbeds.some((old) => old.url === embed.url))
        .map(getEmbedMediaPayload)
        .filter(Boolean)
      : [];

    try {
      if (text !== previousText) {
        await whatsapp.sendMessage(
          chatId,
          text ? { text, edit: whatsappMessage.key } : { delete: whatsappMessage.key }
        );
        whatsappMessage.message = { extendedTextMessage: { text } };
      }
      for (const payload of lateMedia) {
        await sendMessage(chatId, message.id, payload);
      }
    } catch (error) {
      console.error("Discord -> WhatsApp edit failed:", error);
    }
  }

  handleDiscordMessage.invalidateSenderContext = (chatId) => {
    lastSenderByChat.delete(chatId);
    senderGenerationByChat.set(
      chatId,
      (senderGenerationByChat.get(chatId) || 0) + 1
    );
  };
  handleDiscordMessage.handleUpdate = handleDiscordMessageUpdate;

  return handleDiscordMessage;
}

module.exports = { createDiscordMessageHandler };

