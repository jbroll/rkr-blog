import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose';
import { open } from '../../src/lib/db.ts';
import { migrate } from '../../src/lib/migrate.ts';
import type { TokenExchange } from '../../src/routes/auth.ts';
import { buildApp } from '../../src/server.ts';

const noopAuthExchange: TokenExchange = {
  authorizationUrl: () => new URL('https://example.com/'),
  exchange: async () => {
    throw new Error('not used');
  }
};

export const ADMIN = 'test-mcp-admin-token';
const RESOURCE = 'https://code.example.com/mcp';

export { RESOURCE };

function freshSiteRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rkr-mcp-'));
  for (const sub of ['content/posts', 'content/blocks', 'data', 'macros', 'config']) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  const db = open(path.join(root, 'data', 'site.db'));
  migrate(db);
  db.close();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

export async function setup(t: TestContext, withMcp = true, logs?: string[]) {
  const root = freshSiteRoot(t);
  const prev = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = ADMIN;
  t.after(() => {
    if (prev === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = prev;
  });
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'EdDSA' };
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
  const signToken = async (
    claims: JWTPayload = { sub: 'user-1', client_id: 'claude' },
    opts: { typ?: string | null; aud?: string | string[]; iss?: string; exp?: string | number } = {}
  ) => {
    const header: { alg: string; kid: string; typ?: string } = { alg: 'EdDSA', kid: 'k1' };
    if (opts.typ !== null) header.typ = opts.typ ?? 'at+jwt';
    return new SignJWT(claims)
      .setProtectedHeader(header)
      .setIssuer(opts.iss ?? issuer)
      .setAudience(opts.aud ?? RESOURCE)
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? '5m')
      .sign(privateKey);
  };
  const token = await signToken();
  const db = open(path.join(root, 'data', 'site.db'));
  t.after(() => db.close());
  const app = await buildApp({
    siteRoot: root,
    db,
    startWorker: false,
    ...(logs
      ? { logger: { level: 'info', stream: { write: (line: string) => logs.push(line) } } }
      : {}),
    auth: {
      exchange: noopAuthExchange,
      secureCookies: false,
      allowedOrigins: ['http://localhost']
    },
    ...(withMcp ? { mcp: { resource: RESOURCE, issuer } } : {})
  });
  t.after(() => app.close());
  const post = (payload: unknown, bearer: string | null = token) =>
    app.inject({
      method: 'POST',
      url: '/mcp',
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      payload: payload as object
    });
  const rpc = async (method: string, params?: unknown) => {
    const res = await post({ jsonrpc: '2.0', id: 1, method, params });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await rpc('tools/call', { name, arguments: args })).result;
  return { root, app, post, rpc, call, issuer, signToken };
}

export const writePost = (root: string, slug: string, title: string, status: string) =>
  fs.writeFileSync(
    path.join(root, `content/posts/2026-09-16-${slug}.md`),
    `---\ntitle: ${title}\nslug: ${slug}\nstatus: ${status}\n---\n\nHello there.\n`
  );
