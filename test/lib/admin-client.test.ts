import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import Fastify from 'fastify';
import sharp from 'sharp';
import {
  type AdminApi,
  AdminApiError,
  injectFetch,
  saveBlocks,
  uploadImage
} from '../../src/lib/admin-client.ts';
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

const TOKEN = 'test-admin-client-token';

function freshSiteRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rkr-admin-client-'));
  for (const sub of ['content/posts', 'data', 'sidecars', 'originals', 'config', 'cache/img']) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  const db = open(path.join(root, 'data', 'site.db'));
  migrate(db);
  db.close();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function setup(t: TestContext): Promise<AdminApi> {
  const root = freshSiteRoot(t);
  const prev = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = TOKEN;
  t.after(() => {
    if (prev === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = prev;
  });
  const db = open(path.join(root, 'data', 'site.db'));
  t.after(() => db.close());
  const app = await buildApp({
    siteRoot: root,
    db,
    startWorker: false,
    auth: { exchange: noopAuthExchange, secureCookies: false, allowedOrigins: ['http://localhost'] }
  });
  t.after(() => app.close());
  return { fetcher: injectFetch(app), base: 'http://localhost', token: TOKEN };
}

const tree = { body: [], fields: { title: 'Hello', status: 'draft' } };

test('uploadImage stores a PNG and returns its sha256 id', async (t) => {
  const api = await setup(t);
  const png = await sharp({
    create: { width: 1, height: 1, channels: 3, background: { r: 255, g: 0, b: 0 } }
  })
    .png()
    .toBuffer();
  const res = await uploadImage(api, new Uint8Array(png), 'dot.png');
  assert.match(res.id, /^[0-9a-f]{64}$/);
  assert.ok(res.bytes > 0);
  assert.equal(res.deduplicated, false);
});

test('uploadImage rejects a non-image with AdminApiError', async (t) => {
  const api = await setup(t);
  await assert.rejects(
    uploadImage(api, new TextEncoder().encode('not an image'), 'x.png'),
    (err: unknown) => err instanceof AdminApiError && err.status >= 400
  );
});

test('saveBlocks inserts, then overwrites', async (t) => {
  const api = await setup(t);
  const first = await saveBlocks(api, 'hello', tree);
  assert.equal(first.slug, 'hello');
  assert.equal(first.inserted, true);
  const second = await saveBlocks(api, 'hello', tree, first.version);
  assert.equal(second.inserted, false);
});

test('saveBlocks with a stale baseVersion throws a 409 AdminApiError', async (t) => {
  const api = await setup(t);
  await saveBlocks(api, 'hello', tree);
  await assert.rejects(
    saveBlocks(api, 'hello', tree, 'stale'),
    (err: unknown) =>
      err instanceof AdminApiError &&
      err.status === 409 &&
      (err.body as { error: string }).error === 'conflict'
  );
});

test('injectFetch forwards a bodyless GET and its response headers', async (t) => {
  const api = await setup(t);
  await saveBlocks(api, 'hello', tree);
  const res = await api.fetcher(`${api.base}/admin/drafts.json?x=1`, {
    headers: { authorization: `Bearer ${TOKEN}` }
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /json/);
  const drafts = (await res.json()) as { slug: string }[];
  assert.ok(drafts.some((d) => d.slug === 'hello'));
});

test('injectFetch passes a 204 through with a null body', async (t) => {
  const app = Fastify();
  app.delete('/x', async (_req, reply) => reply.code(204).send());
  t.after(() => app.close());
  const res = await injectFetch(app)('http://localhost/x', { method: 'DELETE' });
  assert.equal(res.status, 204);
  assert.equal(res.body, null);
});

test('AdminApiError keeps a non-JSON body as text', async () => {
  const api: AdminApi = {
    fetcher: async () => new Response('boom', { status: 502 }),
    base: 'http://x',
    token: 't'
  };
  await assert.rejects(
    saveBlocks(api, 'hello', tree),
    (err: unknown) => err instanceof AdminApiError && err.status === 502 && err.body === 'boom'
  );
});
