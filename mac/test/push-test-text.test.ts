import { describe, expect, test } from "bun:test";
import { openDb } from "../src/daemon/db.ts";
import type { Notifier } from "../src/daemon/notifier.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";

function rpcWith(alerts: unknown[]) {
  const notifier = {
    pushAll: async (alert: unknown) => {
      alerts.push(alert);
      return 1;
    },
  } as unknown as Notifier;
  return createRpc({ db: openDb(":memory:"), notifier } as unknown as RpcDeps);
}

describe("push.test", () => {
  test("sends the given text to the phones", async () => {
    const alerts: { title: string; body: string }[] = [];
    const out = await rpcWith(alerts)("push.test", { title: "Relay", body: "Plug it in." }, "admin");
    expect(out).toMatchObject({ result: { sent: 1 } });
    expect(alerts[0]).toMatchObject({ title: "Relay", body: "Plug it in." });
  });

  test("without text it sends the usual test notification", async () => {
    const alerts: { title: string }[] = [];
    await rpcWith(alerts)("push.test", {}, "admin");
    expect(alerts[0]?.title).toBe("Relay works");
  });
});
