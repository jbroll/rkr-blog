import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';

import { open } from '../../src/lib/db.ts';
import { _resetLoginThrottle } from '../../src/lib/login-throttle.ts';
import { migrate } from '../../src/lib/migrate.ts';
import { findUserByEmail, inviteEmail } from '../../src/lib/users.ts';
import { buildApp } from '../../src/server.ts';

const ADMIN = 'https://admin.example.test';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'EdDSA', use: 'sig' };

function signJwt(typ: string, claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = `${b64({ alg: 'EdDSA', typ, kid: 'k1' })}.${b64(claims)}`;
  return `${head}.${sign(null, Buffer.from(head), privateKey).toString('base64url')}`;
}

interface Stub {
  issuer: string;
  tokenBodies: URLSearchParams[];
  tokenResponse: { status: number; body: unknown };
}

async function setup(t: TestContext, env: { issuer?: boolean } = { issuer: true }) {
  _resetLoginThrottle();
  const stub: Stub = { issuer: '', tokenBodies: [], tokenResponse: { status: 200, body: {} } };
  const server = http.createServer((req, res) => {
    if (req.url === '/jwks.json') {
      res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      stub.tokenBodies.push(new URLSearchParams(raw));
      res.writeHead(stub.tokenResponse.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(stub.tokenResponse.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  stub.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const saved = { ...process.env };
  process.env.ADMIN_BASE_URL = ADMIN;
  if (env.issuer) process.env.EMAIL_SIGNIN_ISSUER = stub.issuer;
  else delete process.env.EMAIL_SIGNIN_ISSUER;
  t.after(() => {
    process.env = saved;
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rkr-auth-email-'));
  for (const sub of ['sidecars', 'originals', 'cache/img', 'data', 'content/posts']) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = open(path.join(root, 'data', 'site.db'));
  migrate(db);
  t.after(() => db.close());
  const app = await buildApp({
    siteRoot: root,
    db,
    startWorker: false,
    auth: { secureCookies: false }
  });
  t.after(() => app.close());
  return { app, db, stub };
}

type App = Awaited<ReturnType<typeof setup>>['app'];

async function start(app: App) {
  const res = await app.inject({ method: 'GET', url: '/admin/auth/email/start' });
  const cookie = (
    ([] as string[]).concat(res.headers['set-cookie'] as string | string[])[0] ?? ''
  ).split(';')[0] as string;
  const location = new URL(res.headers.location as string);
  return { res, cookie, location, state: location.searchParams.get('state') as string };
}

function accessToken(stub: Stub, sub: string, over: Record<string, unknown> = {}): string {
  return signJwt('at+jwt', {
    iss: stub.issuer,
    sub,
    aud: `${ADMIN}/`,
    exp: Math.floor(Date.now() / 1000) + 600,
    ...over
  });
}

function callback(app: App, stub: Stub, flow: { state: string; cookie: string }, extra = '') {
  return app.inject({
    method: 'GET',
    url: `/admin/auth/email/callback?code=c1&state=${flow.state}&iss=${encodeURIComponent(stub.issuer)}${extra}`,
    headers: { cookie: flow.cookie }
  });
}

test('start redirects to the issuer authorize endpoint with PKCE, resource and prompt=login', async (t) => {
  const { app, stub } = await setup(t);
  const { res, location, cookie, state } = await start(app);
  assert.equal(res.statusCode, 302);
  assert.equal(location.origin + location.pathname, `${stub.issuer}/authorize`);
  const q = location.searchParams;
  assert.equal(q.get('response_type'), 'code');
  assert.equal(q.get('client_id'), `${ADMIN}/.well-known/oauth-client.json`);
  assert.equal(q.get('redirect_uri'), `${ADMIN}/admin/auth/email/callback`);
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.ok(q.get('code_challenge'));
  assert.equal(q.get('resource'), `${ADMIN}/`);
  assert.equal(q.get('prompt'), 'login');
  assert.ok(state);
  assert.equal(cookie, `rkr_oauth_state=${state}`);
});

test('callback rejects a state that does not match the cookie', async (t) => {
  const { app, stub } = await setup(t);
  const flow = await start(app);
  const res = await callback(app, stub, { state: 'other', cookie: flow.cookie });
  assert.equal(res.statusCode, 400);
});

test('callback rejects a missing cookie, missing code, provider error and unknown flow', async (t) => {
  const { app, stub } = await setup(t);
  const flow = await start(app);
  const iss = encodeURIComponent(stub.issuer);
  const get = (url: string, cookie?: string) =>
    app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
  assert.equal((await get(`/admin/auth/email/callback?error=access_denied`)).statusCode, 400);
  assert.equal((await get(`/admin/auth/email/callback?state=x&iss=${iss}`)).statusCode, 400);
  assert.equal(
    (await get(`/admin/auth/email/callback?code=c&state=${flow.state}&iss=${iss}`)).statusCode,
    400
  );
  const unknown = 'rkr_oauth_state=nope';
  assert.equal(
    (await get(`/admin/auth/email/callback?code=c&state=nope&iss=${iss}`, unknown)).statusCode,
    400
  );
});

test('callback rejects an iss that is not the issuer', async (t) => {
  const { app, stub } = await setup(t);
  const flow = await start(app);
  const res = await app.inject({
    method: 'GET',
    url: `/admin/auth/email/callback?code=c1&state=${flow.state}&iss=https%3A%2F%2Fevil.test`,
    headers: { cookie: flow.cookie }
  });
  assert.equal(res.statusCode, 400);
  assert.equal(stub.tokenBodies.length, 0);
});

test('callback signs in an existing user and records the email account', async (t) => {
  const { app, db, stub } = await setup(t);
  inviteEmail(db, 'me@example.com', 'owner');
  db.prepare(
    "INSERT INTO users (email, display_name, role, created_at, last_seen_at) VALUES ('me@example.com', NULL, 'owner', 'x', 'x')"
  ).run();
  stub.tokenResponse.body = { access_token: accessToken(stub, 'me@example.com') };
  const flow = await start(app);
  const res = await callback(app, stub, flow);
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location as string, /^\/\?_rkr=login$/);
  assert.match(String(res.headers['set-cookie']), /rkr_session=/);
  const body = stub.tokenBodies[0] as URLSearchParams;
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'c1');
  assert.equal(body.get('client_id'), `${ADMIN}/.well-known/oauth-client.json`);
  assert.equal(body.get('redirect_uri'), `${ADMIN}/admin/auth/email/callback`);
  assert.ok(body.get('code_verifier'));
  const account = db
    .prepare("SELECT user_id FROM oauth_accounts WHERE provider = 'email' AND provider_sub = ?")
    .get('me@example.com');
  assert.ok(account);
});

test('callback creates a user for an invite stored in mixed case', async (t) => {
  const { app, db, stub } = await setup(t);
  db.prepare("INSERT INTO allowed_emails (email, role, invited_at) VALUES (?, 'editor', 'x')").run(
    'New@Example.com'
  );
  stub.tokenResponse.body = { access_token: accessToken(stub, 'new@example.com') };
  const res = await callback(app, stub, await start(app));
  assert.equal(res.statusCode, 302);
  assert.equal(findUserByEmail(db, 'new@example.com')?.role, 'editor');
});

test('callback answers 403 for an email that is not invited', async (t) => {
  const { app, stub } = await setup(t);
  stub.tokenResponse.body = { access_token: accessToken(stub, 'nobody@example.com') };
  const res = await callback(app, stub, await start(app));
  assert.equal(res.statusCode, 403);
});

test('callback answers 400 when the access token fails verification', async (t) => {
  const { app, stub } = await setup(t);
  stub.tokenResponse.body = { access_token: accessToken(stub, 'me@example.com', { aud: 'x' }) };
  const res = await callback(app, stub, await start(app));
  assert.equal(res.statusCode, 400);
});

test('callback answers 400 when the token endpoint refuses the code', async (t) => {
  const { app, stub } = await setup(t);
  stub.tokenResponse = { status: 400, body: { error: 'invalid_grant' } };
  assert.equal((await callback(app, stub, await start(app))).statusCode, 400);
});

test('callback answers 400 when the token response has no access token', async (t) => {
  const { app, stub } = await setup(t);
  stub.tokenResponse = { status: 200, body: {} };
  assert.equal((await callback(app, stub, await start(app))).statusCode, 400);
});

test('well-known client document and user check answer for users, invites and strangers', async (t) => {
  const { app, db, stub } = await setup(t);
  db.prepare(
    "INSERT INTO users (email, display_name, role, created_at, last_seen_at) VALUES ('u@example.com', NULL, 'editor', 'x', 'x')"
  ).run();
  db.prepare("INSERT INTO allowed_emails (email, role, invited_at) VALUES (?, 'editor', 'x')").run(
    'Inv@Example.com'
  );

  const doc = await app.inject({ method: 'GET', url: '/.well-known/oauth-client.json' });
  assert.equal(doc.statusCode, 200);
  assert.equal(doc.json().client_id, `${ADMIN}/.well-known/oauth-client.json`);

  const check = async (email: string) => {
    const token = signJwt('user-check+jwt', {
      iss: stub.issuer,
      sub: email,
      aud: `${ADMIN}/`,
      exp: Math.floor(Date.now() / 1000) + 60
    });
    const res = await app.inject({
      method: 'GET',
      url: '/.well-known/oauth-user-check',
      headers: { authorization: `Bearer ${token}` }
    });
    assert.equal(res.statusCode, 200);
    return res.json().allowed;
  };
  assert.equal(await check('u@example.com'), true);
  assert.equal(await check('inv@example.com'), true);
  assert.equal(await check('stranger@example.com'), false);
});

test('/login offers email sign-in only when the issuer is set', async (t) => {
  const on = await setup(t);
  const withIssuer = await on.app.inject({ method: 'GET', url: '/login' });
  assert.match(withIssuer.body, /Sign in with email/);
  assert.match(withIssuer.body, /\/admin\/auth\/email\/start/);

  const off = await setup(t, { issuer: false });
  const without = await off.app.inject({ method: 'GET', url: '/login' });
  assert.doesNotMatch(without.body, /Sign in with email/);
  assert.equal(
    (await off.app.inject({ method: 'GET', url: '/admin/auth/email/start' })).statusCode,
    404
  );
  assert.equal(
    (await off.app.inject({ method: 'GET', url: '/.well-known/oauth-client.json' })).statusCode,
    404
  );
});
