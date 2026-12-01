import { describe, expect, test } from "bun:test";
import { answerHostRequest, type HostContext } from "../src/shell/ptyHost.ts";

describe("host requests", () => {
  function ctx(log: string[]): HostContext {
    return {
      token: "t",
      screen: () => "screen",
      release: () => void log.push("release"),
      resize: (c, r) => void log.push(`resize ${c}x${r}`),
      type: async () => ({ ok: true, typed: true }),
    };
  }

  test("screen, release and resize need the token", async () => {
    const log: string[] = [];
    expect(await answerHostRequest('{"op":"screen","token":"bad"}', ctx(log))).toEqual({
      ok: false,
      reason: "auth",
    });
    expect(await answerHostRequest('{"op":"screen","token":"t"}', ctx(log))).toEqual({
      ok: true,
      screen: "screen",
    });
    expect(await answerHostRequest('{"op":"release","token":"t"}', ctx(log))).toEqual({ ok: true });
    expect(await answerHostRequest('{"op":"resize","token":"t","cols":100,"rows":30}', ctx(log))).toEqual({
      ok: true,
    });
    expect(log).toEqual(["release", "resize 100x30"]);
  });

  test("a size that makes no sense is refused, and typing goes to the shell protocol", async () => {
    const log: string[] = [];
    expect(await answerHostRequest('{"op":"resize","token":"t","cols":1,"rows":30}', ctx(log))).toEqual({
      ok: false,
      reason: "bad_request",
    });
    expect(await answerHostRequest("{not json", ctx(log))).toEqual({ ok: false, reason: "bad_request" });
    expect(await answerHostRequest('{"token":"t","text":"hi","pid":1}', ctx(log))).toEqual({
      ok: true,
      typed: true,
    });
  });
});
