import type { PiecePosition } from "../../../protocol/index.ts";
import { MAX_MESSAGE_BYTES, PIECE_BYTES } from "./e2e.ts";

/** A message that nobody acked for this long is dropped; the phone then skips it and syncs again. */
const KEEP_MS = 10 * 60_000;

export interface OutPiece {
  at: PiecePosition;
  more: boolean;
  data: Uint8Array;
}

interface Held {
  msgId: number;
  pieces: Uint8Array[];
  /** Pieces before this index are acked. */
  from: number;
  at: number;
}

/** The messages one phone has not fully acked, kept as plain pieces so any later connection can take them again. */
export class PieceOutbox {
  /** The clock start keeps ids rising across a helper restart, so the phone never takes a new message for an old one. */
  private next: number;
  private held: Held[] = [];
  private bytes = 0;

  constructor(
    private readonly pieceBytes = PIECE_BYTES,
    private readonly now: () => number = Date.now,
  ) {
    this.next = now();
  }

  /** Returns the message's pieces to send, keeping them for a resend unless `keep` is false. */
  add(text: string, keep = true): OutPiece[] {
    this.expire();
    const plain = new TextEncoder().encode(text);
    const pieces: Uint8Array[] = [];
    let at = 0;
    do {
      pieces.push(plain.subarray(at, at + this.pieceBytes));
      at += this.pieceBytes;
    } while (at < plain.length);
    const held = { msgId: this.next++, pieces, from: 0, at: this.now() };
    if (!keep) return this.piecesOf(held, 0);
    this.held.push(held);
    this.bytes += plain.length;
    while (this.bytes > MAX_MESSAGE_BYTES && this.held.length > 1) this.drop();
    return this.piecesOf(held, 0);
  }

  /** The phone has every piece up to and including `at`. */
  ack(at: PiecePosition): void {
    for (const h of this.held) {
      if (h.msgId > at.msgId) break;
      const upTo = h.msgId < at.msgId ? h.pieces.length : Math.min(at.index + 1, h.pieces.length);
      for (let i = h.from; i < upTo; i++) this.bytes -= h.pieces[i]?.length ?? 0;
      h.from = Math.max(h.from, upTo);
    }
    this.held = this.held.filter((h) => h.from < h.pieces.length);
  }

  /** Every piece the phone hasn't acked, after `received` when it says what it holds. */
  unacked(received: PiecePosition | null = null): OutPiece[] {
    this.expire();
    const out: OutPiece[] = [];
    for (const h of this.held) {
      if (received && h.msgId < received.msgId) continue;
      const from = received && h.msgId === received.msgId ? received.index + 1 : 0;
      out.push(...this.piecesOf(h, from));
    }
    return out;
  }

  private piecesOf(h: Held, from: number): OutPiece[] {
    const out: OutPiece[] = [];
    for (let index = Math.max(from, h.from); index < h.pieces.length; index++) {
      out.push({
        at: { msgId: h.msgId, index },
        more: index < h.pieces.length - 1,
        data: h.pieces[index] as Uint8Array,
      });
    }
    return out;
  }

  private expire(): void {
    while (this.held.length > 0 && (this.held[0] as Held).at < this.now() - KEEP_MS) this.drop();
  }

  private drop(): void {
    const gone = this.held.shift();
    if (gone) for (let i = gone.from; i < gone.pieces.length; i++) this.bytes -= gone.pieces[i]?.length ?? 0;
  }
}
