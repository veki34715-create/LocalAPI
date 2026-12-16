import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, platform, release, arch, cpus } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify, parseEnv } from "node:util";
import { startFixture } from "../test/fixture.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const app = fileURLToPath(new URL("../examples/nextjs/", import.meta.url));
const exec = promisify(execFile),
  children = new Set();
const repeats = Number(process.env.BENCH_RUNS ?? 30),
  cold = Number(process.env.BENCH_COLD ?? 5);
assert(
  Number.isInteger(repeats) && repeats >= 5 && repeats <= 50,
  "BENCH_RUNS must be 5–50",
);
assert(
  Number.isInteger(cold) && cold >= 3 && cold <= 10,
  "BENCH_COLD must be 3–10",
);
await readFile(cli).catch(() => {
  throw new Error("Run npm run build first.");
});
const root = await mkdtemp(join(tmpdir(), "localapi-bench-"));
const round = (n) => Math.round(n * 1000) / 1000;
const stats = (a) => {
  const b = [...a].sort((a, b) => a - b),
    mid = Math.floor(b.length / 2);
  return {
    n: b.length,
    medianMs: round(b.length % 2 ? b[mid] : (b[mid - 1] + b[mid]) / 2),
    minMs: round(b[0]),
    maxMs: round(b.at(-1)),
    ...(b.length >= 30
      ? { p95Ms: round(b[Math.ceil(b.length * 0.95) - 1]) }
      : {}),
  };
};
const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
for (const k of [
  "LOCALAPI_API_KEY",
  "LOCALAPI_BASE_URL",
  "LOCALAPI_MODEL",
  "LOCALAPI_CONFIG",
  "LOCALAPI_DEMO_ORIGIN",
])
  delete env[k];
async function cliRun(args) {
  const t = performance.now();
  const r = await exec(process.execPath, ["--", cli, ...args], {
    env,
    timeout: 20_000,
  }).then(
    ({ stderr }) => ({ exit: 0, log: stderr }),
    (e) => ({ exit: e.code ?? 1, log: String(e.stderr ?? "") }),
  );
  const code = /\[([A-Z_]+)\]/.exec(r.log)?.[1] ?? null;
  return { exit: r.exit, code, ms: round(performance.now() - t) };
}
async function freePort() {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}
async function stop(child) {
  if (
    !children.delete(child) ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    return;
  const exit = once(child, "close");
  child.kill();
  if (
    !(await Promise.race([
      exit.then(() => true),
      sleep(1500, false, { ref: false }),
    ]))
  ) {
    child.kill("SIGKILL");
    await exit;
  }
}
async function start(args, url, options = {}) {
  const { executable = process.execPath, ...spawnOptions } = options;
  const t = performance.now(),
    child = spawn(executable, args, { env, stdio: "ignore", ...spawnOptions });
  children.add(child);
  let launchError;
  child.once("error", (e) => {
    launchError = e;
  });
  try {
    while (performance.now() - t < 15_000) {
      if (launchError) throw launchError;
      if (child.exitCode !== null)
        throw new Error("Process exited before readiness: " + args[0]);
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(200) });
        await r.arrayBuffer();
        if (r.ok) return { child, ms: round(performance.now() - t) };
      } catch {}
      await sleep(5);
    }
    throw new Error("Readiness timeout: " + url);
  } catch (e) {
    await stop(child);
    throw e;
  }
}
async function chat(base, key, model) {
  const t = performance.now(),
    r = await fetch(base + "/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Say hello" }],
        stream: false,
        max_tokens: 2048,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  const j = await r.json();
  return {
    status: r.status,
    code: j.error?.code ?? null,
    text: j.choices?.[0]?.message?.content,
    ms: round(performance.now() - t),
  };
}
const expected = "Fixture says hello.";
const ok = (r) => {
  assert.equal(r.status, 200, r.code);
  assert.equal(r.text, expected);
  return r;
};
async function next(config) {
  const port = await freePort(),
    origin = "http://127.0.0.1:" + port;
  const live = await start(
    [
      join(app, "node_modules/next/dist/bin/next"),
      "start",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    origin,
    { cwd: app, env: { ...env, ...config, LOCALAPI_DEMO_ORIGIN: origin } },
  );
  return { ...live, origin };
}
async function appChat(origin) {
  const t = performance.now(),
    r = await fetch(origin + "/api/chat", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "Say hello" }),
      signal: AbortSignal.timeout(10_000),
    });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /^text\/event-stream/);
  let pending = "",
    text = "",
    done = false,
    first;
  for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    for (let p = pending.indexOf("\n\n"); p >= 0; p = pending.indexOf("\n\n")) {
      const frame = pending.slice(0, p);
      pending = pending.slice(p + 2);
      const data = frame
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (data === "[DONE]") {
        done = true;
        continue;
      }
      if (!data) continue;
      const delta = JSON.parse(data).choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta) {
        first ??= performance.now() - t;
        text += delta;
      }
    }
  }
  assert(done && first !== undefined);
  assert.equal(text, expected);
  return { firstMs: round(first), completeMs: round(performance.now() - t) };
}
let fixture;
try {
  fixture = await startFixture();
  const direct = () => chat(fixture.baseUrl, "fixture-upstream-key", "fixture");
  const records = [],
    withApp = process.env.BENCH_NEXT === "1";
  let config, appEnv, port, live, appLive, appConfig;
  for (let i = 0; i < cold; i++) {
    const trial = await mkdtemp(join(root, "trial-"));
    config = join(trial, "config.json");
    appEnv = join(trial, "app.env");
    port = await freePort();
    const t = performance.now(),
      setup = await cliRun([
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
        appEnv,
        "--port",
        String(port),
      ]);
    assert.equal(setup.exit, 0, setup.code);
    appConfig = parseEnv(await readFile(appEnv, "utf8"));
    live = await start(
      ["--", cli, "start", "--config", config],
      "http://127.0.0.1:" + port + "/healthz",
    );
    let appStartupMs,
      appResult,
      appAnswerFromCleanMs,
      appFirstContentFromCleanMs;
    if (withApp) {
      appLive = await next(appConfig);
      appStartupMs = appLive.ms;
      const appBegin = performance.now();
      appResult = await appChat(appLive.origin);
      appAnswerFromCleanMs = round(performance.now() - t);
      appFirstContentFromCleanMs = round(appBegin - t + appResult.firstMs);
      await stop(appLive.child);
    }
    const gatewayOnly = ok(
      await chat(
        appConfig.LOCALAPI_BASE_URL,
        appConfig.LOCALAPI_API_KEY,
        appConfig.LOCALAPI_MODEL,
      ),
    );
    records.push({
      setupMs: setup.ms,
      startupMs: live.ms,
      gatewayJsonResponseMs: gatewayOnly.ms,
      appStartupMs,
      appResult,
      appAnswerFromCleanMs,
      appFirstContentFromCleanMs,
    });
    if (i !== cold - 1) await stop(live.child);
  }
  const {
    LOCALAPI_BASE_URL: base,
    LOCALAPI_API_KEY: key,
    LOCALAPI_MODEL: alias,
  } = appConfig;
  const gateway = () => chat(base, key, alias);
  const restart = [];
  for (let i = 0; i < cold; i++) {
    await stop(live.child);
    live = await start(
      ["--", cli, "start", "--config", config],
      "http://127.0.0.1:" + port + "/healthz",
    );
    restart.push(live.ms);
  }
  for (let i = 0; i < 3; i++) {
    ok(await direct());
    ok(await gateway());
  }
  const pairs = [];
  for (let i = 0; i < repeats; i++) {
    let left, right;
    if (i % 2) {
      right = ok(await gateway());
      left = ok(await direct());
    } else {
      left = ok(await direct());
      right = ok(await gateway());
    }
    pairs.push({ directMs: left.ms, gatewayMs: right.ms });
  }
  const diagnosis = {};
  for (const [name, field, value] of [
    ["wrongAppKey", "LOCALAPI_API_KEY", "wrong-benchmark-key"],
    ["wrongAlias", "LOCALAPI_MODEL", "wrong-benchmark-model"],
  ]) {
    const file = join(root, name + ".env"),
      original = await readFile(appEnv, "utf8");
    await writeFile(
      file,
      original.replace(
        new RegExp("^" + field + "=.*$", "m"),
        field + "=" + value,
      ),
      { mode: 0o600 },
    );
    const failed = await chat(
      base,
      field === "LOCALAPI_API_KEY" ? value : key,
      field === "LOCALAPI_MODEL" ? value : alias,
    );
    assert.equal(failed.status, field === "LOCALAPI_API_KEY" ? 401 : 404);
    const diagnostic = await cliRun([
      "doctor",
      "--config",
      config,
      "--app-env",
      file,
    ]);
    assert.equal(diagnostic.exit, 3);
    const verify = await cliRun([
      "doctor",
      "--config",
      config,
      "--app-env",
      appEnv,
    ]);
    assert.equal(verify.exit, 0);
    diagnosis[name] = {
      status: failed.status,
      httpCode: failed.code,
      diagnostic,
      recoveryVerifier: verify,
    };
  }
  const broken = join(root, "wrong-upstream.json"),
    data = JSON.parse(await readFile(config, "utf8"));
  data.aliases[alias].baseUrl =
    "http://127.0.0.1:" + (await freePort()) + "/v1";
  await writeFile(broken, JSON.stringify(data), { mode: 0o600 });
  await stop(live.child);
  live = await start(
    ["--", cli, "start", "--config", broken],
    "http://127.0.0.1:" + port + "/healthz",
  );
  const bad = await gateway();
  assert.equal(bad.status, 502);
  const before = await cliRun([
    "doctor",
    "--config",
    broken,
    "--app-env",
    appEnv,
  ]);
  assert.equal(before.exit, 4);
  const repairStart = performance.now();
  await stop(live.child);
  live = await start(
    ["--", cli, "start", "--config", config],
    "http://127.0.0.1:" + port + "/healthz",
  );
  const after = await cliRun([
    "doctor",
    "--config",
    config,
    "--app-env",
    appEnv,
  ]);
  assert.equal(after.exit, 0);
  diagnosis.wrongUpstream = {
    status: bad.status,
    httpCode: bad.code,
    diagnostic: before,
    recoveryWithRestartMs: round(performance.now() - repairStart),
    recoveryVerifier: after,
  };
  let stream;
  if (withApp) {
    const a = await next({
      LOCALAPI_BASE_URL: fixture.baseUrl,
      LOCALAPI_API_KEY: "fixture-upstream-key",
      LOCALAPI_MODEL: "fixture",
    });
    const b = await next(appConfig);
    await appChat(a.origin);
    await appChat(b.origin);
    const directSamples = [],
      gatewaySamples = [];
    for (let i = 0; i < repeats; i++) {
      if (i % 2) {
        gatewaySamples.push(await appChat(b.origin));
        directSamples.push(await appChat(a.origin));
      } else {
        directSamples.push(await appChat(a.origin));
        gatewaySamples.push(await appChat(b.origin));
      }
    }
    await stop(a.child);
    await stop(b.child);
    stream = {
      firstContentDirect: stats(directSamples.map((r) => r.firstMs)),
      firstContentGateway: stats(gatewaySamples.map((r) => r.firstMs)),
      directSamples,
      gatewaySamples,
    };
  }
  let litellm;
  if (process.env.BENCH_LITELLM_BIN) {
    const python = process.env.BENCH_PYTHON ?? "python3";
    const path = join(root, "litellm.yaml"),
      remotePort = await freePort();
    const token = "sk-local-benchmark-fixture-admin";
    const pyEnv = {
      ...env,
      PYTHONPATH: process.env.BENCH_LITELLM_PYTHONPATH ?? "",
      HOME: root,
      LITELLM_MASTER_KEY: token,
      LITELLM_LOCAL_MODEL_COST_MAP: "True",
      LITELLM_TELEMETRY: "False",
      DO_NOT_TRACK: "1",
    };
    const prepTime = performance.now();
    await writeFile(
      path,
      [
        "model_list:",
        "  - model_name: local-chat",
        "    litellm_params:",
        "      model: openai/fixture",
        "      api_base: " + fixture.baseUrl,
        "      api_key: fixture-upstream-key",
        "litellm_settings:",
        "  num_retries: 0",
        "  telemetry: false",
        "general_settings:",
        "  master_key: os.environ/LITELLM_MASTER_KEY",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const configWriteMs = round(performance.now() - prepTime);
    let service;
    try {
      const address = "http://127.0.0.1:" + remotePort;
      const begin = performance.now();
      service = await start(
        [
          process.env.BENCH_LITELLM_BIN,
          "--config",
          path,
          "--host",
          "127.0.0.1",
          "--port",
          String(remotePort),
        ],
        address + "/health/liveliness",
        { env: pyEnv, executable: python },
      );
      const base = address + "/v1",
        samples = [];
      const first = ok(await chat(base, token, alias));
      const wrong = await chat(base, "wrong-benchmark-key", alias);
      assert.equal(wrong.status, 401);
      assert.equal(
        (await chat(base, token, "wrong-model")).status >= 400,
        true,
      );
      for (let i = 0; i < 3; i++) ok(await chat(base, token, alias));
      for (let i = 0; i < repeats; i++) {
        let a, b;
        if (i % 2) {
          b = ok(await chat(base, token, alias));
          a = ok(await direct());
        } else {
          a = ok(await direct());
          b = ok(await chat(base, token, alias));
        }
        samples.push({ directMs: a.ms, gatewayMs: b.ms });
      }
      let streamed;
      if (withApp) {
        const liveApp = await next({
          LOCALAPI_BASE_URL: base,
          LOCALAPI_API_KEY: token,
          LOCALAPI_MODEL: alias,
        });
        try {
          streamed = await appChat(liveApp.origin);
        } finally {
          await stop(liveApp.child);
        }
      }
      litellm = {
        auth: "fixture-only proxy master key; not least-privilege app auth",
        preinstalledStartupMs: service.ms,
        configWriteMs,
        firstJsonMs: first.ms,
        warmGateway: stats(samples.map((x) => x.gatewayMs)),
        pairedOverhead: stats(samples.map((x) => x.gatewayMs - x.directMs)),
        streamed,
        samples,
        elapsedIncludingWarmTrialsMs: round(performance.now() - begin),
      };
    } catch (e) {
      litellm = { status: "not measured", error: e.message };
    } finally {
      if (service) await stop(service.child);
    }
  }
  console.log(
    JSON.stringify(
      {
        workload:
          "automated deterministic localhost fixture; serial warm requests; no browser timing",
        environment: {
          node: process.version,
          platform: platform(),
          kernel: release(),
          arch: arch(),
          cpu: cpus()[0]?.model,
        },
        firstProcessStartupMs: records[0].startupMs,
        freshConfigStartup: stats(records.map((r) => r.startupMs)),
        restartStartup: stats(restart),
        cleanSetup: stats(records.map((r) => r.setupMs)),
        cleanToNextFirstContent: withApp
          ? stats(records.map((r) => r.appFirstContentFromCleanMs))
          : undefined,
        cleanToNextComplete: withApp
          ? stats(records.map((r) => r.appAnswerFromCleanMs))
          : undefined,
        records,
        json: {
          direct: stats(pairs.map((r) => r.directMs)),
          gateway: stats(pairs.map((r) => r.gatewayMs)),
          pairedOverhead: stats(pairs.map((r) => r.gatewayMs - r.directMs)),
          pairs,
        },
        diagnosis,
        stream,
        litellm,
        notMeasured: [
          "real model inference",
          "browser rendering timing",
          "competitor performance",
          "installation time",
        ],
      },
      null,
      2,
    ),
  );
} catch (e) {
  console.error("Benchmark failed: " + e.message);
  process.exitCode = 1;
} finally {
  await Promise.all([...children].map(stop));
  if (fixture) await fixture.close();
  await rm(root, { force: true, recursive: true });
}
