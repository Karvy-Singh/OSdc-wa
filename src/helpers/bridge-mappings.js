const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { createDiscordWebhooks } = require("./webhooks");

const CONFIG_VERSION = 2;

function checkDirection(direction) {
  if (!["both", "whatsapp-to-discord", "discord-to-whatsapp"].includes(direction)) {
    throw mappingError("Invalid direction: use both, whatsapp-to-discord or discord-to-whatsapp", 400);
  }
}

function configRecord(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be a JSON object`);
  }
  return value;
}

function readConfig(configPath, environment) {
  const persisted = fs.existsSync(configPath)
    ? configRecord(JSON.parse(fs.readFileSync(configPath, "utf8")), "Bridge config")
    : {};
  if (persisted.version !== undefined && ![1, CONFIG_VERSION].includes(persisted.version)) {
    throw new Error("Unsupported bridge config version");
  }
  return {
    bridgeMap: persisted.bridgeMap ?? JSON.parse(environment.BRIDGE_MAP || "{}"),
    webhookUrls:
      persisted.webhookUrls ?? JSON.parse(environment.DISCORD_WEBHOOK_URLS || "{}"),
    fallbackWebhookUrl:
      persisted.version === CONFIG_VERSION ? undefined : environment.DISCORD_WEBHOOK_URL,
  };
}

function prepareConfig({ bridgeMap, webhookUrls, fallbackWebhookUrl }, createWebhook) {
  const forward = new Map();
  const reverse = new Map();
  const directions = new Map();
  for (const [chatId, value] of Object.entries(configRecord(bridgeMap, "BRIDGE_MAP"))) {
    const targets = Array.isArray(value) ? value : [value];
    if (!chatId.trim() || !targets.length) {
      throw new Error("Each WhatsApp chat requires one or more Discord channel IDs");
    }
    const channelIds = [];
    for (const target of targets) {
      const { channelId, direction } = typeof target === "string"
        ? { channelId: target, direction: "both" }
        : configRecord(target, "Bridge target");
      if (typeof channelId !== "string" || !channelId.trim()) {
        throw new Error("A Discord channel ID is required");
      }
      checkDirection(direction);
      if (reverse.has(channelId)) {
        if (reverse.get(channelId) !== chatId) {
          throw new Error(`Discord channel ${channelId} maps to more than one WhatsApp chat`);
        }
        if (directions.get(channelId) !== direction) {
          throw new Error(`Conflicting directions for channel ${channelId}`);
        }
        continue;
      }
      reverse.set(channelId, chatId);
      directions.set(channelId, direction);
      channelIds.push(channelId);
    }
    forward.set(chatId, channelIds);
  }

  const urls = Object.entries(configRecord(webhookUrls, "DISCORD_WEBHOOK_URLS"));
  if (urls.some(([, url]) => typeof url !== "string")) {
    throw new Error("DISCORD_WEBHOOK_URLS values must be URL strings");
  }
  const webhooks = createDiscordWebhooks({
    channelIds: reverse.keys(),
    directions,
    webhookUrls: new Map(urls),
    fallbackUrl: fallbackWebhookUrl,
    createWebhook,
  });
  return { forward, reverse, directions, webhooks, webhookUrls };
}

function persistConfig(configPath, config) {
  const temporaryPath = `${configPath}.${randomUUID()}.tmp`;
  try {
    const persisted = { version: CONFIG_VERSION, ...config };
    fs.writeFileSync(temporaryPath, `${JSON.stringify(persisted, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    fs.chmodSync(temporaryPath, 0o600);
    fs.renameSync(temporaryPath, configPath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

function replaceEntries(target, source) {
  target.clear();
  for (const [id, value] of source) target.set(id, value);
}

function mappingError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function createBridgeMappings({
  configPath,
  readEnvironment,
  createWebhook,
  createChannelWebhook,
  unlinkChannel,
  onChange,
}) {
  const whatsappToDiscord = new Map();
  const discordToWhatsApp = new Map();
  const webhooks = new Map();
  const discordWebhookIds = new Set();
  let activeConfig;

  function apply(config) {
    for (const [channelId, chatId] of discordToWhatsApp) {
      if (config.reverse.get(channelId) !== chatId) unlinkChannel(chatId, channelId);
    }
    replaceEntries(whatsappToDiscord, config.forward);
    replaceEntries(discordToWhatsApp, config.reverse);
    replaceEntries(webhooks, config.webhooks);
    discordWebhookIds.clear();
    for (const webhook of webhooks.values()) {
      if (webhook.id) discordWebhookIds.add(webhook.id);
    }
    activeConfig = config;
    return onChange();
  }

  function load() {
    return apply(prepareConfig(readConfig(configPath, readEnvironment()), createWebhook));
  }

  function enqueue(operation) {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }

  function currentWebhookUrls() {
    const urls = new Map(Object.entries(activeConfig.webhookUrls));
    for (const [channelId, webhook] of webhooks) {
      if (webhook.url) urls.set(channelId, webhook.url);
    }
    return urls;
  }

  function save(forward, webhookUrls, directions = activeConfig.directions) {
    const bridgeMap = Object.create(null);
    for (const [chatId, ids] of forward) {
      bridgeMap[chatId] = ids.map((channelId) => {
        const direction = directions.get(channelId);
        return direction === "both" ? channelId : { channelId, direction };
      });
    }
    const data = { bridgeMap, webhookUrls: Object.fromEntries(webhookUrls) };
    const config = prepareConfig(data, createWebhook);
    persistConfig(configPath, data);
    return config;
  }

  let pending = Promise.resolve(load());

  return {
    whatsappToDiscord,
    discordToWhatsApp,
    webhooks,
    discordWebhookIds,
    getDirection: (chatId, channelId) =>
      discordToWhatsApp.get(channelId) === chatId ? activeConfig.directions.get(channelId) : undefined,
    reload: () => enqueue(load),
    addMapping: ({ chatId, channelId, direction }) => enqueue(async () => {
      const owner = discordToWhatsApp.get(channelId);
      if (owner !== undefined && owner !== chatId) {
        throw mappingError(
          "That Discord channel is already connected to another WhatsApp chat",
          409
        );
      }
      const current = activeConfig.directions.get(channelId);
      if (direction === undefined) direction = current || "both";
      checkDirection(direction);
      const needsWebhook = direction !== "discord-to-whatsapp";
      if (current === direction && (!needsWebhook || webhooks.has(channelId))) {
        return { chatId, channelId };
      }

      const forward = new Map(whatsappToDiscord);
      const channelIds = forward.get(chatId) || [];
      forward.set(chatId, [...new Set([...channelIds, channelId])]);
      const urls = currentWebhookUrls();
      let createdWebhook;
      let config;
      try {
        if (needsWebhook && !urls.get(channelId)) {
          createdWebhook = await createChannelWebhook(channelId);
          if (!createdWebhook.url || (createdWebhook.channelId && createdWebhook.channelId !== channelId)) {
            throw new Error(`Could not create a Discord webhook for channel ${channelId}`);
          }
          urls.set(channelId, createdWebhook.url);
        }
        config = save(forward, urls, new Map(activeConfig.directions).set(channelId, direction));
      } catch (error) {
        if (createdWebhook?.delete) {
          try {
            await createdWebhook.delete("Bridge mapping could not be saved");
          } catch {
            console.error(`Could not clean up the new Discord webhook for channel ${channelId}`);
          }
        }
        throw error;
      }
      await apply(config);
      return { chatId, channelId };
    }),
    removeMapping: (chatId, channelId) => enqueue(async () => {
      const channelIds = whatsappToDiscord.get(chatId);
      if (!channelIds || (channelId !== undefined && !channelIds.includes(channelId))) {
        throw mappingError("Mapping not found", 404);
      }
      const forward = new Map(whatsappToDiscord);
      const remaining = channelIds.filter((id) => id !== channelId);
      if (channelId !== undefined && remaining.length > 0) forward.set(chatId, remaining);
      else forward.delete(chatId);
      await apply(save(forward, currentWebhookUrls()));
      return channelId === undefined ? { chatId } : { chatId, channelId };
    }),
  };
}

module.exports = { createBridgeMappings };
