import express, { type Request, type Response, type NextFunction } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import {
  AuthRateLimiter,
  constantTimeStringEqual,
  isAllowedRedirectUri,
  parseAllowedOrigins,
  parseCookieHeader,
  sha256Hex,
  verifyPkceS256,
} from './security.js';

/**
 * Single-user OAuth 2.0 authorization server:
 *  - GET  /.well-known/oauth-authorization-server  (metadata)
 *  - GET/POST /authorize  (CSRF-protected, rate-limited password gate page)
 *  - POST /token          (authorization_code with PKCE S256 + redirect_uri binding, refresh_token rotation)
 *  - POST /revoke
 * Access tokens are self-signed HS256 JWTs (15 min). Refresh tokens are
 * single-use, rotated on every refresh, persisted hashed (sha256) on disk (0600).
 */
export interface AuthConfig {
  password: string;
  jwtSecret: string;
  baseUrl: string;
  dataDir: string;
  allowedRedirectOrigins?: Set<string>;
}

type RefreshRecord = { hash: string; created: number; sub?: string };
type AuthCodeRecord = {
  sub: string;
  redirectUri: string;
  codeChallenge?: string;
  used: boolean;
  expires: number;
};

const ACCESS_TTL = 15 * 60; // seconds
const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000;
const AUTH_CODE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_CODES = 512;
const CSRF_COOKIE = 'mcp_auth_csrf';

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

function setHtmlSecurityHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  );
}

function setTokenSecurityHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function isLoopbackAddress(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function clientKey(req: Request): string {
  const remote = req.socket.remoteAddress ?? 'unknown';
  if (isLoopbackAddress(remote)) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  }
  return remote;
}

const PRESERVED_PARAMS = ['redirect_uri', 'state', 'client_id', 'code_challenge', 'code_challenge_method', 'response_type'] as const;

const passwordPage = (params: Record<string, string>, csrfToken: string, errorMsg?: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Authorize MCP access</title>
<style>body{font-family:system-ui;display:flex;justify-content:center;padding-top:10vh;background:#111;color:#eee}
form{background:#1e1e1e;padding:2rem;border-radius:12px;display:flex;flex-direction:column;gap:1rem;width:20rem}
input{padding:.6rem;border-radius:6px;border:1px solid #444;background:#2a2a2a;color:#eee}
button{padding:.6rem;border:0;border-radius:6px;background:#7c5cff;color:#fff;cursor:pointer;font-weight:600}
.err{color:#ff7b72;font-size:.85rem;margin:0}</style></head>
<body><form method="POST" action="/authorize">
<b>Mind Library MCP Server</b>
<p style="font-size:.85rem;color:#aaa">Enter the vault password to authorize this client.</p>
${errorMsg ? `<p class="err" role="alert">${escapeHtml(errorMsg)}</p>` : ''}
<input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required>
<button type="submit">Authorize</button>
<input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
${PRESERVED_PARAMS.filter((k) => params[k]).map((k) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(params[k])}">`).join('\n')}
</form></body></html>`;

export function createAuth(config: AuthConfig) {
  if (!config.password || !config.jwtSecret) {
    throw new Error('AUTH_PASSWORD and JWT_SECRET must be non-empty');
  }
  const secretBytes = new TextEncoder().encode(config.jwtSecret);
  const baseUrl = config.baseUrl.replace(/\/$/, '');
  const refreshFile = path.join(config.dataDir, 'refresh_tokens.json');
  const isHttps = baseUrl.startsWith('https://');
  const limiter = new AuthRateLimiter(10, 15 * 60 * 1000);
  const globalLimiter = new AuthRateLimiter(50, 15 * 60 * 1000, 4);
  const codes = new Map<string, AuthCodeRecord>();

  const pruneCodes = (now = Date.now()) => {
    for (const [k, rec] of codes.entries()) {
      if (rec.used || rec.expires < now) codes.delete(k);
    }
  };

  const loadRefresh = (): RefreshRecord[] => {
    try {
      const parsed = JSON.parse(fs.readFileSync(refreshFile, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };

  const saveRefresh = (list: RefreshRecord[]) => {
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    const active = list.filter((r) => typeof r?.hash === 'string' && typeof r?.created === 'number' && now - r.created < REFRESH_TTL_MS);
    const tmpFile = `${refreshFile}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(active, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, refreshFile);
  };

  const issueTokens = async (sub: string) => {
    const access = await new SignJWT({ sub })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(baseUrl)
      .setAudience('mcp-client')
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TTL}s`)
      .sign(secretBytes);
    const refresh = crypto.randomBytes(48).toString('hex');
    const list = loadRefresh();
    list.push({ hash: sha256Hex(refresh), created: Date.now(), sub });
    saveRefresh(list);
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh };
  };

  const issueCsrfCookie = (res: Response): string => {
    const token = crypto.randomBytes(24).toString('hex');
    const attrs = [`${CSRF_COOKIE}=${token}`, 'Path=/authorize', 'HttpOnly', 'SameSite=Lax', 'Max-Age=600'];
    if (isHttps) attrs.push('Secure');
    res.setHeader('Set-Cookie', attrs.join('; '));
    return token;
  };

  const metadata = {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/authorize`,
    token_endpoint: `${baseUrl}/token`,
    revocation_endpoint: `${baseUrl}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  };

  const router = express.Router();

  router.get('/.well-known/oauth-authorization-server', (_req, res) => res.json(metadata));
  router.get('/.well-known/oauth-protected-resource', (_req, res) =>
    res.json({ resource: `${baseUrl}/mcp`, authorization_servers: [baseUrl] }),
  );

  router.get('/authorize', (req, res) => {
    setHtmlSecurityHeaders(res);
    const params: Record<string, string> = {};
    for (const k of PRESERVED_PARAMS) {
      const v = req.query[k];
      if (typeof v === 'string' && v) params[k] = v;
    }
    if (!params.redirect_uri || !isAllowedRedirectUri(params.redirect_uri, config.allowedRedirectOrigins)) {
      return res.status(400).type('text/plain').send('Invalid or disallowed redirect_uri');
    }
    if (params.code_challenge && params.code_challenge_method && params.code_challenge_method !== 'S256') {
      return res.status(400).type('text/plain').send('Only PKCE S256 is supported');
    }
    const csrf = issueCsrfCookie(res);
    return res.type('html').send(passwordPage(params, csrf));
  });

  router.post('/authorize', express.urlencoded({ extended: false }), (req, res) => {
    setHtmlSecurityHeaders(res);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const params: Record<string, string> = {};
    for (const k of PRESERVED_PARAMS) {
      if (typeof body[k] === 'string' && body[k]) params[k] = body[k] as string;
    }
    const redirectUri = params.redirect_uri ?? '';
    if (!redirectUri || !isAllowedRedirectUri(redirectUri, config.allowedRedirectOrigins)) {
      return res.status(400).type('text/plain').send('Invalid or disallowed redirect_uri');
    }
    if (params.code_challenge && params.code_challenge_method && params.code_challenge_method !== 'S256') {
      return res.status(400).type('text/plain').send('Only PKCE S256 is supported');
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const csrfCookie = cookies[CSRF_COOKIE] ?? '';
    const csrfBody = typeof body.csrf_token === 'string' ? body.csrf_token : '';
    if (!csrfCookie || !csrfBody || !constantTimeStringEqual(csrfCookie, csrfBody)) {
      const nextCsrf = issueCsrfCookie(res);
      return res.status(403).type('html').send(passwordPage(params, nextCsrf, 'Invalid or expired authorization session. Please try again.'));
    }

    const key = clientKey(req);
    const check = limiter.isLimited(key);
    const globalCheck = globalLimiter.isLimited('global');
    if (check.limited || globalCheck.limited) {
      res.setHeader('Retry-After', String(Math.max(check.retryAfterSec, globalCheck.retryAfterSec)));
      const nextCsrf = issueCsrfCookie(res);
      return res.status(429).type('html').send(passwordPage(params, nextCsrf, 'Too many failed attempts. Try again later.'));
    }

    const password = typeof body.password === 'string' ? body.password : '';
    if (!constantTimeStringEqual(password, config.password)) {
      limiter.recordFailure(key);
      globalLimiter.recordFailure('global');
      const nextCsrf = issueCsrfCookie(res);
      return res.status(401).type('html').send(passwordPage(params, nextCsrf, 'Incorrect password.'));
    }

    limiter.reset(key);
    globalLimiter.reset('global');
    pruneCodes();
    if (codes.size >= MAX_PENDING_CODES) {
      const oldest = codes.keys().next().value;
      if (oldest !== undefined) codes.delete(oldest);
    }

    const code = crypto.randomBytes(24).toString('hex');
    codes.set(code, {
      sub: params.client_id || 'claude-client',
      redirectUri,
      codeChallenge: params.code_challenge || undefined,
      used: false,
      expires: Date.now() + AUTH_CODE_TTL_MS,
    });
    const u = new URL(redirectUri);
    u.searchParams.set('code', code);
    if (params.state) u.searchParams.set('state', params.state);
    return res.redirect(302, u.toString());
  });

  router.post('/token', express.urlencoded({ extended: false }), async (req, res) => {
    setTokenSecurityHeaders(res);
    const b = (req.body ?? {}) as Record<string, string>;
    try {
      if (b.grant_type === 'authorization_code') {
        const codeKey = typeof b.code === 'string' ? b.code : '';
        const rec = codes.get(codeKey);
        if (!rec || rec.used || rec.expires < Date.now()) {
          return res.status(400).json({ error: 'invalid_grant' });
        }
        // Single-use: burn code immediately on any exchange attempt (RFC 6749 §4.1.2 / PKCE anti-probing)
        rec.used = true;
        codes.delete(codeKey);
        if (typeof b.redirect_uri !== 'string' || b.redirect_uri !== rec.redirectUri) {
          return res.status(400).json({ error: 'invalid_grant' });
        }
        if (rec.codeChallenge && !verifyPkceS256(b.code_verifier ?? '', rec.codeChallenge)) {
          return res.status(400).json({ error: 'invalid_grant' });
        }
        return res.json(await issueTokens(rec.sub));
      }
      if (b.grant_type === 'refresh_token') {
        const now = Date.now();
        const list = loadRefresh();
        const hash = sha256Hex(typeof b.refresh_token === 'string' ? b.refresh_token : '');
        const idx = list.findIndex((r) => constantTimeStringEqual(r.hash, hash));
        if (idx === -1) return res.status(400).json({ error: 'invalid_grant' });
        const matched = list[idx];
        list.splice(idx, 1); // rotation: single use
        saveRefresh(list);
        if (now - matched.created >= REFRESH_TTL_MS) {
          return res.status(400).json({ error: 'invalid_grant' });
        }
        return res.json(await issueTokens(matched.sub || 'claude-client'));
      }
      return res.status(400).json({ error: 'unsupported_grant_type' });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ error: 'server_error' });
    }
  });

  router.post('/revoke', express.urlencoded({ extended: false }), (req, res) => {
    setTokenSecurityHeaders(res);
    const list = loadRefresh();
    const tokenVal = typeof (req.body as Record<string, unknown>)?.token === 'string' ? ((req.body as Record<string, string>).token) : '';
    const hash = sha256Hex(tokenVal);
    saveRefresh(list.filter((r) => !constantTimeStringEqual(r.hash, hash)));
    return res.json({ ok: true });
  });

  const requireAuthMiddleware = async (req: Request, res: Response, next: NextFunction) => {
    const h = req.headers.authorization ?? '';
    const token = h.startsWith('Bearer ') ? h.slice(7).trim() : null;
    if (!token) {
      res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`);
      return res.status(401).json({ error: 'unauthorized', hint: 'GET /.well-known/oauth-authorization-server for metadata' });
    }
    try {
      await jwtVerify(token, secretBytes, { issuer: baseUrl, audience: 'mcp-client', algorithms: ['HS256'] });
      next();
    } catch {
      res.setHeader('WWW-Authenticate', `Bearer error="invalid_token", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`);
      return res.status(401).json({ error: 'invalid_token' });
    }
  };

  return { authRouter: router, requireAuth: requireAuthMiddleware };
}

export function createAuthFromEnv() {
  const password = process.env.AUTH_PASSWORD ?? '';
  const jwtSecret = process.env.JWT_SECRET ?? '';
  const baseUrl = (process.env.PUBLIC_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
  const dataDir = process.env.DATA_DIR ?? path.join(process.cwd(), 'data');
  if (!password || !jwtSecret) {
    console.error('FATAL: AUTH_PASSWORD and JWT_SECRET must be set. Aborting.');
    process.exit(1);
  }
  return createAuth({
    password,
    jwtSecret,
    baseUrl,
    dataDir,
    allowedRedirectOrigins: parseAllowedOrigins(process.env.ALLOWED_REDIRECT_ORIGINS),
  });
}
