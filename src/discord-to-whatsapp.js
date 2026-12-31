const { StickerFormatType } = require("discord.js");
const { isPollCommand, replyToPoll } = require("./helpers/poll-command");
const sharp = require("sharp");
const { discordToWhatsAppMarkdown } = require("./helpers/markdown");
const { gifToMp4 } = require("./helpers/gif");
const { fingerprint } = require("./helpers/message-map");
const { isLinkCommand } = require("./helpers/link-command");
const { cleanSegment, fillMentions, markMentions } = require("./helpers/mentions");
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

function useDisplayNames(message, content, cleanContent) {
  for (const [, userId] of content.matchAll(/<@!?(\d+)>/g)) {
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
  return cleanContent;
}

function getCleanContent(message, customEmojis, accountLinks) {
  const marked = accountLinks && markMentions(message, accountLinks, (text) =>
    useDisplayNames(message, text, cleanSegment(message, text))
  );
  const cleanContent = marked?.text ??
    useDisplayNames(message, message.content || "", message.cleanContent || "");
  const text = customEmojis
    .reduce((text, [, , name]) => text.replace(`:${name}:`, ""), cleanContent)
    .trim();
  return { text, names: marked?.names || new Map() };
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

function attachmentPayload({ contentType, url, name }) {
  const media = { url };
  const mimetype = contentType || "application/octet-stream";
  if (mimetype === "image/gif") return { gif: url, fileName: name || "attachment.gif" };
  if (mimetype.startsWith("image/")) return { image: media, mimetype };
  if (mimetype.startsWith("video/")) return { video: media, mimetype };
  if (mimetype.startsWith("audio/")) return { audio: media, mimetype, ptt: false };
  return { document: media, mimetype, fileName: name || "attachment" };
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

function isMissingMessage(error) {
  return (error.output?.statusCode ?? error.statusCode ?? error.status) === 404;
}

function getContent(message, accountLinks) {
  const customEmojis = [
    ...(message.content || "").matchAll(/<(a?):(\w+):(\d+)>/g),
  ];
  let { text, names } = getCleanContent(message, customEmojis, accountLinks);
  const media = new Map();
  for (const embed of message.embeds || []) {
    const payload = getEmbedMediaPayload(embed);
    if (!payload) continue;
    const asset = "video" in payload ? embed.video : embed.image || embed.thumbnail;
    const file = asset.url.match(/^https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/attachments\/\d+\/(\d+)\//);
    // A late preview can point back at an attachment we already forwarded.
    const part = file ? `file:${file[1]}` : `embed:${fingerprint(asset.url)}`;
    media.set(part, payload);
    const link = embed.url || embed.data?.url;
    if (link && ("gif" in payload || "gifPlayback" in payload)) text = text.replace(link, "");
  }
  for (const [id, file] of message.attachments || []) {
    media.set(`file:${file.id || id}`, attachmentPayload(file));
  }
  const markedContent = discordToWhatsAppMarkdown(text.trim());
  // Everyone by name, so that linking an account later does not look like an edit.
  const content = fillMentions(markedContent, names).text;
  // Two people can have the same name, so their IDs count as well.
  const mentionedIds = accountLinks
    ? [...(message.content || "").matchAll(/<@!?(\d+)>/g)].map(([, id]) => id)
    : [];
  return {
    customEmojis,
    digest: fingerprint([content, ...mentionedIds].join("\0")),
    markedContent,
    names,
    media,
  };
}

function createDiscordMessageHandler({
  discordWebhookIds = new Set(),
  discordGuildId,
  discordToWhatsApp,
  routing,
  getWhatsApp,
  messageMap,
  convertGif = gifToMp4,
  pollTracker,
  accountLinks,
  linkCommands,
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

  async function sendMessage(chatId, message, payload, options, bridge = { part: "sticker" }) {
    const { id, channelId } = message;
    if (!routing.toWhatsApp(chatId, channelId)) return false;
    if (payload.gif) payload = await toGifPlayback(payload);
    const whatsapp = getWhatsApp();
    if (!whatsapp || !routing.toWhatsApp(chatId, channelId)) return false;
    const sentMessage = await whatsapp.sendMessage(chatId, payload, options);
    if (discordToWhatsApp.get(channelId) === chatId) {
      messageMap.link(id, chatId, { ...sentMessage, bridge }, channelId);
    }
    return sentMessage;
  }

  async function sendSticker(chatId, message, { url, format }, options) {
    if (!routing.toWhatsApp(chatId, message.channelId)) return false;
    const lottie = format === StickerFormatType.Lottie;
    const response = await fetch(url, lottie ? { signal: AbortSignal.timeout(10_000) } : undefined);
    if (!response.ok || (lottie && !response.body)) {
      await response.body?.cancel();
      throw new Error(`Could not download Discord sticker (${response.status})`);
    }

    if (lottie) {
      const payload = await renderLottieWebp(await readLottie(response));
      return sendMessage(chatId, message, payload, options);
    }

    const input = Buffer.from(await response.arrayBuffer());
    const sticker = await sharp(input, { animated: true })
      .resize(512, 512, {
        fit: "contain",
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .webp({ quality: 80 })
      .toBuffer();

    return sendMessage(chatId, message, { sticker }, options);
  }

  // The group's members are up to date here, since every send refreshes them.
  function tagMentions(chatId, { markedContent, names }) {
    return fillMentions(markedContent, names, accountLinks, routing.getParticipants?.(chatId));
  }

  function handleDiscordMessage(message) {
    const chatId = discordToWhatsApp.get(message.channelId);
    const command = pollTracker && isPollCommand(message.content) && !message.messageSnapshots?.size;
    const allowed = command ? routing.toDiscord : routing.acceptsDiscord;
    if (!chatId || !allowed(chatId, message.channelId)) return;
    return messageMap.run(message.id, () => {
      if (messageMap.getChatId(message.id) || discordToWhatsApp.get(message.channelId) !== chatId) return;
      return forwardDiscordMessage(message, command);
    });
  }

  function snapshot(message) {
    return {
      ...getContent(message, accountLinks),
      name: message.member?.displayName || message.author?.displayName,
      revision: message.editedTimestamp || 0,
      hasFiles: Boolean(message.attachments),
      hasEmbeds: Boolean(message.embeds),
    };
  }

  function shouldIgnore(message) {
    return message.guildId !== discordGuildId ||
      message.author?.id === message.client?.user?.id ||
      discordWebhookIds.has(message.webhookId) ||
      message.author?.username?.toLowerCase().includes("steamdb");
  }

  async function forwardDiscordMessage(message, command) {
    if (shouldIgnore(message)) return;
    const forwardedMessage = message.messageSnapshots?.values().next().value;
    const sourceMessage = forwardedMessage || message;
    // A forwarded message was not written to the people it mentions.
    const source = getContent(sourceMessage, forwardedMessage ? undefined : accountLinks);
    const { customEmojis, media } = source;
    if (!sourceMessage.content && !media.size && !sourceMessage.stickers.size && !sourceMessage.poll) return;

    const chatId = discordToWhatsApp.get(message.channelId);
    if (!chatId || !getWhatsApp()) return;
    await routing.refreshGroup(chatId);

    if (linkCommands && !forwardedMessage && isLinkCommand(message.content)) {
      try {
        await message.reply({
          content: linkCommands.handleDiscordMessage(message),
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        console.error("Could not answer a link command on Discord:", error.message);
      }
      return;
    }

    // The command is answered here and never forwarded.
    if (command) {
      try {
        const poll = pollTracker.find("discord", message.reference?.messageId);
        await replyToPoll({
          routing, chatId, channelId: message.channelId, discord: message.client, pollTracker, poll,
        }, (content) => message.reply({ content, allowedMentions: { parse: [] } }));
      } catch (error) {
        console.error("Could not send poll results to Discord:", error.message);
      }
      return;
    }
    if (!routing.toWhatsApp(chatId, message.channelId)) return;

    try {
      const senderGeneration = senderGenerationByChat.get(chatId) || 0;
      const quotedId = forwardedMessage ? undefined : message.reference?.messageId;
      const quoted = messageMap.getWhatsAppMessage(quotedId);
      const sendOptions = quoted && !quoted.restored && messageMap.getChatId(quotedId) === chatId
        ? { quoted }
        : undefined;
      const revision = message.editedTimestamp || 0;
      const previousMessage = lastSenderByChat.get(chatId);
      const senderName = message.member?.displayName || message.author.displayName;
      const showSenderName =
        !previousMessage ||
        previousMessage.senderId !== message.author.id ||
        previousMessage.senderName !== senderName ||
        message.createdTimestamp - previousMessage.timestamp >=
        MESSAGE_GROUP_WINDOW_MS;

      const { text: body, mentions } = tagMentions(chatId, source);
      const text = showSenderName
        ? `_*${senderName}*_${body ? `\n${body}` : ""}`
        : body;
      let forwarded = false;

      if (text) {
        const payload = mentions.length ? { text, mentions } : { text };
        forwarded = await sendMessage(chatId, message, payload, sendOptions, {
          part: "text", header: showSenderName, digest: source.digest, revision,
        });
      }

      for (const [, animated, , id] of customEmojis) {
        const extension = animated ? "gif" : "png";
        try {
          const url = `https://cdn.discordapp.com/emojis/${id}.${extension}?size=512&quality=lossless`;
          forwarded = await sendSticker(chatId, message, { url }, sendOptions) || forwarded;
        } catch (error) {
          console.error(`Could not forward Discord emoji ${id}:`, error);
        }
      }

      for (const sticker of sourceMessage.stickers.values()) {
        try {
          forwarded = await sendSticker(chatId, message, sticker, sendOptions) || forwarded;
        } catch (error) {
          console.error(`Could not forward Discord sticker ${sticker.name}:`, error);
        }
      }

      if (sourceMessage.poll) {
        const poll = getPollPayload(sourceMessage.poll);
        const sent = await sendMessage(chatId, message, poll, sendOptions, { part: "poll", revision });
        if (sent) {
          pollTracker?.track({
            chatId,
            discordId: message.id,
            whatsappId: sent.key.id,
            channelId: message.channelId,
            question: poll.poll.name,
            postedAt: message.createdTimestamp,
            secret: sent.message?.messageContextInfo?.messageSecret,
            createdByBridge: true,
            options: poll.poll.values,
          });
          forwarded = true;
        }
      }

      for (const [part, payload] of media) {
        forwarded = await sendMessage(chatId, message, payload, sendOptions, { part, revision }) || forwarded;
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
    const { id, channelId } = message;
    const chatId = discordToWhatsApp.get(channelId);
    if (!routing.acceptsDiscord(chatId, channelId) || (!message.partial && shouldIgnore(message))) return;
    try {
      // discord.js mutates the cached message again while an earlier edit is queued.
      const next = message.partial || oldMessage?.partial ? null : snapshot(message);
      await messageMap.run(id, async () => {
        await routing.refreshGroup(chatId);
        if (!routing.toWhatsApp(chatId, channelId)) return;
        const outputs = messageMap.getWhatsAppMessages(id, true);
        if (!outputs[0]?.bridge?.part || !getWhatsApp()) return;
        if (!next) message = await message.fetch();
        if (shouldIgnore(message) || message.messageSnapshots?.size) return;
        if (!routing.toWhatsApp(chatId, channelId) || messageMap.getChatId(id) !== chatId) return;
        await syncOutputs(chatId, message, next || snapshot(message), outputs);
      });
    } catch (error) {
      console.error("Discord -> WhatsApp edit failed:", error.message);
    }
  }

  async function syncOutputs(chatId, message, next, outputs) {
    const { id, channelId } = message;
    const canSend = () => routing.toWhatsApp(chatId, channelId) && getWhatsApp() === whatsapp;
    const { digest, media, name, revision } = next;
    const latest = Math.max(...outputs.map(({ bridge }) => bridge.revision || 0));
    if (revision < latest) return;

    const parts = new Map(outputs.map((output) => [output.bridge.part, output]));
    const caption = parts.get("text");
    const header = caption?.bridge.header;
    const { text: body, mentions } = tagMentions(chatId, next);
    const text = header ? `_*${name}*_${body ? `\n${body}` : ""}` : body;
    const textPayload = mentions.length ? { text, mentions } : { text };
    const whatsapp = getWhatsApp();
    // Don't erase a link or revoke a file until its replacement has arrived.
    for (const [part, payload] of media) {
      if (!parts.has(part)) {
        if (!await sendMessage(chatId, message, payload, undefined, { part, revision })) return;
      }
    }
    if (text && !caption) {
      if (!await sendMessage(chatId, message, textPayload, undefined, { part: "text", digest, revision })) return;
    }
    const changedText = text && caption && !caption.missing && digest !== caption.bridge.digest;
    if (changedText) {
      if (!canSend()) return;
      try {
        await whatsapp.sendMessage(chatId, { ...textPayload, edit: caption.key });
        caption.message = { extendedTextMessage: { text } };
        caption.bridge.digest = digest;
      } catch (error) {
        if (!isMissingMessage(error)) throw error;
        messageMap.unlinkOutput(id, caption, true);
      }
    }
    if (changedText || revision > latest) {
      for (const { bridge } of outputs) bridge.revision = revision;
      messageMap.save(id);
    }

    for (const output of outputs) {
      const { part } = output.bridge;
      if (part === "sticker" || part === "poll" || (part === "text" ? text : media.has(part))) continue;
      if (part.startsWith("file:") && !next.hasFiles) continue;
      if (part.startsWith("embed:") && !next.hasEmbeds) continue;
      if (!output.missing) {
        if (!canSend()) return;
        // Our own revoke can echo back before the send resolves.
        output.missing = true;
        try {
          await whatsapp.sendMessage(chatId, { delete: output.key });
        } catch (error) {
          output.missing = isMissingMessage(error);
          if (!output.missing) throw error;
        }
      }
      messageMap.unlinkOutput(id, output);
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
