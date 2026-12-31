const { cleanContent } = require("discord.js");
const { normalizeContactJid } = require("./bridge-control");
const { discordToWhatsAppMarkdown } = require("./markdown");

// Escaped text and code come first, because a mention inside them is not real.
const MENTION_PATTERN = /\\[\s\S]|(`+)[\s\S]*?\1|<@!?(\d+)>/g;
const PLACEHOLDER_PATTERN = /\0MENTION_(\d+)\0/g;

// Swaps every mention of a linked user for a placeholder that survives the
// Markdown conversion. The rest of the text is cleaned as usual by `clean`.
// Returns undefined when there is nothing to swap.
function markMentions(message, accountLinks, clean) {
  const content = message.content || "";
  const names = new Map();
  let text = "";
  let end = 0;
  for (const match of content.matchAll(MENTION_PATTERN)) {
    const userId = match[2];
    const user = userId && message.mentions?.users.get(userId);
    if (!user || !accountLinks.get(userId)) continue;
    // The placeholder is filled in after the conversion, so the name needs its own.
    names.set(userId, discordToWhatsAppMarkdown(user.displayName));
    text += `${clean(content.slice(end, match.index))}\0MENTION_${userId}\0`;
    end = match.index + match[0].length;
  }
  if (!names.size) return undefined;
  return { text: text + clean(content.slice(end)), names };
}

function cleanSegment(message, text) {
  return message.channel ? cleanContent(text, message.channel) : text;
}

// Fills in the placeholders. Only a linked user who is in the group becomes a
// WhatsApp mention, and anyone else is shown by name.
function fillMentions(text, names, accountLinks, participants = []) {
  const mentions = new Set();
  const filled = text.replace(PLACEHOLDER_PATTERN, (_, userId) => {
    const jids = accountLinks?.get(userId) || [];
    const participant = participants.find(({ id, lid, phoneNumber }) =>
      [id, lid, phoneNumber].some((jid) => jids.includes(normalizeContactJid(jid)))
    );
    const jid = normalizeContactJid(participant?.id);
    if (!jid) return `@${names.get(userId)}`;
    mentions.add(jid);
    return `@${jid.split("@")[0]}`;
  });
  return { text: filled, mentions: [...mentions] };
}

module.exports = { cleanSegment, fillMentions, markMentions };
