import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { generateKeyPair, SignJWT } from 'jose';
import { runReindex } from '../../src/lib/post-index.ts';
import { tools } from '../../src/mcp/tools.ts';
import { ADMIN, RESOURCE, setup, writePost } from '../helpers/mcp-app.ts';

const METADATA = 'https://code.example.com/.well-known/oauth-protected-resource/mcp';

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

test('a token without typ at+jwt is 401', async (t) => {
  const { post, signToken } = await setup(t);
  const res = await post(
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    await signToken(undefined, { typ: null })
  );
  assert.equal(res.statusCode, 401);
  assert.equal(
    res.headers['www-authenticate'],
    `Bearer resource_metadata="${METADATA}", error="invalid_token"`
  );
});

type Post = Awaited<ReturnType<typeof setup>>['post'];

const rejectsToken = async (post: Post, bearer: string, label: string) => {
  const res = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, bearer);
  assert.equal(res.statusCode, 401, label);
  assert.equal(
    res.headers['www-authenticate'],
    `Bearer resource_metadata="${METADATA}", error="invalid_token"`,
    label
  );
};

test('a token without sub is 401', async (t) => {
  const { post, signToken } = await setup(t);
  await rejectsToken(post, await signToken({ client_id: 'claude' }), 'missing sub');
});

test('a token without client_id is 401', async (t) => {
  const { post, signToken } = await setup(t);
  await rejectsToken(post, await signToken({ sub: 'user-1' }), 'missing client_id');
});

test('a token for another audience is 401', async (t) => {
  const { post, signToken } = await setup(t);
  await rejectsToken(post, await signToken(undefined, { aud: 'https://other/mcp' }), 'other aud');
});

test('a token with an aud array is 401', async (t) => {
  const { post, signToken } = await setup(t);
  await rejectsToken(
    post,
    await signToken(undefined, { aud: [RESOURCE, 'https://other'] }),
    'aud array'
  );
});

test('a token from another issuer is 401', async (t) => {
  const { post, signToken } = await setup(t);
  await rejectsToken(post, await signToken(undefined, { iss: 'https://evil' }), 'other iss');
});

test('an expired token is 401', async (t) => {
  const { post, signToken } = await setup(t);
  const past = Math.floor(Date.now() / 1000) - 60;
  await rejectsToken(post, await signToken(undefined, { exp: past }), 'expired');
});

test('a token signed by another key is 401', async (t) => {
  const { post, issuer } = await setup(t);
  const other = await generateKeyPair('EdDSA');
  const token = await new SignJWT({ sub: 'user-1', client_id: 'claude' })
    .setProtectedHeader({ alg: 'EdDSA', kid: 'k1', typ: 'at+jwt' })
    .setIssuer(issuer)
    .setAudience(RESOURCE)
    .setExpirationTime('5m')
    .sign(other.privateKey);
  await rejectsToken(post, token, 'wrong key');
});

test('an HS256 token is 401', async (t) => {
  const { post, issuer } = await setup(t);
  const token = await new SignJWT({ sub: 'user-1', client_id: 'claude' })
    .setProtectedHeader({ alg: 'HS256', kid: 'k1', typ: 'at+jwt' })
    .setIssuer(issuer)
    .setAudience(RESOURCE)
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode('x'.repeat(32)));
  await rejectsToken(post, token, 'HS256');
});

test('repeated OAuth calls to /mcp do not trip the admin bearer throttle', async (t) => {
  const { post } = await setup(t);
  for (let i = 0; i < 8; i++) {
    const res = await post({ jsonrpc: '2.0', id: i, method: 'ping' });
    assert.equal(res.statusCode, 200, `call ${i}: ${res.body}`);
  }
});

test('metadata document names resource and issuer', async (t) => {
  const { app, issuer } = await setup(t);
  for (const url of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp'
  ]) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 200, url);
    assert.deepEqual(res.json(), {
      resource: RESOURCE,
      authorization_servers: [issuer],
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

test('tools/list names the read and write tools', async (t) => {
  const { rpc } = await setup(t);
  const listed = (await rpc('tools/list')).result.tools;
  assert.deepEqual(
    listed.map((x: { name: string }) => x.name),
    ['list_drafts', 'get_draft', 'list_sections', 'save_draft', 'upload_image', 'begin_upload']
  );
  for (const tool of listed) {
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.inputSchema.type, 'object');
  }
  const desc = (name: string) => listed.find((x: { name: string }) => x.name === name).description;
  assert.match(desc('save_draft'), /type: 'macro'/);
  assert.match(desc('save_draft'), /slots: \{ ids/);
  assert.match(desc('list_sections'), /`slots`/);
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

test('an unexpected tool error is JSON-RPC -32603, not an HTML 500', async (t) => {
  const { rpc } = await setup(t);
  const sections = tools.find((x) => x.name === 'list_sections');
  assert.ok(sections);
  t.mock.method(sections, 'run', async () => {
    throw new Error('boom');
  });
  const res = await rpc('tools/call', { name: 'list_sections', arguments: {} });
  assert.deepEqual(res.error, { code: -32603, message: 'internal error' });
  assert.equal(res.id, 1);
});
