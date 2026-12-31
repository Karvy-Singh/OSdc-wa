const fs = require("node:fs");
const { supportPollV6 } = require("./helpers/poll-v6");
const { recordWhatsAppVote } = require("./helpers/whatsapp-votes");
const { createPollTracker } = require("./helpers/poll-tracker");
const { startDiscordVoteSync } = require("./helpers/discord-votes");
const path = require("node:path");
const dotenv = require("dotenv");

dotenv.config();

const requiredEnvironmentVariables = [
  "DISCORD_TOKEN",
  "DISCORD_GUILD_ID",
];
const missingEnvironmentVariables = requiredEnvironmentVariables.filter(
  (name) => !process.env[name]
);

if (missingEnvironmentVariables.length > 0) {
  console.error(
    `Missing required environment variables: ${missingEnvironmentVariables.join(
      ", "
    )}. Create a .env file using .env.example.`
  );
  process.exit(1);
}

const {
  Client: DiscordClient,
  ChannelType,
  GatewayIntentBits,
  Partials,
  WebhookClient,
} = require("discord.js");
const qrcode = require("qrcode-terminal");
const { createDiscordMessageHandler } = require("./discord-to-whatsapp");
const { createControlServer, listenOnSocket } = require("./control-server");
const {
  createBridgeController,
  rememberOwnName,
  resolveMappedChatId,
} = require("./helpers/bridge-control");
const { createBridgeMappings } = require("./helpers/bridge-mappings");
const { openAccountLinks } = require("./helpers/account-links");
const { createLinkCommands } = require("./helpers/link-command");
const { createMessageActionHandlers } = require("./helpers/message-actions");
const { createMessageMap } = require("./helpers/message-map");
const { createRoutingPolicy } = require("./helpers/routing");
const { createWhatsAppMessageHandler } = require("./whatsapp-to-discord");

const discord = new DiscordClient({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Message, Partials.Reaction, Partials.User],
});

const DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID;
const BRIDGE_CONFIG_PATH = path.resolve(
  process.env.BRIDGE_CONFIG_PATH || "bridge-config.json"
);
const CONTROL_SOCKET_PATH =
  process.env.CONTROL_SOCKET_PATH || path.resolve("control.sock");
const whatsappPushNames = new Map();
let whatsappConnected = false;
let groupRefresh;
let groupRetry;
let whatsapp;
let baileys;
let messageActionHandlers;

const bridgeMappings = createBridgeMappings({
  configPath: BRIDGE_CONFIG_PATH,
  readEnvironment: () => fs.existsSync(".env")
    ? dotenv.parse(fs.readFileSync(".env", "utf8"))
    : process.env,
  createWebhook: (url) => new WebhookClient({ url }),
  createChannelWebhook: async (channelId) => {
    const channel = await discord.channels.fetch(channelId);
    return channel.createWebhook({ name: "WhatsApp Bridge" });
  },
  unlinkChannel: (chatId, channelId) => messageMap.unlinkChannel(chatId, channelId),
  onChange: () => {
    if (discord.isReady()) return messageActionHandlers?.initializeDiscordPins();
  },
});
const { whatsappToDiscord, discordToWhatsApp, webhooks, discordWebhookIds } = bridgeMappings;
const messageMap = createMessageMap(process.env.MESSAGE_MAP_PATH, (chatId) => whatsappToDiscord.get(chatId));
const routing = createRoutingPolicy({
  discordToWhatsApp,
  getDirection: bridgeMappings.getDirection,
  fetchGroup: (chatId) => whatsappConnected ? whatsapp.groupMetadata(chatId) : undefined,
});

// Off unless a path is set. A broken file is left alone so that no links are lost.
let accountLinks;
let linkCommands;
if (process.env.ACCOUNT_LINKS_PATH) {
  try {
    accountLinks = openAccountLinks(path.resolve(process.env.ACCOUNT_LINKS_PATH));
    linkCommands = createLinkCommands({ accountLinks, discordGuildId: DISCORD_GUILD_ID });
  } catch (error) {
    console.error("Account linking is off because its file could not be read:", error.message);
  }
}

function logBridgeMappings() {
  console.log(
    `Bridge mappings loaded: ${whatsappToDiscord.size} WhatsApp chat(s), ${discordToWhatsApp.size} Discord channel(s)`
  );
}

logBridgeMappings();

// Share group discovery requests without letting an old socket update the new session.
function fetchGroups() {
  if (groupRefresh) return groupRefresh;
  const socket = whatsapp;
  clearTimeout(groupRetry);
  groupRefresh = socket.groupFetchAllParticipating().then((groups) => {
    if (socket === whatsapp && whatsappConnected) return groups;
  }).catch((error) => {
    if (socket === whatsapp && whatsappConnected) {
      groupRetry = setTimeout(bridgeController.getGroups, 30_000);
    }
    throw error;
  }).finally(() => {
    if (socket === whatsapp) groupRefresh = undefined;
  });
  return groupRefresh;
}

async function getDiscordChannels() {
  if (!discord.isReady()) return [];
  const guild = await discord.guilds.fetch(DISCORD_GUILD_ID);
  const channels = await guild.channels.fetch();
  return [...channels.values()]
    .filter(
      (channel) =>
        channel &&
        [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(
          channel.type
        ) &&
        channel.isSendable()
    )
    .map((channel) => ({
      id: channel.id,
      name: channel.name,
      parentName: channel.parent?.name || null,
    }))
    .sort((a, b) =>
      `${a.parentName || ""}/${a.name}`.localeCompare(
        `${b.parentName || ""}/${b.name}`
      )
    );
}

function rememberWhatsAppPushNames(contacts) {
  for (const contact of contacts || []) {
    if (!contact.notify) continue;
    for (const jid of [contact.id, contact.lid, contact.phoneNumber]) {
      if (jid) whatsappPushNames.set(jid, contact.notify);
    }
  }
}

const bridgeController = createBridgeController({
  bridgeMappings,
  getDiscordChannels,
  isDiscordReady: () => discord.isReady(),
  isWhatsAppConnected: () => whatsappConnected,
  fetchGroups,
  getSelfJids: () => [whatsapp?.user?.id, whatsapp?.user?.lid],
  rememberPushNames: rememberWhatsAppPushNames,
});

discord.once("ready", () => {
  console.log(`Discord connected as ${discord.user.tag}`);
  messageActionHandlers?.initializeDiscordPins();
  if (linkCommands) {
    discord.guilds.fetch(DISCORD_GUILD_ID)
      .then((guild) => linkCommands.register(guild))
      .catch((error) => console.error("Could not add the link commands:", error.message));
  }
});
if (linkCommands) discord.on("interactionCreate", linkCommands.handleInteraction);

const pollTracker = createPollTracker();
startDiscordVoteSync(discord, pollTracker);

const handleDiscordMessage = createDiscordMessageHandler({
  pollTracker,
  routing,
  discordGuildId: DISCORD_GUILD_ID,
  discordWebhookIds,
  discordToWhatsApp,
  getWhatsApp: () => whatsapp,
  messageMap,
  accountLinks,
  linkCommands,
});
discord.on("messageCreate", handleDiscordMessage);
discord.on("messageUpdate", handleDiscordMessage.handleUpdate);
discord.on("messageDelete", (message) =>
  messageActionHandlers?.handleDiscordMessageDelete(message)
);
discord.on("messageReactionAdd", (reaction, user) =>
  messageActionHandlers?.handleDiscordReactionAdd(reaction, user)
);
discord.on("messageReactionRemove", (reaction, user) =>
  messageActionHandlers?.handleDiscordReactionRemove(reaction, user)
);
discord.on("channelPinsUpdate", (channel) =>
  messageActionHandlers?.handleDiscordPinsUpdate(channel)
);

process.on("SIGHUP", async () => {
  try {
    await bridgeMappings.reload();
    logBridgeMappings();
  } catch (error) {
    console.error(
      "Could not reload bridge mappings; keeping the current configuration:",
      error
    );
  }
});

function resolveChatId(key) {
  return resolveMappedChatId(
    whatsappToDiscord,
    key,
    bridgeController.getContactAliases
  ) || key.remoteJid;
}

async function connectWhatsApp() {
  const { state, saveCreds } = await baileys.useMultiFileAuthState(
    "auth_info_baileys"
  );

  const { version } = await baileys.fetchLatestWaWebVersion();

  const pendingMessages = new Map();
  const socket = baileys.default({
    auth: state,
    version,
    getMessage: async ({ remoteJid, remoteJidAlt, id }) => {
      if (!remoteJid || !id) return undefined;
      const chatId = resolveChatId({ remoteJid, remoteJidAlt });
      return (
        messageMap.getWhatsAppMessageById(chatId, id)?.message ||
        messageMap.getWhatsAppMessageById(remoteJid, id)?.message ||
        pendingMessages.get(`${chatId}:${id}`)
      );
    },
  });
  whatsapp = socket;
  messageActionHandlers = createMessageActionHandlers({
    accountLinks,
    routing,
    getContactAliases: bridgeController.getContactAliases,
    baileys,
    discord,
    discordGuildId: DISCORD_GUILD_ID,
    discordToWhatsApp,
    getWhatsApp: () => whatsapp,
    messageMap,
    pushNames: whatsappPushNames,
    webhooks,
    whatsappToDiscord,
  });
  const handleWhatsAppMessage = createWhatsAppMessageHandler({
    pollTracker,
    accountLinks,
    linkCommands,
    routing,
    getContactAliases: bridgeController.getContactAliases,
    baileys,
    discord,
    webhooks,
    whatsapp,
    whatsappToDiscord,
    messageMap,
    pushNames: whatsappPushNames,
    invalidateDiscordSenderContext:
      handleDiscordMessage.invalidateSenderContext,
  });
  const updateGroups = (updates) => {
    if (socket === whatsapp && whatsappConnected) routing.updateGroups(updates);
  };
  socket.ev.on("groups.update", updateGroups);
  socket.ev.on("groups.upsert", updateGroups);
  socket.ev.on("creds.update", saveCreds);
  socket.ev.on("creds.update", ({ me }) => rememberOwnName(whatsappPushNames, me));
  socket.ev.on("messages.update", (updates) =>
    messageActionHandlers.handleWhatsAppMessageUpdates(updates)
  );
  socket.ev.on("messages.reaction", (reactions) =>
    messageActionHandlers.handleWhatsAppReactions(reactions)
  );
  socket.ev.on("contacts.upsert", bridgeController.rememberContacts);
  socket.ev.on("contacts.update", bridgeController.rememberContacts);
  socket.ev.on("chats.upsert", bridgeController.rememberChats);
  socket.ev.on("chats.update", bridgeController.rememberChats);
  socket.ev.on("messaging-history.set", ({ chats, contacts }) => {
    bridgeController.rememberContacts(contacts);
    bridgeController.rememberChats(chats);
  });
  socket.ev.on(
    "connection.update",
    async ({ connection, lastDisconnect, qr }) => {
      if (socket !== whatsapp) return;
      if (qr) {
        console.log("Scan this QR code with WhatsApp:");
        qrcode.generate(qr, { small: true });
      }

      if (connection === "open") {
        whatsappConnected = true;
        console.log("WhatsApp connected");
        rememberOwnName(whatsappPushNames, socket.user);
        const groups = await bridgeController.getGroups();
        for (const group of groups) console.log(group.name, group.id);
      }

      if (connection === "close") {
        whatsappConnected = false;
        clearTimeout(groupRetry);
        groupRefresh = undefined;
        routing.replaceGroups([]);
        bridgeController.rememberGroups([]);
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (statusCode !== baileys.DisconnectReason.loggedOut) {
          connectWhatsApp().catch(console.error);
        } else {
          console.error(
            "WhatsApp logged out; delete auth_info_baileys and reconnect"
          );
        }
      }
    }
  );
  socket.ev.on("messages.upsert", ({ messages, type }) => {
    if (socket !== whatsapp) return;
    for (const message of messages) {
      bridgeController.rememberDirectMessageContact(message);
      recordWhatsAppVote({ baileys, pollTracker, message, me: whatsapp.user });
    }
    let previous;
    return Promise.all(messages.map((message) => {
      const { key, message: content } = message;
      // Baileys can fold a revoke into the message it deletes.
      if (message.messageStubType === baileys.WAMessageStubType.REVOKE) {
        return messageActionHandlers.handleWhatsAppMessageUpdates([{ key, update: message }]);
      }

      const before = previous;
      if (content?.editedMessage || content?.protocolMessage?.editedMessage) {
        const forwardNew = async (folded) => {
          await before;
          await handleWhatsAppMessage(folded);
        };
        const edit = messageActionHandlers.handleWhatsAppMessageUpdates(
          [{ key, update: message }], type === "notify" ? forwardNew : undefined
        );
        previous = Promise.all([before, edit]);
        return edit;
      }
      if (type !== "notify") return;

      // Reserve every key before awaiting the first upload, but keep send order.
      const id = `${resolveChatId(key)}:${key.id}`;
      pendingMessages.set(id, content);
      previous = messageMap.run(id, async () => {
        try {
          await before;
          if (await messageActionHandlers.handleWhatsAppPin(message)) return;
          await handleWhatsAppMessage(message);
        } finally {
          pendingMessages.delete(id);
        }
      });
      return previous;
    }));
  });
  if (discord.isReady()) await messageActionHandlers.initializeDiscordPins();
}

async function main() {
  baileys = await import("@whiskeysockets/baileys");
  supportPollV6(baileys.proto);
  const controlServer = createControlServer({
    addMapping: bridgeController.addMapping,
    getState: bridgeController.getControlState,
    removeMapping: bridgeController.removeMapping,
  });
  await listenOnSocket(controlServer, CONTROL_SOCKET_PATH);
  console.log(`Bridge control socket listening at ${CONTROL_SOCKET_PATH}`);
  await connectWhatsApp();
  await discord.login(process.env.DISCORD_TOKEN);
}

main().catch(console.error);
