# Threat model and defaults

| Actor                                  | Boundary and residual risk                                                                                                                                                                                                                                |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Untrusted browser page                 | Loopback bind, strict host verification and explicit exact Origin matching (none by default). No wildcard or reflection. A local privileged process can impersonate a browser; browser checks are not client authentication.                              |
| Unauthenticated remote or local client | Only minimal health is public. Gateway routes require a high-entropy key; a global rate cap applies to supported API routes including rejected authentication. Network exposure still requires a protected private route.                                 |
| Client with a valid key                | Can generate text on any public alias. Cannot set target, model ID beyond alias, upstream headers/path or capabilities. Rate, input, time and concurrency limits bound ordinary usage but are not billing quotas or hard process limits.                  |
| Operator                               | May intentionally configure local/private or HTTPS upstreams. Verify ownership and correctness of endpoint and DNS. Do not configure endpoints that should not receive your prompts. On-box administrators and equivalent processes are trusted.          |
| Misbehaving upstream                   | Fixed paths, explicit headers, separate optional credential, TLS certificate validation, no redirects, bounded reads, malformed-stream checks and cancellation. Upstream output remains untrusted app data. A runtime can still choose to record prompts. |

Default binding is 127.0.0.1:8787. Numeric listener authority is accepted on loopback. Off-loopback requires an explicit --host and a matching --allow-host, and startup warns. allowedHosts accepts explicit authorities; a host-only entry also matches that host on the configured listener port. Set allowedOrigins only to canonical exact HTTP(S) origins you trust. No Origin is normal for server-side requests. Forwarded, X-Forwarded-* and client identity headers are ignored, never used to bypass Host/Origin checks and never forwarded. There is no trusted-proxy mode. Keep proxy access private and validate your exact Host end to end.

LocalAPI does not forward the client key, Cookie, or any arbitrary client header. It never logs prompts, completions, Authorization, or raw upstream errors. HTTP errors expose only allowlisted metadata and request IDs. Config keeps fixed-length SHA-256 digests of 256-bit random keys. Digests are compared in constant time; per-service key records are reloaded for new HTTP requests. Upstream credential values are read via separate environment variable references. Avoid symlinked secret files; files are written atomically where supported. Protect the config directory and process environment; brief coexistence of separate env/config writes is not a multi-file transaction.

| Limit                                         | Default                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------ |
| Request body                                  | 64 KiB                                                                   |
| Messages / chars per message                  | 32 / 8,000 UTF-16 code units                                             |
| max_tokens request cap                        | 2,048                                                                    |
| Active chat / waiting                         | 4 / 8                                                                    |
| Request deadline (including queue and stream) | 60 seconds                                                               |
| Stream/upstream and output body cap           | 2 MiB default; the adapter also independently bounds JSON reads at 4 MiB |
| Global / per-key fixed minute windows         | 120 / 60 supported API requests                                          |
| Incoming sockets / header bytes               | 256 / 8 KiB                                                              |

Settings are private Config JSON. Rate limits are in-memory, per instance and reset on process restart. Fixed windows allow boundary bursts. Streaming is backpressured, byte and time bounded, and cancellation aborts the upstream request. During shutdown the listener stops accepting new work, allows in-flight work a bounded grace period, then aborts the remainder. For public applications implement separate end-user authorization, async usage limits and abuse monitoring in your application.
