export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LIMIT = 16 * 1024;
const loopback = new Set(["127.0.0.1", "[::1]"]);
function localHttpUrl(value) {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    !loopback.has(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Expected a loopback HTTP URL");
  }
  return url;
}
function error(status, message) {
  return Response.json(
    { error: message },
    { status, headers: { "cache-control": "no-store" } },
  );
}
async function boundedJSON(request) {
  const size = request.headers.get("content-length");
  if (size !== null && Number(size) > LIMIT) throw new RangeError();
  if (!request.body) throw new SyntaxError();
  const reader = request.body.getReader();
  const bytes = new Uint8Array(LIMIT);
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.byteLength > LIMIT) {
        void reader.cancel().catch(() => {});
        throw new RangeError();
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
  );
}

export async function HEAD() {
  return new Response(null, { status: 405 });
}

export async function POST(request) {
  let origin;
  try {
    const url = localHttpUrl(
      process.env.LOCALAPI_DEMO_ORIGIN || "http://127.0.0.1:3000",
    );
    if (url.pathname !== "/") throw new Error();
    origin = url;
  } catch {
    return error(500, "Demo origin is not configured correctly.");
  }
  if (
    request.headers.get("host") !== origin.host ||
    request.headers.get("origin") !== origin.origin ||
    (request.headers.has("sec-fetch-site") &&
      request.headers.get("sec-fetch-site") !== "same-origin")
  ) {
    return error(
      403,
      "Only the same-origin loopback demo can call this route.",
    );
  }
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  ) {
    return error(415, "Expected application/json.");
  }
  let payload;
  try {
    payload = await boundedJSON(request);
  } catch (err) {
    return err instanceof RangeError
      ? error(413, "Request is too large.")
      : error(400, "Invalid JSON.");
  }
  if (
    !payload ||
    typeof payload.prompt !== "string" ||
    !payload.prompt.trim() ||
    payload.prompt.length > 4000
  ) {
    return error(400, "Enter a prompt between 1 and 4,000 characters.");
  }
  const key = process.env.LOCALAPI_API_KEY;
  if (!key)
    return error(503, "Set LOCALAPI_API_KEY in the demo server environment.");
  try {
    const gateway = localHttpUrl(
      process.env.LOCALAPI_BASE_URL || "http://127.0.0.1:8787/v1",
    );
    const endpoint = new URL(gateway);
    endpoint.pathname =
      gateway.pathname.replace(/\/$/, "") + "/chat/completions";
    const upstream = await fetch(endpoint, {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(90_000)]),
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        model: process.env.LOCALAPI_MODEL || "local-chat",
        stream: true,
        messages: [{ role: "user", content: payload.prompt.trim() }],
      }),
    });
    if (
      !upstream.ok ||
      !upstream.body ||
      upstream.headers
        .get("content-type")
        ?.split(";", 1)[0]
        .trim()
        .toLowerCase() !== "text/event-stream"
    ) {
      void upstream.body?.cancel().catch(() => {});
      return error(
        502,
        "LocalAPI rejected the request or did not return a stream.",
      );
    }
    return new Response(upstream.body, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store, no-transform",
        "x-accel-buffering": "no",
      },
    });
  } catch {
    return error(
      502,
      "Could not reach LocalAPI. Check that the gateway is running.",
    );
  }
}
