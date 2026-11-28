import { describe, it, expect, vi, afterEach } from "vitest";
import { kv } from "../kv";

describe("KV Multi-tier storage", () => {
  const savedEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    process.env = { ...savedEnv };
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("stores and retrieves stateful keys in fallback memory when Redis is not configured", async () => {
    const key = "sub:user:test@example.com";
    const value = { email: "test@example.com", verified: true, artists: {} };

    await kv.set(key, value);
    const retrieved = await kv.get<typeof value>(key);
    expect(retrieved).toEqual(value);

    await kv.del(key);
    const afterDel = await kv.get(key);
    expect(afterDel).toBeNull();
  });

  it("stores and retrieves cache keys", async () => {
    const key = "raw_releases:test:US";
    const value = { personName: "Test Artist", releases: [] };

    await kv.set(key, value, 300);
    const retrieved = await kv.get<typeof value>(key);
    expect(retrieved).toEqual(value);

    await kv.del(key);
    const afterDel = await kv.get(key);
    expect(afterDel).toBeNull();
  });

  it("handles deletion gracefully", async () => {
    const key = "sub:test:deletion";
    await kv.set(key, { data: 123 });
    await kv.del(key);
    expect(await kv.get(key)).toBeNull();
  });

  it("cancels response bodies on Redis SET and DEL to avoid leaking keep-alive sockets", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";

    const cancelMock = vi.fn().mockResolvedValue(undefined);
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      body: { cancel: cancelMock },
    } as unknown as Response);

    await kv.set("feed_etag:123:US:rss:raw", "etag-abc", 3600);
    expect(cancelMock).toHaveBeenCalledTimes(1);

    await kv.del("feed_etag:123:US:rss:raw");
    expect(cancelMock).toHaveBeenCalledTimes(2);
  });
});
