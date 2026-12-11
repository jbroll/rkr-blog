import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';

import { open } from '../../src/lib/db.ts';
import { migrate } from '../../src/lib/migrate.ts';
import { inviteEmail } from '../../src/lib/users.ts';
import { buildApp } from '../../src/server.ts';

// The auth server asks the app whether an email may use the /mcp resource
// at /.well-known/oauth-user-check/mcp (see simple-oauth user-manual,
// "User check"). Without an answer it sends no sign-in email and denies
// authorize and refresh, so the connector flow cannot succeed.

const RESOURCE = 'https://code.example.com/mcp';
const CHECK_PATH = '/.well-known/oauth-user-check/mcp';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'EdDSA', use: 'sig' };

function signJwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = `${b64({ alg: 'EdDSA', typ: 'user-check+jwt', kid: 'k1' })}.${b64(claims)}`;
  return `${head}.${sign(null, Buffer.from(head), privateKey).toString('base64url')}`;
}

async function setup(t: TestContext) {
  const prevAdminToken = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = 'test-mcp-admin-token';
  t.after(() => {
    if (prevAdminToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = prevAdminToken;
  });

  const jwks = http.createServer((req, res) => {
    if (req.url === '/jwks.json') {
      res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => jwks.listen(0, '127.0.0.1', resolve));
  t.after(() => jwks.close());
  const issuer = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}`;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rkr-mcp-user-check-'));
  for (const sub of ['content/posts', 'content/blocks', 'data', 'macros', 'config']) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = open(path.join(root, 'data', 'site.db'));
  migrate(db);
  t.after(() => db.close());
  inviteEmail(db, 'inv@example.com', 'editor');

  const app = await buildApp({
    siteRoot: root,
    db,
    startWorker: false,
    auth: { secureCookies: false },
    mcp: { resource: RESOURCE, issuer }
  });
  t.after(() => app.close());

  const check = (sub: string, over: Record<string, unknown> = {}) =>
    signJwt({ iss: issuer, sub, aud: RESOURCE, exp: Math.floor(Date.now() / 1000) + 60, ...over });
  return { app, issuer, check };
}

test('user-check for /mcp allows an invited email', async (t) => {
  const { app, check } = await setup(t);
  const res = await app.inject({
    method: 'GET',
    url: CHECK_PATH,
    headers: { authorization: `Bearer ${check('Inv@Example.com')}` }
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { allowed: true });
});

test('user-check for /mcp denies a stranger', async (t) => {
  const { app, check } = await setup(t);
  const res = await app.inject({
    method: 'GET',
    url: CHECK_PATH,
    headers: { authorization: `Bearer ${check('stranger@example.com')}` }
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { allowed: false });
});

test('user-check for /mcp is 401 without or with a bad token', async (t) => {
  const { app, issuer, check } = await setup(t);
  assert.equal((await app.inject({ method: 'GET', url: CHECK_PATH })).statusCode, 401);
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: CHECK_PATH,
        headers: { authorization: 'Bearer garbage' }
      })
    ).statusCode,
    401
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: CHECK_PATH,
        headers: { authorization: `Bearer ${check('inv@example.com', { aud: `${issuer}/other` })}` }
      })
    ).statusCode,
    401
  );
});
