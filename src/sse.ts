/**
 * Framework-agnostic SSE client for the LyEve realtime event stream.
 *
 * Connects to /api/v1/realtime/events on the API port. The server writes every
 * event as a named SSE frame whose name is the topic it was published on
 * (`event: *`, `event: content:articles`), so the client registers a listener
 * per subscribed topic. EventSource never delivers a named frame to
 * `onmessage`.
 */

/**
 * One event from the stream. Content events carry `schema`, `action`
 * ("create", "update" or "delete") and `record_id`. A schema creation carries
 * `schema` and `action`. Presence and flow events carry their own fields.
 */
export interface RealtimeEvent {
  /** The topic the frame was delivered on, which is its SSE event name. */
  topic: string;
  schema?: string;
  action?: string;
  record_id?: string;
  [field: string]: unknown;
}

export type SSEStatus =
  "idle" | "connecting" | "connected" | "disconnected" | "error";

/**
 * Which topics to subscribe to. `schemas` adds `content:<schema>` for each
 * name. `topics` names topics directly (`schema:changed`, `presence`, a flow
 * topic). With neither, the stream carries the catch-all topic `*`.
 */
export interface SSEFilter {
  schemas?: string[];
  topics?: string[];
}

export interface SSEOptions {
  filter?: SSEFilter;
  maxReconnectAttempts?: number;
  reconnectBaseDelay?: number;
  reconnectMaxDelay?: number;
  onEvent?: (event: RealtimeEvent) => void;
  onStatusChange?: (status: SSEStatus) => void;
}

/** The topic the server subscribes a stream to when the request names none. */
const CATCH_ALL_TOPIC = "*";

const MAX_EVENT_BUFFER = 200;

/**
 * How long a stream has to stay open before its loss starts the backoff over,
 * unless it delivered an event first. A server that accepts and then drops
 * every stream would otherwise reset the count each time and never reach the
 * attempt cap.
 */
const STABLE_CONNECTION_MS = 10_000;

/**
 * Statuses that refuse the stream for good: no credential or an expired one,
 * a topic the caller may not read, or no stream at this address. Connecting
 * again gets the same answer.
 */
const REFUSED_STATUSES = new Set([401, 403, 404]);

/** EventSource.CLOSED, the state after the browser refused a response. */
const EVENT_SOURCE_CLOSED = 2;

export class SSEClient {
  status: SSEStatus = "idle";
  latestEvent: RealtimeEvent | null = null;
  events: RealtimeEvent[] = [];
  lastError: string | null = null;
  reconnectAttempts = 0;

  #baseUrl: string;
  #eventSource: EventSource | null = null;
  #filter: SSEFilter;
  #maxReconnectAttempts: number;
  #reconnectBaseDelay: number;
  #reconnectMaxDelay: number;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #mounted = false;
  #onEvent: ((event: RealtimeEvent) => void) | undefined;
  #onStatusChange: ((status: SSEStatus) => void) | undefined;
  #endpoint: string;
  #openedAt: number | null = null;
  #generation = 0;

  constructor(config: {
    baseUrl: string;
    endpoint?: string;
    options?: SSEOptions;
  }) {
    const opts = config.options ?? {};
    this.#baseUrl = config.baseUrl;
    this.#endpoint = config.endpoint ?? "/api/v1/realtime/events";
    this.#filter = opts.filter ?? {};
    this.#maxReconnectAttempts = opts.maxReconnectAttempts ?? 10;
    this.#reconnectBaseDelay = opts.reconnectBaseDelay ?? 1000;
    this.#reconnectMaxDelay = opts.reconnectMaxDelay ?? 30000;
    this.#onEvent = opts.onEvent;
    this.#onStatusChange = opts.onStatusChange;
  }

  connect(): void {
    if (
      this.#eventSource &&
      (this.status === "connected" || this.status === "connecting")
    )
      return;
    this.#mounted = true;
    this.#clearReconnectTimer();
    this.#setStatus("connecting");
    const generation = ++this.#generation;

    const topics = this.#topics();
    const url = new URL(this.#endpoint, this.#baseUrl);
    for (const topic of topics) url.searchParams.append("topic", topic);

    const es = new EventSource(url.toString(), { withCredentials: true });
    this.#eventSource = es;

    es.onopen = () => {
      this.#setStatus("connected");
      this.#openedAt = Date.now();
      this.lastError = null;
    };

    const receive = (msg: MessageEvent<string>) => this.#receive(msg);
    for (const topic of topics) es.addEventListener(topic, receive);

    es.onerror = () => {
      // The browser closes the source itself only when it refused the
      // response, for its status or its content type. A dropped network
      // leaves it reconnecting.
      const refused =
        this.#openedAt === null && es.readyState === EVENT_SOURCE_CLOSED;
      if (
        this.#openedAt !== null &&
        Date.now() - this.#openedAt >= STABLE_CONNECTION_MS
      ) {
        this.reconnectAttempts = 0;
      }
      this.#openedAt = null;
      es.close();
      this.#eventSource = null;
      this.#setStatus("error");
      if (!this.#mounted) return;
      if (!refused) {
        this.#scheduleReconnect();
        return;
      }
      void this.#refusedStatus(url.toString()).then((status) => {
        if (generation !== this.#generation || !this.#mounted) return;
        if (status !== null && REFUSED_STATUSES.has(status)) {
          this.#setStatus("disconnected");
          this.lastError = `Stream refused with HTTP ${status}.`;
          return;
        }
        this.#scheduleReconnect();
      });
    };
  }

  disconnect(): void {
    this.#mounted = false;
    this.#generation += 1;
    this.#openedAt = null;
    this.#clearReconnectTimer();
    this.#eventSource?.close();
    this.#eventSource = null;
    this.#setStatus("idle");
  }

  #topics(): string[] {
    const { schemas = [], topics = [] } = this.#filter;
    const all = [...schemas.map((schema) => `content:${schema}`), ...topics];
    const unique = [...new Set(all.filter((topic) => topic.length > 0))];
    return unique.length > 0 ? unique : [CATCH_ALL_TOPIC];
  }

  #receive(msg: MessageEvent<string>): void {
    let payload: unknown;
    try {
      payload = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (
      payload === null ||
      typeof payload !== "object" ||
      Array.isArray(payload)
    )
      return;
    const event: RealtimeEvent = { ...payload, topic: msg.type };
    this.latestEvent = event;
    this.reconnectAttempts = 0;
    // A new array per event on purpose: bindings detect the change by
    // reference.
    this.events = [event, ...this.events].slice(0, MAX_EVENT_BUFFER);
    this.#onEvent?.(event);
  }

  /**
   * EventSource does not expose the status of a response it refused, so a
   * second request reads it. Only the status is read, and the body is
   * dropped. A failed request answers null, which keeps the backoff going.
   */
  async #refusedStatus(url: string): Promise<number | null> {
    const controller = new AbortController();
    try {
      const res = await fetch(url, {
        credentials: "include",
        headers: { Accept: "text/event-stream" },
        signal: controller.signal,
      });
      return res.status;
    } catch {
      return null;
    } finally {
      controller.abort();
    }
  }

  #setStatus(s: SSEStatus): void {
    this.status = s;
    this.#onStatusChange?.(s);
  }

  #scheduleReconnect(): void {
    if (this.reconnectAttempts >= this.#maxReconnectAttempts) {
      this.#setStatus("disconnected");
      this.lastError = `Max reconnect attempts (${this.#maxReconnectAttempts}) reached.`;
      return;
    }
    // Full jitter spreads the clients one server restart dropped across the
    // window, so they do not all come back at the same instant.
    const delay = Math.floor(
      Math.random() *
        Math.min(
          this.#reconnectBaseDelay * Math.pow(2, this.reconnectAttempts),
          this.#reconnectMaxDelay,
        ),
    );
    this.reconnectAttempts += 1;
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
