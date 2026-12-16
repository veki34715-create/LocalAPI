#!/usr/bin/env node
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { lstat, readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { isIP } from "node:net";
import { discoverModels, validateBaseUrl, verify } from "./adapter.js";
import { detectPresets, presets } from "./presets.js";
import { startGateway } from "./gateway.js";
import { GatewayError } from "./types.js";
import type { Config, Target } from "./types.js";
import {
  aliasPattern,
  atomicWrite,
  clientBase,
  defaultConfigPath,
  defaultLimits,
  envPattern,
  exists,
  isLoopback,
  LocalError,
  makeKey,
  readAppEnv,
  readConfig,
  reservedClientEnv,
  validateConfig,
  withConfigLock,
} from "./config.js";

const help = `LocalAPI · an authenticated gateway for the AI you already run

  localapi setup [--provider ID] [--upstream URL] [--model ID] [--alias NAME]
                 [--port PORT] [--host IP --allow-host HOST[:PORT]] [--credential-env NAME] [--app-env PATH]
                 [--label NAME] [--non-interactive] [--overwrite] [--overwrite-env]
  localapi start
  localapi doctor [--app-env PATH]
  localapi key create [--label NAME] [--alias NAME] [--app-env PATH] [--overwrite-env] [--non-interactive]
  localapi key list
  localapi key revoke ID
  localapi --help | --version

All commands accept --config PATH (overrides LOCALAPI_CONFIG; default: ~/.config/localapi/config.json).
Provider IDs: ollama, lmstudio, llamacpp, vllm, custom. An explicit upstream skips automatic detection.
Pass upstream credential variable names, never credential values. For unattended setup specify
--non-interactive --provider --model --app-env; custom requires --upstream.
An env file is for your app's server environment only. Ignore it in source control.
Doctor uses the explicit dotenv file (as data only), or the LOCALAPI_* process variables.
Errors have stable IDs. Exit 2 = usage/config, 3 = gateway, 4 = upstream, 1 = unexpected.
`;
const tty = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);
function fail(code: string, message: string, exit = 2): never {
  throw new LocalError(code, message, exit);
}
const firstPrompt = [
  { role: "user" as const, content: "Reply with the single word OK." },
];
const diagnostics: Record<string, string> = {
  GATEWAY_UNREACHABLE:
    "The gateway cannot be reached. Run localapi start and check the URL and port in LOCALAPI_BASE_URL.",
  GATEWAY_TIMEOUT:
    "The client timed out waiting for the gateway. Check server reachability, model readiness, and timeouts.",
  GATEWAY_URL:
    "The app URL did not reach a compatible LocalAPI endpoint. Check that LOCALAPI_BASE_URL ends with /v1, uses the configured host, and is not redirected.",
  GATEWAY_AUTH:
    "The gateway rejected the app key. Check LOCALAPI_API_KEY in the app server environment or create a new key.",
  ALIAS_UNKNOWN:
    "The gateway does not know this model alias. Check LOCALAPI_MODEL against the aliases printed by localapi start.",
  UPSTREAM_UNREACHABLE:
    "The gateway could not reach the runtime. Start the selected runtime and check its configured base URL.",
  UPSTREAM_AUTH:
    "The runtime rejected its credentials. Check the upstream credential variable in the gateway process, not LOCALAPI_API_KEY.",
  UPSTREAM_MODEL:
    "The runtime rejected the model. Check its exact ID and load it in the runtime.",
  UPSTREAM_PROTOCOL:
    "The runtime returned an incompatible response. Check it serves the supported OpenAI-compatible text chat API.",
  UPSTREAM_TIMEOUT:
    "The runtime timed out. Make sure the model is loaded and the gateway has a suitable timeout.",
  UPSTREAM_CHAT_REJECTED:
    "The runtime rejected the chat request. Check the API base, loaded model ID, and runtime logs.",
  UPSTREAM_FAILED:
    "The runtime reported a server error. Check runtime health and logs.",
  UPSTREAM_REDIRECT:
    "The runtime redirected the request. Configure the final upstream API URL.",
  RESPONSE_TOO_LARGE:
    "The runtime exceeded the response limit. Use a smaller output or adjust the gateway response limit.",
  RATE_LIMITED: "The gateway rate limit was reached. Wait before retrying.",
  QUEUE_FULL:
    "The gateway is busy and its queue is full. Wait or adjust configured concurrency.",
  PORT_IN_USE:
    "The gateway port is already in use. Stop that listener or choose a different port.",
};
function diag(code: string): never {
  return fail(
    code,
    diagnostics[code] ??
      "The operation failed. Verify the gateway and runtime configuration.",
    code.startsWith("UPSTREAM_") ? 4 : 3,
  );
}
function prettyBase(c: Config) {
  const host =
    c.host === "0.0.0.0" ? "127.0.0.1" : c.host === "::" ? "::1" : c.host;
  return clientBase(host, c.port);
}

function safeEnvUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(validateBaseUrl(raw));
  } catch {
    return diag("GATEWAY_URL");
  }
  if (!url.pathname.endsWith("/v1")) return diag("GATEWAY_URL");
  if (
    url.protocol === "http:" &&
    !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
  )
    fail(
      "GATEWAY_URL",
      "Use HTTPS for a remote gateway or connect through a local secure tunnel.",
      3,
    );
  return url.toString().replace(/\/$/, "");
}
function printSettings(c: Config, alias: string) {
  console.log("LOCALAPI_BASE_URL=" + prettyBase(c));
  console.log("LOCALAPI_MODEL=" + alias);
}
function printIntegration() {
  console.log(
    "Run localapi start, then put LOCALAPI_API_KEY, LOCALAPI_BASE_URL and LOCALAPI_MODEL in your app’s server environment only.",
  );
  console.log(
    "Keep the private env file out of Git (for example, ignore .env.local). Never use NEXT_PUBLIC_ for the key.",
  );
  console.log(
    `printf 'Authorization: Bearer %s\\n' "$LOCALAPI_API_KEY" | curl "$LOCALAPI_BASE_URL/chat/completions" -H @- -H 'Content-Type: application/json' --data "{\\"model\\":\\"$LOCALAPI_MODEL\\",\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"Say hello\\"}]}"`,
  );
}
const argsSpec = {
  config: { type: "string" },
  provider: { type: "string" },
  upstream: { type: "string" },
  model: { type: "string" },
  alias: { type: "string" },
  port: { type: "string" },
  host: { type: "string" },
  "allow-host": { type: "string", multiple: true },
  "credential-env": { type: "string" },
  "app-env": { type: "string" },
  "env-file": { type: "string" },
  label: { type: "string" },
  overwrite: { type: "boolean" },
  "overwrite-env": { type: "boolean" },
  "non-interactive": { type: "boolean" },
  help: { type: "boolean" },
  version: { type: "boolean" },
} as const;
function readArgs() {
  try {
    return parseArgs({
      options: argsSpec,
      allowPositionals: true,
      strict: true,
    });
  } catch {
    return fail(
      "USAGE",
      "Unrecognized or incomplete arguments. Run localapi --help.",
    );
  }
}
type Options = ReturnType<typeof readArgs>["values"];
function appEnv(o: Options) {
  if (o["app-env"] && o["env-file"])
    fail("USAGE", "Use just one app env file option.");
  return o["app-env"] ?? o["env-file"];
}
async function questions<T>(
  fn: (
    ask: (prompt: string, fallback?: string) => Promise<string>,
  ) => Promise<T>,
) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await fn(
      async (prompt, fallback = "") =>
        (
          await rl.question(
            prompt + (fallback ? " [" + fallback + "]" : "") + ": ",
          )
        ).trim() || fallback,
    );
  } finally {
    rl.close();
  }
}
async function planFile(
  path: string | undefined,
  config: string,
  allowOverwrite: boolean,
  interactive: boolean,
) {
  if (!path) {
    if (!interactive)
      fail(
        "SECRET_OUTPUT",
        "Use --app-env PATH when no interactive terminal is available.",
      );
    return;
  }
  if (path === config || path === config + ".lock")
    fail(
      "FILE_INVALID",
      "Choose a different path for the app env file and gateway configuration.",
    );
  const replace = await exists(path);
  if (
    replace &&
    !allowOverwrite &&
    (!interactive ||
      !/^(?:yes|y)$/i.test(
        await questions((ask) =>
          ask("Replace the existing app env file completely? (yes/no)", "no"),
        ),
      ))
  )
    fail(
      "FILE_EXISTS",
      "App env file unchanged. Choose a new path or specify --overwrite-env to replace it completely.",
    );
  return { path, replace };
}
async function writeApp(
  plan: { path: string; replace: boolean } | undefined,
  c: Config,
  alias: string,
  secret: string,
) {
  if (plan)
    await atomicWrite(
      plan.path,
      `LOCALAPI_BASE_URL=${prettyBase(c)}\nLOCALAPI_API_KEY=${secret}\nLOCALAPI_MODEL=${alias}\n`,
      plan.replace,
    );
}
function showKey(
  plan: { path: string } | undefined,
  id: string,
  secret: string,
) {
  console.log("Key ID: " + id);
  if (plan)
    console.log("Wrote server-only settings to the selected private env file.");
  else if (tty()) console.log("LOCALAPI_API_KEY=" + secret);
}
async function setup(path: string, o: Options) {
  const interactive = tty() && !o["non-interactive"];
  const existed = await exists(path);
  let overwrite = Boolean(o.overwrite);
  if (existed && !overwrite && interactive)
    overwrite = /^(?:yes|y)$/i.test(
      await questions((ask) =>
        ask(
          "Replace the existing gateway configuration? Existing keys will be retained. (yes/no)",
          "no",
        ),
      ),
    );
  if (existed && !overwrite)
    fail(
      "CONFIG_EXISTS",
      "Configuration already exists. Use --overwrite only if you intend to replace its settings.",
    );
  const prior = existed ? await readConfig(path) : undefined;
  let upstream = o.upstream,
    model = o.model,
    credentialEnv = o["credential-env"];
  const alias = o.alias ?? "local-chat";
  let envFile = appEnv(o);
  let provider = o.provider;
  if (interactive)
    await questions(async (ask) => {
      if (!upstream && !provider) {
        const detected = await detectPresets();
        if (detected.length === 1) {
          const d = detected[0]!;
          if (
            /^(?:yes|y)$/i.test(
              await ask("Use detected " + d.name + "? (yes/no)", "yes"),
            )
          )
            provider = d.id;
        }
        if (!provider) {
          console.log(
            "Available presets: " +
              presets
                .map(
                  (p) =>
                    p.id +
                    (detected.some((d) => d.id === p.id) ? " (detected)" : ""),
                )
                .join(", "),
          );
          provider = await ask("Provider", "custom");
        }
      }
      if (provider && !presets.some((p) => p.id === provider))
        fail("PROVIDER", "Unknown upstream preset. Run localapi --help.");
      const preset = presets.find((p) => p.id === provider);
      if (!upstream) upstream = await ask("Upstream base URL", preset?.baseUrl);
      const baseUrl = checkedUpstream(upstream);
      if (!credentialEnv && provider === "custom")
        credentialEnv =
          (await ask(
            "Upstream credential environment variable (optional; enter to skip)",
          )) || undefined;
      const target = buildTarget(baseUrl, "discovery", credentialEnv);
      if (!model) {
        const models = await discoverModels(
          target,
          AbortSignal.timeout(1500),
        ).catch(() => []);
        if (models.length)
          console.log(
            "Discovered models: " +
              models
                .slice(0, 20)
                .map((s) =>
                  JSON.stringify(s).replace(/[\x7f-\x9f\p{Cf}]/gu, "?"),
                )
                .join(", "),
          );
        model = await ask(
          "Model ID",
          models.length === 1 ? models[0] : undefined,
        );
      }
      if (!envFile)
        envFile =
          (await ask(
            "App server env file (optional; enter to display the key once)",
          )) || undefined;
    });
  const preset = presets.find((p) => p.id === provider);
  if (provider && !preset)
    fail("PROVIDER", "Unknown upstream preset. Run localapi --help.");
  if (!upstream) upstream = preset?.baseUrl;
  if (!upstream || !model)
    fail(
      "SETUP_INPUT",
      "Specify --upstream (or a built-in --provider) and --model.",
    );
  const p = await planFile(
    envFile ? resolve(envFile) : undefined,
    path,
    Boolean(o["overwrite-env"]),
    interactive,
  );
  const { secret, key } = makeKey(o.label ?? "default-app");
  const host = o.host ?? prior?.host ?? "127.0.0.1";
  if (!isIP(host))
    fail("CONFIG_INVALID", "Use a literal IPv4 or IPv6 host address.");
  const fresh = validateConfig({
    host,
    port: o.port !== undefined ? Number(o.port) : (prior?.port ?? 8787),
    allowedHosts: o["allow-host"] ?? prior?.allowedHosts ?? [],
    allowedOrigins: prior?.allowedOrigins ?? [],
    keys: [...(prior?.keys ?? []), key],
    aliases: {
      ...(prior?.aliases ?? {}),
      [alias]: buildTarget(checkedUpstream(upstream), model, credentialEnv),
    },
    limits: prior?.limits ?? defaultLimits,
  });
  try {
    await verify(
      fresh.aliases[alias]!,
      AbortSignal.timeout(fresh.limits.timeoutMs),
    );
  } catch (e) {
    if (e instanceof GatewayError) diag(e.code);
    throw e;
  }
  await withConfigLock(path, async () => {
    if (
      (await exists(path)) !== existed ||
      (existed &&
        JSON.stringify(await readConfig(path)) !== JSON.stringify(prior))
    )
      fail(
        "CONFIG_CHANGED",
        "Configuration changed while setup was verifying the model. Retry setup.",
      );
    await atomicWrite(path, JSON.stringify(fresh, null, 2) + "\n", existed);
    try {
      await writeApp(p, fresh, alias, secret);
    } catch (e) {
      if (prior)
        await atomicWrite(path, JSON.stringify(prior, null, 2) + "\n", true);
      else await unlink(path);
      throw e;
    }
  });
  console.log("Verified text inference through the selected runtime.");
  printSettings(fresh, alias);
  showKey(p, key.id, secret);
  printIntegration();
}
function checkedUpstream(raw: string) {
  try {
    return validateBaseUrl(raw);
  } catch {
    return fail(
      "UPSTREAM_URL",
      "Use a valid HTTP(S) runtime base URL without embedded credentials or query parameters.",
    );
  }
}
function buildTarget(
  baseUrl: string,
  model: string,
  credentialEnv: string | undefined,
): Target {
  if (
    credentialEnv &&
    (!envPattern.test(credentialEnv) || reservedClientEnv.test(credentialEnv))
  )
    fail(
      "UPSTREAM_CREDENTIAL",
      "Specify a separate upstream environment variable name, not a credential or LOCALAPI_API_KEY.",
    );
  return { baseUrl, model, ...(credentialEnv ? { credentialEnv } : {}) };
}
async function doctor(o: Options) {
  const src = appEnv(o) ? await readAppEnv(resolve(appEnv(o)!)) : process.env;
  const raw = src.LOCALAPI_BASE_URL,
    key = src.LOCALAPI_API_KEY,
    alias = src.LOCALAPI_MODEL;
  if (!raw)
    fail(
      "GATEWAY_URL",
      "Set LOCALAPI_BASE_URL in the app server environment or pass --app-env PATH.",
      3,
    );
  if (!key || key.length > 512 || !/^[!-~]+$/.test(key))
    fail(
      "GATEWAY_AUTH",
      "Set a valid LOCALAPI_API_KEY in the app server environment or pass --app-env PATH.",
      3,
    );
  if (!alias || !aliasPattern.test(alias))
    fail(
      "ALIAS_UNKNOWN",
      "Set LOCALAPI_MODEL to a configured gateway alias.",
      3,
    );
  const url = safeEnvUrl(raw);
  let got: Response, body: unknown;
  const signal = AbortSignal.timeout(65000);
  try {
    got = await fetch(url + "/chat/completions", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: alias,
        messages: firstPrompt,
        max_tokens: 16,
      }),
      redirect: "manual",
      signal,
    });
    const reader = got.body?.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    if (reader)
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > 2_097_152) {
            await reader.cancel();
            break;
          }
          parts.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    if (total <= 2_097_152)
      try {
        body = JSON.parse(Buffer.concat(parts).toString("utf8"));
      } catch {
        body = undefined;
      }
  } catch {
    return diag(signal.aborted ? "GATEWAY_TIMEOUT" : "GATEWAY_UNREACHABLE");
  }
  const b = body as
    | {
        error?: { code?: unknown };
        choices?: { message?: { content?: unknown } }[];
      }
    | undefined;
  if (!got.ok) {
    const code = b?.error?.code;
    if (typeof code === "string" && Object.hasOwn(diagnostics, code))
      diag(code);
    if (got.status === 401) diag("GATEWAY_AUTH");
    if (code === "HOST_NOT_ALLOWED") diag("GATEWAY_URL");
    if (
      got.status === 404 &&
      (code === "MODEL_NOT_FOUND" ||
        code === "UNKNOWN_ALIAS" ||
        code === "UNKNOWN_MODEL")
    )
      diag("ALIAS_UNKNOWN");
    if (
      got.status === 404 ||
      got.status === 405 ||
      (got.status >= 300 && got.status < 400)
    )
      diag("GATEWAY_URL");
    if (got.status === 504)
      diag(code === "REQUEST_TIMEOUT" ? "GATEWAY_TIMEOUT" : "UPSTREAM_TIMEOUT");
    fail(
      "GATEWAY_RESPONSE",
      "The gateway returned an unexpected response. Check its local diagnostics.",
      3,
    );
  }
  const content = Array.isArray(b?.choices)
    ? b?.choices[0]?.message?.content
    : undefined;
  if (typeof content !== "string" || !content.trim()) diag("GATEWAY_URL");
  console.log(
    "Verified: app settings → gateway authentication → model alias → real upstream chat response.",
  );
}
async function keyCommand(
  sub: string | undefined,
  id: string | undefined,
  path: string,
  o: Options,
) {
  if (sub === "list") {
    if (id) fail("USAGE", "Run localapi key list without an ID.");
    for (const k of (await readConfig(path)).keys)
      console.log(k.id + "\t" + k.label);
    return;
  }
  if (sub === "revoke") {
    if (!id) return fail("USAGE", "Specify localapi key revoke ID.");
    await withConfigLock(path, async () => {
      const c = await readConfig(path);
      if (!c.keys.some((k) => k.id === id))
        fail(
          "KEY_NOT_FOUND",
          "That key ID does not exist. See localapi key list.",
        );
      c.keys = c.keys.filter((k) => k.id !== id);
      await atomicWrite(path, JSON.stringify(c, null, 2) + "\n", true);
    });
    console.log(
      "Key revoked for new requests. Already-running requests may complete.",
    );
    return;
  }
  if (sub !== "create" || id)
    return fail("USAGE", "Run localapi key create, list, or revoke ID.");
  const p = await planFile(
    appEnv(o) ? resolve(appEnv(o)!) : undefined,
    path,
    Boolean(o["overwrite-env"]),
    tty() && !o["non-interactive"],
  );
  const { key, secret } = makeKey(
    o.label ??
      (tty() && !o["non-interactive"]
        ? await questions((ask) => ask("Service label", "app"))
        : "app"),
  );
  await withConfigLock(path, async () => {
    const c = await readConfig(path);
    const alias =
      o.alias ??
      (Object.hasOwn(c.aliases, "local-chat")
        ? "local-chat"
        : Object.keys(c.aliases)[0]!);
    if (!Object.hasOwn(c.aliases, alias)) diag("ALIAS_UNKNOWN");
    c.keys.push(key);
    validateConfig(c);
    await atomicWrite(path, JSON.stringify(c, null, 2) + "\n", true);
    try {
      await writeApp(p, c, alias, secret);
    } catch (e) {
      c.keys.pop();
      await atomicWrite(path, JSON.stringify(c, null, 2) + "\n", true);
      throw e;
    }
    printSettings(c, alias);
    showKey(p, key.id, secret);
  });
}
async function main() {
  const {
    values: o,
    positionals: [cmd, sub, id, ...extra],
  } = readArgs();
  if (o.version) {
    const pkg = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    );
    console.log(pkg.version);
    return;
  }
  if (o.help || !cmd || cmd === "help") {
    console.log(help.trimEnd());
    return;
  }
  const allowed: Record<string, readonly string[]> = {
    setup: [
      "config",
      "provider",
      "upstream",
      "model",
      "alias",
      "port",
      "host",
      "allow-host",
      "credential-env",
      "app-env",
      "env-file",
      "label",
      "overwrite",
      "overwrite-env",
      "non-interactive",
    ],
    start: ["config"],
    doctor: ["config", "app-env", "env-file"],
    "key create": [
      "config",
      "app-env",
      "env-file",
      "label",
      "alias",
      "overwrite-env",
      "non-interactive",
    ],
    "key list": ["config"],
    "key revoke": ["config"],
  };
  const valid = allowed[cmd === "key" ? cmd + " " + sub : cmd];
  if (
    !valid ||
    extra.length ||
    (cmd !== "key" && sub) ||
    Object.keys(o).some((k) => !valid.includes(k))
  )
    fail("USAGE", "Unexpected arguments. Run localapi --help.");
  const path = o.config ? resolve(o.config) : defaultConfigPath();
  if (cmd === "setup") return setup(path, o);
  if (cmd === "doctor") return doctor(o);
  if (cmd === "key") return keyCommand(sub, id, path, o);
  const c = await readConfig(path);
  if (!isLoopback(c.host))
    console.error(
      "Warning: non-loopback listener. Use private networking and secure transport; do not expose the raw runtime.",
    );
  // Atomic config replacements change this identity. No TTL delays revocation.
  // Cache only the validated key records, never plaintext credentials.
  let keyRevision: string | undefined;
  let cachedKeys: Config["keys"] = [];
  const getKeys = async () => {
    const st = await lstat(path, { bigint: true });
    const revision = [
      st.dev,
      st.ino,
      st.size,
      st.mode,
      st.uid,
      st.ctimeNs,
      st.mtimeNs,
    ].join(":");
    if (revision !== keyRevision || !st.isFile() || st.isSymbolicLink()) {
      cachedKeys = (await readConfig(path)).keys;
      keyRevision = revision;
    }
    return cachedKeys;
  };
  let live: Awaited<ReturnType<typeof startGateway>>;
  try {
    live = await startGateway(c, {
      getKeys,
      onDiagnostic: (event) => {
        if (event.status >= 500) console.error(JSON.stringify(event));
      },
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EADDRINUSE")
      return diag("PORT_IN_USE");
    throw e;
  }
  console.log("LocalAPI listening: " + live.baseUrl);
  console.log("Model aliases: " + Object.keys(c.aliases).join(", "));
  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    void live.close().catch(() => {
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
void main().catch((e: unknown) => {
  if (e instanceof LocalError) {
    console.error(`[${e.code}] ${e.message}`);
    process.exitCode = e.exit;
  } else if (e instanceof GatewayError && Object.hasOwn(diagnostics, e.code)) {
    console.error(`[${e.code}] ${diagnostics[e.code]}`);
    process.exitCode = e.code.startsWith("UPSTREAM_") ? 4 : 3;
  } else {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
      console.error(
        "[FILE_PERMISSIONS] Could not access the selected file. Check its directory and permissions.",
      );
      process.exitCode = 2;
    } else if (code === "ENOENT") {
      console.error(
        "[FILE_NOT_FOUND] The selected path or its parent directory does not exist.",
      );
      process.exitCode = 2;
    } else {
      console.error(
        "[UNEXPECTED] LocalAPI could not complete the command successfully. Check configuration and try again.",
      );
      process.exitCode = 1;
    }
  }
});
