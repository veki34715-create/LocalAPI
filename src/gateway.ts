import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { chat, streamChat } from "./adapter.ts";
import { GatewayError, type Config, type KeyRecord } from "./types.ts";
import {
  boundedBody,
  errorPayload,
  json,
  parseChat,
  problem,
  writeEvent,
} from "./protocol.ts";

const overloaded = () =>
  problem("QUEUE_FULL", 503, "The gateway is busy. Try again shortly.");
const closing = () =>
  problem("SHUTTING_DOWN", 503, "The gateway is shutting down.");
const rateError = () =>
  problem("RATE_LIMITED", 429, "Too many requests. Try again shortly.");
const timeout = () =>
  problem(
    "REQUEST_TIMEOUT",
    504,
    "The request timed out. Check gateway load and the upstream runtime.",
  );
function header(req: IncomingMessage, name: string): string | undefined {
  const values = req.headersDistinct[name];
  if (values && values.length !== 1)
    throw problem("INVALID_HEADER", 400, "A request header was repeated.");
  return values?.[0];
}
function auth(req: IncomingMessage, keys: KeyRecord[]): string {
  const token = /^Bearer ([!-~]{1,512})$/i.exec(
    header(req, "authorization") ?? "",
  )?.[1];
  if (!token)
    throw problem("UNAUTHORIZED", 401, "A valid local bearer key is required.");
  const digest = createHash("sha256").update(token).digest();
  let found: string | undefined;
  for (const key of keys) {
    if (
      /^[0-9a-f]{64}$/i.test(key.digest) &&
      timingSafeEqual(digest, Buffer.from(key.digest, "hex"))
    )
      found = key.digest;
  }
  if (!found)
    throw problem("UNAUTHORIZED", 401, "A valid local bearer key is required.");
  return found;
}
class RateWindow {
  private epoch = -1;
  private total = 0;
  private counts = new Map<string, number>();
  private tick() {
    const epoch = Math.floor(performance.now() / 60_000);
    if (this.epoch !== epoch) {
      this.epoch = epoch;
      this.total = 0;
      this.counts.clear();
    }
  }
  takeGlobal(limit: number) {
    this.tick();
    if (this.total >= limit) throw rateError();
    this.total++;
  }
  takeKey(id: string, limit: number) {
    this.tick();
    const count = this.counts.get(id) ?? 0;
    if (count >= limit) throw rateError();
    this.counts.set(id, count + 1);
  }
}
class Gate {
  private running = 0;
  private queue: Array<() => void> = [];
  constructor(
    private capacity: number,
    private depth: number,
  ) {}
  async enter(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    const release = () => {
      const next = this.queue.shift();
      if (next) next();
      else this.running--;
    };
    if (this.running < this.capacity) {
      this.running++;
      return release;
    }
    if (this.queue.length >= this.depth) throw overloaded();
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener("abort", abort);
        resolve(release);
      };
      const abort = () => {
        const index = this.queue.indexOf(grant);
        if (index >= 0) this.queue.splice(index, 1);
        reject(signal.reason);
      };
      this.queue.push(grant);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
}

export async function startGateway(
  config: Config,
  options: {
    getKeys?: () => Promise<KeyRecord[]>;
    onDiagnostic?: (event: {
      code: string;
      request_id: string;
      status: number;
    }) => void;
  } = {},
): Promise<{ server: Server; baseUrl: string; close: () => Promise<void> }> {
  const { limits } = config;
  const rates = new RateWindow();
  const gate = new Gate(limits.concurrency, limits.queueDepth);
  const active = new Set<AbortController>();
  const aliases = new Map(Object.entries(config.aliases));
  const allowedOrigins = new Set(config.allowedOrigins);
  const allowedHosts = new Set(
    config.allowedHosts.map((host) => host.toLowerCase()),
  );
  const listenerHost = config.host.includes(":")
    ? "[" + config.host + "]"
    : config.host;
  let listenerPort = config.port;
  let stopping = false;
  const server = createServer(
    {
      headersTimeout: Math.min(limits.timeoutMs, 10_000),
      requestTimeout: limits.timeoutMs,
      keepAliveTimeout: 5000,
      maxHeaderSize: 8192,
      connectionsCheckingInterval: 1000,
    },
    (req, res) => void handle(req, res),
  );
  server.maxConnections = 256;
  server.on("checkContinue", (_req, res) => {
    res.setHeader("Connection", "close");
    json(
      res,
      417,
      errorPayload(
        problem("EXPECTATION_FAILED", 417, "Send JSON without Expect."),
        randomUUID(),
      ),
    );
  });
  server.on("upgrade", (_req, socket) => socket.destroy());
  server.on("connect", (_req, socket) => socket.destroy());
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const requestId = randomUUID();
    const controller = new AbortController();
    const { signal } = controller;
    let upstream = false;
    const timer = setTimeout(
      () =>
        controller.abort(
          upstream
            ? problem(
                "UPSTREAM_TIMEOUT",
                504,
                "Upstream response timed out. Check that the selected model is loaded and responsive.",
              )
            : timeout(),
        ),
      limits.timeoutMs,
    ).unref();
    active.add(controller);
    const clientClosed = () => {
      if (!res.writableFinished)
        controller.abort(
          problem("CLIENT_CLOSED", 499, "The client disconnected."),
        );
    };
    req.on("error", clientClosed).once("aborted", clientClosed);
    res.on("error", clientClosed).once("close", clientClosed);
    res.setHeader("X-Request-Id", requestId);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    let release: (() => void) | undefined;
    let sse = false;
    let maxRemaining = limits.streamBytes;
    try {
      if (stopping) throw closing();
      const host = header(req, "host")?.toLowerCase();
      const name = host?.replace(/:\d+$/, "");
      const listenerAuthority = listenerHost.toLowerCase() + ":" + listenerPort;
      const implicit =
        (config.host === "127.0.0.1" || config.host === "::1") &&
        (host === listenerAuthority ||
          (listenerPort === 80 && host === listenerHost));
      if (
        !host ||
        (!implicit &&
          !allowedHosts.has(host) &&
          !(
            name &&
            host === name + ":" + listenerPort &&
            allowedHosts.has(name)
          ))
      ) {
        throw problem(
          "HOST_NOT_ALLOWED",
          403,
          "The request host is not allowed.",
        );
      }
      const origin = header(req, "origin");
      if (origin !== undefined) {
        if (!allowedOrigins.has(origin))
          throw problem(
            "ORIGIN_NOT_ALLOWED",
            403,
            "The request origin is not allowed.",
          );
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }
      const path = req.url;
      const method = req.method;
      if (path === "/healthz" && method === "GET")
        return json(res, 200, { ok: true });
      if (path !== "/v1/models" && path !== "/v1/chat/completions")
        throw problem("NOT_FOUND", 404, "The endpoint does not exist.");
      const expected = path === "/v1/models" ? "GET" : "POST";
      rates.takeGlobal(limits.requestsPerMinute);
      if (method === "OPTIONS" && origin !== undefined) {
        const requested =
          header(req, "access-control-request-headers")
            ?.toLowerCase()
            .split(",")
            .map((s) => s.trim()) ?? [];
        if (
          header(req, "access-control-request-method") !== expected ||
          requested.some((h) => !["authorization", "content-type"].includes(h))
        )
          throw problem(
            "PREFLIGHT_DENIED",
            403,
            "The preflight is not allowed.",
          );
        res.writeHead(204, {
          "Access-Control-Allow-Methods": expected,
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
        });
        res.end();
        return;
      }
      if (method !== expected) {
        res.setHeader("Allow", expected);
        throw problem(
          "METHOD_NOT_ALLOWED",
          405,
          "The method is not allowed for this endpoint.",
        );
      }
      const keys = options.getKeys ? await options.getKeys() : config.keys;
      signal.throwIfAborted();
      const id = auth(req, keys);
      rates.takeKey(id, limits.keyRequestsPerMinute);
      if (path === "/v1/models") {
        const data = [...aliases.keys()].sort().map((alias) => ({
          id: alias,
          object: "model",
          created: 0,
          owned_by: "localapi",
        }));
        return json(res, 200, { object: "list", data }, limits.streamBytes);
      }
      release = await gate.enter(signal);
      signal.throwIfAborted();
      const { alias, input } = parseChat(
        await boundedBody(req, limits.bodyBytes, signal),
        limits,
      );
      const target = aliases.get(alias);
      if (!target)
        throw problem(
          "MODEL_NOT_FOUND",
          404,
          "The requested model alias does not exist.",
        );
      const meta = {
        id: "chatcmpl-" + requestId,
        created: Math.floor(Date.now() / 1000),
        model: alias,
      };
      upstream = true;
      if (!input.stream) {
        const result = await chat(target, input, signal);
        signal.throwIfAborted();
        const body = {
          ...meta,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: result.content },
              finish_reason: result.finishReason,
            },
          ],
          ...(result.usage ? { usage: result.usage } : {}),
        };
        return json(res, 200, body, limits.streamBytes);
      }
      function chunk(
        delta: { role?: "assistant"; content?: string },
        finish: string | null,
      ) {
        return (
          "data: " +
          JSON.stringify({
            ...meta,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          "\n\n"
        );
      }
      async function event(frame: string) {
        maxRemaining -= Buffer.byteLength(frame);
        if (maxRemaining < 0)
          throw problem(
            "RESPONSE_TOO_LARGE",
            502,
            "The response exceeded the size limit.",
          );
        if (!sse) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store, no-transform",
            "X-Accel-Buffering": "no",
          });
          sse = true;
        }
        await writeEvent(res, frame, signal);
      }
      let started = false;
      let finish: string | undefined;
      for await (const part of streamChat(
        target,
        input,
        signal,
        limits.streamBytes,
      )) {
        if (!started) {
          await event(chunk({ role: "assistant" }, null));
          started = true;
        }
        if (part.content) await event(chunk({ content: part.content }, null));
        if (part.finishReason) finish = part.finishReason;
      }
      if (!started || !finish)
        throw problem(
          "UPSTREAM_PROTOCOL",
          502,
          "The upstream stream ended before completion.",
        );
      const final = chunk({}, finish) + "data: [DONE]\n\n";
      await event(final);
      res.end();
    } catch (unknownError) {
      const cause = signal.aborted ? signal.reason : unknownError;
      const err =
        cause instanceof GatewayError
          ? cause
          : problem(
              "INTERNAL_ERROR",
              500,
              "The gateway could not complete the request.",
            );
      try {
        options.onDiagnostic?.({
          code: err.code,
          request_id: requestId,
          status: err.status,
        });
      } catch {
        /* diagnostics cannot fail a request */
      }
      if (res.destroyed || res.writableEnded || err.code === "CLIENT_CLOSED")
        return;
      if (sse) {
        const frame =
          "data: " + JSON.stringify(errorPayload(err, requestId)) + "\n\n";
        const terminal =
          Buffer.byteLength(frame) <= maxRemaining ? frame : undefined;
        const finalDeadline = setTimeout(() => res.destroy(), 250).unref();
        res
          .once("finish", () => clearTimeout(finalDeadline))
          .once("close", () => clearTimeout(finalDeadline));
        res.end(terminal);
      } else {
        if (!req.complete) res.setHeader("Connection", "close");
        if (err.status === 401) res.setHeader("WWW-Authenticate", "Bearer");
        if (err.status === 429) res.setHeader("Retry-After", "60");
        json(res, err.status, errorPayload(err, requestId));
      }
    } finally {
      clearTimeout(timer);
      active.delete(controller);
      release?.();
    }
  }
  const listening = once(server, "listening");
  server.listen(config.port, config.host);
  await listening;
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Gateway expected a TCP listener.");
  listenerPort = address.port;
  let stop: Promise<void> | undefined;
  function close() {
    return (stop ??= new Promise<void>((resolve, reject) => {
      stopping = true;
      const timer = setTimeout(
        () => {
          for (const controller of active) controller.abort(closing());
          server.closeAllConnections();
        },
        Math.min(limits.timeoutMs, 5000),
      ).unref();
      server.close((error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      });
      server.closeIdleConnections();
    }));
  }
  return {
    server,
    baseUrl: "http://" + listenerHost + ":" + listenerPort + "/v1",
    close,
  };
}
