# LocalAPI benchmark

This is an automated developer benchmark, not user research. A passing fixture is not a real inference compatibility result. Same-machine tests use fresh loopback ports, a running deterministic fixture and the same built Next.js example. The example makes a real server-to-server request and consumes the entire SSE stream.

## Reproduce the measured fixture path

From the repository root, using Node.js 24 LTS:

    npm ci
    npm run build
    npm --prefix examples/nextjs ci
    npm run example:build
    BENCH_NEXT=1 node scripts/benchmark.mjs > mock-next.json
    BENCH_NEXT=1 node scripts/benchmark.mjs > mock-next-repeat.json

BENCH_COLD is 3–10 fresh-config trials (default 5), and BENCH_RUNS is 5–50 paired warm requests (default 30). Omitting BENCH_NEXT measures the JSON path only. Normal benchmark tests use disposable files; do not run the benchmark on a user’s long-running gateway. The script returns nonzero on fixture assertion failures. Optional competitor smoke reports its failure separately without changing the local fixture result.

- **Preinstalled, fresh config:** From immediately before the setup CLI process starts until first nonempty SSE content and until completion, separately. Fixture, dependencies and production Next build are already prepared. Includes setup, gateway readiness, Next start and the app server route. Not a browser paint measurement. The Chromium integration test separately verifies rendered content in an actual browser without timing it.
- **Startup:** First gateway process to successful health response, fresh-config startup median, and subsequent processes restarting with the same config. The fixture and machine are already warm; no OS cache flush.
- **Warm JSON:** Alternate direct-upstream and gateway order, with three untimed warm-ups per path. Same payload, model behavior, fixture, machine and POST boundary; no intentional delay. Measure request to complete JSON. Paired overhead is the median of per-pair differences, not a difference of medians. p95 is reported only at n≥30.
- **Warm streaming:** Same Next.js app route, model answer and fixed prompt; record first nonempty content delta at a local HTTP client. The direct Next process talks directly to the fixture. The LocalAPI Next process calls the gateway. Both consume SSE through termination.
- **Diagnostics:** Wrong client key, wrong client alias and deliberately unreachable loopback upstream. Verify a response fails, time doctor, select the known-good settings or restart the gateway, then re-run doctor successfully. These times are automated process times, not human recovery times. An invalid runtime model ID is also fixture-tested in the core suite.

### Setup steps, counting only the preinstalled path

Automated LocalAPI path to the rendered app: 3 commands (setup, gateway start, app start), 0 prompts, 0 manual edits, 2 shell/browser context switches (switch terminals, then open the app). Entering the prompt and submitting it in the browser is shared across competitors and excluded from command count. The non-interactive CLI takes one explicit endpoint and model; it does not skip verification. The guided alternative has a variable number of prompts depending on detection, model availability and whether you picked an env file ahead of time. Installation timing, browser paint timing and real model runs were not measured.

## Competitive protocol and blockers

Compare the same loaded, already-running real model and the same Next app, CPU, prompts, and low-privilege app credentials. Include a separate preinstalled trial, rotate product order, restore clean gateway state, and pin versions. Turn off optional cache, fallback and cloud routing. Time from the first setup action through the first visible nonempty assistant message in a clean browser context. Report app install and model downloads separately. For fixture-based proxy overhead use an equivalent direct baseline and validate the same completed output. For containers bind published gateway/UI ports to loopback only; attach the fixture to an isolated test network without publishing its port.

### OmniRoute 3.8.55

Official native path for the pinned package; npm installation was attempted but reached the workspace storage limit.

    npm install --prefix ./bench-omniroute --ignore-scripts --include=optional omniroute@3.8.55
    ./bench-omniroute/node_modules/.bin/omniroute setup

Use the pinned CLI help for the isolated data directory, login and test-provider options. If the guided flow cannot configure the fixed custom endpoint directly, use the dashboard’s Custom OpenAI-Compatible node, point it to your already-running local runtime, run the provider connection test, select the exact model and create a gateway app key. Use the fixed provider/model prefix and turn off auto-routing. Follow the [pinned CLI reference](https://github.com/cheaper-inference/OmniRoute/blob/release/v3.8.55/docs/reference/CLI-TOOLS.md) and [setup guide](https://github.com/cheaper-inference/OmniRoute/wiki/setup-guide). Guided setup and provider testing are not treated as missing features.

### LiteLLM 1.113.5

Pinned native install and fixed single-model proxy path:

    uv pip install --target ./bench-litellm 'litellm[proxy]==1.113.5'

See [proxy configuration](https://docs.litellm.ai/docs/proxy/configs) and [virtual keys](https://docs.litellm.ai/docs/proxy/virtual_keys). Configure local-chat via openai/fixture, api_base pointed at your fixture’s /v1 endpoint, and the fixture upstream bearer value. Keep the listener on loopback. The no-database master-key path is **not** equivalent to a least-privilege app key. For equivalent auth set up the documented PostgreSQL-backed virtual key restricted to the test model. No PostgreSQL server/container runtime was available in this test workspace. The optional privileged smoke starts the same fixed proxy with a throwaway master key and times it only as a non-equivalent diagnostic:

    BENCH_NEXT=1 BENCH_LITELLM_BIN="$PWD/bench-litellm/bin/litellm" \
      BENCH_LITELLM_PYTHONPATH="$PWD/bench-litellm" node scripts/benchmark.mjs

### The Open Company’s llmgateway v1.30.0

This is the [theopenco/llmgateway project](https://github.com/theopenco/llmgateway/releases/tag/v1.30.0), not another similarly named gateway. A running Docker/Podman backend was not available. Follow the [unified Docker guide](https://docs.llmgateway.io/self-host/docker) with a pinned image tag (confirm availability rather than substituting latest), isolated project storage and its own throwaway project key. The [custom provider guide](https://docs.llmgateway.io/features/custom-providers) documents configuring exact test URLs; use the supported self-hosted private provider option only if needed for a fixture inside your isolated network. Record that prerequisite separately. Start a local project, configure/test the fixed provider/model, then point the same Next server at the self-hosted /v1 endpoint. Do not mix in hosted authentication or hosted inference.

## Observed results

See the result tables below and the raw fixture samples in [benchmark-results.json](benchmark-results.json).

Two post-hardening runs on AMD EPYC 9V74, Linux x64 (kernel 6.18.64), Node 24.24.0, Next.js 16.5.2; milliseconds. Run 1 / run 2:

| Metric                                            |         Run 1 |         Run 2 |
| ------------------------------------------------- | ------------: | ------------: |
| Clean setup, n=5                                  |         108.4 |          92.9 |
| Clean config to first Next SSE text, n=5          |         690.7 |         598.4 |
| Clean config to complete Next response, n=5       |         690.9 |         598.6 |
| First gateway process to health, single sample    |          81.7 |          71.9 |
| Fresh-config startup median, n=5                  |          78.9 |          73.9 |
| Warm-machine restart median, n=5                  |          69.8 |          72.5 |
| Direct JSON median/p95, n=30                      |   0.63 / 0.89 |   0.66 / 0.90 |
| Gateway JSON median/p95, n=30                     |   1.81 / 3.70 |   2.38 / 4.39 |
| Paired JSON overhead median/p95, n=30             | +1.20 / +3.07 | +1.60 / +3.80 |
| Warm Next first text direct/gateway medians, n=30 |   3.78 / 5.52 |   3.56 / 5.01 |

| Fixture fault        | HTTP / doctor ID           | Diagnose, run 1 / 2 |            Recovery, run 1 / 2 |
| -------------------- | -------------------------- | ------------------: | -----------------------------: |
| Wrong app key        | 401 / GATEWAY_AUTH         |          86 / 89 ms |                     87 / 92 ms |
| Wrong alias          | 404 / ALIAS_UNKNOWN        |          84 / 96 ms |                     76 / 85 ms |
| Unreachable upstream | 502 / UPSTREAM_UNREACHABLE |         90 / 131 ms | 192 / 178 ms including restart |

Each diagnostics figure is one isolated fault trial in that run. LocalAPI lost to the direct fixture path on warm proxy latency, as expected. Before the key lookup was optimized a preliminary warm run saw 1.93 ms median paired overhead; avoiding repeated full config parses while still checking atomic config identity on each authenticated request reduced the medians above. This is not a controlled claim about the size of the improvement. The gateway does not accelerate model generation.

| Compared product            | Equivalent clean-to-app workflow, diagnostics and overhead | Outcome                                                                                                                          |
| --------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| LocalAPI                    | Measured with deterministic HTTP fixture only              | No real-model or competitor win claimed                                                                                          |
| OmniRoute 3.8.55            | Not measured                                               | npm install reached workspace disk limit; no completed app response                                                              |
| LiteLLM 1.113.5             | Not measured                                               | Native package installed, but disposable master-key readiness timed out; no equivalent PostgreSQL-backed key in this environment |
| theopenco/llmgateway 1.30.0 | Not measured                                               | No Docker/Podman backend configured                                                                                              |

A usable LocalAPI fixture run does not establish how the products compare on real models. Install timing and live-provider smoke tests remain unmeasured.
