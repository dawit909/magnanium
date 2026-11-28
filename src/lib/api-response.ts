import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, getClientIp } from "./rate-limit";
import { isValidPersonId, isPersonMarkedNotFound } from "./negative-cache";
import { generateEtag, isEtagMatch } from "./etag";
import { HTTP_CACHE, TIME_MS, APP_CONFIG, AUTH_CONFIG } from "./constants";
import { getSession, SessionPayload } from "./subscriptions";

export interface RequestSiteUrlOptions {
  /**
   * When true (e.g. email alerts dispatched by cron), prefer the canonical production
   * site URL over transient Vercel deployment or `.vercel.app` preview URLs.
   */
  preferCanonical?: boolean;
}

function normalizeOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const cleanHost = trimmed.split("/")[0].toLowerCase();
  const isLocal =
    cleanHost.startsWith("localhost") ||
    cleanHost.startsWith("127.0.0.1") ||
    cleanHost.startsWith("[::1]") ||
    cleanHost.startsWith("::1");
  return `${isLocal ? "http" : "https"}://${trimmed}`;
}

function extractCleanHostname(hostOrUrl: string): string {
  const withoutProto = hostOrUrl.replace(/^https?:\/\//i, "").split("/")[0].trim();
  if (withoutProto.startsWith("[")) {
    const endBracket = withoutProto.indexOf("]");
    return (endBracket >= 0 ? withoutProto.slice(0, endBracket + 1) : withoutProto).toLowerCase();
  }
  return withoutProto.split(":")[0].toLowerCase();
}

function isLocalHost(host: string): boolean {
  const clean = extractCleanHostname(host);
  return clean === "localhost" || clean === "127.0.0.1" || clean === "::1" || clean === "[::1]";
}

/**
 * Resolve the canonical production site URL from environment variables or APP_CONFIG default.
 */
export function getCanonicalProductionSiteUrl(): string {
  const explicit = process.env.NEXT_PUBLIC_SITE_URL || process.env.SITE_URL;
  if (explicit && explicit.trim()) {
    return normalizeOrigin(explicit);
  }

  const vercelProdUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (vercelProdUrl && vercelProdUrl.trim()) {
    return normalizeOrigin(vercelProdUrl);
  }

  return APP_CONFIG.DEFAULT_SITE_URL;
}

/**
 * Detect whether a hostname is a Vercel per-deployment URL (e.g. `project-abc123-team.vercel.app`)
 * rather than the canonical production alias (`magnanium.vercel.app`) or a custom domain.
 */
function isVercelDeploymentHost(host: string): boolean {
  const cleanHost = extractCleanHostname(host);
  if (!cleanHost || !cleanHost.endsWith(".vercel.app")) {
    return false;
  }

  const prodHost = extractCleanHostname(getCanonicalProductionSiteUrl());
  if (prodHost && cleanHost === prodHost) {
    return false;
  }

  const vercelUrlHost = process.env.VERCEL_URL ? extractCleanHostname(process.env.VERCEL_URL) : "";
  if (vercelUrlHost && cleanHost === vercelUrlHost) {
    return true;
  }

  // Fallback pattern when Vercel system environment variables are not exposed:
  // Matches `<project>-<alnum hash w/ digit>-<scope>.vercel.app` or `<project>-<hash>-<team>-projects.vercel.app`.
  return (
    /^.+-(?=[a-z0-9]*\d)[a-z0-9]{8,10}-[a-z0-9-]+\.vercel\.app$/i.test(cleanHost) ||
    /^.+-[a-z0-9]+-[a-z0-9-]+-projects\.vercel\.app$/i.test(cleanHost)
  );
}

/**
 * Resolve canonical site URL from request headers or environment.
 * Avoids leaking Vercel's internal per-deployment cron hostname (`VERCEL_URL`, e.g.
 * `magnanium-efqbfs6jm-zibabs-projects.vercel.app`) when a canonical production URL applies.
 */
export function getRequestSiteUrl(
  request: Request | NextRequest,
  fallback: string = APP_CONFIG.DEFAULT_SITE_URL,
  options?: RequestSiteUrlOptions
): string {
  const explicit = process.env.NEXT_PUBLIC_SITE_URL || process.env.SITE_URL;
  if (explicit && explicit.trim()) {
    return normalizeOrigin(explicit);
  }

  const headers = request.headers;
  const rawHost = headers.get("x-forwarded-host") || headers.get("host") || "";
  const host = rawHost.split(",")[0].trim();

  if (!host) {
    const vercelProdUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL;
    if (vercelProdUrl && vercelProdUrl.trim()) {
      return normalizeOrigin(vercelProdUrl);
    }
    return normalizeOrigin(fallback) || APP_CONFIG.DEFAULT_SITE_URL;
  }

  if (isLocalHost(host)) {
    const rawProto = headers.get("x-forwarded-proto") || "";
    const protocol = rawProto.split(",")[0].trim() || "http";
    return `${protocol}://${host}`;
  }

  const userAgent = (headers.get("user-agent") || "").toLowerCase();
  const isCronInvocation = userAgent.startsWith("vercel-cron/");
  const isVercelProd = process.env.VERCEL_ENV === "production";
  const isVercelPreview = process.env.VERCEL_ENV === "preview";
  const cleanHost = extractCleanHostname(host);

  // Vercel Cron invokes `/api/cron/*` using the per-deployment hostname (`*.vercel.app`)
  // instead of the production alias. Always rewrite cron / email alert links to canonical prod.
  if (isCronInvocation) {
    return getCanonicalProductionSiteUrl();
  }

  if (
    options?.preferCanonical &&
    (isVercelProd || isVercelDeploymentHost(host) || cleanHost.endsWith(".vercel.app"))
  ) {
    return getCanonicalProductionSiteUrl();
  }

  if (!isVercelPreview && isVercelDeploymentHost(host)) {
    return getCanonicalProductionSiteUrl();
  }

  const rawProto = headers.get("x-forwarded-proto") || "";
  const protocol = rawProto.split(",")[0].trim() || "https";

  return `${protocol}://${host}`;
}

export interface AuthRequestResult {
  authenticated: boolean;
  sessionToken?: string;
  session?: SessionPayload;
  errorResponse?: NextResponse;
}

/**
 * Authenticates an incoming API request using the session cookie.
 */
export async function authenticateRequest(
  request: NextRequest
): Promise<AuthRequestResult> {
  const sessionToken = request.cookies.get(AUTH_CONFIG.COOKIE_NAME)?.value;
  if (!sessionToken) {
    return {
      authenticated: false,
      errorResponse: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  const session = await getSession(sessionToken);
  if (!session) {
    const errorResponse = NextResponse.json({ error: "Session expired" }, { status: 401 });
    errorResponse.cookies.delete(AUTH_CONFIG.COOKIE_NAME);
    return {
      authenticated: false,
      errorResponse,
    };
  }

  return {
    authenticated: true,
    sessionToken,
    session,
  };
}

export interface RateLimitResult {
  allowed: boolean;
  response?: NextResponse;
  headers: Record<string, string>;
}

/**
 * Apply rate limiting to an incoming request and generate appropriate headers.
 */
export function guardRateLimit(
  request: NextRequest,
  prefix: string,
  limit: number,
  windowMs: number = TIME_MS.MINUTE,
  isJson: boolean = false
): RateLimitResult {
  const clientIp = getClientIp(request);
  const check = checkRateLimit(`${prefix}:${clientIp}`, limit, windowMs);

  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(check.limit),
    "X-RateLimit-Remaining": String(check.remaining),
    "X-RateLimit-Reset": String(check.resetSeconds),
  };

  if (!check.success) {
    const errorBody = isJson
      ? JSON.stringify({ error: `Too many requests. Limit is ${limit} requests per minute.` })
      : `Too Many Requests. Rate limit of ${limit} requests per minute exceeded.`;

    const response = new NextResponse(errorBody, {
      status: 429,
      headers: {
        "Content-Type": isJson ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
        "Retry-After": String(check.resetSeconds),
        ...headers,
      },
    });

    return { allowed: false, response, headers };
  }

  return { allowed: true, headers };
}

/**
 * Validate a person ID parameter and check negative cache.
 */
export function validatePersonId(personIdStr: string): {
  valid: boolean;
  personId?: number;
  response?: NextResponse;
} {
  const personId = parseInt(personIdStr, 10);

  if (isNaN(personId) || !isValidPersonId(personId)) {
    return {
      valid: false,
      response: new NextResponse("Invalid person ID", { status: 400 }),
    };
  }

  if (isPersonMarkedNotFound(personId)) {
    return {
      valid: false,
      response: new NextResponse("Person not found", { status: 404 }),
    };
  }

  return { valid: true, personId };
}

export interface CachedResponseOptions {
  content: BodyInit | null;
  contentType: string;
  maxAge?: number;
  sMaxAge?: number;
  staleWhileRevalidate?: number;
  etagPayload?: string | Buffer;
  etag?: string;
  ifNoneMatch?: string | null;
  rateLimitHeaders?: Record<string, string>;
}

/**
 * Build a cached HTTP response with automatic ETag and 304 Not Modified negotiation.
 */
export function buildCachedResponse({
  content,
  contentType,
  maxAge = HTTP_CACHE.FEED_RSS.maxAge,
  sMaxAge = HTTP_CACHE.FEED_RSS.sMaxAge,
  staleWhileRevalidate = HTTP_CACHE.FEED_RSS.staleWhileRevalidate,
  etagPayload,
  etag: directEtag,
  ifNoneMatch,
  rateLimitHeaders = {},
}: CachedResponseOptions): NextResponse {
  const cacheControl = `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=${staleWhileRevalidate}`;
  const cdnCacheControl = `public, s-maxage=${sMaxAge}, stale-while-revalidate=${staleWhileRevalidate}`;
  const etag = directEtag || (etagPayload ? generateEtag(etagPayload) : undefined);

  const baseHeaders: Record<string, string> = {
    "Cache-Control": cacheControl,
    "CDN-Cache-Control": cdnCacheControl,
    Vary: "Accept, Accept-Encoding",
    ...rateLimitHeaders,
  };

  if (etag) {
    baseHeaders["ETag"] = etag;

    if (isEtagMatch(ifNoneMatch || null, etag)) {
      return new NextResponse(null, {
        status: 304,
        headers: baseHeaders,
      });
    }
  }

  return new NextResponse(content, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      ...baseHeaders,
    },
  });
}
