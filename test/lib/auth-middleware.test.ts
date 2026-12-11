import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import Fastify from 'fastify';

import { requireOwner, requireUser } from '../../src/lib/auth-middleware.ts';

async function setup(t: TestContext) {
  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest('user', null);
  app.get('/page', { preHandler: requireUser }, async () => ({ ok: true }));
  app.post('/api', { preHandler: requireUser }, async () => ({ ok: true }));
  app.get('/owner-page', { preHandler: requireOwner }, async () => ({ ok: true }));
  return app;
}

const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

test('logged-out browser navigation to a guarded page redirects to login', async (t) => {
  const app = await setup(t);
  const res = await app.inject({
    method: 'GET',
    url: '/page',
    headers: { accept: BROWSER_ACCEPT }
  });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/login');
});

test('logged-out browser navigation to an owner page redirects to login', async (t) => {
  const app = await setup(t);
  const res = await app.inject({
    method: 'GET',
    url: '/owner-page',
    headers: { accept: BROWSER_ACCEPT }
  });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/login');
});

test('accept entries with parameters or casing still count as browser navigation', async (t) => {
  const app = await setup(t);
  const res = await app.inject({
    method: 'GET',
    url: '/page',
    headers: { accept: 'application/json, Text/HTML; q=0.5' }
  });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/login');
});

test('logged-out API-style requests still get JSON 401', async (t) => {
  const app = await setup(t);
  for (const headers of [{}, { accept: 'application/json' }, { accept: '*/*' }]) {
    const res = await app.inject({ method: 'GET', url: '/page', headers });
    assert.equal(res.statusCode, 401, JSON.stringify(headers));
    assert.deepEqual(res.json(), { error: 'authentication required' });
  }
  const post = await app.inject({
    method: 'POST',
    url: '/api',
    headers: { accept: BROWSER_ACCEPT }
  });
  assert.equal(post.statusCode, 401);
  assert.deepEqual(post.json(), { error: 'authentication required' });
});
