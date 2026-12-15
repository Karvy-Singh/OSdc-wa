const { escapeMarkdown } = require("discord.js");

const URL_LIMIT = 2048;
const THUMBNAIL_LIMIT = 64 * 1024;
const THUMBNAIL_NAME = "whatsapp-link-preview.jpg";

function parsePreviewUrl(value, allowBareHost) {
  if (typeof value !== "string" || value.length > URL_LIMIT ||
      /[\s\u0000-\u001f\u007f\\]/u.test(value)) return undefined;

  let candidate = value;
  if (allowBareHost && /^[\w-]+(?:\.[\w-]+)+(?=[:/?#]|$)/.test(value)) {
    candidate = `https://${value}`;
  }
  if (!/^https?:\/\/[^/]/i.test(candidate)) return undefined;

  try {
    const url = new URL(candidate);
    if (!url.username && !url.password && url.href.length <= URL_LIMIT) {
      return url.href;
    }
  } catch {
    // Unparseable metadata leaves the original message as text.
  }
}

function formatPreviewText(value, limit) {
  if (typeof value !== "string") return "";
  const text = value.trim().slice(0, limit);
  // Break autolinks and mention syntax before escaping Discord Markdown.
  const literal = text
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ")
    .replace(/\b(?:https?:|mailto:|ftp:|www\.)/gi, "$&\u200b")
    .replace(/[@<>]/g, "$&\u200b");
  return escapeMarkdown(literal, {
    heading: true,
    bulletedList: true,
    numberedList: true,
  }).replaceAll("[", "\\[").slice(0, limit).replace(/\\+$/, "").toWellFormed();
}

function formatPreview({ url, title, description, thumbnail }, allowBareHost, includeThumbnail) {
  const target = parsePreviewUrl(url, allowBareHost);
  if (!target) return undefined;

  const heading = formatPreviewText(title, 256);
  const summary = formatPreviewText(description, 1200);
  if (!heading && !summary) return undefined;

  const embed = { title: heading || "WhatsApp link preview", url: target };
  if (summary) embed.description = summary;

  let file;
  if (includeThumbnail && thumbnail instanceof Uint8Array &&
      thumbnail.length >= 5 && thumbnail.length <= THUMBNAIL_LIMIT &&
      thumbnail[0] === 0xff && thumbnail[1] === 0xd8 && thumbnail[2] === 0xff &&
      thumbnail.at(-2) === 0xff && thumbnail.at(-1) === 0xd9) {
    file = {
      attachment: Buffer.from(thumbnail),
      contentType: "image/jpeg",
      name: THUMBNAIL_NAME,
    };
    embed.thumbnail = { url: `attachment://${THUMBNAIL_NAME}` };
  }
  return { embed, file };
}

function getWhatsAppLinkPreview(type, body, includeThumbnail = type === "extendedTextMessage") {
  if (type === "extendedTextMessage" && body) {
    const preview = formatPreview({
      url: body.matchedText,
      title: body.title,
      description: body.description,
      thumbnail: body.jpegThumbnail,
    }, true, includeThumbnail);
    if (preview) return preview;
  }

  const ad = body?.contextInfo?.externalAdReply;
  return ad ? formatPreview({
    url: ad.sourceUrl,
    title: ad.title,
    description: ad.body,
    thumbnail: ad.thumbnail,
  }, false, includeThumbnail) : undefined;
}

module.exports = { getWhatsAppLinkPreview };
