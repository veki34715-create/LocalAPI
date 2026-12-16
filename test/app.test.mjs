import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createServer, request } from "node:http";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import test from "node:test";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import OpenAI from "openai";
import { startFixture } from "./fixture.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = join(root, "examples", "nextjs");
const reply = "Fixture says hello.";
const buildCanary = "localapi-build-only-canary-43a80d69c7205ca59";
async function port() {
  const temp = createServer().listen(0, "127.0.0.1");
  await once(temp, "listening");
  const value = temp.address().port;
  await new Promise((ok, no) => temp.close((err) => (err ? no(err) : ok())));
  return value;
}
function start(t, cwd, args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data) => {
      log += data;
    });
  let failure;
  const exited = new Promise((done) => {
    child.once("error", (err) => {
      failure = err;
      done();
    });
    child.once("exit", (code, signal) => {
      failure = new Error(
        "Process terminated: " + (code ?? signal) + "\n" + log,
      );
      done();
    });
  });
  t.after(async () => {
    if (!failure) child.kill();
    if (
      !(await Promise.race([
        exited.then(() => true),
        sleep(2500, false, { ref: false }),
      ]))
    ) {
      child.kill("SIGKILL");
      await exited;
    }
  });
  return {
    check() {
      if (failure) throw failure;
    },
    log: () => log,
  };
}
async function waitHttp(base, child) {
  for (let i = 0; i < 150; i++) {
    child.check();
    try {
      await fetch(base, { signal: AbortSignal.timeout(250) });
      return;
    } catch {}
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("HTTP server did not start at " + base + "\n" + child.log());
}
async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return (
    await Promise.all(
      entries.map((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : join(dir, e.name),
      ),
    )
  ).flat();
}

async function browserVerification(t, { work, localNext, gatewayKey }) {
  const executable = process.env.LOCALAPI_BROWSER_BIN;
  if (!executable) {
    t.diagnostic(
      "Chromium UI check not run; set LOCALAPI_BROWSER_BIN to a Chromium executable.",
    );
    return;
  }
  const cdpPort = await port();
  const child = start(t, work, [
    "-e",
    'const {spawn}=require("node:child_process");const proc=spawn(process.argv[1],process.argv.slice(2),{stdio:"inherit"});process.on("SIGTERM",()=>{proc.kill();setTimeout(()=>proc.kill("SIGKILL"),1500).unref()});proc.on("exit",(code)=>process.exit(code??0));proc.on("error",()=>process.exit(1));',
    executable,
    "--headless",
    "--disable-gpu",
    "--no-sandbox",
    "--no-first-run",
    "--no-proxy-server",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=" + cdpPort,
    "--user-data-dir=" + join(work, "browser"),
    "about:blank",
  ]);
  const cdpUrl = "http://127.0.0.1:" + cdpPort;
  await waitHttp(cdpUrl, child);
  const pages = await (await fetch(cdpUrl + "/json/list")).json();
  const ws = new WebSocket(
    pages.find((page) => page.type === "page").webSocketDebuggerUrl,
  );
  await once(ws, "open", { signal: AbortSignal.timeout(5000) });
  const pending = new Map(),
    requestHeaders = [];
  let sequence = 0;
  ws.addEventListener("message", (event) => {
    const data = JSON.parse(event.data);
    if (
      data.method === "Network.requestWillBeSent" &&
      data.params.request.url.startsWith(localNext)
    ) {
      requestHeaders.push(data.params.request);
    }
    const waiter = pending.get(data.id);
    if (!waiter) return;
    pending.delete(data.id);
    if (data.error) waiter.reject(new Error(data.error.message));
    else waiter.resolve(data.result);
  });
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("Chromium command timed out: " + method));
      }, 5000).unref();
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  async function evaluate(expression) {
    const result = await call("Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    if (result.exceptionDetails)
      throw new Error(
        "Browser evaluation failed: " + result.exceptionDetails.text,
      );
    return result.result.value;
  }
  async function eventually(expression) {
    for (let i = 0; i < 80; i++) {
      if (await evaluate(expression)) return;
      await new Promise((resolve) => setTimeout(resolve, 125));
    }
    throw new Error(
      "Browser condition unmet: " +
        expression +
        "\n" +
        (await evaluate("document.body.innerText")),
    );
  }
  try {
    await call("Network.enable", { maxPostDataSize: 16384 });
    await call("Page.navigate", { url: localNext });
    await eventually(
      'document.readyState === "complete" && Boolean(document.querySelector("#prompt"))',
    );
    await evaluate('document.querySelector("#prompt").focus()');
    await call("Input.insertText", { text: "Say hello." });
    await eventually(
      'document.querySelector("button[type=submit]")?.disabled === false',
    );
    await evaluate('document.querySelector("button[type=submit]").click()');
    await eventually(
      'document.querySelector(".response")?.textContent === ' +
        JSON.stringify(reply),
    );
    const sentChat = requestHeaders.find(
      (r) => r.url === localNext + "/api/chat",
    );
    assert.ok(sentChat);
    assert.deepEqual(JSON.parse(sentChat.postData), { prompt: "Say hello." });
    assert.ok(
      !Object.keys(sentChat.headers).some(
        (header) => header.toLowerCase() === "authorization",
      ),
    );
    assert.ok(
      !(await evaluate("document.documentElement.outerHTML")).includes(
        gatewayKey,
      ),
    );
    assert.ok(!JSON.stringify(requestHeaders).includes(gatewayKey));
  } finally {
    ws.close();
  }
}

test(
  "published gateway CLI through SDK and the localhost Next production app",
  { timeout: 45_000 },
  async (t) => {
    const work = await mkdtemp(join(tmpdir(), "localapi-app-test-"));
    const cleanup = [];
    t.after(async () => {
      for (const cb of cleanup.reverse()) await cb();
      await rm(work, { recursive: true, force: true });
    });
    const fixture = await startFixture();
    cleanup.push(() => fixture.close());
    const gatewayPort = await port();
    const nextPort = await port();
    const config = join(work, "config.json"),
      dotenv = join(work, "gateway.env");
    const cli = process.env.LOCALAPI_TEST_CLI || join(root, "dist", "cli.js");
    const commandEnv = { ...process.env, LOCALAPI_API_KEY: "" };
    await promisify(execFile)(
      process.execPath,
      [
        "--",
        cli,
        "setup",
        "--config",
        config,
        "--non-interactive",
        "--provider",
        "custom",
        "--upstream",
        fixture.baseUrl,
        "--model",
        "fixture",
        "--alias",
        "local-chat",
        "--app-env",
        dotenv,
        "--port",
        String(gatewayPort),
      ],
      { cwd: work, env: commandEnv, timeout: 10_000 },
    );
    const localGateway = "http://127.0.0.1:" + gatewayPort;
    const gateway = start(t, work, ["--", cli, "start", "--config", config], {
      LOCALAPI_API_KEY: "",
    });
    await waitHttp(localGateway, gateway);
    const credentials = Object.fromEntries(
      (await readFile(dotenv, "utf8")).split(/\r?\n/).flatMap((line) => {
        const match = /^(\w+)=(.*)$/.exec(line);
        return match
          ? [[match[1], match[2].replace(/^(['"])(.*)\1$/, "$2")]]
          : [];
      }),
    );
    const gatewayKey = credentials.LOCALAPI_API_KEY;
    assert.ok(gatewayKey);
    const client = new OpenAI({
      apiKey: gatewayKey,
      baseURL: localGateway + "/v1",
      maxRetries: 0,
    });
    assert.ok(
      (await client.models.list()).data.some(
        (model) => model.id === "local-chat",
      ),
    );
    const params = {
      model: "local-chat",
      messages: [{ role: "user", content: "Say hello." }],
    };
    const full = await client.chat.completions.create(params);
    assert.equal(full.choices[0].message.content, reply);
    let streamText = "";
    for await (const part of await client.chat.completions.create({
      ...params,
      stream: true,
    })) {
      streamText += part.choices[0]?.delta?.content || "";
    }
    assert.equal(streamText, reply);
    const exampleEnv = {
      ...process.env,
      LOCALAPI_BASE_URL: localGateway + "/v1",
      LOCALAPI_API_KEY: gatewayKey,
      LOCALAPI_MODEL: "local-chat",
    };
    const shellExample = join(root, "examples", "chat.sh");
    if (process.platform !== "win32") {
      const curlResult = await promisify(execFile)("sh", [shellExample], {
        env: exampleEnv,
        timeout: 5000,
      });
      assert.equal(
        JSON.parse(curlResult.stdout).choices[0].message.content,
        reply,
      );
    }
    const sdkResult = await promisify(execFile)(
      process.execPath,
      [join(root, "examples", "openai-sdk.mjs"), "--stream"],
      { env: exampleEnv, timeout: 5000 },
    );
    assert.equal(sdkResult.stdout.trim(), reply);

    const localNext = "http://127.0.0.1:" + nextPort;
    const next = start(
      t,
      app,
      [
        join(app, "node_modules", "next", "dist", "bin", "next"),
        "start",
        "--hostname",
        "127.0.0.1",
        "--port",
        String(nextPort),
      ],
      {
        LOCALAPI_BASE_URL: localGateway + "/v1",
        LOCALAPI_API_KEY: gatewayKey,
        LOCALAPI_DEMO_ORIGIN: localNext,
        LOCALAPI_MODEL: "local-chat",
      },
    );
    await waitHttp(localNext, next);
    const page = await (await fetch(localNext)).text();
    assert.match(page, /Local Chat/);
    assert.ok(!page.includes(gatewayKey) && !page.includes(buildCanary));
    const assets = (await walk(join(app, ".next", "static"))).filter((name) =>
      /\.(js|json|map)$/.test(name),
    );
    assert.ok(assets.length > 0);
    for (const asset of assets) {
      const contents = await readFile(asset, "utf8");
      assert.ok(
        !contents.includes(gatewayKey) &&
          !contents.includes(buildCanary) &&
          !contents.includes("LOCALAPI_API_KEY"),
        asset,
      );
    }
    const route = localNext + "/api/chat";
    const chat = (body) => ({
      method: "POST",
      headers: { origin: localNext, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const good = await fetch(route, chat({ prompt: "Say hello." }));
    assert.equal(good.status, 200);
    assert.match(good.headers.get("content-type"), /text\/event-stream/);
    const sse = await good.text();
    assert.match(sse, /data: \[DONE\]/);
    assert.ok(!sse.includes(gatewayKey));
    assert.equal(
      sse
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data: {"))
        .map(
          (line) =>
            JSON.parse(line.slice(6)).choices?.[0]?.delta?.content || "",
        )
        .join(""),
      reply,
    );
    assert.equal(
      (
        await fetch(route, {
          ...chat({ prompt: "hello" }),
          headers: {
            origin: "https://other.invalid",
            "content-type": "application/json",
          },
        })
      ).status,
      403,
    );
    const wrongHost = await new Promise((resolve, reject) => {
      const req = request(
        route,
        {
          method: "POST",
          headers: {
            Origin: localNext,
            Host: "other.invalid",
            "Content-Type": "application/json",
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end('{"prompt":"hello"}');
    });
    assert.equal(wrongHost, 403);
    assert.equal(
      (await fetch(route, chat({ prompt: "x".repeat(20_000) }))).status,
      413,
    );
    const chunked = new ReadableStream({
      start(c) {
        c.enqueue(
          new TextEncoder().encode('{"prompt":"' + "x".repeat(20_000) + '"}'),
        );
        c.close();
      },
    });
    assert.equal(
      (await fetch(route, { ...chat({}), body: chunked, duplex: "half" }))
        .status,
      413,
    );
    await browserVerification(t, { work, localNext, gatewayKey });
  },
);
