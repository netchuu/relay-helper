import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sitePage } from "../../cloud/src/site.ts";

// "Data Not Collected" holds only if the Worker keeps no address, token or id in its logs.

const CLOUD = join(import.meta.dir, "../../cloud");

test("Cloudflare's per-request invocation log is off, the Worker's own lines stay on", () => {
  const config = JSON.parse(readFileSync(join(CLOUD, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  expect(config.observability.enabled).toBe(true);
  expect(config.observability.logs).toEqual({ enabled: true, invocation_logs: false });
});

test("every console call in the Worker prints a fixed string", () => {
  const calls: string[] = [];
  for (const file of readdirSync(join(CLOUD, "src")).filter((f) => f.endsWith(".ts"))) {
    const text = readFileSync(join(CLOUD, "src", file), "utf8");
    for (const m of text.matchAll(/console\.\w+\(((?:"[^"]*"|[^)])*)\)/g)) calls.push(m[1] ?? "");
  }
  expect(calls.length).toBeGreaterThan(0);
  for (const args of calls) expect(args).toMatch(/^\s*"[^"$`+]*"\s*$/);
});

test("the privacy page says what the log setting does", async () => {
  const html = (await (sitePage("/privacy") as Response).text()).replace(/\s+/g, " ");
  expect(html).toContain("per-request logs Cloudflare offers are switched off");
  expect(html).toContain("keeps no address, token or ID in its own logs");
});
