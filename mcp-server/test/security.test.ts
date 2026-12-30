import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Sandbox } from '../src/sandbox.ts';
import {
  AuthRateLimiter,
  constantTimeStringEqual,
  isAllowedRedirectUri,
  parseAllowedOrigins,
  parseCookieHeader,
  verifyPkceS256,
} from '../src/security.ts';

test('isAllowedRedirectUri permits loopback and official client hosts, rejects arbitrary origins & schemes', () => {
  const extra = parseAllowedOrigins('https://mcp-client.example.org');
  assert.equal(isAllowedRedirectUri('http://127.0.0.1:4321/cb'), true);
  assert.equal(isAllowedRedirectUri('http://localhost:8080/oauth/callback'), true);
  assert.equal(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(isAllowedRedirectUri('https://oauth-redirect.googleusercontent.com/r/user_bound'), true);
  assert.equal(isAllowedRedirectUri('https://mcp-client.example.org/cb', extra), true);

  // Open redirects, credentialed URLs, fragments, and dangerous schemes must be rejected
  assert.equal(isAllowedRedirectUri('https://evil.example/steal'), false);
  assert.equal(isAllowedRedirectUri('http://evil.example/steal'), false);
  assert.equal(isAllowedRedirectUri('javascript:alert(1)'), false);
  assert.equal(isAllowedRedirectUri('https://claude.ai.evil.example/cb'), false);
  assert.equal(isAllowedRedirectUri('https://user:pass@claude.ai/cb'), false);
  assert.equal(isAllowedRedirectUri('https://claude.ai/cb#frag'), false);
  assert.equal(isAllowedRedirectUri(''), false);
});

test('verifyPkceS256 validates RFC 7636 S256 verifier and rejects bad/short verifiers', () => {
  const verifier = crypto.randomBytes(32).toString('base64url'); // 43 chars
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');

  assert.equal(verifyPkceS256(verifier, challenge), true);
  assert.equal(verifyPkceS256(verifier + 'x', challenge), false);
  assert.equal(verifyPkceS256('too-short', challenge), false);
  assert.equal(verifyPkceS256('', challenge), false);
});

test('constantTimeStringEqual compares equal and unequal strings of varying lengths', () => {
  assert.equal(constantTimeStringEqual('s3cret-pass!', 's3cret-pass!'), true);
  assert.equal(constantTimeStringEqual('s3cret-pass!', 's3cret-pass?'), false);
  assert.equal(constantTimeStringEqual('short', 'much-longer-password'), false);
});

test('AuthRateLimiter blocks after threshold and resets on success', () => {
  const limiter = new AuthRateLimiter(3, 60_000);
  const t0 = 1_000_000;
  assert.equal(limiter.isLimited('1.2.3.4', t0).limited, false);
  limiter.recordFailure('1.2.3.4', t0 + 100);
  limiter.recordFailure('1.2.3.4', t0 + 200);
  limiter.recordFailure('1.2.3.4', t0 + 300);
  const state = limiter.isLimited('1.2.3.4', t0 + 400);
  assert.equal(state.limited, true);
  assert.ok(state.retryAfterSec >= 59);
  // After window expires, limit lifts
  assert.equal(limiter.isLimited('1.2.3.4', t0 + 61_000).limited, false);
  // Reset clears state
  limiter.recordFailure('5.6.7.8', t0);
  limiter.recordFailure('5.6.7.8', t0);
  limiter.recordFailure('5.6.7.8', t0);
  limiter.reset('5.6.7.8');
  assert.equal(limiter.isLimited('5.6.7.8', t0 + 10).limited, false);
});

test('parseCookieHeader extracts CSRF cookie cleanly', () => {
  assert.deepEqual(parseCookieHeader('a=1; mcp_auth_csrf=abc123; theme=dark'), {
    a: '1',
    mcp_auth_csrf: 'abc123',
    theme: 'dark',
  });
});

test('Sandbox blocks traversal, absolute paths, NUL bytes, and dangling/external symlinks', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sandbox-'));
  const vault = path.join(base, 'vault');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(vault);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');

  try {
    const sb = new Sandbox(vault);
    assert.equal(sb.resolve('notes/hello.md'), path.join(fs.realpathSync(vault), 'notes', 'hello.md'));
    assert.equal(sb.resolve(''), fs.realpathSync(vault));

    assert.throws(() => sb.resolve('../outside/secret.txt'), /escapes/);
    assert.throws(() => sb.resolve('a/../../outside/secret.txt'), /escapes/);
    assert.throws(() => sb.resolve(path.join(outside, 'secret.txt')), /Absolute/);
    assert.throws(() => sb.resolve('bad\0name.md'), /Invalid/);

    const externalLink = path.join(vault, 'escape_existing');
    const danglingLink = path.join(vault, 'escape_dangling');
    let symlinkOk = true;
    try {
      fs.symlinkSync(path.join(outside, 'secret.txt'), externalLink);
      fs.symlinkSync(path.join(outside, 'nonexistent_target.txt'), danglingLink);
    } catch {
      symlinkOk = false;
    }

    if (symlinkOk) {
      assert.throws(() => sb.resolve('escape_existing'), /outside/);
      assert.throws(() => sb.resolve('escape_dangling'), /Dangling|outside/);
    } else {
      t.diagnostic('Symlink creation not permitted in this Windows environment; skipping live symlink sub-checks');
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
