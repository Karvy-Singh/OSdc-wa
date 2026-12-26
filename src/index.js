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
  resolveMappedChatId,
} = require("./helpers/bridge-control");
const { createMessageActionHandlers } = require("./helpers/message-actions");
const { createMessageMap } = require("./helpers/message-map");
const { createDiscordWebhooks } = require("./helpers/webhooks");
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
const whatsappToDiscord = new Map();
const discordToWhatsApp = new Map();
const messageMap = createMessageMap(process.env.MESSAGE_MAP_PATH);
const whatsappPushNames = new Map();
const webhooks = new Map();
const discordWebhookIds = new Set();
let whatsappConnected = false;
let activeBridgeConfig;

function getBridgeConfig() {
  const config = fs.existsSync(".env")
    ? dotenv.parse(fs.readFileSync(".env", "utf8"))
    : process.env;
  const persisted = fs.existsSync(BRIDGE_CONFIG_PATH)
    ? JSON.parse(fs.readFileSync(BRIDGE_CONFIG_PATH, "utf8"))
    : undefined;
  return {
    bridgeMap: persisted?.bridgeMap || JSON.parse(config.BRIDGE_MAP || "{}"),
    webhookUrls:
      persisted?.webhookUrls || JSON.parse(config.DISCORD_WEBHOOK_URLS || "{}"),
    fallbackWebhookUrl: config.DISCORD_WEBHOOK_URL,
  };
}

function applyBridgeConfig({ bridgeMap, webhookUrls, fallbackWebhookUrl }) {
  const nextWebhooks = createDiscordWebhooks({
    channelIds: Object.values(bridgeMap),
    webhookUrls: new Map(Object.entries(webhookUrls)),
    fallbackUrl: fallbackWebhookUrl,
    createWebhook: (url) => new WebhookClient({ url }),
  });
  const nextWebhookIds = new Set(
    [...nextWebhooks.values()].map((webhook) => webhook.id).filter(Boolean)
  );

  whatsappToDiscord.clear();
  for (const [chatId, channelId] of Object.entries(bridgeMap)) {
    whatsappToDiscord.set(chatId, channelId);
  }

  discordToWhatsApp.clear();
  for (const [chatId, channelId] of whatsappToDiscord) {
    discordToWhatsApp.set(channelId, chatId);
  }

  webhooks.clear();
  for (const [channelId, webhook] of nextWebhooks) {
    webhooks.set(channelId, webhook);
  }

  discordWebhookIds.clear();
  for (const webhookId of nextWebhookIds) {
    discordWebhookIds.add(webhookId);
  }

  activeBridgeConfig = { bridgeMap, webhookUrls, fallbackWebhookUrl };

  console.log(
    `Bridge mappings loaded: ${whatsappToDiscord.size} WhatsApp chat(s), ${webhooks.size} Discord channel(s)`
  );
  return messageActionHandlers?.initializeDiscordPins();
}

function reloadBridgeMappings() {
  return applyBridgeConfig(getBridgeConfig());
}

function persistBridgeConfig(bridgeMap, webhookUrls) {
  const temporaryPath = `${BRIDGE_CONFIG_PATH}.tmp`;
  fs.writeFileSync(
    temporaryPath,
    `${JSON.stringify({ bridgeMap, webhookUrls }, null, 2)}\n`,
    { mode: 0o600 }
  );
  fs.renameSync(temporaryPath, BRIDGE_CONFIG_PATH);
  fs.chmodSync(BRIDGE_CONFIG_PATH, 0o600);
}

let whatsapp;
let baileys;
let messageActionHandlers;

reloadBridgeMappings();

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

function getPersistedWebhookUrls() {
  const urls = { ...activeBridgeConfig.webhookUrls };
  for (const [channelId, webhook] of webhooks) {
    if (webhook.url) urls[channelId] = webhook.url;
  }
  return urls;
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
  whatsappToDiscord,
  getDiscordChannels,
  isDiscordReady: () => discord.isReady(),
  isWhatsAppConnected: () => whatsappConnected,
  fetchGroups: () => whatsapp?.groupFetchAllParticipating(),
  getSelfJids: () => [whatsapp?.user?.id, whatsapp?.user?.lid],
  rememberPushNames: rememberWhatsAppPushNames,
  ensureWebhook: async (channelId) => {
    const webhookUrls = getPersistedWebhookUrls();
    if (!webhookUrls[channelId]) {
      const channel = await discord.channels.fetch(channelId);
      const webhook = await channel.createWebhook({ name: "WhatsApp Bridge" });
      activeBridgeConfig = {
        ...activeBridgeConfig,
        webhookUrls: { ...webhookUrls, [channelId]: webhook.url },
      };
    }
  },
  persistAndApply: (bridgeMap) => {
    const webhookUrls = getPersistedWebhookUrls();
    persistBridgeConfig(bridgeMap, webhookUrls);
    applyBridgeConfig({
      bridgeMap,
      webhookUrls,
      fallbackWebhookUrl: activeBridgeConfig.fallbackWebhookUrl,
    });
  },
});

discord.once("ready", () => {
  console.log(`Discord connected as ${discord.user.tag}`);
  messageActionHandlers?.initializeDiscordPins();
});

const pollTracker = createPollTracker();
startDiscordVoteSync(discord, pollTracker);

const handleDiscordMessage = createDiscordMessageHandler({
  pollTracker,
  discordGuildId: DISCORD_GUILD_ID,
  discordWebhookIds,
  discordToWhatsApp,
  getWhatsApp: () => whatsapp,
  messageMap,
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
    await reloadBridgeMappings();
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
  whatsapp = baileys.default({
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
  messageActionHandlers = createMessageActionHandlers({
    baileys,
    discord,
    discordGuildId: DISCORD_GUILD_ID,
    getWhatsApp: () => whatsapp,
    messageMap,
    pushNames: whatsappPushNames,
    webhooks,
    whatsappToDiscord,
    getContactAliases: bridgeController.getContactAliases,
  });
  if (discord.isReady()) await messageActionHandlers.initializeDiscordPins();
  const handleWhatsAppMessage = createWhatsAppMessageHandler({
    pollTracker,
    baileys,
    discord,
    webhooks,
    whatsapp,
    whatsappToDiscord,
    messageMap,
    pushNames: whatsappPushNames,
    invalidateDiscordSenderContext:
      handleDiscordMessage.invalidateSenderContext,
    getContactAliases: bridgeController.getContactAliases,
  });
  whatsapp.ev.on("creds.update", saveCreds);
  whatsapp.ev.on("messages.update", (updates) =>
    messageActionHandlers.handleWhatsAppMessageUpdates(updates)
  );
  whatsapp.ev.on("messages.reaction", (reactions) =>
    messageActionHandlers.handleWhatsAppReactions(reactions)
  );
  whatsapp.ev.on("contacts.upsert", (contacts) =>
    bridgeController.rememberContacts(contacts)
  );
  whatsapp.ev.on("contacts.update", (contacts) =>
    bridgeController.rememberContacts(contacts)
  );
  whatsapp.ev.on("chats.upsert", (chats) =>
    bridgeController.rememberChats(chats)
  );
  whatsapp.ev.on("chats.update", (chats) =>
    bridgeController.rememberChats(chats)
  );
  whatsapp.ev.on("messaging-history.set", ({ chats, contacts }) => {
    bridgeController.rememberContacts(contacts);
    bridgeController.rememberChats(chats);
  });
  whatsapp.ev.on(
    "connection.update",
    async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        console.log("Scan this QR code with WhatsApp:");
        qrcode.generate(qr, { small: true });
      }

      if (connection === "open") {
        whatsappConnected = true;
        console.log("WhatsApp connected");
        const groups = await whatsapp.groupFetchAllParticipating();
        bridgeController.rememberGroups(groups);
        for (const group of Object.values(groups)) {
          console.log(group.subject || "Unnamed group", group.id);
        }
      }

      if (connection === "close") {
        whatsappConnected = false;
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
  whatsapp.ev.on("messages.upsert", ({ messages, type }) => {
    for (const message of messages) {
      bridgeController.rememberDirectMessageContact(message);
      recordWhatsAppVote({ baileys, pollTracker, message, me: whatsapp.user });
    }
    let previous;
    return Promise.all(messages.map((message) => {
      const { key, message: content } = message;
      // Baileys can fold a revoke into the message it deletes.
      if (message.messageStubType === baileys.WAMessageStubType.REVOKE) return;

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
