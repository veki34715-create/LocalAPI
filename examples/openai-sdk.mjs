import OpenAI from "openai";
const apiKey = process.env.LOCALAPI_API_KEY;
if (!apiKey) throw new Error("Set LOCALAPI_API_KEY to the local gateway key.");
const client = new OpenAI({
  apiKey,
  baseURL: process.env.LOCALAPI_BASE_URL || "http://127.0.0.1:8787/v1",
});
const request = {
  model: process.env.LOCALAPI_MODEL || "local-chat",
  messages: [{ role: "user", content: "Say hello." }],
};
if (process.argv.includes("--stream")) {
  const stream = await client.chat.completions.create({
    ...request,
    stream: true,
  });
  for await (const chunk of stream)
    process.stdout.write(chunk.choices[0]?.delta?.content || "");
  process.stdout.write("\n");
} else {
  const completion = await client.chat.completions.create(request);
  console.log(completion.choices[0]?.message?.content);
}
