import { describe, expect, test } from "bun:test";
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Turn } from "../../protocol/index.ts";
import {
  fitAlert,
  MAX_SEALED_BYTES,
  sealedApnsPayload,
  sealedFcmMessage,
  turnAlert,
} from "../src/daemon/notifier.ts";

const KEY = Buffer.alloc(32, 9).toString("base64");

const turn = (over: Partial<Turn> = {}): Turn => ({
  id: "t_1",
  sessionId: "s_1",
  prompt: "Tidy the cart",
  summary: "Tidied the cart.",
  fullLength: 16,
  truncated: false,
  stats: { durationMs: 1000, toolCalls: 2, filesEdited: ["Cart.swift"] },
  failed: false,
  startedAt: 1000,
  endedAt: 2000,
  ...over,
});

const open = (blob: string): { data: { turn?: Record<string, unknown> } } => {
  const raw = Buffer.from(blob, "base64");
  const d = createDecipheriv("aes-256-gcm", Buffer.from(KEY, "base64"), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString());
};

const bytes = (a: { title: string; body: string; data: object }) =>
  Buffer.byteLength(JSON.stringify({ title: a.title, body: a.body, data: a.data }), "utf8");

describe("a done push carries its turn", () => {
  test("the turn rides in the data without null fields", () => {
    const sent = turnAlert(
      turn({ prompt: null, startedAt: null, stats: { durationMs: null, toolCalls: 0, filesEdited: [] } }),
      "web",
    );
    const t = sent.data.turn as Record<string, unknown>;
    expect(t.id).toBe("t_1");
    expect(t.summary).toBe("Tidied the cart.");
    expect(JSON.stringify(t)).not.toContain("null");
    expect("prompt" in t).toBe(false);
    expect("startedAt" in t).toBe(false);
  });

  test("a full 600-character summary in multi-byte text fits the sealed budget", () => {
    const sent = fitAlert(turnAlert(turn({ summary: "字".repeat(600), fullLength: 600 }), "web"));
    expect(bytes(sent)).toBeLessThanOrEqual(MAX_SEALED_BYTES);
    expect((sent.data.turn as { summary: string }).summary.length).toBeGreaterThan(300);
  });

  test("a turn too big is cut in order: prompt and files, then summary, then the turn", () => {
    const big = turn({
      prompt: "p".repeat(900),
      summary: "😀".repeat(1500),
      fullLength: 9000,
      truncated: true,
    });
    const alert = turnAlert(big, "web");
    const fitted = fitAlert(alert);
    const t = fitted.data.turn as { prompt?: string; summary: string; truncated: boolean };
    expect(bytes(fitted)).toBeLessThanOrEqual(MAX_SEALED_BYTES);
    expect(t.prompt).toBeUndefined();
    expect(t.summary.length).toBeGreaterThan(0);
    expect(t.truncated).toBe(true);
    expect(fitted.title).toBe(alert.title);
    expect(fitted.data.turnId).toBe("t_1");
    const huge = fitAlert(turnAlert(turn({ summary: "ok" }), "n".repeat(3000)));
    expect(huge.data.turn).toBeUndefined();
    expect(bytes(huge)).toBeLessThanOrEqual(MAX_SEALED_BYTES);
  });

  test("a summary cut for room says it is cut", () => {
    const fitted = fitAlert(turnAlert(turn({ summary: "😀".repeat(1500), truncated: false }), "web"));
    expect((fitted.data.turn as { truncated: boolean }).truncated).toBe(true);
  });

  test("the fixture the phone decrypts is what the helper seals", () => {
    const f = JSON.parse(
      readFileSync(join(import.meta.dir, "../../protocol/fixtures/push-done.json"), "utf8"),
    );
    const raw = Buffer.from(f.enc, "base64");
    const d = createDecipheriv("aes-256-gcm", Buffer.from(f.key, "base64"), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(raw.length - 16));
    const sealed = JSON.parse(
      Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString(),
    );
    expect(sealed).toEqual(f.plaintext);
    expect(f.plaintext.data.turn.id).toBe(f.plaintext.data.turnId);
  });

  test("only the sealed blob has the text: APNs and FCM show a generic alert", () => {
    const alert = turnAlert(turn({ summary: "Secret plan for Friday." }), "web");
    const apns = sealedApnsPayload(alert, KEY) as { relay: { enc: string } };
    for (const plain of [JSON.stringify(apns), JSON.stringify(sealedFcmMessage(alert, KEY))]) {
      expect(plain).not.toContain("Secret plan");
      expect(plain).not.toContain("Tidy the cart");
    }
    expect(open(apns.relay.enc).data.turn?.summary).toBe("Secret plan for Friday.");
  });
});
