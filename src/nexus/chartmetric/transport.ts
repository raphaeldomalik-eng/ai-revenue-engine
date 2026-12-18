import { CHARTMETRIC_PROVIDER_ID } from "./contracts.ts";

/**
 * Shared Chartmetric HTTP transport owned centrally by AIRE.
 *
 * Reuses the verified Chartmetric token-exchange, allow-list, and rate-limit mechanics
 * proven in the Andy Cortes pilot without duplicating credential storage in product repos:
 *   - Base URL: https://api.chartmetric.com
 *   - Token exchange: POST /api/token with {"refreshtoken": ...} -> reused until expires_in - 60s
 *   - Requests: Authorization: Bearer <token>, cache: "no-store", redirect: "error"
 *   - Rate limits: tracks X-RateLimit-Limit / -Remaining / -Reset and honours 429 backoff
 *   - Credentials: read ONLY via explicit options or AIRE's server-only CHARTMETRIC_REFRESH_TOKEN
 *     (never logged, returned, or embedded in error messages).
 */
const CHARTMETRIC_API_BASE = "https://api.chartmetric.com";
const ALLOW_LIST_PATH_RE =
  /^\/api\/(genres|artist\/list\/filter|artist\/(?:[0-9]{1,12}(?:\/cmStats|\/stat\/[a-z_]+|\/tracks|\/albums|\/top-tracks\/[a-z]+|\/(?:spotify|applemusic|deezer|amazon|youtube|soundcloud)\/(?:current|past)\/playlists|\/(?:where-people-listen|instagram-audience-stats|tiktok-audience-stats|youtube-audience-stats|market-coverage-views\/youtube)|\/similar-artists\/by-configurations|\/[a-z_]+\/charts)?|[a-z]+\/[A-Za-z0-9_-]{1,64}\/get-ids)|track\/[A-Za-z0-9_-]{1,32}\/[a-z]+\/stats\/(?:highest-playcounts|most-history)|brand\/v2\/(?:list|list\/by\/(?:category|subcategory)|[0-9]{1,10}(?:\/audience)?)|playlist\/spotify\/lists|curator\/spotify\/lists|radio\/station-list|festival\/list|venue|track\/list\/filter)$/;

export type ChartmetricRateLimitState = {
  limit: number | null;
  remaining: number | null;
  resetAt: number | null;
};

export type ChartmetricTransportErrorCode =
  | "RATE_LIMITED"
  | "AUTH_REVOKED"
  | "NOT_FOUND"
  | "INVALID_PAYLOAD"
  | "UNAVAILABLE";

export type ChartmetricTransportResponse =
  | {
      ok: true;
      value: unknown;
      rateLimit: ChartmetricRateLimitState;
      httpCalls: number;
      authHttpCalls: number;
    }
  | {
      ok: false;
      code: ChartmetricTransportErrorCode;
      message: string;
      retryable: boolean;
      retryAfterMs?: number;
      rateLimit: ChartmetricRateLimitState;
      /** Conservative flag: true if the paid data endpoint request was actually dispatched over HTTP. */
      paidEndpointDispatched: boolean;
      authHttpCalls?: number;
    };

export interface ChartmetricTransport {
  getJson(
    path: string,
    params?: Record<string, string | readonly string[]>,
  ): Promise<ChartmetricTransportResponse>;
  rateLimit(): ChartmetricRateLimitState;
}

export interface ChartmetricTransportOptions {
  refreshToken: string;
  fetcher?: typeof fetch;
  now?: () => number;
}

const parseHeaderNum = (value: string | null): number | null => {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export function createAireChartmetricTransport(
  options: ChartmetricTransportOptions,
): ChartmetricTransport {
  const doFetch = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;

  let cachedToken: { value: string; expiresAt: number } | null = null;
  let rate: ChartmetricRateLimitState = { limit: null, remaining: null, resetAt: null };
  let blockedUntil = 0;
  let authExchangeCalls = 0;

  const readRateHeaders = (headers: Headers) => {
    const resetRaw = parseHeaderNum(headers.get("x-ratelimit-reset"));
    rate = {
      limit: parseHeaderNum(headers.get("x-ratelimit-limit")),
      remaining: parseHeaderNum(headers.get("x-ratelimit-remaining")),
      resetAt: resetRaw === null ? null : resetRaw > 1e12 ? resetRaw : resetRaw * 1000,
    };
  };

  const computeThrottleMs = (headers: Headers): number => {
    const retryAfterSec = parseHeaderNum(headers.get("retry-after"));
    const resetRaw = parseHeaderNum(headers.get("x-ratelimit-reset"));
    const resetMs = resetRaw === null ? null : resetRaw > 1e12 ? resetRaw : resetRaw * 1000;
    const rawWait =
      retryAfterSec !== null && retryAfterSec > 0
        ? retryAfterSec * 1000
        : resetMs !== null
          ? Math.max(1000, resetMs - now())
          : 60_000;
    const wait = Math.min(rawWait, 3_600_000);
    blockedUntil = now() + wait;
    return wait;
  };

  async function resolveAccessToken(): Promise<
    | { ok: true; token: string }
    | { ok: false; code: ChartmetricTransportErrorCode; message: string; retryable: boolean; retryAfterMs?: number }
  > {
    if (cachedToken && cachedToken.expiresAt > now() + 60_000) {
      return { ok: true, token: cachedToken.value };
    }
    try {
      authExchangeCalls += 1;
      const response = await doFetch(`${CHARTMETRIC_API_BASE}/api/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ refreshtoken: options.refreshToken }),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 429) {
        return {
          ok: false,
          code: "RATE_LIMITED",
          message: `${CHARTMETRIC_PROVIDER_ID} token endpoint rate limited.`,
          retryable: true,
          retryAfterMs: computeThrottleMs(response.headers),
        };
      }
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        return {
          ok: false,
          code: "AUTH_REVOKED",
          message: "Chartmetric refused the configured refresh token.",
          retryable: false,
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          code: "UNAVAILABLE",
          message: "Chartmetric token service unavailable.",
          retryable: true,
        };
      }
      const body = (await response.json().catch(() => null)) as { token?: unknown; expires_in?: unknown } | null;
      if (!body || typeof body.token !== "string" || typeof body.expires_in !== "number" || body.expires_in <= 0) {
        return {
          ok: false,
          code: "INVALID_PAYLOAD",
          message: "Unexpected Chartmetric token payload.",
          retryable: false,
        };
      }
      cachedToken = { value: body.token, expiresAt: now() + body.expires_in * 1000 };
      return { ok: true, token: cachedToken.value };
    } catch {
      return {
        ok: false,
        code: "UNAVAILABLE",
        message: "Chartmetric token exchange failed.",
        retryable: true,
      };
    }
  }

  async function getJson(
    path: string,
    params: Record<string, string | readonly string[]> = {},
  ): Promise<ChartmetricTransportResponse> {
    if (!ALLOW_LIST_PATH_RE.test(path)) {
      return {
        ok: false,
        code: "INVALID_PAYLOAD",
        message: "Path is not on the Chartmetric allow-list.",
        retryable: false,
        rateLimit: { ...rate },
        paidEndpointDispatched: false,
      };
    }

    if (now() < blockedUntil) {
      return {
        ok: false,
        code: "RATE_LIMITED",
        message: "Chartmetric broker throttle active; waiting for reset.",
        retryable: true,
        retryAfterMs: blockedUntil - now(),
        rateLimit: { ...rate },
        paidEndpointDispatched: false,
      };
    }

    if (rate.remaining !== null && rate.remaining <= 0 && rate.resetAt !== null && now() < rate.resetAt) {
      return {
        ok: false,
        code: "RATE_LIMITED",
        message: "Chartmetric rate limit exhausted; waiting for reset.",
        retryable: true,
        retryAfterMs: rate.resetAt - now(),
        rateLimit: { ...rate },
        paidEndpointDispatched: false,
      };
    }

    const authHttpCallsBefore = authExchangeCalls;
    const tokenResult = await resolveAccessToken();
    const authHttpCalls = Math.max(0, authExchangeCalls - authHttpCallsBefore);
    if (!tokenResult.ok) {
      return {
        ok: false,
        code: tokenResult.code,
        message: tokenResult.message,
        retryable: tokenResult.retryable,
        retryAfterMs: tokenResult.retryAfterMs,
        rateLimit: { ...rate },
        paidEndpointDispatched: false,
        authHttpCalls,
      };
    }

    try {
      const url = new URL(CHARTMETRIC_API_BASE + path);
      const qs = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        if (Array.isArray(value)) {
          for (const item of value) qs.append(key, item);
        } else {
          qs.append(key, value as string);
        }
      }
      url.search = qs.toString();

      const response = await doFetch(url, {
        headers: {
          Authorization: `Bearer ${tokenResult.token}`,
          Accept: "application/json",
        },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(path.startsWith("/api/brand/") ? 50_000 : 20_000),
      });
      readRateHeaders(response.headers);

      if (response.status === 429) {
        return {
          ok: false,
          code: "RATE_LIMITED",
          message: "Chartmetric rate limit exceeded.",
          retryable: true,
          retryAfterMs: computeThrottleMs(response.headers),
          rateLimit: { ...rate },
          paidEndpointDispatched: true,
          authHttpCalls,
        };
      }
      if (response.status === 401) {
        cachedToken = null;
        return {
          ok: false,
          code: "UNAVAILABLE",
          message: "Chartmetric access token rejected; retry will re-authenticate.",
          retryable: true,
          rateLimit: { ...rate },
          paidEndpointDispatched: true,
          authHttpCalls,
        };
      }
      if (response.status === 403) {
        return {
          ok: false,
          code: "AUTH_REVOKED",
          message: "Chartmetric plan or licence rejected this endpoint.",
          retryable: false,
          rateLimit: { ...rate },
          paidEndpointDispatched: true,
          authHttpCalls,
        };
      }
      if (response.status === 404) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "Chartmetric entity not found.",
          retryable: false,
          rateLimit: { ...rate },
          paidEndpointDispatched: true,
          authHttpCalls,
        };
      }
      if (response.status >= 500) {
        return {
          ok: false,
          code: "UNAVAILABLE",
          message: "Chartmetric upstream unavailable.",
          retryable: true,
          rateLimit: { ...rate },
          paidEndpointDispatched: true,
          authHttpCalls,
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          code: "INVALID_PAYLOAD",
          message: "Chartmetric refused the request.",
          retryable: false,
          rateLimit: { ...rate },
          paidEndpointDispatched: true,
        };
      }

      const value = await response.json();
      return {
        ok: true,
        value,
        rateLimit: { ...rate },
        httpCalls: 1,
        authHttpCalls,
      };
    } catch {
      return {
        ok: false,
        code: "UNAVAILABLE",
        message: "Chartmetric request failed safely.",
        retryable: true,
        rateLimit: { ...rate },
        paidEndpointDispatched: true,
        authHttpCalls,
      };
    }
  }

  return {
    getJson,
    rateLimit: () => ({ ...rate }),
  };
}
