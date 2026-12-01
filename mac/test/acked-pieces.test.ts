import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PieceAck } from "../../protocol/index.ts";
import { createPairingCode, redeemPairingCode } from "../src/daemon/auth.ts";
import { ClientSession } from "../src/daemon/clientSession.ts";
import { type DB, openDb } from "../src/daemon/db.ts";
import {
  fromB64url,
  loadOrCreateIdentity,
  MacChannel,
  openPiece,
  PhoneChannel,
  PieceInbox,
  sealAckedPiece,
} from "../src/daemon/e2e.ts";
import { EventLog } from "../src/daemon/events.ts";
import { PieceOutbox } from "../src/daemon/pieceOutbox.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc } from "../src/daemon/rpc.ts";

/** The helper sends a message again until the phone acks it, so a dropped link loses nothing. */

const identity = loadOrCreateIdentity(join(mkdtempSync(join(tmpdir(), "acked-")), "identity.json"));

function world() {
  const db: DB = openDb(":memory:");
  const events = new EventLog(db);
  const rpc = createRpc({
    db,
    events,
    registry: new Registry(db, events),
    broker: { hasOpen: () => false, listOpen: () => [], listRecent: () => [] },
    config: {},
    presence: { get: () => ({ mode: "away" }) },
    // biome-ignore lint/suspicious/noExplicitAny: only what a hello and an event need
  } as any);
  const token = redeemPairingCode(db, createPairingCode(db).code, "P")?.token ?? "";
  const outbox = new PieceOutbox(8);
  return { db, events, rpc, token, outbox, inbox: new PieceInbox(), got: [] as string[] };
}

type World = ReturnType<typeof world>;

/** One connection: its own keys and counters, the phone's inbox and the helper's outbox carried over. */
function connect(w: World) {
  const mac = new MacChannel(identity);
  const phone = new PhoneChannel(identity.boxPublic, w.inbox);
  const { reply } = mac.receive(phone.hello());
  phone.receiveHandshake(reply as Uint8Array);
  const link = { open: true, cutAfter: Number.POSITIVE_INFINITY, delivered: 0, dropAcks: false };
  const session: ClientSession = new ClientSession(
    () => {},
    { rpc: w.rpc, events: w.events, db: w.db, outbox: () => w.outbox },
    () => {},
    (piece) => {
      if (!link.open || link.delivered >= link.cutAfter) return;
      link.delivered++;
      const text = phone.openMessage(mac.sealAckedPiece(piece));
      if (text !== null) w.got.push(text);
      // Held acks go out later, all at once: each answers for everything before it.
      if (link.dropAcks) return;
      for (const ack of phone.takeAcks())
        for (const message of mac.receive(ack).messages) void session.handle(message);
    },
  );
  const hello = (received: unknown) =>
    session.handle(
      JSON.stringify({
        id: 1,
        method: "hello",
        params: { token: w.token, acks: true, ...(received ? { received } : {}) },
      }),
    );
  return { session, link, hello };
}

// biome-ignore lint/suspicious/noExplicitAny: a test event of any size
const emit = (w: World, id: string) => w.events.emit({ type: "session.removed", sessionId: id } as any);
const sessionIds = (w: World) =>
  w.got.filter((t) => t.includes('"event"')).map((t) => JSON.parse(t).event.sessionId as string);

describe("acked pieces", () => {
  test("a reply cut off mid-message arrives once, in order, after a reconnect", async () => {
    const w = world();
    const first = connect(w);
    await first.hello(null);
    first.link.cutAfter = first.link.delivered + 3;
    emit(w, "a".repeat(60));
    emit(w, "second");
    expect(sessionIds(w)).toEqual([]);

    const second = connect(w);
    await second.hello(w.inbox.received);
    expect(sessionIds(w)).toEqual(["a".repeat(60), "second"]);
  });

  test("an unacked reply is not sent again after a reconnect", async () => {
    const w = world();
    const c = connect(w);
    await c.hello(null);
    c.link.cutAfter = c.link.delivered;
    await c.session.handle(JSON.stringify({ id: 2, method: "sync", params: {} }));
    emit(w, "kept");

    const again = connect(w);
    await again.hello(w.inbox.received);
    const rpcIds = w.got.filter((t) => t.includes('"rpc"')).map((t) => JSON.parse(t).id);
    expect(rpcIds).not.toContain(2);
    expect(sessionIds(w)).toEqual(["kept"]);
  });

  test("the link coming back sends what is unacked again, and a repeat is not delivered twice", async () => {
    const w = world();
    const c = connect(w);
    await c.hello(null);
    c.link.cutAfter = c.link.delivered + 2;
    emit(w, "b".repeat(60));
    emit(w, "next");
    c.link.cutAfter = Number.POSITIVE_INFINITY;
    c.session.resendUnacked();
    expect(sessionIds(w)).toEqual(["b".repeat(60), "next"]);
    // The acks were lost: every piece comes again, the phone answers and takes none of it twice.
    c.link.dropAcks = true;
    emit(w, "last");
    c.session.resendUnacked();
    c.link.dropAcks = false;
    c.session.resendUnacked();
    expect(sessionIds(w)).toEqual(["b".repeat(60), "next", "last"]);
    expect(w.inbox.takeLost()).toBe(0);
  });

  test("a reconnect right after the last piece was taken sends nothing again", async () => {
    const w = world();
    const c = connect(w);
    await c.hello(null);
    c.link.dropAcks = true;
    emit(w, "whole message that is long");
    const again = connect(w);
    await again.hello(w.inbox.received);
    expect(sessionIds(w)).toEqual(["whole message that is long"]);
  });

  test("a message the helper no longer holds is skipped and counted, and the next one arrives", async () => {
    const w = world();
    const c = connect(w);
    await c.hello(null);
    c.link.cutAfter = c.link.delivered + 2;
    emit(w, "c".repeat(60));
    const lost = w.outbox.unacked().at(-1)?.at.msgId ?? 0;
    w.outbox.ack({ msgId: lost, index: 99 }); // the helper let go of it (too old)
    const again = connect(w);
    await again.hello(w.inbox.received);
    emit(w, "fresh");
    expect(sessionIds(w)).toEqual(["fresh"]);
    expect(w.inbox.takeLost()).toBeGreaterThan(0);
  });

  test("a phone that does not say acks gets the old frames", async () => {
    const w = world();
    const sent: boolean[] = [];
    const session = new ClientSession(
      (_text, pieces) => sent.push(pieces),
      { rpc: w.rpc, events: w.events, db: w.db, outbox: () => w.outbox },
      () => {},
      () => sent.push(true),
    );
    await session.handle(JSON.stringify({ id: 1, method: "hello", params: { token: w.token } }));
    expect(sent).toEqual([false]);
  });

  test("an ack message parses and a wrong one doesn't", () => {
    expect(PieceAck.parse({ type: "ack", msgId: 5, index: 0 })).toEqual({ type: "ack", msgId: 5, index: 0 });
    expect(PieceAck.safeParse({ type: "ack", msgId: -1, index: 0 }).success).toBe(false);
  });
});

describe("the fixture", () => {
  const f = JSON.parse(readFileSync(join(import.meta.dir, "../../protocol/fixtures/e2e.json"), "utf8"));

  test("its acked pieces open to the message and are sealed byte for byte", () => {
    const key = fromB64url(f.macToPhoneKey);
    const inbox = new PieceInbox();
    const out: (string | null)[] = [];
    for (const [i, frame] of (f.ackedPieces.frames as string[]).entries()) {
      const piece = openPiece(key, fromB64url(frame));
      expect(piece.at).toEqual({ msgId: f.ackedPieces.msgId, index: i });
      out.push(inbox.accept({ at: piece.at as never, more: piece.more, data: piece.data }).text);
      expect(
        Buffer.from(
          sealAckedPiece(
            key,
            BigInt(f.ackedPieces.firstCounter + i),
            piece.at as never,
            piece.more,
            piece.data,
          ),
        ).toString("base64url"),
      ).toBe(frame);
    }
    expect(out).toEqual([null, f.ackedPieces.text]);
    expect(JSON.parse(f.phoneFrameAck.text)).toEqual({ type: "ack", msgId: f.ackedPieces.msgId, index: 0 });
    expect(inbox.received).toEqual({ msgId: f.ackedPieces.msgId, index: 1 });
  });
});

describe("the outbox", () => {
  test("keeps only what isn't acked and lists it after what the phone holds", () => {
    const out = new PieceOutbox(4);
    const a = out.add("0123456789"); // 3 pieces
    out.add("xy");
    expect(a.map((p) => p.more)).toEqual([true, true, false]);
    out.ack({ msgId: a[0]?.at.msgId ?? 0, index: 0 });
    const rest = out.unacked().map((p) => `${p.at.msgId - (a[0]?.at.msgId ?? 0)}.${p.at.index}`);
    expect(rest).toEqual(["0.1", "0.2", "1.0"]);
    const after = out.unacked({ msgId: a[0]?.at.msgId ?? 0, index: 1 });
    expect(after.map((p) => p.at.index)).toEqual([2, 0]);
  });

  test("lets go of a message nobody acked for ten minutes", () => {
    let now = 1_000;
    const out = new PieceOutbox(4, () => now);
    out.add("abc");
    now += 11 * 60_000;
    expect(out.unacked()).toEqual([]);
  });

  test("ids keep rising for a new outbox, as after a helper restart", () => {
    let now = 5_000;
    const first = new PieceOutbox(4, () => now).add("a")[0]?.at.msgId ?? 0;
    now += 1;
    expect(new PieceOutbox(4, () => now).add("a")[0]?.at.msgId).toBeGreaterThan(first);
  });
});
