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

test("control server exposes state and validates mapping operations", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "osdc-control-"));
  const socketPath = path.join(directory, "control.sock");
  const operations = [];
  const server = createControlServer({
    addMapping: async (mapping) => {
      operations.push(["add", mapping]);
      return mapping;
    },
    getState: async () => ({ connections: { discord: true, whatsapp: true } }),
    removeMapping: async (chatId) => {
      operations.push(["remove", chatId]);
      return { chatId };
    },
  });
  await listenOnSocket(server, socketPath);
  t.after(() => {
    server.close();
    fs.rmSync(directory, { force: true, recursive: true });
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

  const removed = await request(
    socketPath,
    "DELETE",
    `/v1/mappings/${encodeURIComponent(mapping.chatId)}`
  );
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(operations, [
    ["add", mapping],
    ["remove", mapping.chatId],
  ]);
});

test("control server rejects malformed JSON", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "osdc-control-"));
  const socketPath = path.join(directory, "control.sock");
  const server = createControlServer({
    addMapping: async () => ({}),
    getState: async () => ({}),
    removeMapping: async () => ({}),
  });
  await listenOnSocket(server, socketPath);
  t.after(() => {
    server.close();
    fs.rmSync(directory, { force: true, recursive: true });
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
