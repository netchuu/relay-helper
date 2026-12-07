import { networkInterfaces } from "node:os";
import { errMessage, log } from "../log.ts";
import { ClientSession } from "./clientSession.ts";
import type { DB } from "./db.ts";
import { connectProof, type Identity, MacChannel, PieceInbox } from "./e2e.ts";
import type { EventLog } from "./events.ts";
import type { Phones } from "./phones.ts";
import { PieceOutbox } from "./pieceOutbox.ts";
import type { RpcOutcome } from "./rpc.ts";

type Rpc = (method: string, params: unknown, actor: string) => Promise<RpcOutcome>;

const MAX_STREAMS = 32;

const AUTH_TIMEOUT_MS = 30_000;

interface Stream {
  channel: MacChannel;
  session: ClientSession | null;
  /** Closes the stream unless the phone authenticates (pair/hello) in time. */
  authTimer: ReturnType<typeof setTimeout>;
  /** The room has opened it on the current socket; a stream kept across a reconnect starts unconfirmed. */
  confirmed: boolean;
}

/** Keeps this Mac connected to its relay room and serves each phone stream over an encrypted channel. */
/** How often the relay connection is pinged; a pong must be back by the next ping. */
const KEEPALIVE_MS = Number(process.env.RELAY_KEEPALIVE_MS) || 5_000;
/** A slow uplink's rate (about 2 Mbps): bytes sent are assumed to leave at this speed or better. */
const SLOW_UPLINK_BYTES_PER_SEC = 250_000;
/** Longest an attempt may take to open; a stalled upgrade (phone hotspots) would otherwise never retry. Each
 * attempt that times out gives the next one longer: on a slow network TLS alone can take 6 s. */
const CONNECT_TIMEOUTS_MS = [8_000, 15_000, 25_000];
/** Room control pings left unanswered before the link is dropped: a link that is slow but working stays up. */
const ROOM_MISSED_LIMIT = 3;
/** The watchdog ticks this often; a tick that comes more than WAKE_JUMP_MS late means the machine slept. */
const WATCHDOG_MS = 1_000;
const WAKE_JUMP_MS = 5_000;
/** The network interfaces are compared every NETWORK_POLL_MS. */
const NETWORK_POLL_MS = 2_000;
/** After an interface change on a live link, the room has this long to answer a ping before the link is dropped. */
const NETWORK_VERIFY_MS = 4_000;
/** An attempt that fails sooner than this is a refused or unroutable connection, not a stalled one. */
const FAST_FAIL_MS = 1_000;
/** Backoff: 0.5 s doubling to 5 s after fast failures, 1 s doubling to 5 s otherwise; jitter stays inside the cap.
 * A slow failure has already waited out its attempt, so a longer pause only delays the next one. */
const FAST_BACKOFF = { base: 500, cap: 5_000 };
const SLOW_BACKOFF = { base: 1_000, cap: 5_000 };
/** The first retry after a link that had been up waits at most this long. */
const REOPEN_MAX_MS = 250;
/** After a reconnect, a stream the room doesn't open again within this time is gone (its phone left meanwhile). */
const REOPEN_SWEEP_MS = 10_000;
/** The room's close code for an older daemon: a newer one holds the room, so retrying would only evict it. */
const OLDER_DAEMON_CLOSE = 4003;

/** The pieces of time the link uses, so tests can drive it with a fake clock. */
export interface LinkClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const realClock: LinkClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

/** The machine's external addresses, sorted: it changes when the network does (Wi-Fi switch, VPN, cable, hotspot). */
function networkSignature(): string {
  const out: string[] = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const a of addrs ?? []) if (!a.internal) out.push(`${name}/${a.address}`);
  }
  return out.sort().join(",");
}

export interface RelayLinkOptions {
  connectTimeoutMs?: number;
  clock?: LinkClock;
  random?: () => number;
  /** Creates the socket (tests pass a fake). */
  createSocket?: (url: URL) => WebSocket;
  /** A string that changes when the machine's network does. */
  networkSignature?: () => string;
  /** This daemon's start generation: the room keeps phones across a reconnect with the same one. Default: now. */
  generation?: number;
}

/** How long to wait before the next attempt. `jitter` is in [0, 1). Exported for the tests. */
export function backoffDelay(attempt: number, fastFail: boolean, jitter: number): number {
  const { base, cap } = fastFail ? FAST_BACKOFF : SLOW_BACKOFF;
  const top = Math.min(cap, base * 2 ** Math.min(attempt, 10));
  return Math.round(top * (0.6 + 0.4 * jitter));
}

export class RelayLink {
  private ws: WebSocket | null = null;
  private streams = new Map<number, Stream>();
  private outboxes = new Map<string, PieceOutbox>();
  private inboxes = new Map<string, PieceInbox>();
  private stopped = false;
  private attempt = 0;
  /** Attempts in a row that timed out before opening; picks the next attempt's timeout. */
  private timeouts = 0;
  private timer: unknown = null;
  private keepalive: unknown = null;
  private watchdog: unknown = null;
  /** Ends the current attempt without scheduling a retry (the caller connects again). */
  private abandonCurrent: (() => void) | null = null;
  /** Unanswered room control pings on this connection; the room must answer within ROOM_MISSED_LIMIT intervals. */
  private roomMissed = 0;
  private awaitingRoomPong = false;
  private verifyTimer: unknown = null;
  /** Bytes handed to send() not yet assumed to have left, and when that was last updated. */
  private backlog = 0;
  private backlogAt = 0;
  private sweepTimer: unknown = null;
  private readonly generation: number;
  private readonly clock: LinkClock;
  private readonly random: () => number;
  private readonly signature: () => string;

  constructor(
    private readonly relayUrl: string,
    private readonly identity: Identity,
    private readonly deps: { rpc: Rpc; events: EventLog; db: DB; phones?: Phones },
    private readonly opts: RelayLinkOptions = {},
  ) {
    this.clock = opts.clock ?? realClock;
    this.random = opts.random ?? Math.random;
    this.signature = opts.networkSignature ?? networkSignature;
    this.generation = opts.generation ?? this.clock.now();
  }

  start(): void {
    this.stopped = false;
    this.timeouts = 0;
    this.startWatchdog();
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) this.clock.clearTimeout(this.timer);
    this.timer = null;
    if (this.watchdog) this.clock.clearInterval(this.watchdog);
    this.watchdog = null;
    this.stopKeepalive();
    if (this.sweepTimer) this.clock.clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    this.abandonCurrent?.();
    this.ws?.close(1000, "daemon stopping");
    this.ws = null;
    this.closeAllStreams();
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Watchdog: a late tick (sleep) or changed network interfaces reconnects at once, even during a backoff. */
  private startWatchdog(): void {
    if (this.watchdog) this.clock.clearInterval(this.watchdog);
    let last = this.clock.now();
    let lastNetworkCheck = last;
    let net = this.safeSignature();
    this.watchdog = this.clock.setInterval(() => {
      const now = this.clock.now();
      const jumped = now - last > WAKE_JUMP_MS;
      last = now;
      if (jumped) {
        log.info("woke from sleep; reconnecting now");
        lastNetworkCheck = now;
        net = this.safeSignature();
        this.reconnectNow();
        return;
      }
      if (now - lastNetworkCheck >= NETWORK_POLL_MS) {
        lastNetworkCheck = now;
        const next = this.safeSignature();
        if (next !== net) {
          net = next;
          this.onNetworkChanged();
        }
      }
    }, WATCHDOG_MS);
  }

  /** A live link that still gets answers keeps its streams; only a silent one is dropped. */
  private onNetworkChanged(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      log.info("network changed; reconnecting now");
      this.reconnectNow();
      return;
    }
    if (this.verifyTimer) return;
    this.sendFrame(0, new TextEncoder().encode(JSON.stringify({ type: "ping" })));
    this.verifyTimer = this.clock.setTimeout(() => {
      this.verifyTimer = null;
      log.info("network changed and the room is silent; reconnecting now");
      this.reconnectNow();
    }, NETWORK_VERIFY_MS);
  }

  private safeSignature(): string {
    try {
      return this.signature();
    } catch {
      return "";
    }
  }

  /** Drops whatever the link is doing (live socket, pending attempt, backoff timer) and connects again at once. */
  private reconnectNow(): void {
    if (this.stopped) return;
    if (this.timer) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
    this.abandonCurrent?.();
    this.attempt = 0;
    // A new network or a wake starts over: the slow network the longer timeouts were for may be gone.
    this.timeouts = 0;
    this.connect();
  }

  private connect(): void {
    this.timer = null;
    const proof = connectProof(this.identity);
    const url = new URL("/v1/connect", this.relayUrl);
    url.searchParams.set("role", "mac");
    url.searchParams.set("mac", this.identity.macId);
    url.searchParams.set("pub", proof.pub);
    url.searchParams.set("ts", proof.ts);
    url.searchParams.set("gen", String(this.generation));
    url.searchParams.set("sig", proof.sig);
    const ws = this.opts.createSocket ? this.opts.createSocket(url) : new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    const startedAt = this.clock.now();
    const connectTimeout =
      this.opts.connectTimeoutMs ?? CONNECT_TIMEOUTS_MS[this.timeouts] ?? CONNECT_TIMEOUTS_MS.at(-1) ?? 8_000;
    let wasUp = false;
    let lastError = "";
    let closed = false;
    const detach = () => {
      closed = true;
      this.clock.clearTimeout(openTimer);
      this.stopKeepalive();
      if (this.ws === ws) this.ws = null;
      if (this.abandonCurrent === abandon) this.abandonCurrent = null;
    };
    const abandon = () => {
      if (closed) return;
      detach();
      try {
        ws.terminate();
      } catch {
        // never opened, or already closed
      }
    };
    this.abandonCurrent = abandon;
    const onClosed = (code: number) => {
      if (closed) return;
      detach();
      if (this.stopped) return;
      if (code === OLDER_DAEMON_CLOSE) {
        log.warn("a newer relay helper holds this room; this one stops connecting");
        this.stop();
        return;
      }
      const failedFast = this.clock.now() - startedAt < FAST_FAIL_MS;
      let delay: number;
      if (wasUp) {
        delay = Math.round(this.random() * REOPEN_MAX_MS);
        this.attempt = 0;
      } else {
        delay = backoffDelay(this.attempt++, failedFast, this.random());
      }
      log.info("relay disconnected", { code, retryInMs: delay, wasUp, cause: lastError || undefined });
      this.timer = this.clock.setTimeout(() => this.connect(), delay);
    };

    const openTimer = this.clock.setTimeout(() => {
      if (ws.readyState !== WebSocket.CONNECTING) return;
      lastError ||= "connect timeout";
      this.timeouts++;
      log.info("relay connection attempt timed out; retrying", { afterMs: connectTimeout });
      try {
        ws.terminate();
      } catch {
        // never opened
      }
      onClosed(1006);
    }, connectTimeout);

    ws.onopen = () => {
      // Opened after the attempt was given up: a newer attempt owns the connection now.
      if (closed) {
        try {
          ws.close(1000, "superseded");
        } catch {
          // already gone
        }
        return;
      }
      this.clock.clearTimeout(openTimer);
      this.attempt = 0;
      this.timeouts = 0;
      wasUp = true;
      log.info("relay connected", { room: this.identity.macId });
      this.expectReopen();
      this.startKeepalive(ws, () => {
        try {
          ws.terminate();
        } catch {
          // already dead
        }
        // terminate() doesn't fire onclose promptly; the link is dead, so carry on without waiting for it.
        onClosed(1006);
      });
    };
    ws.onmessage = (event) => {
      if (closed || typeof event.data === "string") return;
      this.onFrame(new Uint8Array(event.data as ArrayBuffer));
    };
    ws.onclose = (event) => onClosed(event.code);
    ws.onerror = (event) => {
      // onclose follows; keep the cause (DNS, no route, TLS...) for its log line.
      const e = event as { message?: string; error?: { message?: string; code?: string } };
      lastError = [e.error?.code, e.error?.message ?? e.message].filter(Boolean).join(" ") || "error";
      log.info("relay connection error", { cause: lastError });
    };
  }

  /** After sleep or a lost network the socket can look open while nothing gets through: ping, drop it when the room stops answering. */
  private startKeepalive(ws: WebSocket, drop: () => void): void {
    this.stopKeepalive();
    let awaitingPong = false;
    this.roomMissed = 0;
    this.awaitingRoomPong = false;
    this.backlog = 0;
    ws.addEventListener("pong", () => {
      awaitingPong = false;
    });
    this.keepalive = this.clock.setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      // The ping queues behind frames still going out on a slow uplink, so a missed pong then proves nothing.
      // Bun reports bufferedAmount 0 while megabytes wait, so the bytes sent are counted instead.
      if (this.awaitingRoomPong && !(ws.bufferedAmount > 0) && this.pendingBytes() <= 0) this.roomMissed++;
      // The edge answers protocol pings itself, so a late one proves nothing; only the room's pong is the verdict.
      if (this.roomMissed >= ROOM_MISSED_LIMIT) {
        log.info("relay connection went quiet; reconnecting", { missedPong: awaitingPong, roomSilent: true });
        this.stopKeepalive();
        drop();
        return;
      }
      awaitingPong = true;
      ws.ping();
      this.awaitingRoomPong = true;
      this.sendFrame(0, new TextEncoder().encode(JSON.stringify({ type: "ping" })));
    }, KEEPALIVE_MS);
  }

  private stopKeepalive(): void {
    if (this.verifyTimer) this.clock.clearTimeout(this.verifyTimer);
    this.verifyTimer = null;
    if (this.keepalive) this.clock.clearInterval(this.keepalive);
    this.keepalive = null;
  }

  private onFrame(frame: Uint8Array): void {
    if (frame.length < 4) return;
    const streamId = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0);
    const payload = frame.subarray(4);
    if (streamId === 0) {
      this.onControl(payload);
      return;
    }

    const stream = this.streams.get(streamId);
    if (!stream) return;
    try {
      const { reply, messages, pieces } = stream.channel.receive(payload);
      if (reply) this.sendFrame(streamId, reply);
      for (const text of messages) {
        stream.session ??= this.newSession(streamId, stream);
        void stream.session
          .handle(text)
          .catch((err) => log.warn("relay rpc failed", { err: errMessage(err) }));
      }
      for (const piece of pieces) {
        stream.session ??= this.newSession(streamId, stream);
        void stream.session
          .handlePiece(piece)
          .catch((err) => log.warn("relay rpc failed", { err: errMessage(err) }));
      }
    } catch (err) {
      // Bad handshake, tampered or replayed frame: drop the stream.
      log.warn("relay stream rejected", { err: errMessage(err) });
      this.closeStream(streamId, true);
    }
  }

  private newSession(streamId: number, stream: Stream): ClientSession {
    return new ClientSession(
      (out, pieces) => {
        for (const frame of stream.channel.sealMessage(out, pieces)) this.sendFrame(streamId, frame);
      },
      { ...this.deps, outbox: (id) => this.outboxFor(id), inbox: (id) => this.inboxFor(id) },
      () => this.closeStream(streamId, true),
      (piece) => this.sendFrame(streamId, stream.channel.sealAckedPiece(piece)),
    );
  }

  private inboxFor(deviceId: string): PieceInbox {
    const kept = this.inboxes.get(deviceId);
    if (kept) return kept;
    const inbox = new PieceInbox();
    this.inboxes.set(deviceId, inbox);
    return inbox;
  }

  private outboxFor(deviceId: string): PieceOutbox {
    const kept = this.outboxes.get(deviceId);
    if (kept) return kept;
    const outbox = new PieceOutbox();
    this.outboxes.set(deviceId, outbox);
    return outbox;
  }

  private onControl(payload: Uint8Array): void {
    let msg: { type?: string; stream?: number };
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(payload));
      // Only an object is a control frame: null, numbers, strings and arrays are ignored.
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      msg = parsed;
    } catch {
      return;
    }
    if (msg.type === "pong") {
      if (this.verifyTimer) this.clock.clearTimeout(this.verifyTimer);
      this.verifyTimer = null;
      this.awaitingRoomPong = false;
      this.roomMissed = 0;
      return;
    }
    if (typeof msg.stream !== "number") return;
    if (msg.type === "open") {
      if (this.streams.size >= MAX_STREAMS) {
        this.closeStream(msg.stream, true);
        return;
      }
      const streamId = msg.stream;
      const kept = this.streams.get(streamId);
      if (kept) {
        kept.confirmed = true;
        kept.session?.resendUnacked();
        return;
      }
      // An idle or unauthenticated stream holds one of the room's slots: drop it after 30 s.
      const authTimer = setTimeout(() => {
        if (!this.streams.get(streamId)?.session?.isAuthenticated) this.closeStream(streamId, true);
      }, AUTH_TIMEOUT_MS);
      this.streams.set(streamId, {
        channel: new MacChannel(this.identity),
        session: null,
        authTimer,
        confirmed: true,
      });
    } else if (msg.type === "closed") {
      this.closeStream(msg.stream, false);
    }
  }

  private sendFrame(streamId: number, payload: Uint8Array): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const frame = new Uint8Array(4 + payload.length);
    new DataView(frame.buffer).setUint32(0, streamId);
    frame.set(payload, 4);
    this.backlog = this.pendingBytes() + frame.length;
    this.ws.send(frame);
  }

  /** Bytes sent that a slow uplink would still be sending. */
  private pendingBytes(): number {
    const now = this.clock.now();
    const left = this.backlog - ((now - this.backlogAt) / 1000) * SLOW_UPLINK_BYTES_PER_SEC;
    this.backlogAt = now;
    this.backlog = Math.max(0, left);
    return this.backlog;
  }

  private closeStream(streamId: number, tellRelay: boolean): void {
    const stream = this.streams.get(streamId);
    if (stream) clearTimeout(stream.authTimer);
    stream?.session?.close();
    this.streams.delete(streamId);
    if (tellRelay) {
      const json = new TextEncoder().encode(JSON.stringify({ type: "close", stream: streamId }));
      this.sendFrame(0, json);
    }
  }

  /** Streams outlive a socket: the room opens the live ones again and the rest are closed after a short wait. */
  private expectReopen(): void {
    if (this.sweepTimer) this.clock.clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    if (this.streams.size === 0) return;
    for (const s of this.streams.values()) s.confirmed = false;
    this.sweepTimer = this.clock.setTimeout(() => {
      this.sweepTimer = null;
      for (const [id, s] of [...this.streams]) if (!s.confirmed) this.closeStream(id, true);
    }, REOPEN_SWEEP_MS);
  }

  private closeAllStreams(): void {
    for (const s of this.streams.values()) {
      clearTimeout(s.authTimer);
      s.session?.close();
    }
    this.streams.clear();
  }
}
