# Contributing to LocalAPI

Use Node.js 22.15+ (22.x) or 24 LTS. Run npm ci in the root and npm --prefix examples/nextjs ci. Then run npm run format:check, npm run lint, npm run typecheck, npm run example:build, npm test and npm run test:package. Commit the lockfile with dependency changes. Core tests run against local deterministic fixtures only. Use LOCALAPI_BROWSER_BIN=/path/to/chromium to exercise the optional Chromium check. If you have an authorized local runtime, run node scripts/live-smoke.mjs against your configured gateway to verify a live setup. Never include your configuration, credentials, or model weights in a contribution.

Changes touching provider behavior should state what was verified with the fixture and what was checked on a real model. Never label documentation-only compatibility as a live test. Keep test prompts and example keys synthetic. Do not run network probes against third-party gateways.
