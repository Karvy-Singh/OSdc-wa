const GROUP_JID_PATTERN = /^[0-9-]+@g\.us$/;
const CONTACT_JID_PATTERN = /^\d+@(s\.whatsapp\.net|lid)$/;
const RAW_CONTACT_JID_PATTERN = /^(\d+)(?::\d+)?@(s\.whatsapp\.net|lid)$/;

function isGroupJid(jid) {
  return typeof jid === "string" && GROUP_JID_PATTERN.test(jid);
}

function isContactJid(jid) {
  return typeof jid === "string" && CONTACT_JID_PATTERN.test(jid);
}

function normalizeContactJid(jid) {
  if (typeof jid !== "string") return null;
  const match = jid.match(RAW_CONTACT_JID_PATTERN);
  return match ? `${match[1]}@${match[2]}` : null;
}

function getChatType(chatId) {
  if (isGroupJid(chatId)) return "group";
  if (isContactJid(chatId)) return "contact";
  return null;
}

function resolveMappedChatId(whatsappToDiscord, key, getContactAliases) {
  if (!key?.remoteJid) return undefined;
  if (whatsappToDiscord.has(key.remoteJid)) return key.remoteJid;
  if (isGroupJid(key.remoteJid)) return undefined;

  const normalizedRemote = normalizeContactJid(key.remoteJid);
  const normalizedAlt = normalizeContactJid(key.remoteJidAlt);
  const candidates = [
    normalizedRemote,
    key.remoteJidAlt,
    normalizedAlt,
    ...(getContactAliases?.(normalizedRemote || key.remoteJid) || []),
    ...(normalizedAlt ? getContactAliases?.(normalizedAlt) || [] : []),
  ];
  for (const candidate of candidates) {
    if (candidate && whatsappToDiscord.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function badRequest(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function resolveContactName(record) {
  return (
    record.savedName ||
    record.verifiedName ||
    record.notify ||
    record.chatName ||
    record.id.split("@")[0]
  );
}

function createBridgeController({
  whatsappToDiscord,
  getDiscordChannels,
  isDiscordReady,
  isWhatsAppConnected,
  fetchGroups,
  refreshContacts = async () => {},
  getSelfJids = () => [],
  rememberPushNames = () => {},
  ensureWebhook,
  persistAndApply,
  logger = console,
}) {
  const availableGroups = new Map();
  const availableContacts = new Map();
  const contactAliasToId = new Map();

  function getNormalizedSelfJids() {
    const selfSet = new Set();
    for (const jid of getSelfJids() || []) {
      const normalized = normalizeContactJid(jid);
      if (normalized) selfSet.add(normalized);
    }
    return selfSet;
  }

  function rememberGroups(groups) {
    availableGroups.clear();
    for (const group of Object.values(groups || {})) {
      if (!isGroupJid(group?.id)) continue;
      availableGroups.set(group.id, {
        id: group.id,
        name: nonEmptyString(group.subject) || "Unnamed group",
        participantCount: group.participants?.length || 0,
      });
      rememberPushNames(group.participants);
    }
  }

  function upsertContactRecord({
    id,
    phoneNumber,
    lid,
    savedName,
    verifiedName,
    notify,
    chatName,
  }) {
    const normalizedId = normalizeContactJid(id);
    const normalizedPhone = normalizeContactJid(phoneNumber);
    const normalizedLid = normalizeContactJid(lid);
    const candidates = [normalizedId, normalizedPhone, normalizedLid].filter(
      Boolean
    );
    if (candidates.length === 0) return;

    const selfJids = getNormalizedSelfJids();
    if (candidates.some((jid) => selfJids.has(jid))) return;

    const existingIds = [
      ...new Set(
        candidates.map((jid) => contactAliasToId.get(jid)).filter(Boolean)
      ),
    ];
    const canonicalId = existingIds[0] || candidates[0];
    const current = availableContacts.get(canonicalId) || {
      id: canonicalId,
      phoneNumber: null,
      lid: null,
      savedName: null,
      verifiedName: null,
      notify: null,
      chatName: null,
    };

    for (const duplicateId of existingIds.slice(1)) {
      const duplicate = availableContacts.get(duplicateId);
      if (!duplicate) continue;
      current.phoneNumber ||= duplicate.phoneNumber;
      current.lid ||= duplicate.lid;
      current.savedName ||= duplicate.savedName;
      current.verifiedName ||= duplicate.verifiedName;
      current.notify ||= duplicate.notify;
      current.chatName ||= duplicate.chatName;
      availableContacts.delete(duplicateId);
    }

    const nextPhone =
      normalizedPhone ||
      (normalizedId?.endsWith("@s.whatsapp.net") ? normalizedId : null) ||
      current.phoneNumber;
    const nextLid =
      normalizedLid ||
      (normalizedId?.endsWith("@lid") ? normalizedId : null) ||
      current.lid;

    const updated = {
      id: canonicalId,
      phoneNumber: nextPhone,
      lid: nextLid,
      savedName: nonEmptyString(savedName) || current.savedName,
      verifiedName: nonEmptyString(verifiedName) || current.verifiedName,
      notify: nonEmptyString(notify) || current.notify,
      chatName: nonEmptyString(chatName) || current.chatName,
    };

    availableContacts.set(canonicalId, updated);
    contactAliasToId.set(canonicalId, canonicalId);
    if (updated.phoneNumber) {
      contactAliasToId.set(updated.phoneNumber, canonicalId);
    }
    if (updated.lid) {
      contactAliasToId.set(updated.lid, canonicalId);
    }
  }

  function getContactAliases(jid) {
    const normalized = normalizeContactJid(jid);
    if (!normalized) return [];
    const canonicalId = contactAliasToId.get(normalized);
    if (!canonicalId) return [];
    const record = availableContacts.get(canonicalId);
    if (!record) return [canonicalId];
    return [
      ...new Set([record.id, record.phoneNumber, record.lid].filter(Boolean)),
    ];
  }

  function rememberContacts(contacts) {
    rememberPushNames(contacts);
    for (const contact of contacts || []) {
      if (!contact || typeof contact !== "object") continue;
      upsertContactRecord({
        id: contact.id,
        phoneNumber: contact.phoneNumber,
        lid: contact.lid,
        savedName: contact.name,
        verifiedName: contact.verifiedName,
        notify: contact.notify,
      });
    }
  }

  function rememberChats(chats) {
    for (const chat of chats || []) {
      if (!chat || typeof chat !== "object") continue;
      if (!normalizeContactJid(chat.id)) continue;
      upsertContactRecord({
        id: chat.id,
        chatName: chat.name,
      });
    }
  }

  function rememberDirectMessageContact(message) {
    const remoteJid = message?.key?.remoteJid;
    if (!remoteJid || isGroupJid(remoteJid)) return;
    const normalizedRemote = normalizeContactJid(remoteJid);
    if (!normalizedRemote) return;
    const normalizedAlt = normalizeContactJid(message.key.remoteJidAlt);
    upsertContactRecord({
      id: normalizedRemote,
      phoneNumber: normalizedRemote.endsWith("@s.whatsapp.net")
        ? normalizedRemote
        : normalizedAlt?.endsWith("@s.whatsapp.net")
          ? normalizedAlt
          : null,
      lid: normalizedRemote.endsWith("@lid")
        ? normalizedRemote
        : normalizedAlt?.endsWith("@lid")
          ? normalizedAlt
          : null,
      notify: message.key.fromMe ? null : message.pushName,
    });
  }

  async function getGroups() {
    if (isWhatsAppConnected() && fetchGroups) {
      try {
        rememberGroups(await fetchGroups());
      } catch (error) {
        logger.error("Could not refresh WhatsApp groups:", error);
      }
    }
    return [...availableGroups.values()].sort((a, b) =>
      a.name.localeCompare(b.name)
    );
  }

  async function getContacts() {
    if (isWhatsAppConnected() && refreshContacts) {
      try {
        await refreshContacts();
      } catch (error) {
        logger.error("Could not refresh WhatsApp contacts:", error);
      }
    }
    return [...availableContacts.values()]
      .map((contact) => ({
        id: contact.id,
        name: resolveContactName(contact),
        phoneNumber: contact.phoneNumber,
        lid: contact.lid,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async function getControlState() {
    const [groups, contacts, channels] = await Promise.all([
      getGroups(),
      getContacts(),
      getDiscordChannels(),
    ]);
    const groupNames = new Map(groups.map((group) => [group.id, group.name]));
    const contactNames = new Map();
    for (const contact of contacts) {
      contactNames.set(contact.id, contact.name);
      if (contact.phoneNumber && !contactNames.has(contact.phoneNumber)) {
        contactNames.set(contact.phoneNumber, contact.name);
      }
      if (contact.lid && !contactNames.has(contact.lid)) {
        contactNames.set(contact.lid, contact.name);
      }
    }
    const channelNames = new Map(
      channels.map((channel) => [channel.id, channel.name])
    );

    return {
      connections: {
        discord: isDiscordReady(),
        whatsapp: isWhatsAppConnected(),
      },
      groups,
      contacts,
      channels,
      mappings: [...whatsappToDiscord].map(([chatId, channelId]) => {
        const chatType = getChatType(chatId);
        const isGroup = chatType === "group";
        const isContact = chatType === "contact";
        const chatName = isGroup
          ? groupNames.get(chatId) || "Unknown group"
          : isContact
            ? contactNames.get(chatId) || "Unknown contact"
            : "Unknown chat";
        return {
          chatId,
          chatType: chatType || "unknown",
          channelId,
          chatName,
          groupName: isGroup ? chatName : null,
          contactName: isContact ? chatName : null,
          channelName: channelNames.get(channelId) || "Unknown channel",
        };
      }),
    };
  }

  async function addMapping({ chatId, channelId }) {
    if (typeof chatId !== "string" || typeof channelId !== "string") {
      throw badRequest("A WhatsApp chat and Discord channel are required");
    }

    const chatType = getChatType(chatId);
    if (!chatType) {
      throw badRequest("Invalid WhatsApp chat ID");
    }

    const [groups, contacts, channels] = await Promise.all([
      chatType === "group" ? getGroups() : Promise.resolve([]),
      chatType === "contact" ? getContacts() : Promise.resolve([]),
      getDiscordChannels(),
    ]);

    if (chatType === "group" && !groups.some((group) => group.id === chatId)) {
      throw badRequest("That WhatsApp group is not available");
    }
    if (
      chatType === "contact" &&
      !contacts.some((contact) => contact.id === chatId)
    ) {
      throw badRequest("That WhatsApp contact is not available");
    }
    if (!channels.some((channel) => channel.id === channelId)) {
      throw badRequest("That Discord channel is not available");
    }

    const existingChat = [...whatsappToDiscord].find(
      ([mappedChatId, mappedChannelId]) =>
        mappedChannelId === channelId && mappedChatId !== chatId
    );
    if (existingChat) {
      throw badRequest(
        "That Discord channel is already connected to another WhatsApp chat",
        409
      );
    }

    const bridgeMap = Object.fromEntries(whatsappToDiscord);
    await ensureWebhook(channelId);
    bridgeMap[chatId] = channelId;
    persistAndApply(bridgeMap);
    logger.log(`Bridge mapping added: ${chatId} -> ${channelId}`);
    return { chatId, channelId };
  }

  async function removeMapping(chatId) {
    if (!whatsappToDiscord.has(chatId)) {
      throw badRequest("Mapping not found", 404);
    }
    const bridgeMap = Object.fromEntries(whatsappToDiscord);
    delete bridgeMap[chatId];
    persistAndApply(bridgeMap);
    logger.log(`Bridge mapping removed: ${chatId}`);
    return { chatId };
  }

  return {
    addMapping,
    getContactAliases,
    getContacts,
    getControlState,
    getGroups,
    rememberChats,
    rememberContacts,
    rememberDirectMessageContact,
    rememberGroups,
    removeMapping,
  };
}

module.exports = {
  createBridgeController,
  getChatType,
  isContactJid,
  isGroupJid,
  normalizeContactJid,
  resolveMappedChatId,
};
