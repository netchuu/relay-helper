/** Writes protocol/fixtures/push.json and push-done.json, encrypted notifications the iOS extension must decrypt; `bun protocol/push-fixture.ts`. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { turnAlert } from "../mac/src/daemon/notifier.ts";
import { sealForPhone } from "../mac/src/daemon/relayPush.ts";

const key = Buffer.alloc(32, 7).toString("base64");
const plaintext = {
  title: "checkout-redesign asks",
  body: "Which payment provider should the new checkout use?",
  data: {
    promptId: "p_fixture",
    sessionId: "s_fixture",
    kind: "question",
    question: "Which payment provider should the new checkout use?",
    options: ["Stripe", "Adyen"],
  },
};
const fixture = { key, enc: sealForPhone(key, plaintext), plaintext };
writeFileSync(join(import.meta.dir, "fixtures", "push.json"), `${JSON.stringify(fixture, null, 2)}\n`);
console.log("wrote protocol/fixtures/push.json");

// A finished turn's notification: the turn itself rides inside the sealed data.
const done = turnAlert(
  {
    id: "t_fixture",
    sessionId: "s_fixture",
    prompt: "Tidy the cart",
    summary: "Tidied the cart and removed the unused coupon code.",
    fullLength: 52,
    truncated: false,
    stats: { durationMs: 42000, toolCalls: 6, filesEdited: ["Cart.swift"] },
    failed: false,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_042_000,
  },
  "checkout-redesign",
);
const donePlain = { title: done.title, body: done.body, data: done.data };
writeFileSync(
  join(import.meta.dir, "fixtures", "push-done.json"),
  `${JSON.stringify({ key, enc: sealForPhone(key, donePlain), plaintext: donePlain }, null, 2)}\n`,
);
console.log("wrote protocol/fixtures/push-done.json");
