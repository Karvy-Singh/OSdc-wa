const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createBridgeMappings } = require("../src/helpers/bridge-mappings");
const { createDiscordWebhooks } = require("../src/helpers/webhooks");

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "osdc-config-"));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  return directory;
}

test("startup reports every missing required environment variable", (t) => {
  const env = { ...process.env };
  delete env.DISCORD_TOKEN;
  delete env.DISCORD_GUILD_ID;
  delete env.DISCORD_WEBHOOK_URL;
  delete env.DISCORD_WEBHOOK_URLS;
  const result = spawnSync(process.execPath, [path.join(__dirname, "..", "src", "index.js")], {
    cwd: tempDirectory(t),
    env,
    encoding: "utf8",
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /DISCORD_TOKEN/);
  assert.match(result.stderr, /DISCORD_GUILD_ID/);
  assert.doesNotMatch(result.stderr, /DISCORD_WEBHOOK/);
});

function mappingFixture(t, { environment = {}, persisted, createChannelWebhook, onChange } = {}) {
  const configPath = path.join(tempDirectory(t), "bridge-config.json");
  const unlinked = [];
  if (persisted) fs.writeFileSync(configPath, JSON.stringify(persisted));
  const createWebhook = (url) => ({ id: url.split("/")[0], url });
  const mappings = createBridgeMappings({
    configPath,
    readEnvironment: () => environment,
    createWebhook,
    createChannelWebhook: createChannelWebhook || (async (channelId) => (
      { channelId, url: `webhook-${channelId}/new` }
    )),
    unlinkChannel: (...pair) => unlinked.push(pair),
    onChange: onChange || (() => {}),
  });
  return {
    ...mappings,
    configPath,
    readPersisted: () => JSON.parse(fs.readFileSync(configPath, "utf8")),
    unlinked,
  };
}

test("mixed target formats are de-duplicated and invalid reloads leave routes intact", async (t) => {
  const environment = {
    BRIDGE_MAP: JSON.stringify({ chat: ["one", "one", "two"], other: "three" }),
    DISCORD_WEBHOOK_URLS: JSON.stringify({ one: "a/secret", two: "b/secret", three: "c/secret" }),
  };
  const fixture = mappingFixture(t, { environment });
  const { whatsappToDiscord, discordToWhatsApp, webhooks, discordWebhookIds, unlinked } = fixture;
  assert.deepEqual([...whatsappToDiscord], [["chat", ["one", "two"]], ["other", ["three"]]]);
  assert.deepEqual([...discordToWhatsApp], [["one", "chat"], ["two", "chat"], ["three", "other"]]);

  environment.BRIDGE_MAP = JSON.stringify({ chat: ["two"], other: "two" });
  await assert.rejects(fixture.reload(), /maps to more than one WhatsApp chat/);
  assert.deepEqual([...whatsappToDiscord.get("chat")], ["one", "two"]);
  assert.deepEqual(unlinked, []);

  environment.BRIDGE_MAP = JSON.stringify({ chat: ["two"], other: "three" });
  await fixture.reload();
  assert.deepEqual(whatsappToDiscord.get("chat"), ["two"]);
  assert.equal(discordToWhatsApp.has("one"), false);
  assert.deepEqual([...webhooks.keys()], ["two", "three"]);
  assert.deepEqual([...discordWebhookIds], ["b", "c"]);
  assert.deepEqual(unlinked, [["chat", "one"]]);
});

test("concurrent control changes preserve all unique pairs and migrate legacy config", async (t) => {
  const created = [];
  const fixture = mappingFixture(t, {
    environment: { DISCORD_WEBHOOK_URL: "original/secret" },
    persisted: { bridgeMap: { chat: "one" }, webhookUrls: {} },
    createChannelWebhook: async (channelId) => {
      created.push(channelId);
      await new Promise((resolve) => setImmediate(resolve));
      return { channelId, url: `webhook-${channelId}/new` };
    },
  });
  const two = { chatId: "chat", channelId: "two" };
  const conflict = { chatId: "other", channelId: "two" };
  const three = { chatId: "other", channelId: "three" };
  const operations = await Promise.allSettled([
    fixture.addMapping(two),
    fixture.addMapping(conflict),
    fixture.addMapping(two),
    fixture.addMapping(three),
  ]);
  assert.deepEqual(operations.map((result) => result.value || result.reason.statusCode), [
    two, 409, two, three,
  ]);
  assert.deepEqual(created, ["two", "three"]);
  assert.deepEqual(fixture.readPersisted(), {
    version: 2,
    bridgeMap: { chat: ["one", "two"], other: ["three"] },
    webhookUrls: { one: "original/secret", two: "webhook-two/new", three: "webhook-three/new" },
  });
  await fixture.reload();
  assert.equal(fixture.webhooks.get("one").id, "original");

  assert.deepEqual(await fixture.removeMapping("chat", "two"), two);
  assert.deepEqual(fixture.whatsappToDiscord.get("chat"), ["one"]);
  assert.deepEqual(fixture.unlinked, [["chat", "two"]]);
  await assert.rejects(fixture.removeMapping("chat", "two"), { statusCode: 404 });
  assert.deepEqual(await fixture.removeMapping("chat"), { chatId: "chat" });
  assert.deepEqual(fixture.unlinked, [["chat", "two"], ["chat", "one"]]);
  assert.deepEqual(fixture.readPersisted().bridgeMap, { other: ["three"] });
});

test("direction survives reload, restart and sibling changes without unlinking messages", async (t) => {
  const pair = { chatId: "chat", channelId: "one" };
  const fixture = mappingFixture(t, {
    environment: {
      BRIDGE_MAP: JSON.stringify({ chat: ["one", { channelId: "two", direction: "whatsapp-to-discord" }] }),
      DISCORD_WEBHOOK_URLS: JSON.stringify({ one: "a/token", two: "b/token" }),
    },
  });
  assert.equal(fixture.getDirection("chat", "one"), "both");
  await fixture.addMapping({ ...pair, direction: "discord-to-whatsapp" });
  await fixture.addMapping(pair);
  await fixture.reload();
  assert.deepEqual(fixture.unlinked, []);
  assert.equal(fixture.getDirection("chat", "one"), "discord-to-whatsapp");
  const persisted = fixture.readPersisted();
  assert.deepEqual(persisted.webhookUrls, { one: "a/token", two: "b/token" });
  const restarted = mappingFixture(t, { persisted });
  assert.equal(restarted.getDirection("chat", "one"), "discord-to-whatsapp");
  assert.equal(restarted.getDirection("chat", "two"), "whatsapp-to-discord");
  await restarted.removeMapping("chat", "one");
  await restarted.addMapping({ chatId: "other", channelId: "one" });
  assert.equal(restarted.getDirection("other", "one"), "both");
  assert.equal(restarted.getDirection("chat", "two"), "whatsapp-to-discord");
});

test("invalid direction reload and failed writes keep the last valid policy", async (t) => {
  const pair = { chatId: "chat", channelId: "one" };
  const environment = { BRIDGE_MAP: '{"chat":"one"}', DISCORD_WEBHOOK_URLS: '{"one":"a/token"}' };
  const fixture = mappingFixture(t, { environment });
  for (const value of [
    { channelId: "one", direction: "typo" },
    ["one", { channelId: "one", direction: "whatsapp-to-discord" }],
  ]) {
    environment.BRIDGE_MAP = JSON.stringify({ chat: value });
    await assert.rejects(fixture.reload(), /direction/i);
  }
  fs.mkdirSync(fixture.configPath);
  await assert.rejects(fixture.addMapping({ ...pair, direction: "whatsapp-to-discord" }));
  assert.equal(fixture.getDirection("chat", "one"), "both");
  assert.deepEqual(fixture.unlinked, []);
});

test("a saved v2 direction never re-enables the legacy environment webhook", (t) => {
  const fixture = mappingFixture(t, {
    environment: { DISCORD_WEBHOOK_URL: "legacy/secret" },
    persisted: {
      version: 2,
      bridgeMap: { chat: [{ channelId: "one", direction: "discord-to-whatsapp" }] },
      webhookUrls: {},
    },
  });
  assert.equal(fixture.webhooks.size, 0);
  assert.equal(fixture.getDirection("chat", "one"), "discord-to-whatsapp");
});

test("the global legacy webhook is ignored for multiple targets", () => {
  const webhooks = createDiscordWebhooks({
    channelIds: ["one", "two"],
    webhookUrls: new Map([["two", "second"]]),
    fallbackUrl: "legacy",
    createWebhook: (url) => ({ url }),
    logger: { warn() {} },
  });
  assert.deepEqual([...webhooks], [["two", { url: "second" }]]);
});

test("a failed persistence leaves the live maps untouched and cleans up the new webhook", async (t) => {
  const deleted = [];
  const fixture = mappingFixture(t, {
    createChannelWebhook: async (channelId) => ({
      channelId,
      url: "new/secret",
      delete: async () => deleted.push(channelId),
    }),
  });
  fs.mkdirSync(fixture.configPath);
  const pair = { chatId: "chat", channelId: "one" };
  await assert.rejects(fixture.addMapping(pair));
  assert.deepEqual(deleted, ["one"]);
  assert.equal(fixture.discordToWhatsApp.size, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(fixture.configPath)), ["bridge-config.json"]);

  fs.rmdirSync(fixture.configPath);
  assert.deepEqual(await fixture.addMapping(pair), pair);
  assert.equal(fixture.discordToWhatsApp.get("one"), "chat");
  assert.deepEqual(fixture.readPersisted().bridgeMap, { chat: ["one"] });
});

test("a configured webhook cannot feed two Discord channels", () => {
  assert.throws(
    () => createDiscordWebhooks({
      channelIds: ["one", "two"],
      webhookUrls: new Map([["one", "same/token-a"], ["two", "same/token-b"]]),
      createWebhook: (url) => ({ id: url.split("/")[0] }),
    }),
    /Discord channels one and two share a webhook/
  );
});

test("missing webhook disables only its channel pair", () => {
  const warnings = [];
  const webhooks = createDiscordWebhooks({
    channelIds: ["channel-a", "channel-b"],
    webhookUrls: new Map([["channel-b", "webhook-b"]]),
    createWebhook: (url) => ({ url }),
    logger: { warn: (message) => warnings.push(message) },
  });

  assert.equal(webhooks.has("channel-a"), false);
  assert.deepEqual(webhooks.get("channel-b"), { url: "webhook-b" });
  assert.deepEqual(warnings, [
    "No Discord webhook configured for channel channel-a; " +
      "WhatsApp -> Discord forwarding is disabled for this pair",
  ]);
});

test("mapping mutations wait for the pin snapshot before reporting success", async (t) => {
  const changes = [];
  const fixture = mappingFixture(t, {
    onChange: async () => {
      await new Promise(setImmediate);
      changes.push("ready");
    },
  });
  await fixture.addMapping({ chatId: "chat", channelId: "one" });
  assert.equal(changes.length, 2);
  await fixture.reload();
  assert.equal(changes.length, 3);
  await fixture.removeMapping("chat", "one");
  assert.equal(changes.length, 4);
});
