# @lyeve-labs/client-realtime

Realtime clients for LyEve Core. WebSocket pub/sub and Server-Sent Events.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6.svg)](https://www.typescriptlang.org)

## Quick start

1. Install the package.

   ```bash
   pnpm add @lyeve-labs/client-realtime
   ```

2. Serve your page from an origin the engine accepts. That is the engine's own
   host, or an origin listed in its `CORS_ORIGINS` setting, which defaults to
   `http://localhost:5173`. The engine refuses a WebSocket handshake with no
   `Origin` header, and both clients use browser APIs, so they run in a browser
   page.

3. Sign in on the same site, so the browser holds the session cookie that
   `/api/admin/auth/login` sets. The cookie authenticates both transports. The
   WebSocket client can send a token instead, as [WebSocket](#websocket) shows.

4. Connect both clients to the engine's API port (3002 by default), not the
   admin port.

   ```ts
   import { createWSClient, SSEClient } from "@lyeve-labs/client-realtime";

   // WebSocket pub/sub
   const ws = createWSClient({
     baseUrl: "http://localhost:3002",
     topic: "content:articles",
   });
   ws.on("message", (data) => console.log(data));
   ws.connect();

   // Server-Sent Events
   const sse = new SSEClient({
     baseUrl: "http://localhost:3002",
     options: { onEvent: (event) => console.log(event.topic, event.action) },
   });
   sse.connect();
   ```

5. Create an `articles` entry. The WebSocket logs an `ack` as soon as it
   connects, then one `event` per change. The SSE client has no filter, so it
   hears the change on the catch-all topic `*`:

   ```
   { type: "ack", id: 0, data: { conn_id: "KFpK4w0DbL_qUwfpZUMXlg", topics: ["content:articles"] }, ts: "..." }
   { type: "event", topic: "content:articles", id: 118, data: { action: "create", record_id: "47b28116-...", schema: "articles" }, ts: "..." }
   * create
   ```

## What's in the box

- **WebSocket pub/sub:** topic-based messaging with auto-reconnect and
  exponential backoff.
- **SSE client:** content, schema, presence and flow events, subscribed by topic.
- **Connection guards:** re-entrant `connect()` is safe. Guards check both
  `connected` and `connecting` states.
- **Event buffer:** the SSE client keeps the last 200 events, newest first.
- **Status tracking:** `status` and `lastError` on both clients. The SSE client
  also keeps `latestEvent`.

## Requirements

- A browser page, as the quick start describes. Node has no `EventSource`, and
  its `WebSocket` sends no `Origin` header, so neither client connects from
  Node.
- **Node 24** or newer to install and bundle the package.

## Install

```bash
pnpm add @lyeve-labs/client-realtime
# or npm install @lyeve-labs/client-realtime
# or yarn add @lyeve-labs/client-realtime
```

## Use

### WebSocket

```ts
import { createWSClient } from "@lyeve-labs/client-realtime";

const ws = createWSClient({
  baseUrl: "http://localhost:3002",
  topic: "content:articles",
  token: sessionToken,
  // the defaults:
  maxReconnectAttempts: 10,
  reconnectBaseDelay: 1000,
  reconnectMaxDelay: 30000,
});

ws.on("message", (data) => console.log("received:", data));
ws.on("open", () => console.log("connected"));
ws.on("close", () => console.log("disconnected"));
ws.on("error", (err) => console.error(err));

ws.connect();
// Later: ws.close();
```

`topic` takes one topic, and without it the socket subscribes to `*`. `token`
is a session token or an API key. Every message is the engine's envelope,
parsed from JSON: `type` (`ack` first, then `event`), `topic`, `id`, `data` and
`ts`. The `data` of an event is the payload the topic table below describes.

`token` never reaches the URL. A browser cannot set request headers on a
WebSocket handshake but it can offer subprotocols, so the credential goes
there:

```
Sec-WebSocket-Protocol: lyeve.v1, lyeve.bearer.<token>
```

The server selects `lyeve.v1` in its response, which is what makes the browser
accept the handshake. Query strings are written to proxy access logs, kept in
browser history and sent on in `Referer`, so a credential must not travel in
one. Earlier releases of this package put it there. The server never read it,
and it is gone.

A refused handshake, such as one from an origin the engine does not accept,
reaches the client as an `error` and a `close` with code 1006. The client then
retries until `maxReconnectAttempts` runs out.

### SSE

```ts
import { SSEClient } from "@lyeve-labs/client-realtime";

const sse = new SSEClient({
  baseUrl: "http://localhost:3002",
  options: {
    filter: {
      schemas: ["articles"],
      topics: ["schema:changed"],
    },
    onEvent: (event) => {
      console.log(event.topic, event.schema, event.action, event.record_id);
    },
  },
});

sse.connect();
// Later: sse.disconnect();
```

A new `articles` entry logs `content:articles articles create 47b28116-...`.

The server names every frame after the topic it was published on, and the
client listens for exactly the topics it subscribed to:

| Topic            | Carries                                                                  |
| ---------------- | ------------------------------------------------------------------------ |
| `*`              | every content and schema event, and every flow push                      |
| `content:<name>` | `{ schema, action, record_id }` for one content schema                   |
| `schema:changed` | `{ schema, action }` when a schema is created                            |
| `presence`       | `{ action, user_id, email?, display_name? }` when a user joins or leaves |
| any flow topic   | the payload a flow published to that topic                               |

A content event's `action` is `create`, `update` or `delete`, and a presence
event's is `join` or `leave`. A content type with draft and publish sends no
event for a record that is a draft and was one before the write.

`filter.schemas` subscribes to `content:<name>` for each name and
`filter.topics` names topics directly. With neither, the stream subscribes to
`*`. The server takes at most 32 topics. Subscribing to `*` and to a topic it
covers delivers each of those events twice. A credential whose scopes do not
cover a topic gets the other topics, and the server answers 403 when none
remain.

`EventSource` cannot send an `Authorization` header, so the stream
authenticates with the session cookie (`withCredentials` is on) and the server
refuses an `Origin` outside its CORS allowlist.

## API

### WSClient

| Endpoint                     | Description                             |
| ---------------------------- | --------------------------------------- |
| `/api/v1/ws/connect?topic=X` | Topic-based pub/sub with auto-reconnect |

- `connect()` / `close()`. Manage connection lifecycle
- `on(event, handler)` / `off(event, handler)`. Listen for `message`, `error`, `open`, `close`
- Auto-reconnects on disconnect with jittered exponential backoff (configurable attempts/delay). A policy close (1008, or a code from 4000 to 4999) stops it, sets `status` to `disconnected` and puts the code in `lastError`.

### SSEClient

| Endpoint                          | Description                                 |
| --------------------------------- | ------------------------------------------- |
| `/api/v1/realtime/events?topic=X` | SSE stream of the named topics (repeatable) |

- `connect()` / `disconnect()`. Manage connection lifecycle
- Optional filter: `schemas` and/or `topics`
- `onEvent(event)` receives a `RealtimeEvent`: the payload's fields plus `topic`
- `onStatusChange(status)` runs on every status change, and `endpoint` beside
  `baseUrl` overrides the stream path
- Auto-reconnects with jittered exponential backoff. A stream refused with HTTP 401, 403 or 404 stops it, sets `status` to `disconnected` and puts the status in `lastError`.
- `events` buffer (capped at 200), `latestEvent`, `status`, `lastError`

The package also exports the `WSClient` class and the types `WSClientConfig`,
`WSStatus`, `RealtimeEvent`, `SSEStatus`, `SSEFilter` and `SSEOptions`.

## Local development

```bash
pnpm install            # install dependencies
pnpm test               # run unit tests
pnpm check              # type-check
pnpm format:check       # prettier
pnpm build              # version check, tsup, publint -> dist/
```

## Project layout

```
src/
  index.ts           # public API
  ws.ts              # createWSClient / WSClient
  sse.ts             # SSEClient
tests/               # vitest test suite
```

## Versioning

`@lyeve-labs/client-realtime` follows [SemVer](https://semver.org). While under `1.0`,
breaking changes bump the **minor** version. Additive changes bump the **patch**.
Every release is logged in [`CHANGELOG.md`](CHANGELOG.md).

## Contributing

Bug reports and feature requests are welcome. See
[`CONTRIBUTING.md`](CONTRIBUTING.md) for the development setup and conventions.

## License

MIT. See [`LICENSE`](LICENSE).
