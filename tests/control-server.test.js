const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  createControlServer,
  listenOnSocket,
} = require("../src/control-server");
const { createMessageActionHandlers } = require("../src/helpers/message-actions");
const { createMessageMap } = require("../src/helpers/message-map");

function request(socketPath, method, requestPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const outgoing = http.request(
      {
        socketPath,
        method,
        path: requestPath,
        headers: payload
          ? {
              "Content-Length": Buffer.byteLength(payload),
              "Content-Type": "application/json",
            }
          : undefined,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            statusCode: response.statusCode,
          })
        );
      }
    );
    outgoing.on("error", reject);
    if (payload) outgoing.write(payload);
    outgoing.end();
  });
}

async function startControlServer(t, handlers) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "osdc-control-"));
  const windows = process.platform === "win32";
  const socketPath = windows
    ? "\\\\.\\pipe\\" + path.basename(directory)
    : path.join(directory, "control.sock");
  const server = createControlServer(handlers);
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { force: true, recursive: true });
  });
  if (windows) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
  } else {
    await listenOnSocket(server, socketPath);
  }
  return socketPath;
}

test("control server exposes state and validates mapping operations", async (t) => {
  const operations = [];
  const socketPath = await startControlServer(t, {
    addMapping: async (mapping) => {
      operations.push(["add", mapping]);
      return mapping;
    },
    getState: async () => ({ connections: { discord: true, whatsapp: true } }),
    removeMapping: async (chatId, channelId) => {
      operations.push(["remove", chatId, channelId]);
      return channelId === undefined ? { chatId } : { chatId, channelId };
    },
  });

  const state = await request(socketPath, "GET", "/v1/state");
  assert.equal(state.statusCode, 200);
  assert.equal(state.body.connections.whatsapp, true);

  const mapping = {
    chatId: "120000000000000000@g.us",
    channelId: "111111111111111111",
  };
  const added = await request(socketPath, "POST", "/v1/mappings", mapping);
  assert.equal(added.statusCode, 201);
  assert.deepEqual(added.body, mapping);

  const removedPair = await request(
    socketPath,
    "DELETE",
    `/v1/mappings/${encodeURIComponent(mapping.chatId)}/${encodeURIComponent(mapping.channelId)}`
  );
  assert.deepEqual(removedPair, { statusCode: 200, body: mapping });

  const removedChat = await request(
    socketPath,
    "DELETE",
    `/v1/mappings/${encodeURIComponent(mapping.chatId)}`
  );
  assert.deepEqual(removedChat, { statusCode: 200, body: { chatId: mapping.chatId } });
  assert.equal((await request(socketPath, "DELETE", "/v1/mappings/%ZZ/channel")).statusCode, 400);
  assert.equal((await request(socketPath, "DELETE", "/v1/mappings/chat/channel/extra")).statusCode, 404);
  assert.deepEqual(operations, [
    ["add", mapping],
    ["remove", mapping.chatId, mapping.channelId],
    ["remove", mapping.chatId, undefined],
  ]);
});

test("pin forwarding follows mappings added and removed over the socket", async (t) => {
  const whatsappToDiscord = new Map();
  const discordToWhatsApp = new Map();
  const messageMap = createMessageMap();
  const key = { remoteJid: "chat-a", id: "wa-1" };
  messageMap.link("discord-1", key.remoteJid, { key }, "channel-a");
  const pins = new Set(["discord-1"]);
  const mirrored = [];
  const sent = [];
  const message = {
    async pin() { mirrored.push("pin"); },
    async unpin() { mirrored.push("unpin"); },
  };
  const channel = {
    id: "channel-a",
    isTextBased: () => true,
    messages: { fetchPinned: async () => pins, fetch: async () => message },
  };
  const handlers = createMessageActionHandlers({
    baileys: { normalizeMessageContent: (content) => content },
    discord: { channels: { fetch: async () => channel } },
    getWhatsApp: () => ({
      async sendMessage(chatId, { type }) { sent.push([chatId, type]); },
    }),
    messageMap,
    whatsappToDiscord,
    discordToWhatsApp,
    routing: {
      acceptsDiscord: (chatId, channelId) => discordToWhatsApp.get(channelId) === chatId,
      refreshGroup() {},
      toDiscord: (chatId, channelId) => discordToWhatsApp.get(channelId) === chatId,
      toWhatsApp: (chatId, channelId) => discordToWhatsApp.get(channelId) === chatId,
    },
  });
  const fromWhatsApp = (type, fromMe = false) => handlers.handleWhatsAppPin({
    key: { remoteJid: key.remoteJid, fromMe },
    message: { pinInChatMessage: { key, type } },
  });
  await handlers.initializeDiscordPins();

  const socketPath = await startControlServer(t, {
    async addMapping(mapping) {
      whatsappToDiscord.set(mapping.chatId, [mapping.channelId]);
      discordToWhatsApp.set(mapping.channelId, mapping.chatId);
      await handlers.initializeDiscordPins();
      return mapping;
    },
    async removeMapping(chatId) {
      whatsappToDiscord.delete(chatId);
      discordToWhatsApp.delete(channel.id);
      await handlers.initializeDiscordPins();
      return { chatId };
    },
  });

  const mapping = { chatId: key.remoteJid, channelId: channel.id };
  const add = () => request(socketPath, "POST", "/v1/mappings", mapping);
  assert.equal((await add()).statusCode, 201);
  assert.deepEqual(sent, []);
  pins.clear();
  await handlers.handleDiscordPinsUpdate(channel);
  pins.add("discord-1");
  await handlers.handleDiscordPinsUpdate(channel);
  assert.deepEqual(sent, [["chat-a", 2], ["chat-a", 1]]);

  const pending = Promise.withResolvers();
  const fetching = Promise.withResolvers();
  t.mock.method(channel.messages, "fetch", () => {
    fetching.resolve();
    return pending.promise;
  }, { times: 1 });
  const unpin = fromWhatsApp(2);
  await fetching.promise;
  const removed = await request(socketPath, "DELETE", "/v1/mappings/chat-a");
  assert.equal(removed.statusCode, 200);
  pending.resolve(message);
  await unpin;
  pins.clear();
  await handlers.handleDiscordPinsUpdate(channel);
  await fromWhatsApp(2);
  assert.equal(sent.length, 2);
  assert.deepEqual(mirrored, []);

  assert.equal((await add()).statusCode, 201);
  await fromWhatsApp(1, true);
  await fromWhatsApp(2);
  assert.deepEqual(mirrored, ["pin", "unpin"]);
});

test("control server rejects malformed JSON", async (t) => {
  const socketPath = await startControlServer(t, {
    addMapping: async () => ({}),
    getState: async () => ({}),
    removeMapping: async () => ({}),
  });

  const result = await new Promise((resolve, reject) => {
    const outgoing = http.request(
      { socketPath, method: "POST", path: "/v1/mappings" },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            statusCode: response.statusCode,
          })
        );
      }
    );
    outgoing.on("error", reject);
    outgoing.end("{");
  });

  assert.equal(result.statusCode, 400);
  assert.match(result.body.error, /valid JSON/);
});
