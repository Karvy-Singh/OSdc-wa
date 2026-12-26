const fs = require("node:fs");
const http = require("node:http");

const MAX_BODY_BYTES = 16 * 1024;

function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("Request body is too large");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    const error = new Error("Request body must be valid JSON");
    error.statusCode = 400;
    throw error;
  }
}

function decodeMappingPart(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    const error = new Error("Mapping path must use valid URL encoding");
    error.statusCode = 400;
    throw error;
  }
}

function createControlServer({ addMapping, getState, removeMapping }) {
  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");

      if (request.method === "GET" && url.pathname === "/v1/state") {
        sendJson(response, 200, await getState());
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/mappings") {
        const body = await readJson(request);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(response, 400, { error: "Request body must be a JSON object" });
          return;
        }
        const { chatId, channelId } = body;
        sendJson(response, 201, await addMapping({ chatId, channelId }));
        return;
      }

      const mappingPath = /^\/v1\/mappings\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
      if (request.method === "DELETE" && mappingPath) {
        const chatId = decodeMappingPart(mappingPath[1]);
        const result = mappingPath[2]
          ? await removeMapping(chatId, decodeMappingPart(mappingPath[2]))
          : await removeMapping(chatId);
        sendJson(response, 200, result);
        return;
      }

      sendJson(response, 404, { error: "Not found" });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      if (statusCode >= 500) console.error("Control API failed:", error);
      sendJson(response, statusCode, {
        error: statusCode >= 500 ? "Control operation failed" : error.message,
      });
    }
  });
}

function listenOnSocket(server, socketPath) {
  fs.rmSync(socketPath, { force: true });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      fs.chmodSync(socketPath, 0o660);
      resolve();
    });
  });
}

module.exports = { createControlServer, listenOnSocket, readJson };
