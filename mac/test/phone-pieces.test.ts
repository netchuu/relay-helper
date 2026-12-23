import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelloResult, PieceAck } from "../../protocol/index.ts";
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
import { hostInfo } from "../src/platform/index.ts";

/** The phone sends a message in acked pieces and sends it again until the helper acks it. */

const identity = loadOrCreateIdentity(join(mkdtempSync(join(tmpdir(), "phone-pieces-")), "identity.json"));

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
    // biome-ignore lint/suspicious/noExplicitAny: only what a hello needs
  } as any);
  const token = redeemPairingCode(db, createPairingCode(db).code, "P")?.token ?? "";
  const handled: string[] = [];
  const tapped = async (method: string, params: unknown, actor: string) => {
    if (method === "test.echo") handled.push((params as { text: string }).text);
    return rpc(method, params, actor);
  };
  return {
    db,
    events,
    rpc: tapped,
    token,
    handled,
    // The phone's outbox and the helper's inbox, which outlive a connection.
    outbox: new PieceOutbox(8),
    inbox: new PieceInbox(),
  };
}
type World = ReturnType<typeof world>;

/** One connection: new keys and counters. The helper's replies go back to the phone's own frames. */
function connect(w: World, inbox: PieceInbox = w.inbox) {
  const mac = new MacChannel(identity);
  const phone = new PhoneChannel(identity.boxPublic);
  phone.receiveHandshake(mac.receive(phone.hello()).reply as Uint8Array);
  const replies: string[] = [];
  const link = { open: true, cutAfter: Number.POSITIVE_INFINITY, delivered: 0, dropAcks: false };
  const session: ClientSession = new ClientSession(
    (text) => {
      if (link.open && !link.dropAcks) replies.push(phone.open(mac.seal(text)));
    },
    { rpc: w.rpc, events: w.events, db: w.db, inbox: () => inbox },
    () => {},
  );
  const sendPlain = async (text: string) => {
    const { messages } = mac.receive(phone.seal(text));
    for (const m of messages) await session.handle(m);
  };
  const sendPieces = async (pieces: ReturnType<PieceOutbox["unacked"]>) => {
    for (const piece of pieces) {
      if (!link.open || link.delivered >= link.cutAfter) return;
      link.delivered++;
      for (const p of mac.receive(phone.sealAckedPiece(piece)).pieces) await session.handlePiece(p);
      for (const r of replies.splice(0)) {
        const ack = PieceAck.safeParse(JSON.parse(r));
        if (ack.success) w.outbox.ack(ack.data);
      }
    }
  };
  const hello = async () => {
    await sendPlain(JSON.stringify({ id: 1, method: "hello", params: { token: w.token } }));
    const result = HelloResult.parse(JSON.parse(replies.pop() as string).result);
    // What the helper holds goes first; the phone sends the rest.
    if (result.received) w.outbox.ack(result.received);
    await sendPieces(w.outbox.unacked(result.received ?? null));
    return result;
  };
  return { session, link, hello, send: (text: string) => sendPieces(w.outbox.add(text)), mac };
}

const echo = (text: string) => JSON.stringify({ id: 9, method: "test.echo", params: { text } });

describe("pieces from the phone", () => {
  test("a message cut off mid-way arrives once, in order, after a reconnect", async () => {
    const w = world();
    const first = connect(w);
    await first.hello();
    first.link.cutAfter = first.link.delivered + 2;
    await first.send(echo("a".repeat(40)));
    expect(w.handled).toEqual([]);

    const second = connect(w);
    await second.hello();
    await second.send(echo("next"));
    expect(w.handled).toEqual(["a".repeat(40), "next"]);
  });

  test("pieces whose acks were lost are not run twice", async () => {
    const w = world();
    const first = connect(w);
    await first.hello();
    first.link.dropAcks = true;
    await first.send(echo("whole message in three pieces"));
    expect(w.handled).toEqual(["whole message in three pieces"]);

    const second = connect(w);
    const result = await second.hello();
    expect(result.received?.index).toBeGreaterThan(0);
    expect(w.handled).toEqual(["whole message in three pieces"]);
  });

  test("a helper that restarted holds nothing: hello has no position and a message goes in whole", async () => {
    const w = world();
    const first = connect(w);
    await first.hello();
    first.link.dropAcks = true;
    first.link.cutAfter = first.link.delivered + 2;
    await first.send(echo("before the restart".repeat(3)));
    const restarted = connect(w, new PieceInbox());
    const result = await restarted.hello();
    expect(result.received).toBeUndefined();
    await restarted.send(echo("after"));
    expect(w.handled).toEqual(["before the restart".repeat(3), "after"]);
  });

  test("a message the phone let go of is skipped and counted, and the next one arrives", async () => {
    const w = world();
    const c = connect(w);
    await c.hello();
    c.link.cutAfter = c.link.delivered + 1;
    await c.send(echo("c".repeat(40)));
    const gone = w.outbox.unacked().at(-1)?.at.msgId ?? 0;
    w.outbox.ack({ msgId: gone, index: 99 });
    const again = connect(w);
    await again.hello();
    await again.send(echo("fresh"));
    expect(w.handled).toEqual(["fresh"]);
  });

  test("a piece before hello closes the stream", async () => {
    const w = world();
    let fatal = 0;
    const mac = new MacChannel(identity);
    const phone = new PhoneChannel(identity.boxPublic);
    phone.receiveHandshake(mac.receive(phone.hello()).reply as Uint8Array);
    const session = new ClientSession(
      () => {},
      { rpc: w.rpc, events: w.events, db: w.db, inbox: () => w.inbox },
      () => fatal++,
    );
    const piece = w.outbox.add(echo("x"))[0];
    for (const p of mac.receive(phone.sealAckedPiece(piece as never)).pieces) await session.handlePiece(p);
    expect(fatal).toBe(1);
  });

  test("a piece out of counter order is refused", () => {
    const mac = new MacChannel(identity);
    const phone = new PhoneChannel(identity.boxPublic);
    phone.receiveHandshake(mac.receive(phone.hello()).reply as Uint8Array);
    const piece = new PieceOutbox(8).add("abc")[0] as never;
    phone.sealAckedPiece(piece);
    expect(() => mac.receive(phone.sealAckedPiece(piece))).toThrow("out of order");
  });

  test("an old phone is unaffected: plain messages work and hello still carries a host", async () => {
    const w = world();
    const c = connect(w);
    const result = await c.hello();
    expect(result.host?.capabilities).toContain("phonePieces");
    await c.session.handle(echo("plain"));
    expect(w.handled).toEqual(["plain"]);
  });

  test("the helper says phonePieces in its capabilities", async () => {
    expect((await hostInfo()).capabilities).toContain("phonePieces");
  });
});

describe("a whole attachment file as one message", () => {
  test("a message past one frame runs, and a frame right after its last piece waits for it", async () => {
    const w = world();
    const order: string[] = [];
    const slow = async (method: string, params: unknown, actor: string) => {
      if (method === "test.echo") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push(`body ${(params as { text: string }).text.length}`);
        return { result: { ok: true } };
      }
      if (method === "test.after") order.push("after");
      return w.rpc(method, params, actor);
    };
    const mac = new MacChannel(identity);
    const phone = new PhoneChannel(identity.boxPublic);
    phone.receiveHandshake(mac.receive(phone.hello()).reply as Uint8Array);
    const session = new ClientSession(
      () => {},
      { rpc: slow, events: w.events, db: w.db, inbox: () => w.inbox },
      () => order.push("closed"),
    );
    const sendPlain = async (text: string) => {
      for (const m of mac.receive(phone.seal(text)).messages) await session.handle(m);
    };
    await sendPlain(JSON.stringify({ id: 1, method: "hello", params: { token: w.token } }));
    const big = echo("b".repeat(2 * 1024 * 1024));
    const outbox = new PieceOutbox();
    const running: Promise<void>[] = [];
    for (const piece of outbox.add(big))
      for (const p of mac.receive(phone.sealAckedPiece(piece)).pieces) running.push(session.handlePiece(p));
    await sendPlain(JSON.stringify({ id: 2, method: "test.after", params: {} }));
    await Promise.all(running);
    expect(order).toEqual([`body ${2 * 1024 * 1024}`, "after"]);
  });

  test("the helper says turnStop in its capabilities", async () => {
    expect((await hostInfo()).capabilities).toContain("turnStop");
  });

  test("the helper says pickIds in its capabilities", async () => {
    expect((await hostInfo()).capabilities).toContain("pickIds");
  });

  test("the helper says dialogHold in its capabilities", async () => {
    expect((await hostInfo()).capabilities).toContain("dialogHold");
  });

  test("the helper says attachmentBody in its capabilities", async () => {
    expect((await hostInfo()).capabilities).toContain("attachmentBody");
  });
});

describe("the fixture", () => {
  const f = JSON.parse(readFileSync(join(import.meta.dir, "../../protocol/fixtures/e2e.json"), "utf8"));

  test("the phone's pieces open to the message in order", () => {
    const key = fromB64url(f.phoneToMacKey);
    const inbox = new PieceInbox();
    const out: (string | null)[] = [];
    for (const [i, frame] of (f.phoneAckedPieces.frames as string[]).entries()) {
      const piece = openPiece(key, fromB64url(frame));
      expect(piece.at).toEqual({ msgId: f.phoneAckedPieces.msgId, index: i });
      out.push(inbox.accept({ at: piece.at as never, more: piece.more, data: piece.data }).text);
      expect(
        Buffer.from(
          sealAckedPiece(
            key,
            BigInt(f.phoneAckedPieces.firstCounter + i),
            piece.at as never,
            piece.more,
            piece.data,
          ),
        ).toString("base64url"),
      ).toBe(frame);
    }
    expect(out).toEqual([null, null, f.phoneAckedPieces.text]);
  });

  test("the ack and the hello reply parse", () => {
    expect(PieceAck.parse(JSON.parse(f.macFrameAck.text)).index).toBe(2);
    expect(HelloResult.parse(JSON.parse(f.macFrameHelloReply.text).result).received?.msgId).toBe(
      f.phoneAckedPieces.msgId,
    );
  });
});
