import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { open } from '../../src/lib/db.ts';
import { migrate } from '../../src/lib/migrate.ts';
import { runReindex } from '../../src/lib/post-index.ts';
import { createResourceAuth } from '../../src/mcp/resource-auth.ts';
import type { TokenExchange } from '../../src/routes/auth.ts';
import { buildApp } from '../../src/server.ts';

const noopAuthExchange: TokenExchange = {
  authorizationUrl: () => new URL('https://example.com/'),
  exchange: async () => {
    throw new Error('not used');
  }
};

const ADMIN = 'test-mcp-admin-token';
const ISSUER = 'https://auth.example.com';
const RESOURCE = 'https://code.example.com/mcp';
const METADATA = 'https://code.example.com/.well-known/oauth-protected-resource';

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

async function setup(t: TestContext, withMcp = true) {
  const root = freshSiteRoot(t);
  const prev = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = ADMIN;
  t.after(() => {
    if (prev === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = prev;
  });
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'EdDSA' };
  const auth = createResourceAuth(ISSUER, createLocalJWKSet({ keys: [jwk] }));
  const token = await new SignJWT({ sub: 'user-1', client_id: 'claude' })
    .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
    .setIssuer(ISSUER)
    .setAudience(RESOURCE)
    .setExpirationTime('5m')
    .sign(privateKey);
  const db = open(path.join(root, 'data', 'site.db'));
  t.after(() => db.close());
  const app = await buildApp({
    siteRoot: root,
    db,
    startWorker: false,
    auth: {
      exchange: noopAuthExchange,
      secureCookies: false,
      allowedOrigins: ['http://localhost']
    },
    ...(withMcp ? { mcp: { resource: RESOURCE, issuer: ISSUER, auth } } : {})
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
  return { root, app, post, rpc, call };
}

const writePost = (root: string, slug: string, title: string, status: string) =>
  fs.writeFileSync(
    path.join(root, `content/posts/2026-09-16-${slug}.md`),
    `---\ntitle: ${title}\nslug: ${slug}\nstatus: ${status}\n---\n\nHello there.\n`
  );

test('unauthenticated POST /mcp is 401 with resource_metadata challenge', async (t) => {
  const { post } = await setup(t);
  const res = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, null);
  assert.equal(res.statusCode, 401);
  assert.equal(res.headers['www-authenticate'], `Bearer resource_metadata="${METADATA}"`);
});

test('ADMIN_TOKEN as bearer on /mcp is 401', async (t) => {
  const { post } = await setup(t);
  const res = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, ADMIN);
  assert.equal(res.statusCode, 401);
  assert.equal(
    res.headers['www-authenticate'],
    `Bearer resource_metadata="${METADATA}", error="invalid_token"`
  );
});

test('repeated OAuth calls to /mcp do not trip the admin bearer throttle', async (t) => {
  const { post } = await setup(t);
  for (let i = 0; i < 8; i++) {
    const res = await post({ jsonrpc: '2.0', id: i, method: 'ping' });
    assert.equal(res.statusCode, 200, `call ${i}: ${res.body}`);
  }
});

test('metadata document names resource and issuer', async (t) => {
  const { app } = await setup(t);
  for (const url of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp'
  ]) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 200, url);
    assert.deepEqual(res.json(), {
      resource: RESOURCE,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header']
    });
  }
});

test('initialize echoes a supported protocol version and falls back otherwise', async (t) => {
  const { rpc } = await setup(t);
  const ok = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(ok.jsonrpc, '2.0');
  assert.equal(ok.id, 1);
  assert.equal(ok.result.protocolVersion, '2025-06-18');
  assert.deepEqual(ok.result.capabilities, { tools: {} });
  assert.deepEqual(ok.result.serverInfo, { name: 'rkr-blog-drafts', version: '1.0.0' });
  assert.match(ok.result.instructions, /banner/);
  const old = await rpc('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(old.result.protocolVersion, '2025-11-25');
});

test('ping returns an empty result', async (t) => {
  const { rpc } = await setup(t);
  assert.deepEqual((await rpc('ping')).result, {});
});

test('notification returns 202 with an empty body', async (t) => {
  const { post } = await setup(t);
  const res = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(res.statusCode, 202);
  assert.equal(res.body, '');
});

test('POST /mcp with a valid token and no Origin header is not blocked by CSRF', async (t) => {
  const { post } = await setup(t);
  const res = await post({ jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(res.statusCode, 200, res.body);
});

test('tools/list names list_drafts, get_draft, list_sections', async (t) => {
  const { rpc } = await setup(t);
  const { tools } = (await rpc('tools/list')).result;
  assert.deepEqual(
    tools.map((x: { name: string }) => x.name),
    ['list_drafts', 'get_draft', 'list_sections']
  );
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.inputSchema.type, 'object');
  }
});

test('list_drafts returns drafts only', async (t) => {
  const { root, call } = await setup(t);
  writePost(root, 'alpha', 'Alpha Draft', 'draft');
  writePost(root, 'beta', 'Beta Notes', 'draft');
  writePost(root, 'live', 'Alpha Live', 'published');
  runReindex(root);
  const all = await call('list_drafts');
  assert.deepEqual(all.structuredContent, undefined);
  const rows = JSON.parse(all.content[0].text);
  assert.deepEqual(rows.map((r: { slug: string }) => r.slug).sort(), ['alpha', 'beta']);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['kind', 'slug', 'title', 'updatedAt']);
  const hit = JSON.parse((await call('list_drafts', { query: 'ALPHA' })).content[0].text);
  assert.deepEqual(
    hit.map((r: { slug: string }) => r.slug),
    ['alpha']
  );
});

test('list_drafts rejects a non-string query', async (t) => {
  const { call } = await setup(t);
  const res = await call('list_drafts', { query: 5 });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /query/);
});

test('get_draft returns the tree and version of a draft', async (t) => {
  const { root, call } = await setup(t);
  writePost(root, 'alpha', 'Alpha Draft', 'draft');
  runReindex(root);
  const res = await call('get_draft', { slug: 'alpha' });
  assert.equal(res.isError, undefined);
  assert.deepEqual(Object.keys(res.structuredContent).sort(), [
    'markdown',
    'slug',
    'tree',
    'version'
  ]);
  assert.equal(res.structuredContent.tree.fields.title, 'Alpha Draft');
  assert.deepEqual(JSON.parse(res.content[0].text), res.structuredContent);
});

test('get_draft refuses a published page', async (t) => {
  const { root, call } = await setup(t);
  writePost(root, 'live', 'Live', 'published');
  runReindex(root);
  const res = await call('get_draft', { slug: 'live' });
  assert.equal(res.isError, true);
  assert.equal(res.content[0].text, 'published pages are read-only');
});

test('get_draft reports an unknown slug and rejects a bad one', async (t) => {
  const { call } = await setup(t);
  const missing = await call('get_draft', { slug: 'nope' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /no page with slug nope/);
  for (const slug of [undefined, 'Bad Slug', '_footer']) {
    const bad = await call('get_draft', { slug });
    assert.equal(bad.isError, true, String(slug));
    assert.match(bad.content[0].text, /slug/);
  }
});

test('list_sections returns the macro library', async (t) => {
  const { root, call } = await setup(t);
  fs.writeFileSync(
    path.join(root, 'macros', 'hero.json'),
    JSON.stringify({ defaults: { heading: 'Hi' }, tree: { type: 'text', markdown: 'Hi' } })
  );
  const sections = JSON.parse((await call('list_sections')).content[0].text);
  const hero = sections.find((m: { name: string }) => m.name === 'hero');
  assert.deepEqual(hero.defaults, { heading: 'Hi' });
});

test('unknown tool is an isError result', async (t) => {
  const { call } = await setup(t);
  const res = await call('publish_everything');
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /unknown tool/);
});

test('unknown method is -32601', async (t) => {
  const { rpc } = await setup(t);
  const res = await rpc('resources/list');
  assert.equal(res.error.code, -32601);
  assert.equal(res.id, 1);
});

test('array body is -32600', async (t) => {
  const { post } = await setup(t);
  const res = await post([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, -32600);
});

test('GET /mcp is 405', async (t) => {
  const { app } = await setup(t);
  for (const method of ['GET', 'DELETE'] as const) {
    const res = await app.inject({ method, url: '/mcp' });
    assert.equal(res.statusCode, 405, method);
  }
});

test('mcp routes are absent when opts.mcp is not set', async (t) => {
  const { app } = await setup(t, false);
  const res = await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource' });
  assert.equal(res.statusCode, 404);
  const rpc = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { origin: 'http://localhost' },
    payload: { jsonrpc: '2.0', id: 1, method: 'ping' }
  });
  assert.equal(rpc.statusCode, 404);
});
