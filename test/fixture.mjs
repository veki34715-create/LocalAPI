import http from "node:http";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

export async function startFixture(options = {}) {
  const requests = [];
  let active = 0;
  let cancelled = 0;
  const message = options.message ?? "Fixture says hello.";
  const server = http.createServer(async (req, res) => {
    res.on("error", () => {});
    const url = new URL(req.url, "http://127.0.0.1");
    const reply = (status, data) =>
      res
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(data));
    if (url.pathname === "/v1/models" && req.method === "GET") {
      if (options.noDiscovery)
        return reply(404, { error: { message: "No discovery" } });
      return reply(200, {
        object: "list",
        data: [
          { id: "fixture", object: "model", created: 0, owned_by: "fixture" },
        ],
      });
    }
    if (url.pathname !== "/v1/chat/completions" || req.method !== "POST")
      return reply(404, { error: { code: "unknown_route" } });
    if (options.redirect)
      return res.writeHead(307, { Location: options.redirect }).end();
    let input;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      input = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      return reply(400, { error: { code: "invalid_request" } });
    }
    requests.push({ headers: req.headers, body: input, path: req.url });
    if (options.auth && req.headers.authorization !== "Bearer " + options.auth)
      return reply(401, {
        error: { message: "Fixture upstream secret diagnostic must not leak" },
      });
    if (input.model !== "fixture")
      return reply(404, {
        error: {
          code: "model_not_found",
          message: "Fixture upstream secret diagnostic must not leak",
        },
      });
    const text = input.messages.at(-1)?.content;
    if (text === "Fixture upstream error")
      return reply(503, {
        error: { message: "Fixture upstream secret diagnostic must not leak" },
      });
    if (text === "Fixture malformed JSON") return reply(200, { choices: [] });
    active++;
    res.on("close", () => {
      active--;
      if (!res.writableEnded) cancelled++;
    });
    if (!input.stream) {
      if (text === "Fixture stall") return;
      return reply(200, {
        id: "fixture",
        object: "chat.completion",
        created: 0,
        model: "fixture",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: message },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
      });
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    res.flushHeaders();
    const event = (delta, reason = null) =>
      res.write(
        "data: " +
          JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            created: 0,
            model: "fixture",
            choices: [{ index: 0, delta, finish_reason: reason }],
          }) +
          "\n\n",
      );
    event({ role: "assistant" });
    if (text === "Fixture stall") return;
    if (text === "Fixture malformed stream")
      return res.end("data: not-valid-json\n\n");
    if (text === "Fixture truncated stream") return res.end();
    if (text === "Fixture oversized stream") {
      event({ content: "X".repeat(200_000) });
      return res.end();
    }
    event({ content: message.slice(0, 8) });
    event({ content: message.slice(8) });
    event({}, "stop");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    server,
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    requests,
    get active() {
      return active;
    },
    get cancelled() {
      return cancelled;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const fixture = await startFixture();
  console.log(fixture.baseUrl);
  const close = () => void fixture.close();
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
}
