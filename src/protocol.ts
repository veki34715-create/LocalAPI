import type { IncomingMessage, ServerResponse } from "node:http";
import {
  GatewayError,
  type ChatInput,
  type ChatMessage,
  type Limits,
} from "./types.ts";
export const problem = (code: string, status: number, message: string) =>
  new GatewayError(code, status, message);
export function errorPayload(err: GatewayError, requestId: string) {
  const type =
    err.status === 401
      ? "authentication_error"
      : err.status === 429
        ? "rate_limit_error"
        : err.status >= 500
          ? "server_error"
          : "invalid_request_error";
  return {
    error: { code: err.code, message: err.message, type },
    request_id: requestId,
  };
}
export function json(
  res: ServerResponse,
  status: number,
  data: unknown,
  maxBytes = Infinity,
): void {
  const body = JSON.stringify(data),
    bytes = Buffer.byteLength(body);
  if (bytes > maxBytes)
    throw problem(
      "RESPONSE_TOO_LARGE",
      502,
      "The response exceeded the size limit.",
    );
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": bytes,
  });
  res.end(body);
}
export function boundedBody(
  req: IncomingMessage,
  max: number,
  signal: AbortSignal,
): Promise<unknown> {
  const type = req.headers["content-type"]?.trim();
  if (
    !type ||
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(
      type,
    ) ||
    (req.headers["content-encoding"] &&
      req.headers["content-encoding"] !== "identity")
  ) {
    throw problem(
      "UNSUPPORTED_MEDIA_TYPE",
      415,
      "Use an uncompressed UTF-8 application/json body.",
    );
  }
  const tooLarge = () =>
    problem("BODY_TOO_LARGE", 413, "The request body exceeded the size limit.");
  if (Number(req.headers["content-length"]) > max) throw tooLarge();
  return new Promise((resolve, reject) => {
    let count = 0;
    const chunks: Buffer[] = [];
    function clean() {
      req.off("data", onData).off("end", onEnd).off("error", onError);
      signal.removeEventListener("abort", onAbort);
    }
    function fail(err: unknown) {
      req.pause();
      clean();
      reject(err);
    }
    function onAbort() {
      fail(signal.reason);
    }
    function onError() {
      fail(problem("INVALID_BODY", 400, "Could not read the request body."));
    }
    function onData(chunk: Buffer) {
      count += chunk.length;
      if (count > max) return fail(tooLarge());
      chunks.push(chunk);
    }
    function onEnd() {
      clean();
      try {
        resolve(
          JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(
              Buffer.concat(chunks, count),
            ),
          ),
        );
      } catch {
        reject(
          problem(
            "INVALID_JSON",
            400,
            "The request body is not valid UTF-8 JSON.",
          ),
        );
      }
    }
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("end", onEnd).on("error", onError).on("data", onData);
  });
}
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
export function parseChat(
  value: unknown,
  limits: Limits,
): { alias: string; input: ChatInput } {
  const invalid = () =>
    problem(
      "INVALID_REQUEST",
      400,
      "Expected a model alias and text-only messages with supported parameters.",
    );
  const obj = asRecord(value);
  if (
    !obj ||
    Object.keys(obj).some(
      (k) =>
        !["model", "messages", "stream", "max_tokens", "temperature"].includes(
          k,
        ),
    )
  )
    throw invalid();
  const { model, messages, stream, max_tokens, temperature } = obj;
  if (
    typeof model !== "string" ||
    !model ||
    model.length > 128 ||
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > limits.messageCount ||
    (stream !== undefined && typeof stream !== "boolean") ||
    (max_tokens !== undefined &&
      (typeof max_tokens !== "number" ||
        !Number.isSafeInteger(max_tokens) ||
        max_tokens < 1 ||
        max_tokens > limits.maxTokens)) ||
    (temperature !== undefined &&
      (typeof temperature !== "number" ||
        !Number.isFinite(temperature) ||
        temperature < 0 ||
        temperature > 2))
  )
    throw invalid();
  const input: ChatInput = {
    messages: [],
    stream: stream === true,
    max_tokens: typeof max_tokens === "number" ? max_tokens : limits.maxTokens,
  };
  if (typeof temperature === "number") input.temperature = temperature;
  for (const raw of messages) {
    const message = asRecord(raw);
    if (!message || Object.keys(message).length !== 2) throw invalid();
    const { role, content } = message;
    if (
      (role !== "system" && role !== "user" && role !== "assistant") ||
      typeof content !== "string" ||
      content.length > limits.messageChars
    )
      throw invalid();
    const parsed: ChatMessage = { role, content };
    input.messages.push(parsed);
  }
  return { alias: model, input };
}
export async function writeEvent(
  res: ServerResponse,
  body: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (res.destroyed || res.writableEnded)
    throw problem("CLIENT_CLOSED", 499, "The client disconnected.");
  if (res.write(body)) return;
  await new Promise<void>((resolve, reject) => {
    function cleanup() {
      res.off("drain", onDrain).off("close", onClose).off("error", onClose);
      signal.removeEventListener("abort", onAbort);
    }
    function onDrain() {
      cleanup();
      resolve();
    }
    function onClose() {
      cleanup();
      reject(problem("CLIENT_CLOSED", 499, "The client disconnected."));
    }
    function onAbort() {
      cleanup();
      reject(signal.reason);
    }
    res.once("drain", onDrain).once("close", onClose).once("error", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else if (res.destroyed) onClose();
  });
}
