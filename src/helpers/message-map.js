const { createHash } = require("node:crypto");
const { openMessageStore } = require("./message-store");

const MESSAGE_ID_CACHE_SIZE = 10_000;

function fingerprint(value) {
  return createHash("sha256").update(value).digest("base64url");
}

function createMessageMap(file, getChannels) {
  const discordToWhatsApp = new Map();
  const whatsappToDiscord = new Map();
  const pending = new Map();
  const deliveries = new Map();
  // A WhatsApp revoke covers every destination, even ones that never received a copy.
  const revoked = new Set();
  let store;
  if (file) {
    store = openMessageStore(file, (id, message, channelId) => {
      // Older databases stored the destination on inbound messages only.
      const channels = getChannels?.(message.chatId);
      channelId ??= message.bridge?.channelId ?? (channels?.length === 1 ? channels[0] : undefined);
      link(id, message.chatId, message, channelId);
    }, revoked, MESSAGE_ID_CACHE_SIZE);
  }

  function save(id) {
    const entry = discordToWhatsApp.get(id);
    store?.save(id, entry?.outputs, entry?.channelId);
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

  function markRevoked(chatId, messageId) {
    const key = getWhatsAppKey(chatId, messageId);
    if (revoked.has(key)) return;
    revoked.add(key);
    let oldest;
    if (revoked.size > MESSAGE_ID_CACHE_SIZE) {
      oldest = revoked.values().next().value;
      revoked.delete(oldest);
    }
    store?.revoke(key, oldest);
  }

  function isRevoked(chatId, messageId) {
    return revoked.has(getWhatsAppKey(chatId, messageId));
  }

  function dropCopy(key, channelId) {
    const copies = whatsappToDiscord.get(key);
    copies.delete(channelId);
    if (!copies.size) whatsappToDiscord.delete(key);
  }

  function forget(id) {
    const entry = discordToWhatsApp.get(id);
    if (!entry) return;
    for (const key of entry.outputs.keys()) dropCopy(key, entry.channelId);
    discordToWhatsApp.delete(id);
    save(id);
  }

  function unlinkDiscordMessage(id) {
    const removed = getWhatsAppMessages(id);
    if (!removed.length) return removed;

    // A locally deleted mirror blocks only its own channel on replay.
    const { outputs, channelId } = discordToWhatsApp.get(id);
    for (const [key, message] of outputs) {
      if (message.bridge?.part || revoked.has(key)) {
        outputs.delete(key);
        dropCopy(key, channelId);
      } else {
        const { remoteJid, id } = message.key;
        outputs.set(key, { key: { remoteJid, id }, missing: true });
      }
    }
    if (!outputs.size) discordToWhatsApp.delete(id);
    save(id);
    return removed;
  }

  function unlinkOutput(discordId, output, missing = false) {
    const entry = discordToWhatsApp.get(discordId);
    if (!entry) return;
    const key = [...entry.outputs].find(([, item]) => item === output)?.[0];
    if (!key) return;
    if (missing) output.missing = true;
    else {
      entry.outputs.delete(key);
      dropCopy(key, entry.channelId);
    }
    if (getWhatsAppMessages(discordId).length) save(discordId);
    else forget(discordId);
  }

  function link(id, chatId, message, channelId) {
    const key = getWhatsAppKey(chatId, message.key.id);
    const previous = whatsappToDiscord.get(key)?.get(channelId);
    if (previous === id) return;
    if (previous) unlinkOutput(previous, discordToWhatsApp.get(previous).outputs.get(key));

    const entry = discordToWhatsApp.get(id) || { chatId, channelId, outputs: new Map() };
    entry.outputs.set(key, message);
    discordToWhatsApp.set(id, entry);
    const copies = whatsappToDiscord.get(key) || new Map();
    copies.set(channelId, id);
    whatsappToDiscord.set(key, copies);
    if (discordToWhatsApp.size > MESSAGE_ID_CACHE_SIZE) {
      forget(discordToWhatsApp.keys().next().value);
    }
    save(id);
  }

  function getWhatsAppMessages(id, includeMissing = false) {
    const outputs = discordToWhatsApp.get(id)?.outputs;
    return outputs ? [...outputs.values()].filter((item) => includeMissing || !item.missing) : [];
  }

  function getDiscordMessageId(chatId, messageId, channelId) {
    const key = getWhatsAppKey(chatId, messageId);
    const copies = whatsappToDiscord.get(key);
    if (!copies) return;
    const ids = channelId === undefined ? copies.values() : [copies.get(channelId)];
    for (const id of ids) {
      const output = discordToWhatsApp.get(id)?.outputs.get(key);
      if (output && !output.missing) return id;
    }
  }

  function getWhatsAppMessageById(chatId, messageId, channelId) {
    const id = getDiscordMessageId(chatId, messageId, channelId);
    return discordToWhatsApp.get(id)?.outputs.get(getWhatsAppKey(chatId, messageId));
  }

  function wasDelivered(chatId, messageId, channelId) {
    const key = getWhatsAppKey(chatId, messageId);
    const copies = whatsappToDiscord.get(key);
    return revoked.has(key) || !!(copies?.has(channelId) || copies?.has(undefined));
  }

  function deliveryKey(chatId, messageId, channelId) {
    return JSON.stringify([chatId, messageId, channelId]);
  }

  return {
    run,
    save,
    close: () => store?.close(),
    unlinkOutput,
    getWhatsAppMessages,
    getWhatsAppMessageById,
    getDiscordMessageId,
    markRevoked,
    isRevoked,
    wasDelivered,
    unlinkDiscordMessage,
    removeMirror: unlinkDiscordMessage,

    link,

    getChatId(id) {
      return discordToWhatsApp.get(id)?.chatId;
    },

    getWhatsAppMessage(id) {
      return getWhatsAppMessages(id)[0];
    },

    wasForwarded(chatId, messageId) {
      const key = getWhatsAppKey(chatId, messageId);
      return revoked.has(key) || whatsappToDiscord.has(key);
    },

    deliverOnce(chatId, messageId, channelId, send) {
      if (wasDelivered(chatId, messageId, channelId)) return;
      const key = deliveryKey(chatId, messageId, channelId);
      if (!deliveries.has(key)) deliveries.set(key, send().finally(() => deliveries.delete(key)));
      return deliveries.get(key);
    },

    pendingDelivery(chatId, messageId, channelId) {
      return deliveries.get(deliveryKey(chatId, messageId, channelId));
    },

    unlinkChannel(chatId, channelId) {
      for (const [id, entry] of discordToWhatsApp) {
        if (entry.channelId === channelId && entry.chatId === chatId) forget(id);
      }
    },

    unlinkWhatsAppMessage(chatId, messageId) {
      markRevoked(chatId, messageId);
      const copies = whatsappToDiscord.get(getWhatsAppKey(chatId, messageId));
      if (!copies) return;
      const firstId = copies.values().next().value;
      for (const id of copies.values()) unlinkDiscordMessage(id);
      return firstId;
    },
  };
}

module.exports = { createMessageMap, fingerprint };
