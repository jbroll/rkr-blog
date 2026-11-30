import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import { open } from '../../src/lib/db.ts';
import { migrate } from '../../src/lib/migrate.ts';
import { runReindex } from '../../src/lib/post-index.ts';
import type { TokenExchange } from '../../src/routes/auth.ts';
import { buildApp } from '../../src/server.ts';

const noopAuthExchange: TokenExchange = {
  authorizationUrl: () => new URL('https://example.com/'),
  exchange: async () => {
    throw new Error('not used');
  }
};

const TOKEN = 'test-drafts-token';
const AUTH = { authorization: `Bearer ${TOKEN}` };

function freshSiteRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rkr-drafts-route-'));
  for (const sub of [
    'content/posts',
    'content/blocks',
    'data',
    'sidecars',
    'originals',
    'config'
  ]) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  const db = open(path.join(root, 'data', 'site.db'));
  migrate(db);
  db.close();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function setup(t: TestContext) {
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
  return { root, app };
}

const writeStub = (root: string) =>
  fs.writeFileSync(
    path.join(root, 'content/posts/2026-09-16-stub.md'),
    '---\ntitle: Stub\nslug: stub\nstatus: draft\n---\n\nHello there.\n'
  );

const writeBlocks = (root: string, slug: string, body: unknown[]) =>
  fs.writeFileSync(
    path.join(root, 'content/blocks', `${slug}.json`),
    JSON.stringify({ version: 1, body, fields: { title: 'Grid', slug, status: 'draft' } })
  );

const get = (app: Awaited<ReturnType<typeof setup>>['app'], url: string) =>
  app.inject({ method: 'GET', url, headers: AUTH });

test('drafts.json lists a legacy markdown post with format markdown', async (t) => {
  const { root, app } = await setup(t);
  writeStub(root);
  runReindex(root);
  const res = await get(app, '/admin/drafts.json');
  assert.equal(res.statusCode, 200, res.body);
  const rows = res.json();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].slug, 'stub');
  assert.equal(rows[0].format, 'markdown');
  assert.equal(rows[0].status, 'draft');
});

test('drafts.json marks a page with a block file as blocks', async (t) => {
  const { root, app } = await setup(t);
  writeBlocks(root, 'grid', [{ type: 'text', markdown: 'hi' }]);
  runReindex(root);
  const rows = (await get(app, '/admin/drafts.json')).json();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].slug, 'grid');
  assert.equal(rows[0].format, 'blocks');
});

test('drafts/:slug returns tree, markdown and null version for a legacy post', async (t) => {
  const { root, app } = await setup(t);
  writeStub(root);
  runReindex(root);
  const doc = (await get(app, '/admin/drafts/stub')).json();
  assert.equal(doc.format, 'markdown');
  assert.equal(doc.version, null);
  assert.equal(doc.tree.fields.title, 'Stub');
  assert.match(doc.markdown, /Hello there\./);
});

test('drafts/:slug returns version and null markdown for a page with a grid', async (t) => {
  const { root, app } = await setup(t);
  writeBlocks(root, 'grid', [{ type: 'grid', cols: 2, children: [] }]);
  runReindex(root);
  const res = await get(app, '/admin/drafts/grid');
  assert.equal(res.statusCode, 200, res.body);
  const doc = res.json();
  assert.equal(doc.format, 'blocks');
  assert.equal(typeof doc.version, 'string');
  assert.equal(doc.markdown, null);
});

test('drafts/:slug serves an unindexed block file with the status from its fields', async (t) => {
  const { root, app } = await setup(t);
  const file = path.join(root, 'content/blocks/live.json');
  const fields = { title: 'Live', slug: 'live', status: 'published' };
  fs.writeFileSync(file, JSON.stringify({ version: 1, body: [], fields }));
  const status = async (fieldStatus: string | undefined) => {
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, body: [], fields: { ...fields, status: fieldStatus } })
    );
    const res = await get(app, '/admin/drafts/live');
    assert.equal(res.statusCode, 200, res.body);
    return res.json().status;
  };
  assert.equal(await status('published'), 'published');
  assert.equal(await status('x'), 'published');
  assert.equal(await status(undefined), 'published');
  assert.equal(await status('draft'), 'draft');
});

test('drafts/:slug is published when the index says so, even if the file says draft', async (t) => {
  const { root, app } = await setup(t);
  const file = path.join(root, 'content/blocks/live.json');
  const fields = { title: 'Live', slug: 'live', status: 'published' };
  fs.writeFileSync(file, JSON.stringify({ version: 1, body: [], fields }));
  runReindex(root);
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, body: [], fields: { ...fields, status: 'draft' } })
  );
  assert.equal((await get(app, '/admin/drafts/live')).json().status, 'published');
});

test('drafts/:slug is 404 for an unknown slug', async (t) => {
  const { app } = await setup(t);
  const res = await get(app, '/admin/drafts/nope');
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), { error: 'not found' });
});

test('both routes are 401 without a session or bearer', async (t) => {
  const { app } = await setup(t);
  for (const url of ['/admin/drafts.json', '/admin/drafts/stub']) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 401, url);
  }
});
