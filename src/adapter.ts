import {
  GatewayError,
  type ChatInput,
  type Target,
  type ChatResult,
  type StreamPart,
} from "./types.js";
export interface UpstreamAdapter {
  discoverModels?: typeof discoverModels;
  verify: typeof verify;
  chat: typeof chat;
  streamChat: typeof streamChat;
}
const protocol = () =>
  new GatewayError(
    "UPSTREAM_PROTOCOL",
    502,
    "Upstream returned an invalid or unsupported response. Check its OpenAI-compatible chat API.",
  );
const timeout = () =>
  new GatewayError(
    "UPSTREAM_TIMEOUT",
    504,
    "Upstream request timed out. Check that the selected model is loaded and responsive.",
  );
const auth = () =>
  new GatewayError(
    "UPSTREAM_AUTH",
    502,
    "Upstream authentication failed or its configured credential is missing. Check the upstream credential variable.",
  );
const unreachable = () =>
  new GatewayError(
    "UPSTREAM_UNREACHABLE",
    502,
    "Upstream server is unavailable. Check that it is running and reachable from the gateway.",
  );
const invalid = () =>
  new GatewayError(
    "INVALID_BASE_URL",
    400,
    "Use an absolute HTTP(S) API base URL without credentials, query, or fragment.",
  );
const object = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x);
const parse = (s: string): unknown => {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    throw protocol();
  }
};
export function validateBaseUrl(raw: string): string {
  if (
    typeof raw !== "string" ||
    raw.length > 2048 ||
    !/^https?:\/\/[^/]/i.test(raw) ||
    /[\s\\?#%\u0000-\u001f\u007f]/.test(raw) ||
    /^https?:\/\/[^/]*@/i.test(raw) ||
    /(?:^|\/)\.{1,2}(?:\/|$)/.test(raw)
  )
    throw invalid();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  const authority = raw.slice(raw.indexOf("://") + 3).split("/")[0]!;
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    !(
      /^[a-z0-9.-]+(?::[0-9]{1,5})?$/i.test(authority) ||
      /^\[[a-f0-9:.]+\](?::[0-9]{1,5})?$/i.test(authority)
    )
  )
    throw invalid();
  if (
    !authority.startsWith("[") &&
    authority.split(":")[0]!.toLowerCase() !== url.hostname.toLowerCase()
  )
    throw invalid();
  return url.href.replace(/\/+$/, "");
}
async function request(
  t: Target,
  path: "/models" | "/chat/completions",
  signal: AbortSignal,
  body?: object,
  accept = "application/json",
): Promise<Response> {
  const url = validateBaseUrl(t.baseUrl) + path;
  const headers: Record<string, string> = { accept };
  if (body) headers["content-type"] = "application/json";
  if (t.credentialEnv !== undefined) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(t.credentialEnv) ||
      /^LOCALAPI_(?:API_KEY|BASE_URL|MODEL)$/i.test(t.credentialEnv)
    )
      throw auth();
    const key = process.env[t.credentialEnv];
    if (
      !key ||
      !/^[\x21-\x7e]{1,4096}$/.test(key) ||
      key.startsWith("lap_") ||
      key.startsWith("localapi_")
    )
      throw auth();
    headers.authorization = "Bearer " + key;
  }
  let res: Response;
  try {
    res = await fetch(url, {
      headers,
      signal,
      redirect: "manual",
      method: body ? "POST" : "GET",
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw signal.aborted ? timeout() : unreachable();
  }
  if (res.ok) return res;
  if (
    (res.status === 404 || res.status === 400) &&
    path === "/chat/completions"
  ) {
    let data: unknown;
    try {
      data = await json(res, 16 * 1024, signal);
    } catch {
      if (signal.aborted) throw timeout();
    }
    const error = object(data) && object(data.error) ? data.error : null;
    if (
      error?.code === "model_not_found" ||
      error?.code === "model_not_loaded" ||
      error?.param === "model"
    )
      throw new GatewayError(
        "UPSTREAM_MODEL",
        502,
        "Configured upstream model is unavailable. Verify the model ID and load it in the runtime.",
      );
    throw new GatewayError(
      "UPSTREAM_CHAT_REJECTED",
      502,
      "Upstream rejected the chat request. Check the API base, loaded model ID, and runtime logs.",
    );
  }
  void res.body?.cancel().catch(() => undefined);
  if (res.status === 401 || res.status === 403) throw auth();
  if (res.status === 408 || res.status === 504) throw timeout();
  if (res.status >= 500)
    throw new GatewayError(
      "UPSTREAM_FAILED",
      502,
      "Upstream returned a server error. Check runtime health and logs.",
    );
  if (res.status >= 300 && res.status < 400)
    throw new GatewayError(
      "UPSTREAM_REDIRECT",
      502,
      "Upstream attempted a redirect. Configure the final API base URL.",
    );
  throw protocol();
}
async function* chunks(
  res: Response,
  max: number,
  signal: AbortSignal,
): AsyncGenerator<string> {
  if (!res.body || !Number.isSafeInteger(max) || max < 1) throw protocol();
  const reader = res.body.getReader(),
    decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0,
    ended = false;
  try {
    while (true) {
      if (signal.aborted) throw timeout();
      const { done, value } = await reader.read();
      if (done) {
        ended = true;
        const rest = decoder.decode();
        if (rest) yield rest;
        return;
      }
      size += value.byteLength;
      if (size > max)
        throw new GatewayError(
          "RESPONSE_TOO_LARGE",
          502,
          "The upstream response exceeded the size limit.",
        );
      yield decoder.decode(value, { stream: true });
    }
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    throw signal.aborted ? timeout() : protocol();
  } finally {
    if (!ended) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
async function json(
  res: Response,
  limit: number,
  signal: AbortSignal,
): Promise<unknown> {
  let raw = "";
  for await (const s of chunks(res, limit, signal)) raw += s;
  return parse(raw);
}
export async function discoverModels(
  t: Target,
  signal: AbortSignal,
): Promise<string[]> {
  const x = await json(
    await request(t, "/models", signal),
    1024 * 1024,
    signal,
  );
  if (!object(x) || !Array.isArray(x.data) || x.data.length > 4096)
    throw protocol();
  const ids = new Set<string>();
  for (const m of x.data) {
    if (
      !object(m) ||
      typeof m.id !== "string" ||
      !m.id.trim() ||
      m.id.length > 512 ||
      /[\u0000-\u001f\u007f]/.test(m.id)
    )
      throw protocol();
    ids.add(m.id);
  }
  return [...ids];
}
const payload = (t: Target, i: ChatInput, stream: boolean) => ({
  model: t.model,
  messages: i.messages.map(({ role, content }) => ({ role, content })),
  stream,
  ...(i.max_tokens === undefined ? {} : { max_tokens: i.max_tokens }),
  ...(i.temperature === undefined ? {} : { temperature: i.temperature }),
});
function finish(v: unknown): ChatResult["finishReason"] {
  if (v === "stop" || v === "length" || v === "content_filter") return v;
  throw protocol();
}
function usage(v: unknown): ChatResult["usage"] {
  if (!object(v)) return undefined;
  const { prompt_tokens, completion_tokens, total_tokens } = v;
  const ok = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  return ok(prompt_tokens) && ok(completion_tokens) && ok(total_tokens)
    ? { prompt_tokens, completion_tokens, total_tokens }
    : undefined;
}
export async function chat(
  t: Target,
  i: ChatInput,
  signal: AbortSignal,
): Promise<ChatResult> {
  const x = await json(
    await request(t, "/chat/completions", signal, payload(t, i, false)),
    4 * 1024 * 1024,
    signal,
  );
  if (!object(x) || !Array.isArray(x.choices) || x.choices.length !== 1)
    throw protocol();
  const c: unknown = x.choices[0];
  if (
    !object(c) ||
    !object(c.message) ||
    (c.message.role !== undefined && c.message.role !== "assistant") ||
    typeof c.message.content !== "string" ||
    c.message.tool_calls != null ||
    c.message.function_call != null
  )
    throw protocol();
  const u = usage(x.usage);
  return {
    content: c.message.content,
    finishReason: finish(c.finish_reason),
    ...(u ? { usage: u } : {}),
  };
}
export async function verify(t: Target, signal: AbortSignal): Promise<void> {
  const result = await chat(
    t,
    {
      messages: [
        { role: "user", content: "Reply with the single word hello." },
      ],
      stream: false,
      max_tokens: 32,
    },
    signal,
  );
  if (!result.content.trim()) throw protocol();
}
async function* sse(
  res: Response,
  max: number,
  signal: AbortSignal,
): AsyncGenerator<string> {
  let carry = "",
    prevCR = false,
    fields: string[] = [],
    size = 0;
  for await (let chunk of chunks(res, max, signal)) {
    if (!chunk) continue;
    if (prevCR && chunk.startsWith("\n")) chunk = chunk.slice(1);
    prevCR = chunk.endsWith("\r");
    const lines = (carry + chunk).split(/\r\n|\r|\n/);
    carry = lines.pop() ?? "";
    if (carry.length > 1024 * 1024) throw protocol();
    for (const line of lines) {
      if (!line) {
        if (fields.length) yield fields.join("\n");
        fields = [];
        size = 0;
      } else if (line === "data" || line.startsWith("data:")) {
        const data = line.slice(5).replace(/^ /, "");
        size += data.length + 1;
        if (size > 1024 * 1024) throw protocol();
        fields.push(data);
      }
    }
  }
  if (carry || fields.length) throw protocol();
}
export async function* streamChat(
  t: Target,
  i: ChatInput,
  signal: AbortSignal,
  max: number,
): AsyncGenerator<StreamPart> {
  const r = await request(
    t,
    "/chat/completions",
    signal,
    payload(t, i, true),
    "text/event-stream",
  );
  if (
    !/^text\/event-stream(?:\s*;|$)/i.test(r.headers.get("content-type") ?? "")
  ) {
    void r.body?.cancel().catch(() => undefined);
    throw protocol();
  }
  let reason: ChatResult["finishReason"] | undefined;
  for await (const data of sse(r, max, signal)) {
    if (data.trim() === "[DONE]") {
      if (!reason) throw protocol();
      yield { finishReason: reason };
      return;
    }
    const x = parse(data);
    if (!object(x) || x.error != null || !Array.isArray(x.choices))
      throw protocol();
    if (!x.choices.length) continue;
    if (x.choices.length !== 1 || reason) throw protocol();
    const c: unknown = x.choices[0];
    if (!object(c) || !object(c.delta)) throw protocol();
    const { role, content } = c.delta;
    if (
      (role !== undefined && role !== "assistant") ||
      (content != null && typeof content !== "string") ||
      c.delta.tool_calls != null ||
      c.delta.function_call != null
    )
      throw protocol();
    if (c.finish_reason != null) reason = finish(c.finish_reason);
    if (role === "assistant" || typeof content === "string")
      yield {
        ...(role === "assistant" ? { role } : {}),
        ...(typeof content === "string" ? { content } : {}),
      };
  }
  throw protocol();
}
export const openAICompatibleAdapter: UpstreamAdapter = {
  verify,
  discoverModels,
  chat,
  streamChat,
};
