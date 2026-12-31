const { isContactJid } = require("./bridge-control");

// Direction is a property of a mapping. WhatsApp restrictions apply to the
// entire group, even when the linked account has permission to post as admin.
function createRoutingPolicy({ discordToWhatsApp, getDirection = () => "both", fetchGroup }) {
  const groups = new Map();
  const pending = new Map();

  function canPost(flags) {
    return flags?.announce === false && flags.isCommunityAnnounce === false;
  }

  function updateGroups(updates) {
    for (const { id, announce, isCommunityAnnounce, participants } of updates) {
      if (!id) continue;
      // groups.update also carries partial changes, e.g. a new subject only.
      if (typeof announce !== "boolean" && typeof isCommunityAnnounce !== "boolean") continue;
      const flags = { ...groups.get(id) };
      if (typeof announce === "boolean") flags.announce = announce;
      if (typeof isCommunityAnnounce === "boolean") {
        flags.isCommunityAnnounce = isCommunityAnnounce;
      }
      if (Array.isArray(participants)) flags.participants = participants;
      groups.set(id, flags);
    }
  }

  // Baileys may deliver setting changes late, including after a reconnect.
  // Share a lookup across concurrent Discord events for the same group.
  async function refreshGroup(chatId) {
    if (!fetchGroup || isContactJid(chatId)) return;
    if (pending.has(chatId)) return pending.get(chatId);
    const previous = groups.get(chatId);
    const request = Promise.resolve().then(() => fetchGroup(chatId)).then((group) => {
      if (pending.get(chatId) !== request) return;
      // A concurrent event can block a send, but cannot override a restriction.
      const current = groups.get(chatId);
      if (current !== previous && !canPost(current)) return;
      groups.delete(chatId);
      if (group?.id === chatId) updateGroups([group]);
    }).catch(() => {
      if (pending.get(chatId) === request) groups.delete(chatId);
    }).finally(() => {
      if (pending.get(chatId) === request) pending.delete(chatId);
    });
    pending.set(chatId, request);
    return request;
  }

  function allows(chatId, channelId, direction) {
    if (!chatId || discordToWhatsApp.get(channelId) !== chatId) return false;
    const configured = getDirection(chatId, channelId);
    return configured === "both" || configured === direction;
  }

  return {
    updateGroups,
    refreshGroup,
    getParticipants: (chatId) => groups.get(chatId)?.participants || [],
    replaceGroups(snapshot) {
      pending.clear();
      groups.clear();
      updateGroups(snapshot);
    },
    // Check the mapping before queuing work, then check group permissions before sending.
    acceptsDiscord: (chatId, channelId) => allows(chatId, channelId, "discord-to-whatsapp"),
    toWhatsApp: (chatId, channelId) => allows(chatId, channelId, "discord-to-whatsapp") &&
      (isContactJid(chatId) || canPost(groups.get(chatId))),
    toDiscord: (chatId, channelId) => allows(chatId, channelId, "whatsapp-to-discord"),
  };
}

module.exports = { createRoutingPolicy };
