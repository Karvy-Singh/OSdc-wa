const { createHash } = require("node:crypto");
const { openMessageStore } = require("./message-store");

const MESSAGE_ID_CACHE_SIZE = 10_000;

function fingerprint(value) {
  return createHash("sha256").update(value).digest("base64url");
}

function createMessageMap(file) {
  const discordToWhatsApp = new Map();
  const whatsappToDiscord = new Map();
  const pending = new Map();
  let store;
  if (file) store = openMessageStore(file, linkKey);

  function save(id) {
    store?.save(id, discordToWhatsApp.get(id));
  }

  // The gateway can deliver a second edit before the first send resolves.
  async function run(id, task) {
    const previous = pending.get(id) || Promise.resolve();
    const current = previous.then(task, task);
    pending.set(id, current);
    try {
      return await current;
    } finally {
      if (pending.get(id) === current) pending.delete(id);
    }
  }

  function getWhatsAppKey(chatId, messageId) {
    return `${chatId}:${messageId}`;
  }

  function forget(discordMessageId) {
    const whatsappMessages = discordToWhatsApp.get(discordMessageId);
    discordToWhatsApp.delete(discordMessageId);

    for (const whatsappKey of whatsappMessages.keys()) {
      if (whatsappToDiscord.get(whatsappKey) === discordMessageId) {
        whatsappToDiscord.delete(whatsappKey);
      }
    }

    save(discordMessageId);
  }

  function unlinkDiscordMessage(discordMessageId) {
    const removed = getWhatsAppMessages(discordMessageId);
    if (!removed.length) return removed;

    const outputs = [...discordToWhatsApp.get(discordMessageId)];
    forget(discordMessageId);
    // WhatsApp can replay a message or its edit after the Discord copy is gone.
    for (const [whatsappKey, { key: { remoteJid, id }, bridge }] of outputs) {
      if (bridge?.part) continue;
      linkKey(discordMessageId, whatsappKey, { key: { remoteJid, id }, missing: true });
    }
    return removed;
  }

  function unlinkOutput(discordId, output, missing = false) {
    const outputs = discordToWhatsApp.get(discordId);
    const key = [...(outputs || [])].find(([, item]) => item === output)?.[0];
    if (!key) return;
    // A deleted destination must not reappear on the next caption edit.
    if (missing) output.missing = true;
    else {
      outputs.delete(key);
      whatsappToDiscord.delete(key);
    }
    if ([...outputs.values()].some((item) => !item.missing)) save(discordId);
    else forget(discordId);
  }

  // The mapped chat can differ from key.remoteJid when a contact has a LID alias.
  function linkKey(discordId, key, message) {
    const previousId = whatsappToDiscord.get(key);
    if (previousId === discordId) return;
    if (previousId) unlinkOutput(previousId, discordToWhatsApp.get(previousId).get(key));

    const outputs = discordToWhatsApp.get(discordId) || new Map();
    outputs.set(key, message);
    discordToWhatsApp.set(discordId, outputs);
    whatsappToDiscord.set(key, discordId);
    if (discordToWhatsApp.size > MESSAGE_ID_CACHE_SIZE) {
      forget(discordToWhatsApp.keys().next().value);
    }
    save(discordId);
  }

  function getWhatsAppMessages(discordMessageId, includeMissing = false) {
    const outputs = [...(discordToWhatsApp.get(discordMessageId)?.values() || [])];
    return outputs.filter((message) => includeMissing || !message.missing);
  }

  function getWhatsAppMessageById(chatId, whatsappMessageId) {
    const whatsappKey = getWhatsAppKey(chatId, whatsappMessageId);
    const discordMessageId = whatsappToDiscord.get(whatsappKey);
    const message = discordToWhatsApp.get(discordMessageId)?.get(whatsappKey);
    return message?.missing ? undefined : message;
  }

  function getDiscordMessageId(chatId, whatsappMessageId) {
    if (!getWhatsAppMessageById(chatId, whatsappMessageId)) return undefined;
    return whatsappToDiscord.get(getWhatsAppKey(chatId, whatsappMessageId));
  }

  return {
    run,
    save,
    close: () => store?.close(),
    unlinkOutput,
    getWhatsAppMessages,
    getWhatsAppMessageById,
    getDiscordMessageId,

    link(discordMessageId, chatId, whatsappMessage) {
      linkKey(
        discordMessageId,
        getWhatsAppKey(chatId, whatsappMessage.key.id),
        whatsappMessage
      );
    },

    getWhatsAppMessage(discordMessageId) {
      return getWhatsAppMessages(discordMessageId)[0];
    },

    // Stays true after the Discord copy is deleted.
    wasForwarded(chatId, whatsappMessageId) {
      return whatsappToDiscord.has(getWhatsAppKey(chatId, whatsappMessageId));
    },

    unlinkDiscordMessage,

    unlinkWhatsAppMessage(chatId, whatsappMessageId) {
      const discordMessageId = getDiscordMessageId(chatId, whatsappMessageId);
      if (!discordMessageId) return undefined;

      unlinkDiscordMessage(discordMessageId);
      return discordMessageId;
    },
  };
}

module.exports = { createMessageMap, fingerprint };
