import { fileURLToPath } from "node:url";

const cli = new URL("./node_modules/next/dist/bin/next", import.meta.url);
process.env.NEXT_TELEMETRY_DISABLED = "1";
process.argv[1] = fileURLToPath(cli);
await import(cli.href);
