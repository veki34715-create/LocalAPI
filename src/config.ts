import { constants } from "node:fs";
import { lstat, open, mkdir, rename, link, unlink } from "node:fs/promises";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { parseEnv } from "node:util";
import { validateBaseUrl } from "./adapter.js";
import type { Config, KeyRecord, Limits, Target } from "./types.js";

export class LocalError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly exit = 2,
  ) {
    super(message);
  }
}
export const aliasPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const envPattern = /^[A-Z_][A-Z0-9_]{0,127}$/;
export const reservedClientEnv = /^LOCALAPI_(?:API_KEY|BASE_URL|MODEL)$/i;
export const defaultLimits: Limits = {
  bodyBytes: 65536,
  messageCount: 32,
  messageChars: 8000,
  maxTokens: 2048,
  concurrency: 4,
  queueDepth: 8,
  timeoutMs: 60000,
  streamBytes: 2097152,
  requestsPerMinute: 120,
  keyRequestsPerMinute: 60,
};
export const defaultConfigPath = () =>
  resolve(
    process.env.LOCALAPI_CONFIG ??
      join(homedir(), ".config", "localapi", "config.json"),
  );
export function isLoopback(host: string) {
  return host === "127.0.0.1" || host === "::1";
}
export const clientBase = (host: string, port: number) =>
  `http://${host.includes(":") ? "[" + host + "]" : host}:${port}/v1`;
export async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}
function bad(): never {
  throw new LocalError(
    "CONFIG_INVALID",
    "Invalid gateway settings. Check the config format and run localapi setup --overwrite if you want to replace it.",
  );
}
function record(x: unknown): Record<string, unknown> {
  if (!x || typeof x !== "object" || Array.isArray(x)) bad();
  return x as Record<string, unknown>;
}
function integer(v: unknown, lo: number, hi: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < lo || v > hi)
    bad();
  return v;
}
function strings(v: unknown, valid: (s: string) => boolean): string[] {
  if (
    !Array.isArray(v) ||
    v.length > 64 ||
    !v.every((s: unknown) => typeof s === "string" && valid(s))
  )
    bad();
  return v as string[];
}
const originOk = (s: string) => {
  try {
    const u = new URL(s);
    return (
      (u.protocol === "http:" || u.protocol === "https:") && u.origin === s
    );
  } catch {
    return false;
  }
};
const authorityOk = (s: string) =>
  /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[0-9]{1,5})?$/i.test(s) &&
  s.length <= 255;
export function validateConfig(x: unknown): Config {
  const c = record(x);
  if (typeof c.host !== "string" || !isIP(c.host)) bad();
  const host = c.host;
  const port = integer(c.port, 1, 65535);
  const allowedHosts = strings(c.allowedHosts ?? [], authorityOk);
  if (!isLoopback(host) && !allowedHosts.length) bad();
  const allowedOrigins = strings(c.allowedOrigins ?? [], originOk);
  const aliases: Record<string, Target> = Object.create(null),
    entries = Object.entries(record(c.aliases));
  if (!entries.length || entries.length > 64) bad();
  for (const [alias, t] of entries) {
    const b = record(t);
    if (
      !aliasPattern.test(alias) ||
      typeof b.model !== "string" ||
      !b.model.trim() ||
      b.model.length > 512 ||
      /[\x00-\x1f\x7f]/.test(b.model) ||
      typeof b.baseUrl !== "string" ||
      (b.credentialEnv !== undefined &&
        (typeof b.credentialEnv !== "string" ||
          !envPattern.test(b.credentialEnv) ||
          reservedClientEnv.test(b.credentialEnv)))
    )
      bad();
    aliases[alias] = {
      baseUrl: validateBaseUrl(b.baseUrl),
      model: b.model,
      ...(typeof b.credentialEnv === "string"
        ? { credentialEnv: b.credentialEnv }
        : {}),
    };
  }
  if (!Array.isArray(c.keys) || c.keys.length > 1024) bad();
  const ids = new Set<string>(),
    digests = new Set<string>();
  const keys: KeyRecord[] = c.keys.map((item: unknown) => {
    const k = record(item);
    if (
      typeof k.id !== "string" ||
      !/^[\w-]{1,64}$/.test(k.id) ||
      ids.has(k.id) ||
      typeof k.label !== "string" ||
      !validLabel(k.label) ||
      typeof k.digest !== "string" ||
      !/^[0-9a-f]{64}$/.test(k.digest) ||
      digests.has(k.digest)
    )
      bad();
    ids.add(k.id);
    digests.add(k.digest);
    return { id: k.id, label: k.label, digest: k.digest };
  });
  const l = record(c.limits ?? {}),
    limits = { ...defaultLimits };
  for (const key of Object.keys(defaultLimits) as (keyof Limits)[])
    if (l[key] !== undefined)
      limits[key] = integer(
        l[key],
        key === "queueDepth" ? 0 : 1,
        key === "streamBytes"
          ? 16777216
          : key === "bodyBytes"
            ? 1048576
            : key === "timeoutMs"
              ? 600000
              : key === "concurrency"
                ? 64
                : key === "queueDepth"
                  ? 128
                  : 100000,
      );
  return { host, port, allowedHosts, allowedOrigins, aliases, keys, limits };
}
export function validLabel(s: string) {
  return !!s.trim() && s.length <= 80 && !/[\x00-\x1f\x7f-\x9f\p{Cf}]/u.test(s);
}
export function makeKey(label: string) {
  if (!validLabel(label))
    throw new LocalError(
      "KEY_LABEL",
      "Use a nonempty service label of at most 80 characters without control characters.",
    );
  const secret = "lap_" + randomBytes(32).toString("base64url");
  return {
    secret,
    key: {
      id: randomUUID(),
      label,
      digest: createHash("sha256").update(secret).digest("hex"),
    } satisfies KeyRecord,
  };
}
async function privateRead(path: string, max: number): Promise<string> {
  const original = await lstat(path);
  if (!original.isFile() || original.isSymbolicLink())
    throw new LocalError(
      "FILE_INVALID",
      "Use a regular private file, not a symlink.",
    );
  const handle = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.dev !== original.dev ||
      stat.ino !== original.ino ||
      stat.size > max
    )
      throw new LocalError(
        "FILE_INVALID",
        "Use a regular private file smaller than the supported size limit.",
      );
    if (
      process.platform !== "win32" &&
      (stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid()))
    )
      throw new LocalError(
        "FILE_PERMISSIONS",
        "Make the file private and owned by the current user (chmod 600 FILE on Unix).",
      );
    const data = Buffer.alloc(max + 1);
    let n = 0;
    while (n < data.length) {
      const got = await handle.read(data, n, data.length - n, null);
      if (!got.bytesRead) break;
      n += got.bytesRead;
    }
    if (n > max)
      throw new LocalError(
        "FILE_INVALID",
        "The file exceeds the supported size limit.",
      );
    return new TextDecoder("utf-8", { fatal: true }).decode(
      data.subarray(0, n),
    );
  } finally {
    await handle.close();
  }
}
export async function readConfig(path: string): Promise<Config> {
  try {
    return validateConfig(JSON.parse(await privateRead(path, 256 * 1024)));
  } catch (e) {
    if (e instanceof LocalError) throw e;
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      throw new LocalError(
        "CONFIG_MISSING",
        "No configuration found. Run localapi setup first.",
      );
    bad();
  }
}
export async function withConfigLock<T>(
  path: string,
  fn: () => Promise<T>,
): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = path + ".lock";
  let lock;
  try {
    lock = await open(file, "wx", 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      throw new LocalError(
        "CONFIG_BUSY",
        "Another command is updating configuration. Retry when it finishes; remove a stale .lock only after confirming no writer is running.",
      );
    throw e;
  }
  try {
    return await fn();
  } finally {
    await lock.close();
    await unlink(file);
  }
}
export async function atomicWrite(
  path: string,
  data: string,
  replace = false,
): Promise<void> {
  const tmp = join(dirname(path), ".localapi-" + randomUUID() + ".tmp");
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(data, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    if (replace) {
      if ((await exists(path)) && !(await lstat(path)).isFile())
        throw new LocalError(
          "FILE_INVALID",
          "Refusing to overwrite a nonregular file or symlink.",
        );
      await rename(tmp, path);
    } else await link(tmp, path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      throw new LocalError(
        "FILE_EXISTS",
        "This file already exists. Choose a new path or explicitly consent to replace it.",
      );
    throw e;
  } finally {
    try {
      await unlink(tmp);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
}
const names = [
  "LOCALAPI_BASE_URL",
  "LOCALAPI_API_KEY",
  "LOCALAPI_MODEL",
] as const;
export async function readAppEnv(path: string) {
  let data;
  try {
    data = await privateRead(path, 128 * 1024);
  } catch (e) {
    if (e instanceof LocalError) throw e;
    throw new LocalError(
      "APP_ENV",
      "Could not read the app env file. Verify the path, size, and permissions.",
    );
  }
  if (data.includes("\0"))
    throw new LocalError(
      "APP_ENV",
      "Use a plain UTF-8 dotenv file, not a shell script.",
    );
  const parsed = parseEnv(data);
  for (const key of names) {
    const matches = data.match(
      new RegExp("^\\s*(?:export[ \\t]+)?" + key + "[ \\t]*=", "gm"),
    );
    if ((matches?.length ?? 0) > 1)
      throw new LocalError(
        "APP_ENV",
        "Remove duplicate LOCALAPI entries from the app env file.",
      );
  }
  return Object.fromEntries(names.map((k) => [k, parsed[k] ?? ""])) as Record<
    (typeof names)[number],
    string
  >;
}
