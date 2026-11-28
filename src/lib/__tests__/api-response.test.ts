import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { getRequestSiteUrl, getCanonicalProductionSiteUrl } from "../api-response";
import { APP_CONFIG } from "../constants";

function makeRequest(headers: Record<string, string>, url: string = "https://example.com/api/test"): Request {
  return new Request(url, { headers });
}

describe("getRequestSiteUrl & getCanonicalProductionSiteUrl", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.NEXT_PUBLIC_SITE_URL;
    delete process.env.SITE_URL;
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_URL;
    delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it("prioritizes NEXT_PUBLIC_SITE_URL and strips trailing slashes", () => {
    process.env.NEXT_PUBLIC_SITE_URL = "https://custom.magnanium.com/";
    const req = makeRequest({
      host: "magnanium-efqbfs6jm-zibabs-projects.vercel.app",
      "user-agent": "vercel-cron/1.0",
    });
    expect(getRequestSiteUrl(req)).toBe("https://custom.magnanium.com");
    expect(getCanonicalProductionSiteUrl()).toBe("https://custom.magnanium.com");
  });

  it("rewrites Vercel Cron deployment URLs to production domain when VERCEL_PROJECT_PRODUCTION_URL is set", () => {
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_URL = "magnanium-efqbfs6jm-zibabs-projects.vercel.app";
    process.env.VERCEL_PROJECT_PRODUCTION_URL = "magnanium.vercel.app";

    const req = makeRequest({
      host: "magnanium-efqbfs6jm-zibabs-projects.vercel.app",
      "x-forwarded-host": "magnanium-efqbfs6jm-zibabs-projects.vercel.app",
      "x-forwarded-proto": "https",
      "user-agent": "vercel-cron/1.0",
    });

    expect(getRequestSiteUrl(req, APP_CONFIG.DEFAULT_SITE_URL, { preferCanonical: true })).toBe(
      "https://magnanium.vercel.app"
    );
    expect(getRequestSiteUrl(req)).toBe("https://magnanium.vercel.app");
  });

  it("rewrites Vercel Cron deployment URLs to APP_CONFIG.DEFAULT_SITE_URL even without Vercel env vars", () => {
    const req = makeRequest({
      host: "magnanium-efqbfs6jm-zibabs-projects.vercel.app",
      "x-forwarded-proto": "https",
      "user-agent": "vercel-cron/1.0",
    });

    expect(getRequestSiteUrl(req, APP_CONFIG.DEFAULT_SITE_URL, { preferCanonical: true })).toBe(
      "https://magnanium.vercel.app"
    );
    expect(getRequestSiteUrl(req)).toBe("https://magnanium.vercel.app");
  });

  it("rewrites manual requests on per-deployment Vercel hostname in production to canonical domain", () => {
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_URL = "magnanium-efqbfs6jm-zibabs-projects.vercel.app";
    process.env.VERCEL_PROJECT_PRODUCTION_URL = "magnanium.vercel.app";

    const req = makeRequest({
      host: "magnanium-efqbfs6jm-zibabs-projects.vercel.app",
      "x-forwarded-proto": "https",
    });

    expect(getRequestSiteUrl(req)).toBe("https://magnanium.vercel.app");
  });

  it("supports custom production domain via VERCEL_PROJECT_PRODUCTION_URL during cron", () => {
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_URL = "magnanium-efqbfs6jm-zibabs-projects.vercel.app";
    process.env.VERCEL_PROJECT_PRODUCTION_URL = "magnanium.com";

    const req = makeRequest({
      host: "magnanium-efqbfs6jm-zibabs-projects.vercel.app",
      "user-agent": "vercel-cron/1.0",
    });

    expect(getRequestSiteUrl(req, APP_CONFIG.DEFAULT_SITE_URL, { preferCanonical: true })).toBe(
      "https://magnanium.com"
    );
  });

  it("preserves preview deployment host for interactive auth/feed requests in VERCEL_ENV=preview", () => {
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "preview";
    process.env.VERCEL_URL = "magnanium-git-feature-zibabs-projects.vercel.app";
    process.env.VERCEL_PROJECT_PRODUCTION_URL = "magnanium.vercel.app";

    const req = makeRequest({
      host: "magnanium-git-feature-zibabs-projects.vercel.app",
      "x-forwarded-proto": "https",
    });

    expect(getRequestSiteUrl(req)).toBe("https://magnanium-git-feature-zibabs-projects.vercel.app");
    // But preferCanonical (cron emails) still sends subscribers to canonical production domain
    expect(getRequestSiteUrl(req, APP_CONFIG.DEFAULT_SITE_URL, { preferCanonical: true })).toBe(
      "https://magnanium.vercel.app"
    );
  });

  it("preserves localhost for local development even with preferCanonical", () => {
    const req = makeRequest({
      host: "localhost:3000",
    });

    expect(getRequestSiteUrl(req)).toBe("http://localhost:3000");
    expect(getRequestSiteUrl(req, APP_CONFIG.DEFAULT_SITE_URL, { preferCanonical: true })).toBe(
      "http://localhost:3000"
    );
  });

  it("handles comma-separated x-forwarded-host headers cleanly", () => {
    const req = makeRequest({
      "x-forwarded-host": "magnanium.vercel.app, proxy.internal",
      "x-forwarded-proto": "https, http",
    });

    expect(getRequestSiteUrl(req)).toBe("https://magnanium.vercel.app");
  });

  it("does not return localhost fallback when rewriting a deployment host on /feed/[personId]", () => {
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_URL = "magnanium-efqbfs6jm-zibabs-projects.vercel.app";

    const req = makeRequest({
      host: "magnanium-efqbfs6jm-zibabs-projects.vercel.app",
      "x-forwarded-proto": "https",
    });

    expect(getRequestSiteUrl(req, "http://localhost:3000")).toBe("https://magnanium.vercel.app");
  });
});
