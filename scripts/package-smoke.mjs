import { mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
const npmArgs = process.env.npm_execpath;
const runNpm = (args, cwd) => {
  if (!npmArgs) throw new Error("Run using npm run test:package.");
  return execFileSync(process.execPath, [npmArgs, ...args], {
    cwd,
    encoding: "utf8",
  });
};
const root = process.cwd();
const version = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
).version;
const folder = await mkdtemp(join(tmpdir(), "localapi-pack-"));
try {
  const [pack] = JSON.parse(
    runNpm(["pack", "--json", "--pack-destination", folder], root),
  );
  if (!pack.files.some((file) => file.path === "dist/cli.js"))
    throw new Error("Missing built CLI.");
  const install = join(folder, "install");
  await mkdir(install);
  runNpm(
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      join(folder, pack.filename),
    ],
    install,
  );
  const versionText = runNpm(
    ["exec", "--offline", "--", "localapi", "--version"],
    install,
  ).trim();
  if (versionText !== version)
    throw new Error("Unexpected packaged version: " + versionText);
  if (
    !/setup/.test(
      runNpm(["exec", "--offline", "--", "localapi", "--help"], install),
    )
  )
    throw new Error("Packaged help missing.");
  console.log(
    "Isolated package installed; localapi --version and --help passed.",
  );
} finally {
  await rm(folder, { recursive: true, force: true });
}
