import type { RelayEvent } from "../../../protocol/index.ts";
import { HelloParams, PieceAck, RELAY_FRAME_BYTES, RpcRequest } from "../../../protocol/index.ts";
import { log } from "../log.ts";
import { hostInfo } from "../platform/index.ts";
import {
  authenticate,
  type Device,
  isDeviceActive,
  onDeviceRevoked,
  pairingAttemptAllowed,
  redeemPairingCode,
} from "./auth.ts";
import type { DB } from "./db.ts";
import type { AckedPiece, PieceInbox } from "./e2e.ts";
import type { EventLog } from "./events.ts";
import type { Phones } from "./phones.ts";
import type { OutPiece, PieceOutbox } from "./pieceOutbox.ts";
import { fitEvent } from "./promptFit.ts";
import type { RpcOpts, RpcOutcome } from "./rpc.ts";

type Rpc = (method: string, params: unknown, actor: string, opts?: RpcOpts) => Promise<RpcOutcome>;

/** The relay's frame limit (MAX_FRAME in cloud/src/index.ts); an attachment chunk is about 175 KB of JSON. */
const MAX_MESSAGE = RELAY_FRAME_BYTES;
/** What a reply may take: the frame limit less the stream id and encryption the link adds. */
const MAX_REPLY_BYTES = RELAY_FRAME_BYTES - 1024;

/** One phone connection over the relay's stream; only `pair`/`hello` are served until it authenticates. */
export class ClientSession {
  private device: Device | null = null;
  private unsubscribe: (() => void) | null = null;
  private leave: (() => void) | null = null;
  private stopRevokeWatch: (() => void) | null = null;
  private failedAuth = 0;
  private closed = false;
  private unpairing = false;
  private revokedDuringUnpair = false;
  /** The phone said in `hello` it reassembles pieces: nothing is cut or left out for size. */
  private pieces = false;
  /** With `acks` in `hello`: what the phone has not acked yet, and how its pieces go out. */
  private outbox: PieceOutbox | null = null;
  /** Set once the phone has authenticated: it sends acked pieces only to a helper that says `phonePieces`. */
  private inbox: PieceInbox | null = null;
  /** The message that came as pieces and is still running. */
  private piecesRunning: Promise<void> = Promise.resolve();
  /** The phone said in `hello` it knows dialogs (`HelloParams.dialogs`). */
  dialogs = false;

  get isAuthenticated(): boolean {
    return this.device !== null;
  }

  constructor(
    private readonly send: (text: string, pieces: boolean) => void,
    private readonly deps: {
      rpc: Rpc;
      events: EventLog;
      db: DB;
      phones?: Phones;
      /** The unacked messages of one device, which outlive its connections. */
      outbox?: (deviceId: string) => PieceOutbox;
      /** The pieces taken from one device, which outlive its connections. */
      inbox?: (deviceId: string) => PieceInbox;
    },
    private readonly onFatal: () => void,
    private readonly sendPiece?: (piece: OutPiece) => void,
  ) {}

  async handle(text: string, viaPieces = false): Promise<void> {
    // A message that came as pieces is already bounded by the inbox; one frame is bounded by the relay's limit.
    if (!viaPieces) await this.piecesRunning;
    if (this.closed) return;
    if (!viaPieces && text.length > MAX_MESSAGE) return this.fatal("message too large");
    let req: RpcRequest;
    try {
      const raw: unknown = JSON.parse(text);
      const ack = this.outbox ? PieceAck.safeParse(raw) : null;
      if (ack?.success) return this.outbox?.ack(ack.data);
      req = RpcRequest.parse(raw);
    } catch {
      return this.reply(null, { error: { code: "bad_request", message: "invalid message" } });
    }
    const id = req.id ?? null;
    const params = (req.params ?? {}) as Record<string, unknown>;

    if (req.method === "pair") {
      if (!pairingAttemptAllowed())
        return this.reply(id, {
          error: { code: "unavailable", message: "too many attempts, wait a minute" },
        });
      const code = typeof params.code === "string" ? params.code : "";
      const name = typeof params.deviceName === "string" ? params.deviceName : "iPhone";
      const res = code ? redeemPairingCode(this.deps.db, code, name) : null;
      if (!res) return this.authFailed(id, "invalid or expired pairing code");
      this.authenticated(res.device);
      log.info("device paired over relay", { device: res.device.name });
      return this.reply(id, {
        result: { deviceId: res.device.id, token: res.token, pushKey: res.pushKey, host: await hostInfo() },
      });
    }

    if (req.method === "hello") {
      const token = typeof params.token === "string" ? params.token : "";
      const device = token ? authenticate(this.deps.db, `Bearer ${token}`) : null;
      if (!device) return this.authFailed(id, "this iPhone is no longer paired");
      const hello = HelloParams.safeParse(params);
      const acks = hello.success && hello.data.acks === true && this.deps.outbox && this.sendPiece;
      this.pieces = params.pieces === true || !!acks;
      this.dialogs = params.dialogs === true;
      if (acks && hello.success) {
        // What the phone missed goes first, so its pieces still arrive in order.
        this.outbox = this.deps.outbox?.(device.id) ?? null;
        for (const piece of this.outbox?.unacked(hello.data.received ?? null) ?? []) this.sendPiece?.(piece);
      }
      this.inbox = this.deps.inbox?.(device.id) ?? null;
      this.authenticated(device);
      const received = this.inbox?.received;
      return this.reply(id, {
        result: { ok: true, host: await hostInfo(), ...(received ? { received } : {}) },
      });
    }

    if (!this.device) return this.reply(id, { error: { code: "unauthorized", message: "say hello first" } });
    if (!isDeviceActive(this.deps.db, this.device.id)) return this.fatal("device revoked");
    const unpairing = req.method === "device.unpair";
    if (unpairing) this.unpairing = true;
    try {
      this.reply(
        id,
        await this.deps.rpc(req.method, req.params, `device:${this.device.id}`, {
          overRelay: true,
          pieces: this.pieces,
          dialogs: this.dialogs,
        }),
        req.method,
      );
    } finally {
      if (unpairing) {
        this.unpairing = false;
        if (this.revokedDuringUnpair) this.fatal("device revoked");
      }
    }
  }

  /** One piece of a message from the phone: it is acked when taken in order, and the message runs once it is whole. */
  async handlePiece(piece: AckedPiece): Promise<void> {
    if (this.closed) return;
    if (!this.inbox) return this.fatal("pieces before hello");
    let taken: ReturnType<PieceInbox["accept"]>;
    try {
      taken = this.inbox.accept(piece);
    } catch {
      return this.fatal("message too large");
    }
    const lost = this.inbox.takeLost();
    if (lost > 0) log.warn("phone messages never arrived", { lost });
    if (taken.ack) this.send(JSON.stringify({ type: "ack", ...taken.ack }), false);
    if (taken.text === null) return;
    // A frame sent right after the last piece (the phone's `attachment.end`) runs once this message has.
    const running = this.handle(taken.text, true);
    this.piecesRunning = running.catch(() => {});
    await running;
  }

  /** The link to the relay came back: everything still unacked goes out again, in order. */
  resendUnacked(): void {
    for (const piece of this.outbox?.unacked() ?? []) this.sendPiece?.(piece);
  }

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.stopRevokeWatch?.();
    this.stopRevokeWatch = null;
    this.leave?.();
    this.leave = null;
  }

  private authenticated(device: Device): void {
    this.device = device;
    // Revoked while connected: end the stream; the phone's next hello is refused and it asks to re-pair.
    this.stopRevokeWatch?.();
    this.stopRevokeWatch = onDeviceRevoked((id) => {
      if (id !== device.id) return;
      // The phone's own Unpair is still being answered: close right after the reply.
      if (this.unpairing) this.revokedDuringUnpair = true;
      else this.fatal("device revoked");
    });
    if (!this.unsubscribe) {
      this.leave ??= this.deps.phones?.join() ?? null;
      this.unsubscribe = this.deps.events.subscribe((event: RelayEvent) => this.sendEvent(event));
    }
  }

  private authFailed(id: string | number | null, message: string): void {
    this.failedAuth++;
    this.reply(id, { error: { code: "unauthorized", message } });
    // Don't let one stream guess tokens or codes.
    if (this.failedAuth >= 3) this.fatal("too many failed attempts");
  }

  /** A result over the frame limit would make the relay close the whole link, so answer with an error. */
  private reply(id: string | number | null, outcome: RpcOutcome, method?: string): void {
    let text = JSON.stringify({ type: "rpc", id, ...outcome });
    const bytes = this.pieces ? 0 : Buffer.byteLength(text);
    if (bytes > MAX_REPLY_BYTES) {
      log.warn("reply too big for the relay, sent an error instead", { method: method ?? "?", bytes });
      text = JSON.stringify({
        type: "rpc",
        id,
        error: { code: "unavailable", message: "the answer was too big to send" },
      });
    }
    this.out(text, false);
  }

  /** A reply is never resent: a relaunched phone numbers its requests from 1 again and would take it for its own. */
  private out(text: string, keep = true): void {
    if (!this.outbox || !this.sendPiece) {
      this.send(text, this.pieces);
      return;
    }
    for (const piece of this.outbox.add(text, keep)) this.sendPiece(piece);
  }

  private sendEvent(event: RelayEvent): void {
    if (this.pieces) {
      this.out(JSON.stringify({ type: "event", event }));
      return;
    }
    const text = JSON.stringify({ type: "event", event: fitEvent(event) });
    const bytes = Buffer.byteLength(text);
    if (bytes > MAX_REPLY_BYTES) {
      log.warn("event too big for the relay, not sent", { type: event.type, seq: event.seq, bytes });
      return;
    }
    this.send(text, false);
  }

  private fatal(reason: string): void {
    log.warn("closing relay stream", { reason });
    this.close();
    this.onFatal();
  }
}
