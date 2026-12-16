import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
const staged = process.argv.includes("--staged");
const args = staged
  ? ["diff", "--cached", "--name-only", "--diff-filter=ACM", "-z"]
  : ["ls-files", "-z"];
const files = execFileSync("git", args, { encoding: "utf8" })
  .split("\0")
  .filter(Boolean);
const checks = [
  [
    "private key PEM",
    /-----BEGIN (?:OPENSSH|RSA|EC|DSA|ENCRYPTED) PRIVATE KEY-----/,
  ],
  [
    "GitHub token",
    /(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/,
  ],
  ["cloud API key", /(?:sk-proj-[A-Za-z0-9_-]{30,}|AKIA[A-Z0-9]{16})/],
  [
    "literal LocalAPI secret",
    /^\s*LOCALAPI_API_KEY\s*=\s*["']?(?:lap_|localapi_)[A-Za-z0-9_-]{32,}/m,
  ],
];
let failed = false;
for (const path of files) {
  if (/(^|\/)\.env(?:\.|$)/.test(path) && !path.endsWith(".env.example")) {
    console.error("Potential private env file: " + path);
    failed = true;
    continue;
  }
  const bytes = staged
    ? execFileSync("git", ["show", ":" + path], { maxBuffer: 4 * 1024 * 1024 })
    : await readFile(path);
  if (bytes.includes(0)) continue;
  const body = bytes.toString("utf8");
  for (const [label, pattern] of checks)
    if (pattern.test(body)) {
      console.error(label + " in " + path);
      failed = true;
    }
}
if (failed) process.exitCode = 1;
else
  console.log(
    "Checked " + files.length + " files for accidental credential patterns.",
  );
