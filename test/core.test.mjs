import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { parseEnv } from "node:util";
import { startFixture } from "./fixture.mjs";
import { startGateway } from "../dist/gateway.js";
import { defaultLimits } from "../dist/config.js";
import { validateBaseUrl } from "../dist/adapter.js";
const execute = promisify(execFile);
const key = "lap_" + randomBytes(32).toString("base64url");
const digest = createHash("sha256").update(key).digest("hex");
const alias = "local-chat";
function gateway(fixture, extra = {}) {
  const { limits = {}, config = {}, ...options } = extra;
  return startGateway(
    {
      host: "127.0.0.1",
      port: 0,
      aliases: { [alias]: { baseUrl: fixture.baseUrl, model: "fixture" } },
      keys: [{ id: "sample-id", label: "Fixture", digest }],
      allowedHosts: [],
      allowedOrigins: [],
      limits: { ...defaultLimits, ...limits },
      ...config,
    },
    options,
  );
}
function get(base, path = "/models", headers = {}) {
  return fetch(base + path, {
    headers: { authorization: "Bearer " + key, ...headers },
  });
}
function post(
  base,
  content = "Hi",
  { stream = false, extra = {}, headers = {}, signal } = {},
) {
  return fetch(base + "/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer " + key,
      "content-type": "application/json",
      connection: "close",
      ...headers,
    },
    body: JSON.stringify({
      model: alias,
      messages: [{ role: "user", content }],
      stream,
      ...extra,
    }),
    signal,
  });
}
async function error(response, status, code) {
  assert.equal(response.status, status);
  const x = await response.json();
  if (code) assert.equal(x.error.code, code);
  assert.match(x.request_id, /^[0-9a-f-]{36}$/);
  return x;
}
function rawStatus(url, headers) {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}
async function freePort() {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}
const cliPath = new URL("../dist/cli.js", import.meta.url);
const cli = (...args) =>
  execute(
    process.execPath,
    [
      "--",
      decodeURIComponent(cliPath.pathname).replace(/^\/(?=[A-Za-z]:)/, ""),
      ...args,
    ],
    { timeout: 10000 },
  );
async function ready(base, child) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (child.exitCode !== null)
      throw new Error("LocalAPI exited before listening");
    try {
      const r = await fetch(new URL("/healthz", base));
      if (r.ok) {
        await r.text();
        return;
      }
    } catch {}
    await sleep(20);
  }
  assert.fail("LocalAPI did not start");
}
async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill();
  await exit;
}
const cliFile = decodeURIComponent(cliPath.pathname).replace(
  /^\/(?=[A-Za-z]:)/,
  "",
);

test("loopback, minimal health, authenticated aliases, strict fields, headers and bounded body", async (t) => {
  const f = await startFixture();
  t.after(f.close);
  const g = await gateway(f, {
    config: { allowedOrigins: ["http://127.0.0.1:3000"] },
  });
  t.after(g.close);
  assert.equal(g.server.address().address, "127.0.0.1");
  assert.deepEqual(await (await fetch(new URL("/healthz", g.baseUrl))).json(), {
    ok: true,
  });
  await error(await fetch(g.baseUrl + "/models"), 401, "UNAUTHORIZED");
  await error(
    await get(g.baseUrl, "/models", { authorization: "Bearer wrong" }),
    401,
    "UNAUTHORIZED",
  );
  assert.deepEqual(
    (await (await get(g.baseUrl)).json()).data.map((x) => x.id),
    [alias],
  );
  assert.equal(
    await rawStatus(g.baseUrl + "/models", {
      Host: "other.invalid",
      Authorization: "Bearer " + key,
    }),
    403,
  );
  await error(
    await get(g.baseUrl, "/models", { origin: "http://other.invalid" }),
    403,
    "ORIGIN_NOT_ALLOWED",
  );
  const cors = await fetch(g.baseUrl + "/chat/completions", {
    method: "OPTIONS",
    headers: {
      origin: "http://127.0.0.1:3000",
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization,content-type",
    },
  });
  assert.equal(cors.status, 204);
  assert.equal(
    cors.headers.get("access-control-allow-origin"),
    "http://127.0.0.1:3000",
  );
  for (const extra of [
    { tools: [] },
    { base_url: "http://localhost" },
    { model: "unknown-alias" },
    { messages: [{ role: "user", content: [] }] },
  ]) {
    const r = await post(g.baseUrl, "Hi", { extra });
    assert.ok([400, 404].includes(r.status));
    await r.text();
  }
  await error(await post(g.baseUrl, "x".repeat(70_000)), 413, "BODY_TOO_LARGE");
  assert.equal(f.requests.length, 0);
  const r = await post(g.baseUrl, "Hi", {
    headers: {
      cookie: "ignored",
      "x-forwarded-host": "other.invalid",
      "x-forwarded-user": "other-user",
    },
  });
  assert.equal(r.status, 200);
  assert.equal(
    (await r.json()).choices[0].message.content,
    "Fixture says hello.",
  );
  const log = f.requests[0];
  assert.equal(log.path, "/v1/chat/completions");
  assert.equal(log.body.model, "fixture");
  for (const h of [
    "authorization",
    "cookie",
    "x-forwarded-host",
    "x-forwarded-user",
  ])
    assert.equal(log.headers[h], undefined);
});

test("operator upstream credential isolation, response validation, and no redirect", async (t) => {
  const upstreamSecret = "fixture-only-" + randomBytes(12).toString("hex");
  process.env.TEST_LOCALAPI_UPSTREAM_AUTH = upstreamSecret;
  t.after(() => delete process.env.TEST_LOCALAPI_UPSTREAM_AUTH);
  const f = await startFixture({ auth: upstreamSecret });
  t.after(f.close);
  const g = await gateway(f, {
    config: {
      aliases: {
        [alias]: {
          model: "fixture",
          baseUrl: f.baseUrl,
          credentialEnv: "TEST_LOCALAPI_UPSTREAM_AUTH",
        },
      },
    },
  });
  t.after(g.close);
  assert.equal((await post(g.baseUrl)).status, 200);
  assert.equal(f.requests[0].headers.authorization, "Bearer " + upstreamSecret);
  for (const [prompt, code] of [
    ["Fixture upstream error", "UPSTREAM_FAILED"],
    ["Fixture malformed JSON", "UPSTREAM_PROTOCOL"],
  ]) {
    const x = await error(await post(g.baseUrl, prompt), 502, code);
    assert.doesNotMatch(
      JSON.stringify(x),
      /fixture upstream secret|fixture-only-|lap_/i,
    );
  }
  const f2 = await startFixture({ redirect: f.baseUrl + "/chat/completions" });
  t.after(f2.close);
  const g2 = await gateway(f2);
  t.after(g2.close);
  const prior = f.requests.length;
  await error(await post(g2.baseUrl), 502, "UPSTREAM_REDIRECT");
  assert.equal(f.requests.length, prior);
  for (const v of [
    "https://user:pass@example.com/v1",
    "http://127.1/v1",
    "http://0177.0.0.1/v1",
    "http://127.0.0.1/a/../v1",
    "file:///tmp/a",
    "http://127.0.0.1/v1#",
    "http://127.0.0.1/%2e/v1",
  ]) {
    assert.throws(() => validateBaseUrl(v), { code: "INVALID_BASE_URL" });
  }
});

test("per-key and global rate limits", async (t) => {
  const f = await startFixture();
  t.after(f.close);
  const g = await gateway(f, {
    limits: { keyRequestsPerMinute: 1, requestsPerMinute: 3 },
  });
  t.after(g.close);
  for (let i = 0; i < 2; i++)
    await error(
      await get(g.baseUrl, "/models", { authorization: "Bearer wrong" }),
      401,
      "UNAUTHORIZED",
    );
  assert.equal((await get(g.baseUrl)).status, 200);
  await error(await get(g.baseUrl), 429, "RATE_LIMITED");
  const g2 = await gateway(f, {
    limits: { keyRequestsPerMinute: 1, requestsPerMinute: 99 },
  });
  t.after(g2.close);
  assert.equal((await get(g2.baseUrl)).status, 200);
  await error(await get(g2.baseUrl), 429, "RATE_LIMITED");
});

test("concurrency, stream failure, timeout, cancellation and slot release", async (t) => {
  const f = await startFixture();
  t.after(f.close);
  const g = await gateway(f, {
    limits: {
      concurrency: 1,
      queueDepth: 0,
      timeoutMs: 800,
      streamBytes: 64 * 1024,
    },
  });
  t.after(g.close);
  const c = new AbortController();
  const stalled = await post(g.baseUrl, "Fixture stall", {
    stream: true,
    signal: c.signal,
  }).catch((e) => {
    throw new Error("initial stall", { cause: e });
  });
  assert.equal(stalled.status, 200);
  assert.match(
    new TextDecoder().decode((await stalled.body.getReader().read()).value),
    /assistant/,
  );
  await error(
    await post(g.baseUrl).catch((e) => {
      throw new Error("queue saturation", { cause: e });
    }),
    503,
    "QUEUE_FULL",
  );
  c.abort();
  for (let i = 0; i < 20 && f.cancelled < 1; i++) await sleep(20);
  assert.ok(f.cancelled > 0, "client abort must close upstream");
  for (let i = 0; i < 20; i++) {
    const r = await post(g.baseUrl).catch((e) => {
      throw new Error("slot recovery", { cause: e });
    });
    await r.text();
    if (r.ok) break;
    assert.equal(r.status, 503);
    assert.ok(i < 19, "request slot must be released");
    await sleep(25);
  }
  for (const [prompt, code] of [
    ["Fixture malformed stream", "UPSTREAM_PROTOCOL"],
    ["Fixture truncated stream", "UPSTREAM_PROTOCOL"],
    ["Fixture stall", "UPSTREAM_TIMEOUT"],
  ]) {
    const r = await post(g.baseUrl, prompt, { stream: true }).catch((e) => {
      throw new Error(prompt, { cause: e });
    });
    const s = await r.text();
    assert.doesNotMatch(s, /\[DONE\]/);
    assert.ok(s.includes(code));
  }
  const big = await post(g.baseUrl, "Fixture oversized stream", {
    stream: true,
  });
  const tail = await big.text().catch(() => "");
  assert.doesNotMatch(tail, /\[DONE\]/);
  assert.equal((await post(g.baseUrl)).status, 200);
});

test("installed-shape CLI: inference setup, refusal to overwrite, doctor hop diagnostics, re-point same alias and revoke", async (t) => {
  const f = await startFixture({ noDiscovery: true });
  t.after(f.close);
  const second = await startFixture({ message: "Second fixture answer." });
  t.after(second.close);
  const dir = await mkdtemp(join(tmpdir(), "localapi-core-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "config.json"),
    envFile = join(dir, "app.env"),
    wrongEnv = join(dir, "wrong.env");
  const port = await freePort();
  const args = [
    "setup",
    "--config",
    file,
    "--non-interactive",
    "--provider",
    "custom",
    "--upstream",
    f.baseUrl,
    "--model",
    "fixture",
    "--alias",
    alias,
    "--app-env",
    envFile,
    "--port",
    String(port),
  ];
  const s = await cli(...args);
  const env = parseEnv(await readFile(envFile, "utf8"));
  assert.equal(env.LOCALAPI_MODEL, alias);
  assert.match(env.LOCALAPI_API_KEY, /^lap_/);
  assert.doesNotMatch(s.stdout, /lap_[A-Za-z0-9_-]{20}/);
  assert.ok(f.requests.length >= 1);
  if (process.platform !== "win32")
    assert.equal((await stat(envFile)).mode & 0o777, 0o600);
  const current = await readFile(file, "utf8");
  assert.ok(!current.includes(env.LOCALAPI_API_KEY));
  await assert.rejects(cli(...args), { code: 2 });
  let child;
  t.after(async () => {
    if (child) await stopChild(child);
  });
  const launch = async () => {
    child = spawn(
      process.execPath,
      ["--", cliFile, "start", "--config", file],
      { stdio: "ignore" },
    );
    await ready(env.LOCALAPI_BASE_URL, child);
  };
  await launch();
  const requestApp = () =>
    post(env.LOCALAPI_BASE_URL, "Hello", {
      headers: { authorization: "Bearer " + env.LOCALAPI_API_KEY },
    });
  assert.equal(
    (await (await requestApp()).json()).choices[0].message.content,
    "Fixture says hello.",
  );
  const doctor = (path = envFile) =>
    cli("doctor", "--config", file, "--app-env", path);
  await doctor();
  const originalEnv = await readFile(envFile, "utf8");
  await writeFile(
    wrongEnv,
    originalEnv.replace(env.LOCALAPI_API_KEY, "wrong"),
    { mode: 0o600 },
  );
  await assert.rejects(
    doctor(wrongEnv),
    (e) => e.code === 3 && e.stderr.includes("GATEWAY_AUTH"),
  );
  await writeFile(
    wrongEnv,
    originalEnv.replace(/LOCALAPI_MODEL=.*/, "LOCALAPI_MODEL=missing"),
    { mode: 0o600 },
  );
  await assert.rejects(
    doctor(wrongEnv),
    (e) => e.code === 3 && e.stderr.includes("ALIAS_UNKNOWN"),
  );
  const config = JSON.parse(current);
  const change = async (baseUrl, model) => {
    await stopChild(child);
    config.aliases[alias] = { baseUrl, model };
    await writeFile(file, JSON.stringify(config));
    await launch();
  };
  await change(second.baseUrl, "missing");
  await assert.rejects(
    doctor(),
    (e) => e.code === 4 && e.stderr.includes("UPSTREAM_MODEL"),
  );
  const closed = await freePort();
  await change("http://127.0.0.1:" + closed + "/v1", "fixture");
  await assert.rejects(
    doctor(),
    (e) => e.code === 4 && e.stderr.includes("UPSTREAM_UNREACHABLE"),
  );
  await change(second.baseUrl, "fixture");
  assert.equal(
    (await (await requestApp()).json()).choices[0].message.content,
    "Second fixture answer.",
  );
  const list = await cli("key", "list", "--config", file);
  assert.ok(list.stdout.includes(config.keys[0].id));
  assert.ok(!list.stdout.includes(config.keys[0].digest));
  await cli("key", "revoke", config.keys[0].id, "--config", file);
  await error(await requestApp(), 401, "UNAUTHORIZED");
});
