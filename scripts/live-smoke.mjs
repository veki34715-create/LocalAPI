// Opt in explicitly. This uses your operator-provided URL and real model.
const {
  LOCALAPI_BASE_URL: base,
  LOCALAPI_API_KEY: key,
  LOCALAPI_MODEL: model = "local-chat",
} = process.env;
if (!base || !key) {
  console.error("Set LOCALAPI_BASE_URL and LOCALAPI_API_KEY in this process.");
  process.exit(2);
}
const r = await fetch(base.replace(/\/$/, "") + "/chat/completions", {
  method: "POST",
  redirect: "error",
  headers: {
    Authorization: "Bearer " + key,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    model,
    messages: [{ role: "user", content: "Say hello." }],
    max_tokens: 24,
  }),
  signal: AbortSignal.timeout(60000),
});
if (!r.ok) {
  console.error("Gateway returned HTTP " + r.status);
  process.exit(1);
}
const parsed = await r.json();
if (
  typeof parsed.choices?.[0]?.message?.content !== "string" ||
  !parsed.choices[0].message.content.trim()
)
  throw new Error("Gateway did not return assistant text.");
console.log("Live gateway returned assistant text.");
