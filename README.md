# LocalAPI

**Connect the AI you already run on your computer to the app you’re building. Get a gateway URL, an API key, and a verified first response.**

    Browser → your app backend → LocalAPI (key + alias) → your AI runtime
           ← rendered response ← authenticated HTTP/SSE ← text generation

LocalAPI uses your compute. No cloud AI account, cloud key, hosted control plane, telemetry, automatic model downloads, or cloud fallback. There are no cloud inference fees when using a locally running model; hardware, power, and hosting still cost money. A LocalAPI key is for your gateway only, not OpenAI or the upstream.

## What it does

LocalAPI sits between your app’s backend and an AI runtime you control. It gives your backend a stable HTTP endpoint and a gateway key, verifies that the upstream model can answer, and maps the public alias `local-chat` to the upstream model ID. It supports text chat and streaming over server-sent events. It does not install a runtime, host models, or send requests to a cloud fallback.

- `GET /healthz`: gateway liveness, without credentials or runtime details.
- `GET /v1/models`: configured public aliases, with a LocalAPI key.
- `POST /v1/chat/completions`: authenticated text chat, with optional streaming.

## Quickstart: install and get a response

You need Git and **Node.js 22.15 or later in the 22.x series, or Node.js 24 LTS**, with npm. Git is optional if you download and extract the source ZIP from GitHub. Nothing needs to be installed globally.

### 1. Get the code and build it

```sh
git clone https://github.com/veki34715-create/LocalAPI.git
cd LocalAPI
npm ci
npm run build
npm --prefix examples/nextjs ci
```

No AI runtime yet? Skip to [the no-model demo](#try-it-without-downloading-a-model) to verify the app and gateway before installing one.

### 2. Start a local runtime and choose a model

If you already run an OpenAI-compatible runtime, keep it running and note its API base URL and exact model ID. With [Ollama](https://ollama.com/download), for example, start the Ollama app. If you use only its CLI and the server is not running, run `ollama serve` in a separate terminal and leave it open. Then download a local model and check its ID:

```sh
ollama pull qwen2.5:1.5b
ollama list
```

Use the exact tag from `ollama list`. This is an example of a [downloadable Ollama model](https://ollama.com/library/qwen2.5:1.5b), not a live compatibility claim. For LM Studio, download and load a local chat model, then start the server from the [Developer tab](https://lmstudio.ai/docs/developer/core/server). The [provider table](#providers) lists default URLs for the other runtimes.

### 3. Configure and start the gateway

In the terminal you used to build the project, stay in the LocalAPI folder. Run **setup first**:

```sh
node -- dist/cli.js setup --config .localapi/config.json --app-env examples/nextjs/.env.local
```

If setup detects Ollama, this is what to enter:

1. **`Use detected Ollama? (yes/no) [yes]:`** Press **Enter** (or type `yes`) to use Ollama.
2. **`Upstream base URL [http://127.0.0.1:11434/v1]:`** Press **Enter** to accept the default if Ollama is running on its normal port. You do not need to type the URL again. If you changed the port or use another runtime, enter its actual API base URL, including `/v1` when needed.
3. **`Model ID:`** If setup lists several models, type the exact ID of a downloaded local one, such as `qwen2.5:1.5b`. If it offers your model in brackets, press **Enter** to accept it. If no models are listed and you have not downloaded one, leave the question open, run `ollama pull qwen2.5:1.5b` in another terminal, then return and type `qwen2.5:1.5b`.

Text in brackets is a suggested default, not something you have to type. If more than one runtime is detected, select the one you actually started. Setup sends a small text request to verify the model and writes the gateway config to `.localapi/config.json` and the app settings to `examples/nextjs/.env.local`. Both files are ignored by Git. The app key stays in that private environment file; you do not need to copy it into the browser.

Wait for **`Verified text inference through the selected runtime.`** and for your shell prompt to return. Then start the gateway in that same terminal:

```sh
node -- dist/cli.js start --config .localapi/config.json
```

When you see **`LocalAPI listening:`**, leave that terminal running. Open a second terminal or tab for the app in Step 4. Do not stop or replace the gateway process.

For the Ollama example above, a non-interactive alternative to the setup command is:

```sh
node -- dist/cli.js setup --config .localapi/config.json --non-interactive --provider ollama --model qwen2.5:1.5b --app-env examples/nextjs/.env.local
```

Run **one** setup command, not both. For a manually configured runtime use `--provider custom --upstream "http://127.0.0.1:8080/v1" --model YOUR_MODEL_ID`, substituting your actual API base and model ID. LocalAPI will not switch models or download one for you.

#### If Ollama takes too long to load the model

If setup prints `UPSTREAM_TIMEOUT` and Ollama logs `499` after about one minute while loading the model, LocalAPI stopped waiting before the model was ready. The port can be correct even though the model hasn’t produced a reply.

1. Leave the Ollama server running. In another terminal, ask your downloaded chat model to answer directly. For example, if you already have `qwen2.5:7b`:

   ```sh
   ollama run qwen2.5:7b "Say hello."
   ```

2. Wait for actual reply text, then rerun the LocalAPI setup from the checkout root while the model is warm. Replace the model in this command with the exact **NAME** from `ollama list`, not the short value in the **ID** column:

   ```sh
   node -- dist/cli.js setup --config .localapi/config.json --non-interactive --provider ollama --model qwen2.5:7b --app-env examples/nextjs/.env.local
   ```

3. If Ollama itself cannot get the larger model to answer, try a smaller downloaded chat model. To try the smaller example, run `ollama pull qwen2.5:1.5b` and then `ollama run qwen2.5:1.5b "Say hello."`. When it answers, substitute `qwen2.5:1.5b` in your setup command. Do not select an embedding-only or cloud model for a local chat test.

Once setup verifies text inference, run the gateway start command from Step 3, then continue below.

### 4. Start the app and verify a reply

Start the app in a **second** terminal or tab. If the new terminal opened outside the project, first use `cd` with the path to your own cloned LocalAPI folder. You are in the right folder when it contains `package.json` and `examples/nextjs`.

```sh
npm --prefix examples/nextjs run dev
```

Keep both terminals running: one for LocalAPI and one for Next.js.

Open [http://127.0.0.1:3000](http://127.0.0.1:3000), type **Say hello.**, and click **Send**. Use the numeric loopback URL, not `localhost`. The app should display a streamed reply. This demo is for local development only; never expose it publicly.

To check the same authenticated gateway without a browser, run either of these from the root while the gateway is running:

```sh
node -- dist/cli.js doctor --app-env examples/nextjs/.env.local
node --env-file=examples/nextjs/.env.local examples/openai-sdk.mjs --stream
```

### Try it without downloading a model

After Step 1, use a fresh checkout or fresh config and environment-file paths. In a separate terminal, run `node test/fixture.mjs` and leave it open. It prints a URL ending in `/v1`. Copy that complete URL and substitute it for `FIXTURE_URL` below:

```sh
node -- dist/cli.js setup --config .localapi/config.json --non-interactive --provider custom --upstream "FIXTURE_URL" --model fixture --app-env examples/nextjs/.env.local
node -- dist/cli.js start --config .localapi/config.json
```

Then run Step 4. The example app should display **Fixture says hello.** This exercises the real HTTP and streaming path, but the reply is fixed test data rather than model inference.

### Optional: install the standalone CLI

From the built checkout:

```sh
npm pack
npm install --global ./localapi-0.1.0.tgz
localapi --version
localapi --help
```

After that, replace `node -- dist/cli.js` with `localapi` in the commands above. Keep the checkout if you want to run the Next.js example: the CLI tarball does not contain it.

## Integrate an existing app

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

Run `localapi doctor --app-env PATH` (or use `node -- dist/cli.js doctor --app-env PATH` from the checkout, or set the app’s actual three variables without passing a file). This checks gateway reachability, app authorization, and the public alias by making a real chat request through the full path. The file is parsed as text, not executed. A good health response alone does not prove a model works.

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
