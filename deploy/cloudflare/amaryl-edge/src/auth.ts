import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { AuthPrincipal, Env } from "./types.js";

export class AuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: string, message: string, status = 401) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
  }
}

export interface AuthOptions {
  /** Optional JWKS resolver override for deterministic unit tests. */
  jwksResolver?: JWTVerifyGetKey;
  /** Optional clock override for testing JWT expiration. */
  currentDate?: Date;
}

const jwksCache = new Map<string, JWTVerifyGetKey>();

function getRemoteJwks(teamDomain: string): JWTVerifyGetKey {
  const normalized = normalizeTeamDomain(teamDomain);
  let jwks = jwksCache.get(normalized);
  if (!jwks) {
    jwks = createRemoteJWKSet(
      new URL(`https://${normalized}/cdn-cgi/access/certs`),
    );
    jwksCache.set(normalized, jwks);
  }
  return jwks;
}

export function normalizeTeamDomain(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

function parseEmailAllowlist(raw?: string): Set<string> | null {
  if (!raw || !raw.trim()) return null;
  const items = raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return items.length > 0 ? new Set(items) : null;
}

/**
 * Constant-time string comparison over UTF-8 bytes to prevent timing leaks
 * when verifying staging bearer tokens.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return part.slice(idx + 1).trim() || null;
    }
  }
  return null;
}

export function extractAccessJwt(request: Request): string | null {
  const headerJwt = request.headers.get("Cf-Access-Jwt-Assertion")?.trim();
  if (headerJwt) return headerJwt;
  return parseCookie(request.headers.get("Cookie"), "CF_Authorization");
}

function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("Authorization")?.trim();
  if (auth && /^Bearer\s+/i.test(auth)) {
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (token) return token;
  }

  // For browser WebSocket upgrades that cannot attach Authorization headers,
  // allow `Sec-WebSocket-Protocol: bearer.<token>` (never URL query strings).
  if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    const protoHeader = request.headers.get("Sec-WebSocket-Protocol");
    if (protoHeader) {
      for (const proto of protoHeader.split(",")) {
        const trimmed = proto.trim();
        if (trimmed.startsWith("bearer.") && trimmed.length > "bearer.".length) {
          return trimmed.slice("bearer.".length);
        }
      }
    }
  }

  return null;
}

/**
 * Fail-closed request authentication for `amaryl-edge`.
 *
 * 2026 Cloudflare Static Assets + Access rule:
 * - `ctx.access` is `undefined` when `[assets]` serves requests.
 * - Explicitly verifies `Cf-Access-Jwt-Assertion` header (or `CF_Authorization`
 *   cookie) via `jose` JWKS (iss/aud/exp + optional email allowlist).
 * - Supports constant-time verified `EDGE_BEARER_TOKEN` staging fallback.
 * - If NEITHER auth mechanism is configured, FAILS CLOSED with 401.
 */
export async function authenticateRequest(
  request: Request,
  env: Pick<
    Env,
    | "ACCESS_TEAM_DOMAIN"
    | "ACCESS_AUD"
    | "ACCESS_ALLOWED_EMAILS"
    | "EDGE_BEARER_TOKEN"
  >,
  options: AuthOptions = {},
): Promise<AuthPrincipal> {
  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim();
  const audience = env.ACCESS_AUD?.trim();
  const edgeToken = env.EDGE_BEARER_TOKEN?.trim();

  const accessConfigured = Boolean(teamDomain && audience);
  const bearerConfigured = Boolean(edgeToken);

  if (!accessConfigured && !bearerConfigured) {
    throw new AuthError(
      "auth_not_configured",
      "Fail-closed: configure ACCESS_TEAM_DOMAIN + ACCESS_AUD or EDGE_BEARER_TOKEN",
      401,
    );
  }

  const accessJwt = extractAccessJwt(request);
  if (accessConfigured && accessJwt && teamDomain && audience) {
    const normalizedDomain = normalizeTeamDomain(teamDomain);
    const jwks = options.jwksResolver ?? getRemoteJwks(normalizedDomain);
    try {
      const { payload } = await jwtVerify(accessJwt, jwks, {
        issuer: `https://${normalizedDomain}`,
        audience,
        currentDate: options.currentDate,
      });
      const email =
        typeof payload.email === "string" && payload.email.trim().length > 0
          ? payload.email.trim().toLowerCase()
          : undefined;

      const emailAllowlist = parseEmailAllowlist(env.ACCESS_ALLOWED_EMAILS);
      if (emailAllowlist && (!email || !emailAllowlist.has(email))) {
        throw new AuthError(
          "access_email_forbidden",
          "Authenticated Cloudflare Access email is not in ACCESS_ALLOWED_EMAILS",
          403,
        );
      }

      const sub =
        typeof payload.sub === "string" && payload.sub.length > 0
          ? payload.sub
          : email ?? "access-user";

      return {
        method: "cloudflare-access",
        subject: sub,
        email,
      };
    } catch (err) {
      if (err instanceof AuthError) {
        throw err;
      }
      throw new AuthError(
        "invalid_access_jwt",
        `Cloudflare Access JWT verification failed: ${err instanceof Error ? err.message : String(err)}`,
        401,
      );
    }
  }

  const bearerToken = extractBearerToken(request);
  if (bearerConfigured && bearerToken && edgeToken) {
    if (constantTimeEqual(bearerToken, edgeToken)) {
      return {
        method: "edge-bearer",
        subject: "amaryl-edge-client",
      };
    }
    throw new AuthError("invalid_bearer_token", "Invalid EDGE_BEARER_TOKEN", 401);
  }

  throw new AuthError(
    "unauthorized",
    accessConfigured
      ? "Missing valid Cloudflare Access JWT or bearer credentials"
      : "Missing valid Authorization: Bearer token",
    401,
  );
}
