function createDiscordWebhooks({
  channelIds,
  directions,
  webhookUrls,
  fallbackUrl,
  createWebhook,
  logger = console,
}) {
  const webhooks = new Map();
  const webhookTargets = new Map();
  const targets = new Set(channelIds);

  for (const channelId of targets) {
    const url = webhookUrls.get(channelId) || (targets.size === 1 ? fallbackUrl : undefined);
    if (!url) {
      if (directions?.get(channelId) === "discord-to-whatsapp") continue;
      logger.warn(
        `No Discord webhook configured for channel ${channelId}; ` +
        "WhatsApp -> Discord forwarding is disabled for this pair"
      );
      continue;
    }

    let webhook;
    try {
      webhook = createWebhook(url);
    } catch {
      throw new Error(`Invalid Discord webhook URL for channel ${channelId}`);
    }
    if (webhook.channelId && webhook.channelId !== channelId) {
      throw new Error(`Discord webhook does not belong to channel ${channelId}`);
    }
    const identity = webhook.id || url;
    if (webhookTargets.has(identity)) {
      throw new Error(
        `Discord channels ${webhookTargets.get(identity)} and ${channelId} share a webhook`
      );
    }
    webhookTargets.set(identity, channelId);
    webhooks.set(channelId, webhook);
  }

  return webhooks;
}

module.exports = { createDiscordWebhooks };
