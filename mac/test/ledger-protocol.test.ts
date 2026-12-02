import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  HelloParams,
  HostInfo,
  LiveTurn,
  MESSAGE_STATES,
  RelayEvent,
  ResumeResult,
  RpcSchemas,
  Session,
  Turn,
} from "../../protocol/index.ts";

const ledger = JSON.parse(readFileSync(join(import.meta.dir, "../../protocol/fixtures/ledger.json"), "utf8"));

describe("the ledger fields", () => {
  test("the fixture parses and keeps every new field", () => {
    expect(HelloParams.parse(ledger.hello).capabilities).toContain("resume");
    expect(HostInfo.parse(ledger.host).capabilities).toContain("somethingNewer");
    expect(RpcSchemas["session.send"].parse(ledger.sendParams).cmdId).toBe(ledger.sendParams.sendId);
    expect(RpcSchemas.resume.parse(ledger.resumeParams).pendingCmdIds).toHaveLength(3);
    expect(ResumeResult.parse(ledger.resumeResult).commands).toHaveLength(3);
    expect(Turn.parse(ledger.turnWithSendIds).sendIds).toHaveLength(2);
    expect(Session.parse(ledger.sessionChannelLimited).channel).toEqual({
      kind: "tmux",
      limited: true,
      canBackground: true,
    });
    expect(LiveTurn.parse(ledger.turnsWithLive.live).rev).toBe(42);
  });

  test("message.state covers every state and keeps rev", () => {
    const events = ledger.messageStates.map((e: unknown) => RelayEvent.parse(e));
    expect(events.map((e: { state: string }) => e.state)).toEqual([...MESSAGE_STATES]);
    expect(events.every((e: { rev?: number }) => typeof e.rev === "number")).toBe(true);
  });

  test("a message without the new fields is still valid", () => {
    expect(HelloParams.parse({ token: "t" }).capabilities).toBeUndefined();
    expect(RpcSchemas["session.send"].parse({ sessionId: "s", text: "hi" }).cmdId).toBeUndefined();
    const old = RelayEvent.parse({ seq: 1, ts: 1, type: "session.removed", sessionId: "s" });
    expect("rev" in old).toBe(false);
  });

  test("an unknown message state is refused", () => {
    expect(
      RelayEvent.safeParse({
        seq: 1,
        ts: 1,
        type: "message.state",
        sessionId: "s",
        sendId: "x",
        state: "lost",
      }).success,
    ).toBe(false);
  });
});
