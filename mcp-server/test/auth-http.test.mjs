import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import { createAuth } from '../dist/auth.js';
import { Vault } from '../dist/vault.js';

function startTestApp(dataDir) {
  const app = express();
  const { authRouter, requireAuth } = createAuth({
    password: 'CorrectHorseBatteryStaple!',
    jwtSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    baseUrl: 'http://127.0.0.1:0',
    dataDir,
  });
  app.use('/', authRouter);
  app.get('/protected', requireAuth, (_req, res) => res.json({ ok: true }));
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function req(port, method, urlPath, headers = {}, body = undefined) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

test('OAuth server blocks open redirect, enforces CSRF + PKCE S256 + refresh rotation + rate limit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-auth-test-'));
  const { server, port } = await startTestApp(dir);
  try {
    // 1. Disallowed redirect_uri rejected with 400
    const badRedir = await req(port, 'GET', '/authorize?redirect_uri=https://evil.example/steal');
    assert.equal(badRedir.status, 400);
    assert.equal(badRedir.headers['x-frame-options'], 'DENY');
    assert.equal(badRedir.headers['cache-control'], 'no-store');

    // 2. Valid loopback redirect_uri with PKCE S256 returns CSRF cookie + hidden token
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
    const redirectUri = 'http://127.0.0.1:9999/cb';
    const getAuth = await req(
      port,
      'GET',
      `/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=xyz&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    assert.equal(getAuth.status, 200);
    const setCookie = getAuth.headers['set-cookie']?.[0] ?? '';
    const cookiePair = setCookie.split(';')[0];
    const csrfMatch = /name="csrf_token" value="([^"]+)"/.exec(getAuth.body);
    assert.ok(csrfMatch, 'csrf hidden input missing');
    const csrf = csrfMatch[1];

    // 3. POST /authorize without CSRF cookie is rejected with 403
    const noCsrf = await req(
      port,
      'POST',
      '/authorize',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ password: 'CorrectHorseBatteryStaple!', redirect_uri: redirectUri, csrf_token: csrf }).toString(),
    );
    assert.equal(noCsrf.status, 403);

    const issueCode = async (state = 'xyz') => {
      const g = await req(
        port,
        'GET',
        `/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}&code_challenge=${challenge}&code_challenge_method=S256`,
      );
      assert.equal(g.status, 200);
      const cPair = (g.headers['set-cookie']?.[0] ?? '').split(';')[0];
      const tok = /name="csrf_token" value="([^"]+)"/.exec(g.body)?.[1];
      assert.ok(tok, 'csrf hidden input missing');
      const p = await req(
        port,
        'POST',
        '/authorize',
        { 'content-type': 'application/x-www-form-urlencoded', cookie: cPair },
        new URLSearchParams({
          password: 'CorrectHorseBatteryStaple!',
          redirect_uri: redirectUri,
          state,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          csrf_token: tok,
        }).toString(),
      );
      assert.equal(p.status, 302);
      const l = new URL(p.headers.location);
      assert.equal(l.origin, 'http://127.0.0.1:9999');
      assert.equal(l.searchParams.get('state'), state);
      const issued = l.searchParams.get('code');
      assert.ok(issued);
      return issued;
    };

    // 4. Valid POST /authorize issues authorization code; wrong PKCE verifier rejects AND burns the code
    const codeForBadPkce = await issueCode('pkce');
    const badPkce = await req(
      port,
      'POST',
      '/token',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ grant_type: 'authorization_code', code: codeForBadPkce, redirect_uri: redirectUri, code_verifier: 'wrong'.repeat(12) }).toString(),
    );
    assert.equal(badPkce.status, 400);
    // Even with the right verifier afterward, burned code must not succeed
    const burnedReplay = await req(
      port,
      'POST',
      '/token',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ grant_type: 'authorization_code', code: codeForBadPkce, redirect_uri: redirectUri, code_verifier: verifier }).toString(),
    );
    assert.equal(burnedReplay.status, 400);

    // 5. Missing redirect_uri on /token is rejected (RFC 6749 §4.1.3) and burns code
    const codeForMissingRedir = await issueCode('missingredir');
    const missingRedirTok = await req(
      port,
      'POST',
      '/token',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ grant_type: 'authorization_code', code: codeForMissingRedir, code_verifier: verifier }).toString(),
    );
    assert.equal(missingRedirTok.status, 400);

    // 6. Mismatched redirect_uri rejected at /token
    const codeForBadRedir = await issueCode('badredir');
    const badRedirTok = await req(
      port,
      'POST',
      '/token',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ grant_type: 'authorization_code', code: codeForBadRedir, redirect_uri: 'http://127.0.0.1:8888/other', code_verifier: verifier }).toString(),
    );
    assert.equal(badRedirTok.status, 400);

    // 7. Correct verifier + redirect_uri exchanges for JWT + refresh token
    const code = await issueCode('ok');
    const okTok = await req(
      port,
      'POST',
      '/token',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }).toString(),
    );
    assert.equal(okTok.status, 200);
    assert.equal(okTok.headers['cache-control'], 'no-store');
    const tokens = JSON.parse(okTok.body);
    assert.ok(tokens.access_token);
    assert.ok(tokens.refresh_token);

    // 8. Access token unlocks protected endpoint; missing token yields 401 + WWW-Authenticate
    const unauth = await req(port, 'GET', '/protected');
    assert.equal(unauth.status, 401);
    assert.ok((unauth.headers['www-authenticate'] ?? '').includes('Bearer'));
    const authed = await req(port, 'GET', '/protected', { authorization: `Bearer ${tokens.access_token}` });
    assert.equal(authed.status, 200);

    // 9. Refresh token rotation: second reuse of old refresh token fails
    const ref1 = await req(
      port,
      'POST',
      '/token',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }).toString(),
    );
    assert.equal(ref1.status, 200);
    const refReplay = await req(
      port,
      'POST',
      '/token',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }).toString(),
    );
    assert.equal(refReplay.status, 400);

    // 10. Expired refresh token on disk is rejected even if not yet pruned
    const expiredToken = 'expired-refresh-token-value-1234567890';
    const expiredHash = crypto.createHash('sha256').update(expiredToken, 'utf8').digest('hex');
    fs.writeFileSync(
      path.join(dir, 'refresh_tokens.json'),
      JSON.stringify([{ hash: expiredHash, created: Date.now() - 40 * 24 * 3600 * 1000 }]),
    );
    const refExpired = await req(
      port,
      'POST',
      '/token',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: expiredToken }).toString(),
    );
    assert.equal(refExpired.status, 400);

    // 11. Brute-force password failures trigger 429 rate limit
    let lastStatus = 0;
    let curCookie = cookiePair;
    let curCsrf = csrf;
    for (let i = 0; i < 11; i++) {
      const fail = await req(
        port,
        'POST',
        '/authorize',
        { 'content-type': 'application/x-www-form-urlencoded', cookie: curCookie },
        new URLSearchParams({ password: 'wrong', redirect_uri: redirectUri, csrf_token: curCsrf }).toString(),
      );
      lastStatus = fail.status;
      curCookie = (fail.headers['set-cookie']?.[0] ?? curCookie).split(';')[0];
      curCsrf = /name="csrf_token" value="([^"]+)"/.exec(fail.body)?.[1] ?? curCsrf;
    }
    assert.equal(lastStatus, 429);

    // 12. Rotating CF-Connecting-IP cannot bypass global single-user brute-force limit
    let globalStatus = 0;
    for (let i = 0; i < 45; i++) {
      const fail = await req(
        port,
        'POST',
        '/authorize',
        { 'content-type': 'application/x-www-form-urlencoded', cookie: curCookie, 'cf-connecting-ip': `198.51.100.${i + 1}` },
        new URLSearchParams({ password: 'wrong', redirect_uri: redirectUri, csrf_token: curCsrf }).toString(),
      );
      globalStatus = fail.status;
      curCookie = (fail.headers['set-cookie']?.[0] ?? curCookie).split(';')[0];
      curCsrf = /name="csrf_token" value="([^"]+)"/.exec(fail.body)?.[1] ?? curCsrf;
      if (globalStatus === 429) break;
    }
    assert.equal(globalStatus, 429);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Vault enforces canonical sandbox paths on versions/restore and hides internal trash paths', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-vault-test-'));
  const vaultDir = path.join(dir, 'vault');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(vaultDir);
  try {
    const v = new Vault(vaultDir, dataDir);
    await v.write('notes/a.md', 'v1');
    await v.write('./notes/a.md', 'v2');
    const vers = await v.versions('notes/a.md');
    assert.equal(vers.length, 1);
    await assert.rejects(() => v.versions('../outside.md'), /escapes/);
    await assert.rejects(() => v.restore('notes/a.md', '../evil'), /Invalid version/);
    const delRes = await v.del('notes/a.md');
    assert.ok(!delRes.trashedTo.includes('..'));
    assert.ok(!delRes.trashedTo.includes('/'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
