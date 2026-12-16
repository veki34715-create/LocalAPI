# LocalAPI

**Connect the AI you already run on your computer to the app you’re building. Get a gateway URL, an API key, and a verified first response.**

    Browser → your app backend → LocalAPI (key + alias) → your AI runtime
           ← rendered response ← authenticated HTTP/SSE ← text generation

LocalAPI uses your compute. No cloud AI account, cloud key, hosted control plane, telemetry, automatic model downloads, or cloud fallback. There are no cloud inference fees when using a locally running model; hardware, power, and hosting still cost money. A LocalAPI key is for your gateway only, not OpenAI or the upstream.

## First response in the example app

Use Node.js 22.15+ (22.x) or 24 LTS and npm. From an extracted source checkout:

    npm ci
    npm run build
    npm --prefix examples/nextjs ci
    node -- dist/cli.js setup --app-env examples/nextjs/.env.local
    node -- dist/cli.js start

Before setup, start one supported runtime and select/load a downloaded model. Setup detects supported default loopback endpoints, asks which to use if more than one answers, and sends a small text request to verify your model. If discovery is unavailable, type the model ID. Never put secrets in command-line arguments. Leave the gateway running. In another terminal, at the checkout root:

    npm --prefix examples/nextjs run dev

Open [127.0.0.1:3000](http://127.0.0.1:3000), enter **Say hello.**, and click **Send**. The browser renders the streamed answer from its own server route. Use the numeric loopback URL, not localhost. This demo is local development only and must not be deployed publicly.

**CI fixture / no model download:** In a separate terminal run node test/fixture.mjs. Copy its printed URL. Replace the setup command above with:

    node -- dist/cli.js setup --config .localapi/config.json --non-interactive --provider custom --upstream "<fixture-url>" --model fixture --app-env examples/nextjs/.env.local
    node -- dist/cli.js start --config .localapi/config.json

Use a fresh checkout for this command or choose new config/env paths. The page should render **Fixture says hello.** This is real HTTP across all hops, but the reply is deterministic fixture text, not live inference.

### Install the CLI from a built checkout

    npm pack
    npm install --global ./localapi-0.1.0.tgz
    localapi --version
    localapi --help

Then use localapi instead of node -- dist/cli.js. No registry publication is required. The checkout contains the example app; it is not in the CLI tarball.

### Integrate an existing app

Set these three variables **on your server**. Setup can write the actual values to a path you select, with --app-env PATH:

    LOCALAPI_BASE_URL=http://127.0.0.1:8787/v1
    LOCALAPI_API_KEY=<generated-locally>
    LOCALAPI_MODEL=local-chat

Use the alias, not the upstream model ID. Add .env.local (or your chosen filename) to your app’s Git ignore rules and keep the key out of HTML, browser bundles, NEXT_PUBLIC_ variables and browser network responses. Use the credential source your backend will actually read.

With those server variables loaded, [the curl example](examples/chat.sh) uses a JSON request over HTTP; add --stream for SSE. [The OpenAI JavaScript SDK example](examples/openai-sdk.mjs) uses new OpenAI with baseURL set to LOCALAPI_BASE_URL, apiKey set to LOCALAPI_API_KEY, and model set to LOCALAPI_MODEL. When calling the gateway from a browser app, let your own authenticated backend make that call. See [the Next.js example](examples/nextjs/) for route and client code.

### Keep the application stable while changing runtimes

Stop LocalAPI, edit only the baseUrl and model (and credentialEnv if needed) under aliases.local-chat in the private gateway config, then restart LocalAPI. Leave host, port, alias, and keys unchanged. Run doctor with the original app env file and try the app again. This swap is fixture-tested. New alias targets require a restart; key revocations do not.

## Providers

All presets use the same compatible chat protocol. Detection checks model listings at four known loopback URLs only. A matching port is a hint, not a software fingerprint or proof of model readiness. An explicit --upstream skips detection.

| Preset    | Starting API base         | Choose a local model                                                                            |
| --------- | ------------------------- | ----------------------------------------------------------------------------------------------- |
| Ollama    | http://127.0.0.1:11434/v1 | Start Ollama and choose a downloaded local model by its exact tag. Do not select a cloud model. |
| LM Studio | http://127.0.0.1:1234/v1  | Load a downloaded model in the Developer view and start the local server.                       |
| llama.cpp | http://127.0.0.1:8080/v1  | Start llama-server with your local GGUF and supply its exposed model ID or server model alias.  |
| vLLM      | http://127.0.0.1:8000/v1  | Serve an existing local model path and use its configured served model name.                    |
| Custom    | user-supplied HTTP(S)     | Provide the API base and exact ID; model listing is optional and real chat must succeed.        |

For a protected upstream pass --credential-env YOUR_UPSTREAM_TOKEN_VAR, then inject that **upstream** secret into the gateway process separately from the app. A runtime without a callable API, or one with a different wire protocol, needs an adapter. LocalAPI does not verify where an arbitrary configured endpoint performs inference. See [the protocol and adapter guide](docs/ADAPTERS.md) for what has actually been tested.

## Troubleshooting

Run localapi doctor --app-env PATH (or set the app’s actual three variables without passing a file). This checks gateway reachability, app authorization, and the public alias by making a real chat request through the full path. The file is parsed as text, not executed. A good health response alone does not prove a model works.

| Diagnostic                              | Next action                                                                                                                             |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| GATEWAY_URL / GATEWAY_UNREACHABLE       | Check the app’s base URL and start the listener; make sure your app can reach that host.                                                |
| GATEWAY_AUTH                            | Correct the app key or issue a new one; a revoked key must be replaced.                                                                 |
| ALIAS_UNKNOWN                           | Set the app model to a published alias such as local-chat.                                                                              |
| UPSTREAM_UNREACHABLE / UPSTREAM_AUTH    | Start or reconnect the runtime; check its configured URL or its separate credential variable.                                           |
| UPSTREAM_MODEL / UPSTREAM_CHAT_REJECTED | Check the exact ID, load the model, and verify the provider’s chat API base. Some runtimes do not identify the cause in their response. |
| UPSTREAM_PROTOCOL / UPSTREAM_TIMEOUT    | Check text-chat compatibility and whether the model is loaded and responsive.                                                           |
| PORT_IN_USE                             | Stop the competing listener or select a different LocalAPI port.                                                                        |

By default config lives at ~/.config/localapi/config.json (override with --config or LOCALAPI_CONFIG). Set --overwrite only if replacing existing config is intended; writing an existing app env also needs --overwrite-env. Key create issues a separate per-service key; key list shows IDs and labels only; key revoke ID rejects subsequent requests as soon as the atomic change lands. Already admitted requests are not interrupted. On Unix config and generated env files use owner-only permissions; Windows users should use a private directory with appropriate ACLs.

## Deploy safely

1. **Backend and gateway on the same machine:** Keep the gateway and runtime on loopback; the backend uses 127.0.0.1:8787. Keep credentials server-side.
2. **Backend elsewhere with a private route:** Keep the runtime and gateway bound to the operator’s loopback interface. On the backend machine, forward a local port over an authenticated SSH connection to the gateway host; for example, ssh -N -L 127.0.0.1:8787:127.0.0.1:8787 operator@gateway-machine. Verify the SSH host key and restrict forwarded destinations. The backend still uses local port 8787; only the SSH transport needs to be reachable. Do not expose gateway or model ports. The operator’s machine must stay online. For private HTTPS with a reverse proxy instead, authenticate the private transport, use an explicit allowed Host, and do not trust forwarded identity.
3. **Public website using your model:** Make only the website/backend public. Require user authentication and authorization where appropriate, bound requests, enforce abuse and data controls, and forward via the private route above. The demo route has no user identity or quota per visitor and is not a public backend.
4. **Each visitor uses their own runtime:** This isn’t automatic. The hosted backend’s localhost is the host, not the visitor’s PC. The visitor needs to run their own model and gateway, and use an explicit safe local companion or privately paired backend path. Do not put their gateway key in a public frontend, open firewalls, or hand untrusted websites a direct gateway credential.

See [security and defaults](docs/THREAT-MODEL.md), [benchmark methodology and results](docs/BENCHMARKS.md), and [how to contribute](CONTRIBUTING.md). Mock compatibility is not a live-provider claim.

LocalAPI project code is [MIT](LICENSE). Models and dependencies keep their respective licenses.
