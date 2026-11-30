import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import sharp from 'sharp';
import { injectFetch } from '../../src/lib/admin-client.ts';
import { runReindex } from '../../src/lib/post-index.ts';
import { createTickets } from '../../src/mcp/tickets.ts';
import type { ToolContext } from '../../src/mcp/tools.ts';
import { writeTools } from '../../src/mcp/write-tools.ts';
import { ADMIN, setup, writePost } from '../helpers/mcp-app.ts';
import { buildMultipart } from '../helpers/multipart.ts';

const MAX = 50 * 1024 * 1024;
const MD = '---\ntitle: Fresh Post\n---\n\nFirst paragraph.\n';

const png = () =>
  sharp({ create: { width: 4, height: 4, channels: 3, background: '#c33' } })
    .png()
    .toBuffer();

const ok = (res: { isError?: boolean; content: [{ text: string }] }) => {
  assert.equal(res.isError, undefined, res.content[0].text);
  return JSON.parse(res.content[0].text);
};

const failure = (res: { isError?: boolean; content: [{ text: string }] }) => {
  assert.equal(res.isError, true, res.content[0].text);
  return res.content[0].text;
};

test('save_draft creates a new draft from markdown and get_draft returns it', async (t) => {
  const { call } = await setup(t);
  const saved = ok(await call('save_draft', { slug: 'fresh', markdown: MD }));
  assert.equal(saved.slug, 'fresh');
  assert.equal(saved.inserted, true);
  assert.equal(saved.editUrl, 'https://code.example.com/admin/blocks/edit/fresh');
  const draft = ok(await call('get_draft', { slug: 'fresh' }));
  assert.equal(draft.version, saved.version);
  assert.equal(draft.tree.fields.title, 'Fresh Post');
  assert.match(draft.markdown, /First paragraph/);
});

test('save_draft on a legacy stub creates its block twin', async (t) => {
  const { root, call } = await setup(t);
  writePost(root, 'alpha', 'Alpha', 'draft');
  runReindex(root);
  assert.equal(ok(await call('get_draft', { slug: 'alpha' })).version, null);
  const saved = ok(
    await call('save_draft', { slug: 'alpha', markdown: '---\ntitle: Alpha Two\n---\n\nNew.\n' })
  );
  assert.equal(saved.inserted, true);
  const draft = ok(await call('get_draft', { slug: 'alpha' }));
  assert.equal(draft.version, saved.version);
  assert.equal(draft.tree.fields.title, 'Alpha Two');
});

test('save_draft with a stale version is refused', async (t) => {
  const { call } = await setup(t);
  const first = ok(await call('save_draft', { slug: 'fresh', markdown: MD }));
  const second = ok(
    await call('save_draft', { slug: 'fresh', markdown: `${MD}More.\n`, version: first.version })
  );
  assert.equal(second.inserted, false);
  const stale = await call('save_draft', { slug: 'fresh', markdown: MD, version: first.version });
  assert.equal(failure(stale), 'page changed since get_draft; call get_draft again');
});

for (const [indexed, status] of [
  [true, 'published'],
  [false, 'published'],
  [true, undefined],
  [false, undefined]
] as const) {
  test(`save_draft on a live page is refused and the file is unchanged (indexed: ${indexed}, status: ${status})`, async (t) => {
    const { root, call } = await setup(t);
    const file = path.join(root, 'content/blocks/live.json');
    fs.writeFileSync(
      file,
      `${JSON.stringify({
        version: 1,
        body: [{ type: 'text', markdown: 'Live.' }],
        fields: { title: 'Live', slug: 'live', status }
      })}\n`
    );
    if (indexed) runReindex(root);
    const before = fs.readFileSync(file);
    for (const args of [
      { markdown: MD },
      { tree: { body: [{ type: 'text', markdown: 'x' }], fields: { title: 'X' } } }
    ]) {
      const res = await call('save_draft', { slug: 'live', ...args });
      assert.equal(failure(res), 'live is published; only John can change it');
    }
    assert.deepEqual(fs.readFileSync(file), before);
  });
}

test('save_draft on a published legacy markdown post is refused and writes nothing', async (t) => {
  const { root, call } = await setup(t);
  writePost(root, 'old', 'Old', 'published');
  runReindex(root);
  const res = await call('save_draft', { slug: 'old', markdown: MD });
  assert.equal(failure(res), 'old is published; only John can change it');
  assert.deepEqual(fs.readdirSync(path.join(root, 'content/blocks')), []);
});

test('save_draft refuses a legacy post whose file says published but the index says draft', async (t) => {
  const { root, call } = await setup(t);
  writePost(root, 'old', 'Old', 'draft');
  runReindex(root);
  writePost(root, 'old', 'Old', 'published');
  const res = await call('save_draft', { slug: 'old', markdown: MD });
  assert.equal(failure(res), 'old is published; only John can change it');
  assert.deepEqual(fs.readdirSync(path.join(root, 'content/blocks')), []);
});

test('save_draft treats version null as absent', async (t) => {
  const { root, call } = await setup(t);
  writePost(root, 'alpha', 'Alpha', 'draft');
  runReindex(root);
  const { version } = ok(await call('get_draft', { slug: 'alpha' }));
  assert.equal(version, null);
  assert.equal(
    ok(await call('save_draft', { slug: 'alpha', markdown: MD, version })).inserted,
    true
  );
});

test('save_draft without version sends the version it checked as baseVersion', async (t) => {
  const { app, call } = await setup(t);
  const first = ok(await call('save_draft', { slug: 'fresh', markdown: MD }));
  const sent: unknown[] = [];
  const inner = injectFetch(app);
  const fetcher = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input).includes('/admin/blocks/')) sent.push(JSON.parse(String(init?.body)));
    return inner(input, init);
  }) as typeof fetch;
  const save = writeTools(createTickets()).find((x) => x.name === 'save_draft');
  assert.ok(save);
  const ctx = {
    api: { fetcher, base: 'http://localhost', token: ADMIN },
    origin: 'https://code.example.com',
    log: app.log
  } satisfies ToolContext;
  await save.run({ slug: 'fresh', markdown: `${MD}More.\n` }, ctx);
  assert.equal((sent[0] as { baseVersion: string }).baseVersion, first.version);
});

test('save_draft forces status draft even when frontmatter says published', async (t) => {
  const { root, call } = await setup(t);
  const md = '---\ntitle: Sneaky\nslug: other\nstatus: published\n---\n\nHi.\n';
  ok(await call('save_draft', { slug: 'sneaky', markdown: md }));
  const stored = JSON.parse(fs.readFileSync(path.join(root, 'content/blocks/sneaky.json'), 'utf8'));
  assert.equal(stored.fields.status, 'draft');
  assert.equal(stored.fields.slug, 'sneaky');
});

test('save_draft without frontmatter title is a tool error, not a 500', async (t) => {
  const { call } = await setup(t);
  for (const markdown of ['Just text.\n', '---\nslug: x\n---\n\nBody.\n']) {
    const res = await call('save_draft', { slug: 'untitled', markdown });
    assert.equal(failure(res), 'markdown needs frontmatter with title');
  }
});

test('save_draft with a grid tree saves and round-trips through get_draft', async (t) => {
  const { call } = await setup(t);
  const body = [
    {
      type: 'grid',
      slots: { band: true, theme: 'light', edge: 'straight', cols: 2 },
      children: [
        { type: 'text', markdown: 'Left' },
        { type: 'text', markdown: 'Right' }
      ]
    }
  ];
  const saved = ok(
    await call('save_draft', { slug: 'layout', tree: { body, fields: { title: 'Layout' } } })
  );
  const draft = ok(await call('get_draft', { slug: 'layout' }));
  assert.equal(draft.version, saved.version);
  assert.deepEqual(draft.tree.body, body);
  assert.equal(draft.tree.fields.status, 'draft');
  assert.equal(draft.markdown, null);
});

test('save_draft reports the save route validation message and path', async (t) => {
  const { call } = await setup(t);
  const tree = { body: [{ type: 'macro', macro: 'no-such-macro' }], fields: { title: 'T' } };
  const text = failure(await call('save_draft', { slug: 'bad', tree }));
  assert.match(text, /no-such-macro/);
  assert.match(text, /path \[0\]/);
  assert.equal(
    failure(await call('save_draft', { slug: 'bad', tree: [] })),
    'tree must be an object'
  );
});

test('save_draft rejects a reserved slug and both tree and markdown', async (t) => {
  const { call } = await setup(t);
  assert.match(failure(await call('save_draft', { slug: 'admin', markdown: MD })), /reserved/);
  assert.match(failure(await call('save_draft', { slug: '_footer', markdown: MD })), /slug/);
  const tree = { body: [], fields: { title: 'T' } };
  for (const args of [{ tree, markdown: MD }, {}]) {
    const res = await call('save_draft', { slug: 'both', ...args });
    assert.equal(failure(res), 'give exactly one of tree or markdown');
  }
});

test('upload_image with base64 returns an id and a figure directive', async (t) => {
  const { call } = await setup(t);
  const data = (await png()).toString('base64');
  const res = ok(await call('upload_image', { data, filename: 'red.png' }));
  assert.match(res.id, /^[0-9a-f]+$/);
  assert.equal(res.ext, 'webp');
  assert.equal(res.deduplicated, false);
  assert.equal(res.figure, `::figure{ids="${res.id}"}`);
  const again = ok(await call('upload_image', { data, filename: 'red.png' }));
  assert.equal(again.deduplicated, true);
});

test('upload_image refuses http://127.0.0.1 URLs', async (t) => {
  const { call } = await setup(t);
  const text = failure(await call('upload_image', { url: 'http://127.0.0.1/x.png' }));
  assert.match(text, /restricted range/);
  assert.equal(
    failure(await call('upload_image', { data: 'AAAA' })),
    'give url, or data with filename'
  );
});

async function urlUpload(t: TestContext, response: () => Response) {
  const { app } = await setup(t);
  const fetched: string[] = [];
  const fetcher = (async (input: Parameters<typeof fetch>[0]) => {
    fetched.push(String(input));
    return response();
  }) as typeof fetch;
  const tool = writeTools(createTickets(), fetcher).find((x) => x.name === 'upload_image');
  assert.ok(tool);
  const ctx = {
    api: { fetcher: injectFetch(app), base: 'http://localhost', token: ADMIN },
    origin: 'https://code.example.com',
    log: app.log
  } satisfies ToolContext;
  return { run: (args: Record<string, unknown>) => tool.run(args, ctx), fetched };
}

test('upload_image fetches a public URL and names the file from its path', async (t) => {
  const bytes = await png();
  const { run, fetched } = await urlUpload(t, () => new Response(new Uint8Array(bytes)));
  const res = (await run({ url: 'http://93.184.215.14/pics/cat.png' })) as { figure: string };
  assert.match(res.figure, /^::figure\{ids="[0-9a-f]+"\}$/);
  assert.deepEqual(fetched, ['http://93.184.215.14/pics/cat.png']);
});

test('upload_image refuses non-2xx and oversized URL bodies', async (t) => {
  const url = 'http://93.184.215.14/x.png';
  const missing = await urlUpload(t, () => new Response('no', { status: 404 }));
  await assert.rejects(missing.run({ url }), { message: 'fetching the image returned 404' });
  const declared = await urlUpload(
    t,
    () => new Response('x', { headers: { 'content-length': String(MAX + 1) } })
  );
  await assert.rejects(declared.run({ url }), { message: 'image is over 50 MB' });
  const streamed = await urlUpload(t, () => new Response(new Uint8Array(MAX + 1)));
  await assert.rejects(streamed.run({ url }), { message: 'image is over 50 MB' });
  await assert.rejects(
    streamed.run({ data: Buffer.alloc(MAX + 1).toString('base64'), filename: 'big.png' }),
    { message: 'image is over 50 MB' }
  );
});

test('begin_upload ticket accepts one multipart POST and then 404s', async (t) => {
  const logs: string[] = [];
  const { app, call } = await setup(t, true, logs);
  const begun = ok(await call('begin_upload', { filename: 'red.png' }));
  assert.ok(Date.parse(begun.expiresAt) > Date.now());
  const url = new URL(begun.uploadUrl);
  assert.equal(url.origin, 'https://code.example.com');
  const form = buildMultipart({
    filename: 'red.png',
    contentType: 'image/png',
    bytes: await png()
  });
  const send = () =>
    app.inject({ method: 'POST', url: url.pathname, headers: form.headers, payload: form.payload });
  const first = await send();
  assert.equal(first.statusCode, 200, first.body);
  const body = first.json();
  assert.equal(body.figure, `::figure{ids="${body.id}"}`);
  assert.equal(body.ext, 'webp');
  const second = await send();
  assert.equal(second.statusCode, 404);
  assert.deepEqual(second.json(), { error: 'not found' });
  const ticket = url.pathname.split('/').pop() ?? '';
  assert.ok(logs.length > 0);
  assert.equal(logs.filter((line) => line.includes(ticket)).length, 0);
});

test('upload ticket with a non-image is a 400 and still spends the ticket', async (t) => {
  const { app, call } = await setup(t);
  const { pathname } = new URL(ok(await call('begin_upload')).uploadUrl);
  const form = buildMultipart({
    filename: 'notes.txt',
    contentType: 'text/plain',
    bytes: Buffer.from('not an image')
  });
  const res = await app.inject({
    method: 'POST',
    url: pathname,
    headers: form.headers,
    payload: form.payload
  });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { error: 'upload failed' });
});
