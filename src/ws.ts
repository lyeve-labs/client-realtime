/**
 * WebSocket pub/sub client for LyEve CMS.
 *
 * Connects to /api/v1/ws/connect?topic=X for topic-based pub/sub messaging.
 * Supports auto-reconnect with exponential backoff and full jitter.
 */

/**
 * The application subprotocol. The server selects this entry in its response,
 * which is what makes a browser accept a handshake that also offered a
 * credential entry.
 */
const SUBPROTOCOL = "lyeve.v1";

/**
 * Prefix marking the subprotocol entry that carries the credential.
 *
 * A browser cannot set request headers on a WebSocket handshake, which is why
 * the credential used to travel in the query string. Query strings are written
 * to proxy access logs, kept in browser history and sent on in Referer, so the
 * credential goes here instead: a subprotocol entry is a request header a
 * browser will set, and it is not part of the URL. Both credential shapes the
 * platform issues, a session JWT and an API key, fit the header grammar
 * without encoding.
 */
const BEARER_SUBPROTOCOL_PREFIX = "lyeve.bearer.";

/**
 * How long a connection has to stay open before its close starts the backoff
 * over. A server that accepts and then drops every connection would otherwise
 * reset the count each time and never reach the attempt cap. The engine sends
 * an ack on every new socket, so a first message proves nothing about
 * stability and does not reset the count.
 */
const STABLE_CONNECTION_MS = 10_000;

/**
 * A policy close (1008) or an application close (4000 to 4999) refuses the
 * connection on purpose, for example for an expired credential or a topic the
 * caller may not read. Connecting again gets the same answer.
 */
function isPolicyClose(code: number): boolean {
  return code === 1008 || (code >= 4000 && code <= 4999);
}

export type WSStatus =
  "idle" | "connecting" | "connected" | "disconnected" | "error";

export interface WSClientConfig {
  baseUrl: string;
  /** Topic to subscribe to (passed as query param). */
  topic?: string;
  /** Auth token, offered as a Sec-WebSocket-Protocol entry. Never in the URL. */
  token?: string;
  /** Max reconnect attempts (default: 10). */
  maxReconnectAttempts?: number;
  /** Reconnect base delay in ms (default: 1000). */
  reconnectBaseDelay?: number;
  /** Reconnect max delay in ms (default: 30000). */
  reconnectMaxDelay?: number;
}

type EventHandler = (data: unknown) => void;

export class WSClient {
  status: WSStatus = "idle";
  lastError: string | null = null;

  #config: WSClientConfig;
  #ws: WebSocket | null = null;
  #mounted = false;
  #reconnectAttempts = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #openedAt: number | null = null;
  #handlers = new Map<string, Set<EventHandler>>();

  constructor(config: WSClientConfig) {
    this.#config = config;
  }

  /** Register an event listener. Events: 'message', 'error', 'open', 'close'. */
  on(
    event: "message" | "error" | "open" | "close",
    handler: EventHandler,
  ): void {
    const set = this.#handlers.get(event) ?? new Set();
    set.add(handler);
    this.#handlers.set(event, set);
  }

  /** Remove an event listener. */
  off(event: string, handler: EventHandler): void {
    this.#handlers.get(event)?.delete(handler);
  }

  /** Open the WebSocket connection. Idempotent. */
  connect(): void {
    if (
      this.#ws &&
      (this.status === "connected" || this.status === "connecting")
    )
      return;

    this.#mounted = true;
    this.#clearReconnectTimer();
    this.#setStatus("connecting");

    const url = new URL(
      "/api/v1/ws/connect",
      this.#config.baseUrl.replace(/^http/, "ws"),
    );
    if (this.#config.topic) url.searchParams.set("topic", this.#config.topic);

    // The plain entry is always offered so the server has something to select.
    // Both the browser WebSocket and the Node one take the same argument, so
    // there is one code path for either.
    const protocols = [SUBPROTOCOL];
    if (this.#config.token) {
      protocols.push(BEARER_SUBPROTOCOL_PREFIX + this.#config.token);
    }

    const ws = new WebSocket(url.toString(), protocols);
    this.#ws = ws;

    ws.onopen = () => {
      this.#setStatus("connected");
      this.#openedAt = Date.now();
      this.lastError = null;
      this.#emit("open", {});
    };

    ws.onmessage = (msg: MessageEvent) => {
      try {
        const parsed = JSON.parse(msg.data);
        this.#emit("message", parsed);
      } catch {
        this.#emit("message", msg.data);
      }
    };

    ws.onerror = () => {
      this.#setStatus("error");
      this.#emit("error", { message: "WebSocket error" });
    };

    ws.onclose = (e: CloseEvent) => {
      this.#ws = null;
      if (
        this.#openedAt !== null &&
        Date.now() - this.#openedAt >= STABLE_CONNECTION_MS
      ) {
        this.#reconnectAttempts = 0;
      }
      this.#openedAt = null;
      this.#emit("close", { code: e.code, reason: e.reason });
      if (this.#mounted && isPolicyClose(e.code)) {
        this.#setStatus("disconnected");
        this.lastError = e.reason
          ? `Closed by the server with code ${e.code}: ${e.reason}`
          : `Closed by the server with code ${e.code}.`;
      } else if (this.#mounted && e.code !== 1000) {
        this.#scheduleReconnect();
      } else if (!this.#mounted) {
        this.#setStatus("idle");
      }
    };
  }

  /** Close the connection and stop auto-reconnect. */
  close(): void {
    this.#mounted = false;
    this.#clearReconnectTimer();
    this.#ws?.close(1000, "client close");
    this.#ws = null;
    this.#setStatus("idle");
  }

  // private

  #setStatus(s: WSStatus): void {
    this.status = s;
  }

  #emit(event: string, data: unknown): void {
    this.#handlers.get(event)?.forEach((h) => h(data));
  }

  #scheduleReconnect(): void {
    const max = this.#config.maxReconnectAttempts ?? 10;
    if (this.#reconnectAttempts >= max) {
      this.#setStatus("disconnected");
      this.lastError = `Max reconnect attempts (${max}) reached.`;
      return;
    }
    const base = this.#config.reconnectBaseDelay ?? 1000;
    const cap = this.#config.reconnectMaxDelay ?? 30000;
    // Full jitter spreads the clients one server restart dropped across the
    // window, so they do not all come back at the same instant.
    const delay = Math.floor(
      Math.random() *
        Math.min(cap, base * Math.pow(2, this.#reconnectAttempts)),
    );
    this.#reconnectAttempts += 1;

    this.#reconnectTimer = setTimeout(() => {
      if (this.#mounted) this.connect();
    }, delay);
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }
}

/** Create a WebSocket client for CMS realtime pub/sub. */
export function createWSClient(config: WSClientConfig): WSClient {
  return new WSClient(config);
}
