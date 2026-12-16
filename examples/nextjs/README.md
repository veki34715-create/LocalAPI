# LocalAPI + Next.js

A local, single-turn streaming chat. The browser sends the prompt to the same-origin
Next.js route. The route adds the bearer key on the server and forwards the SSE response.
No key goes into browser JavaScript or the browser's request.

1. Set up and start LocalAPI from the root project. This demo expects the gateway at
   `http://127.0.0.1:8787/v1` and the model alias `local-chat` by default.
2. Copy `.env.example` to `.env.local` **inside this directory** and set
   `LOCALAPI_API_KEY` to the **local gateway key**, not an upstream provider key.
   Leave it server-only (never prefix it with `NEXT_PUBLIC_`). Don't commit it.
3. Run `npm ci`, then `npm run dev` in this directory. Open
   [http://127.0.0.1:3000](http://127.0.0.1:3000). Use this exact host; `localhost`
   is intentionally rejected by the default route configuration.
4. To run the production build locally, use `npm run build && npm start`.
   If choosing a different port, pass it after `-- --port` and update
   `LOCALAPI_DEMO_ORIGIN` to the exact browser origin.

**Local demo only.** Do not expose it on a LAN, public host, public preview or reverse
proxy. The loopback binding and exact Host/Origin checks fence off ordinary cross-site
browser requests; they aren't user authentication. Local processes can call the route.
A deployed application needs its own authentication, access controls and abuse limits.
