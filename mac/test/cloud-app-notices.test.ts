import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppNoticesFile } from "../../protocol/index.ts";

// GET /v1/app/ios.json: the route, its caching headers, the shipped file and the per-address limit.

let worker: { fetch(r: Request, env: unknown): Promise<Response> };

beforeAll(async () => {
  mock.module("cloudflare:workers", () => ({
    DurableObject: class {
      constructor(
        public ctx: unknown,
        public env: unknown,
      ) {}
    },
  }));
  const path = "../../cloud/src/index.ts";
  worker = (await import(path)).default;
});

afterEach(() => {
  mock.restore();
});

const get = (path = "/v1/app/ios.json", init?: RequestInit) =>
  worker.fetch(new Request(`https://relay.test${path}`, init), {});

describe("the notices file route", () => {
  test("serves the file as cacheable JSON", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(AppNoticesFile.parse(await res.json())).toBeDefined();
  });

  test("the fixtures the app decodes validate", () => {
    const fixtures = JSON.parse(
      readFileSync(join(import.meta.dir, "../../protocol/fixtures/app-notices.json"), "utf8"),
    );
    expect(AppNoticesFile.safeParse(fixtures.shipped).success).toBe(true);
    expect(AppNoticesFile.safeParse(fixtures.full).success).toBe(true);
  });

  test("answers only GET", async () => {
    expect((await get("/v1/app/ios.json", { method: "POST", body: "{}" })).status).toBe(404);
  });

  test("the first shipped file has no update card, message or cutoff, only the notifications reminder", async () => {
    const file = AppNoticesFile.parse(await (await get()).json());
    expect(file.latest.version).toBe("1.0");
    expect(file.latest.inStore).toBe(false);
    expect(file.latest.appStoreId).toBeUndefined();
    expect(file.latest.lines).toEqual([]);
    expect(file.minimum).toBeNull();
    expect(file.notices).toEqual([]);
    expect(file.todos).toEqual(["notifications"]);
  });

  test("a minimum needs a downloadable version at or above it and a store page", () => {
    const base = JSON.parse(readFileSync(join(import.meta.dir, "../../cloud/app/ios.json"), "utf8"));
    const withMinimum = (minimum: string, latest: object) => ({
      ...base,
      minimum,
      latest: { appStoreId: "1000000000", ...base.latest, ...latest },
    });
    const ok = (f: unknown) => AppNoticesFile.safeParse(f).success;
    expect(ok(withMinimum("1.2", { version: "1.10", inStore: true }))).toBe(true);
    expect(ok(withMinimum("1.2", { version: "1.2", inStore: true }))).toBe(true);
    expect(ok(withMinimum("1.2", { version: "1.10", inStore: false }))).toBe(false);
    expect(ok(withMinimum("1.10", { version: "1.9", inStore: true }))).toBe(false);
    expect(ok(withMinimum("1.2", { version: "1.10", inStore: true, appStoreId: undefined }))).toBe(false);
  });

  test("the file on disk validates and names no site", () => {
    const text = readFileSync(join(import.meta.dir, "../../cloud/app/ios.json"), "utf8");
    expect(AppNoticesFile.safeParse(JSON.parse(text)).success).toBe(true);
    expect(text).not.toMatch(/https?:/);
  });

  test("the schema refuses a page that names another host and an unknown action", () => {
    const base = JSON.parse(readFileSync(join(import.meta.dir, "../../cloud/app/ios.json"), "utf8"));
    const withAction = (action: unknown) => ({
      ...base,
      notices: [{ id: "a", title: { en: "t" }, text: { en: "x" }, action }],
    });
    expect(
      AppNoticesFile.safeParse(withAction({ kind: "page", label: { en: "Go" }, path: "//evil.test/x" }))
        .success,
    ).toBe(false);
    expect(AppNoticesFile.safeParse(withAction({ kind: "openApp", label: { en: "Go" } })).success).toBe(
      false,
    );
    expect(
      AppNoticesFile.safeParse(withAction({ kind: "page", label: { en: "Go" }, path: "/support" })).success,
    ).toBe(true);
  });

  test("is counted per address and answers 429 over the limit, before anything else", async () => {
    const counts = new Map<string, number>();
    const keys: string[] = [];
    const env = {
      CONNECT_LIMIT: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          const n = (counts.get(key) ?? 0) + 1;
          counts.set(key, n);
          return { success: n <= 2 };
        },
      },
    };
    const ask = (ip: string) =>
      worker.fetch(
        new Request("https://relay.test/v1/app/ios.json", { headers: { "cf-connecting-ip": ip } }),
        env,
      );
    expect((await ask("198.51.100.7")).status).toBe(200);
    expect((await ask("198.51.100.7")).status).toBe(200);
    const over = await ask("198.51.100.7");
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).toBe("60");
    expect((await ask("198.51.100.8")).status).toBe(200);
    expect(keys[0]).toBe("app:198.51.100.7");
  });
});
