# API subset and adapters

GET /healthz returns only {"ok":true}; it is not a readiness probe. GET /v1/models requires a LocalAPI bearer key and returns a list of configured public aliases, with OpenAI-compatible model objects. No upstream identifiers or URLs are returned.

POST /v1/chat/completions requires the same bearer key and uncompressed UTF-8 application/json. Required fields are model (public alias) and messages (nonempty array). Each message has exactly role (system, user, assistant) and string content. Optional fields: stream (boolean, false by default), max_tokens (positive integer within the configured maximum, default the maximum) and temperature (0 through 2). Unknown fields, tool requests, images, structured output, additional choices, and other OpenAI endpoints are not supported. The upstream must respect output requests for an actual token cap; LocalAPI independently enforces response bytes and deadline.

JSON success has object chat.completion, an ID, UNIX creation time, the public model alias, and exactly one assistant choice. Finish reasons are stop, length and content_filter. Usage is returned only when the upstream provides valid counts. JSON errors have error.code, error.type, a safe error.message, and request_id. SSE uses one JSON data frame per chunk with assistant role and content deltas, emits a finish chunk, then data: [DONE]. On partial failure after headers, the gateway sends a safe error data frame when possible or closes the stream. Treat any stream missing [DONE] as incomplete. An SSE HTTP 200 is not proof of completion.

The shared adapter fixes two upstream paths, optional GET /models and POST /chat/completions, relative to the operator’s API base. It uses standard Bearer upstream authentication (optional), one text choice, standard JSON, or UTF-8 SSE with a valid finish reason and [DONE]. Redirects are never followed. Provider requests for tools, multimodal messages, and nonstandard payloads require a deliberately reviewed adapter and matching gateway API extension.

Adapter functions in src/adapter.ts:

- verify(target, signal) issues real bounded chat and requires nonempty text.
- discoverModels(target, signal) optionally lists visible model IDs.
- chat(target, input, signal) yields a sanitized single response.
- streamChat(target, input, signal, maxBytes) yields stream parts with the same sanitized subset.

Minimal example for a known compatible server (source-level, not a runtime plugin):

    import { openAICompatibleAdapter, type UpstreamAdapter } from './adapter.js';
    export const privateRuntime: UpstreamAdapter = {
      ...openAICompatibleAdapter,
      verify: openAICompatibleAdapter.verify,
    };

For a genuinely different protocol implement these methods in source with explicit headers, fixed routes, strict shape checks, size bounds and cancellation. Wire it into gateway/setup dispatch in a reviewed build; this version has no dynamic adapter registry. Do not download or execute plugins at runtime. Compatibility was tested against an HTTP fixture, not real instances of the four presets. Optional live smoke is documented in CONTRIBUTING.md.
