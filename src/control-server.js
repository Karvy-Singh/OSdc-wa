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

function createControlServer({ addMapping, getState, removeMapping }) {
  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");

      if (request.method === "GET" && url.pathname === "/v1/state") {
        sendJson(response, 200, await getState());
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/mappings") {
        const { chatId, channelId } = await readJson(request);
        sendJson(response, 201, await addMapping({ chatId, channelId }));
        return;
      }

      if (
        request.method === "DELETE" &&
        url.pathname.startsWith("/v1/mappings/")
      ) {
        const chatId = decodeURIComponent(url.pathname.slice(13));
        sendJson(response, 200, await removeMapping(chatId));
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
