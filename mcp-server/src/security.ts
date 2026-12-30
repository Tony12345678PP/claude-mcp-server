import crypto from 'node:crypto';

const DEFAULT_ALLOWED_HTTPS_HOSTS = new Set([
  'claude.ai',
  'claude.com',
  'oauth-redirect.googleusercontent.com',
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function constantTimeStringEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function parseAllowedOrigins(raw?: string): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const u = new URL(trimmed);
      if (u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname.toLowerCase()))) {
        out.add(u.origin.toLowerCase());
      }
    } catch {
      // ignore invalid entries
    }
  }
  return out;
}

/**
 * Validate OAuth redirect_uri against open-redirect and code-theft attacks.
 * Allows:
 *  - loopback http://127.0.0.1 / http://localhost / http://[::1] (RFC 8252 native clients)
 *  - https:// origins explicitly listed in ALLOWED_REDIRECT_ORIGINS
 *  - built-in trusted MCP client hosts (claude.ai, claude.com, oauth-redirect.googleusercontent.com)
 * Rejects userinfo, fragments, non-http(s) schemes, and arbitrary third-party hosts.
 */
export function isAllowedRedirectUri(raw: string, extraAllowedOrigins?: Set<string>): boolean {
  if (!raw || raw.length > 2048 || /[\x00-\x1f\x7f]/.test(raw)) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;

  const host = u.hostname.toLowerCase();
  if (u.protocol === 'http:') {
    return LOOPBACK_HOSTS.has(host);
  }
  if (u.protocol !== 'https:') return false;

  if (extraAllowedOrigins && extraAllowedOrigins.has(u.origin.toLowerCase())) {
    return true;
  }
  return DEFAULT_ALLOWED_HTTPS_HOSTS.has(host);
}

/** Verify RFC 7636 PKCE S256 challenge against verifier. */
export function verifyPkceS256(verifier: string, expectedChallenge: string): boolean {
  if (!verifier || verifier.length < 43 || verifier.length > 128) return false;
  if (!/^[A-Za-z0-9\-._~]+$/.test(verifier)) return false;
  const computed = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return constantTimeStringEqual(computed, expectedChallenge);
}

/** Per-key sliding-window rate limiter for password brute-force protection. */
export class AuthRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly maxBuckets: number;

  constructor(maxAttempts = 10, windowMs = 15 * 60 * 1000, maxBuckets = 1024) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.maxBuckets = maxBuckets;
  }

  isLimited(key: string, now = Date.now()): { limited: boolean; retryAfterSec: number } {
    const recent = (this.buckets.get(key) ?? []).filter((ts) => now - ts < this.windowMs);
    if (recent.length === 0) {
      this.buckets.delete(key);
      return { limited: false, retryAfterSec: 0 };
    }
    this.buckets.set(key, recent);
    if (recent.length >= this.maxAttempts) {
      const oldest = recent[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return { limited: true, retryAfterSec };
    }
    return { limited: false, retryAfterSec: 0 };
  }

  recordFailure(key: string, now = Date.now()): void {
    const recent = (this.buckets.get(key) ?? []).filter((ts) => now - ts < this.windowMs);
    recent.push(now);
    if (!this.buckets.has(key) && this.buckets.size >= this.maxBuckets) {
      const firstKey = this.buckets.keys().next().value;
      if (firstKey !== undefined) this.buckets.delete(firstKey);
    }
    this.buckets.set(key, recent);
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    out[k] = v;
  }
  return out;
}
