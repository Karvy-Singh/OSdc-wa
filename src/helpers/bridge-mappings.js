const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { createDiscordWebhooks } = require("./webhooks");

const CONFIG_VERSION = 2;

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
  for (const [chatId, value] of Object.entries(configRecord(bridgeMap, "BRIDGE_MAP"))) {
    const channelIds = Array.isArray(value) ? value : [value];
    if (
      !chatId.trim() ||
      channelIds.length === 0 ||
      channelIds.some((id) => typeof id !== "string" || !id.trim())
    ) {
      throw new Error("Each WhatsApp chat requires one or more Discord channel IDs");
    }
    const targets = [...new Set(channelIds)];
    for (const channelId of targets) {
      if (reverse.has(channelId)) {
        throw new Error(`Discord channel ${channelId} maps to more than one WhatsApp chat`);
      }
      reverse.set(channelId, chatId);
    }
    forward.set(chatId, targets);
  }

  const urls = Object.entries(configRecord(webhookUrls, "DISCORD_WEBHOOK_URLS"));
  if (urls.some(([, url]) => typeof url !== "string")) {
    throw new Error("DISCORD_WEBHOOK_URLS values must be URL strings");
  }
  const webhooks = createDiscordWebhooks({
    channelIds: reverse.keys(),
    webhookUrls: new Map(urls),
    fallbackUrl: fallbackWebhookUrl,
    createWebhook,
  });
  return { forward, reverse, webhooks, webhookUrls };
}

function persistConfig(configPath, { forward, webhookUrls }) {
  const temporaryPath = `${configPath}.${randomUUID()}.tmp`;
  try {
    const persisted = { version: CONFIG_VERSION, bridgeMap: Object.fromEntries(forward), webhookUrls };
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

  function save(forward, webhookUrls) {
    const config = prepareConfig({
      bridgeMap: Object.fromEntries(forward),
      webhookUrls: Object.fromEntries(webhookUrls),
    }, createWebhook);
    persistConfig(configPath, config);
    return config;
  }

  let pending = Promise.resolve(load());

  return {
    whatsappToDiscord,
    discordToWhatsApp,
    webhooks,
    discordWebhookIds,
    reload: () => enqueue(load),
    addMapping: ({ chatId, channelId }) => enqueue(async () => {
      const owner = discordToWhatsApp.get(channelId);
      if (owner !== undefined && owner !== chatId) {
        throw mappingError(
          "That Discord channel is already connected to another WhatsApp chat",
          409
        );
      }
      if (owner === chatId && webhooks.has(channelId)) return { chatId, channelId };

      const forward = new Map(whatsappToDiscord);
      const channelIds = forward.get(chatId) || [];
      forward.set(chatId, [...new Set([...channelIds, channelId])]);
      const urls = currentWebhookUrls();
      let createdWebhook;
      let config;
      try {
        if (!urls.get(channelId)) {
          createdWebhook = await createChannelWebhook(channelId);
          if (!createdWebhook.url || (createdWebhook.channelId && createdWebhook.channelId !== channelId)) {
            throw new Error(`Could not create a Discord webhook for channel ${channelId}`);
          }
          urls.set(channelId, createdWebhook.url);
        }
        config = save(forward, urls);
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
