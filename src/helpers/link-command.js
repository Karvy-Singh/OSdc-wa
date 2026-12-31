const { randomInt } = require("node:crypto");
const { MessageFlags } = require("discord.js");
const { normalizeContactJid } = require("./bridge-control");

// Without characters that are easy to mix up, such as 0 and O.
const CODE_CHARACTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
const CODE_LIFETIME_MS = 5 * 60_000;
const MAX_HANDLED_MESSAGES = 1_000;

const DISCORD_COMMANDS = [
  { name: "link", description: "Get real WhatsApp mentions when someone mentions you here" },
  { name: "unlink", description: "Remove the link to your WhatsApp account" },
];

const INVISIBLE_CHARACTERS = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const COMMAND_WITH_CODE = new RegExp(`^[!/]\\s*link\\s+([a-z0-9]{${CODE_LENGTH}})$`, "i");

// Copying the code from Discord can bring its formatting along, or the whole
// reply around it. Returns undefined for any other text.
function readLinkCommand(text) {
  const [message, ...lines] = [text || "", ...(text || "").split("\n")].map((part) =>
    part.replace(INVISIBLE_CHARACTERS, "").replace(/^[\s`*_~]+|[\s`*_~]+$/g, "")
  );
  for (const line of [message, ...lines]) {
    const code = line.match(COMMAND_WITH_CODE)?.[1];
    if (code) return { name: "link", code: code.toUpperCase() };
  }
  const match = message.match(/^!\s*(?:(link)(?:\s+(\S+))?|unlink)$/i);
  if (!match) return undefined;
  return match[1] ? { name: "link", code: match[2]?.toUpperCase() } : { name: "unlink" };
}

const isLinkCommand = (text) => Boolean(readLinkCommand(text));

function createCode() {
  return Array.from(
    { length: CODE_LENGTH },
    () => CODE_CHARACTERS[randomInt(CODE_CHARACTERS.length)]
  ).join("");
}

// A user asks for a code on Discord and sends it from WhatsApp. That proves
// both accounts are theirs, and nobody has to type a phone number.
function createLinkCommands({ accountLinks, discordGuildId, now = Date.now }) {
  const pending = new Map();
  const handledMessages = new Set();

  function dropExpired() {
    for (const [code, { expiresAt }] of pending) {
      if (expiresAt <= now()) pending.delete(code);
    }
  }

  function cancelCodes(discordId) {
    for (const [code, request] of pending) {
      if (request.discordId === discordId) pending.delete(code);
    }
  }

  function requestCode(user) {
    dropExpired();
    cancelCodes(user.id);
    const code = createCode();
    pending.set(code, {
      discordId: user.id,
      name: user.displayName,
      expiresAt: now() + CODE_LIFETIME_MS,
    });
    return code;
  }

  function discordReply({ commandName, user }) {
    if (commandName === "link") {
      return [
        "Send this from your own WhatsApp account, in the WhatsApp group connected to this server:",
        `\`\`\`\n!link ${requestCode(user)}\n\`\`\``,
        "The code works once and expires in 5 minutes. Do not share it.",
        "It does not work from the WhatsApp account that runs the bridge.",
        "After that, mentioning you here also mentions you in the group. Use `/unlink` to stop.",
      ].join("\n");
    }
    cancelCodes(user.id);
    return accountLinks.unlinkDiscord(user.id)
      ? "Your WhatsApp account is no longer linked."
      : "You have no linked WhatsApp account.";
  }

  function whatsAppReply(text, senderJids) {
    const jids = [...new Set(senderJids.map(normalizeContactJid).filter(Boolean))];
    const { name, code } = readLinkCommand(text);
    if (name === "unlink") {
      return jids.length && accountLinks.unlinkWhatsApp(jids)
        ? "Your Discord account is no longer linked."
        : "You have no linked Discord account.";
    }

    dropExpired();
    const request = pending.get(code);
    if (!request || !jids.length) {
      return "That code is wrong or has expired. Use /link on Discord to get a new one.";
    }
    pending.delete(code);
    accountLinks.link(request.discordId, jids);
    return `Linked to ${request.name} on Discord. If this is not you, send !unlink.`;
  }

  return {
    async register(guild) {
      // Creating a command that already exists updates it.
      for (const command of DISCORD_COMMANDS) await guild.commands.create(command);
    },

    async handleInteraction(interaction) {
      if (!interaction.isChatInputCommand() || interaction.guildId !== discordGuildId ||
          !DISCORD_COMMANDS.some(({ name }) => name === interaction.commandName)) return;
      try {
        let content;
        try {
          content = discordReply(interaction);
        } catch (error) {
          console.error("Could not change an account link:", error.message);
          content = "Something went wrong. Please try again later.";
        }
        await interaction.reply({ content, flags: MessageFlags.Ephemeral });
      } catch (error) {
        console.error("Could not answer a Discord command:", error.message);
      }
    },

    // Typing the code on Discord shows it to everyone, so it stops working.
    handleDiscordMessage(message) {
      cancelCodes(message.author.id);
      pending.delete(readLinkCommand(message.content)?.code);
      return "Send that in the WhatsApp group, not here. Use `/link` to get a new code.";
    },

    // Text from Discord is sent by the bridge's account too, so a code from it
    // proves nothing. Removing its own link is safe.
    handleOwnMessage(text, ownJids, messageId) {
      if (readLinkCommand(text).name === "unlink") {
        return this.handleWhatsAppMessage(text, ownJids, messageId);
      }
      return "This WhatsApp account runs the bridge, so it cannot use !link.";
    },

    // WhatsApp can deliver a message twice. Running an old !unlink again could
    // remove a newer link, so a repeat gets no answer.
    handleWhatsAppMessage(text, senderJids, messageId) {
      if (handledMessages.has(messageId)) return undefined;
      handledMessages.add(messageId);
      if (handledMessages.size > MAX_HANDLED_MESSAGES) {
        handledMessages.delete(handledMessages.values().next().value);
      }
      try {
        return whatsAppReply(text, senderJids);
      } catch (error) {
        console.error("Could not change an account link:", error.message);
        return "Something went wrong. Please try again later.";
      }
    },
  };
}

module.exports = { createLinkCommands, isLinkCommand };
