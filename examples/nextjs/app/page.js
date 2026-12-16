"use client";
import { useRef, useState } from "react";

export default function Page() {
  const [prompt, setPrompt] = useState("");
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const controller = useRef(null);
  async function send(event) {
    event.preventDefault();
    if (!prompt.trim() || controller.current) return;
    const active = new AbortController();
    controller.current = active;
    setBusy(true);
    setAnswer("");
    setError("");
    let reader;
    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt }),
        signal: active.signal,
      });
      if (!response.ok)
        throw new Error((await response.json()).error || "Request failed.");
      if (!response.body)
        throw new Error("The browser did not receive a stream.");
      reader = response.body.getReader();
      const decode = new TextDecoder();
      let pending = "",
        finished = false;
      while (!finished) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += decode.decode(value, { stream: true });
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(pending))) {
          const frame = pending.slice(0, boundary.index);
          pending = pending.slice(boundary.index + boundary[0].length);
          const data = frame
            .split(/\r?\n/)
            .filter((x) => x.startsWith("data:"))
            .map((x) => x.slice(5).replace(/^ /, ""))
            .join("\n");
          if (!data) continue;
          if (data === "[DONE]") {
            finished = true;
            break;
          }
          const chunk = JSON.parse(data);
          if (chunk.error)
            throw new Error("LocalAPI reported a streaming error.");
          const token = chunk.choices?.[0]?.delta?.content;
          if (typeof token === "string") setAnswer((value) => value + token);
        }
      }
      if (!finished) throw new Error("The stream ended early. Try again.");
    } catch (failure) {
      if (!active.signal.aborted)
        setError(
          failure instanceof SyntaxError
            ? "LocalAPI returned an invalid stream."
            : failure.message,
        );
    } finally {
      if (reader) void reader.cancel().catch(() => {});
      controller.current = null;
      setBusy(false);
    }
  }
  return (
    <main>
      <p className="badge">LOCALAPI / LOOPBACK DEMO</p>
      <h1>Local Chat</h1>
      <p className="intro">
        Try streaming a reply through your local gateway. The gateway key stays
        on the server.
      </p>
      <form onSubmit={send}>
        <label htmlFor="prompt">Message</label>
        <textarea
          id="prompt"
          placeholder="How does LocalAPI streaming work?"
          value={prompt}
          maxLength={4000}
          onChange={(event) => setPrompt(event.target.value)}
        />
        <div className="actions">
          <button type="submit" disabled={busy || !prompt.trim()}>
            Send message
          </button>
          {busy && (
            <button
              className="stop"
              type="button"
              onClick={() => controller.current?.abort()}
            >
              Stop
            </button>
          )}
        </div>
      </form>
      <section aria-label="Reply" aria-live="polite">
        <h2>Reply</h2>
        <p className="response">
          {answer ||
            (busy ? "Waiting for LocalAPI…" : "Your reply will appear here.")}
        </p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </section>
    </main>
  );
}
