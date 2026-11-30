# MCP Drafts Connector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A remote MCP server at `/mcp` inside rkr-blog that lets Claude list, read, save (draft only) and illustrate posts on code.rkroll.com.

**Architecture:** A Fastify plugin under `src/mcp/` verifies an OAuth bearer, speaks stateless JSON-RPC, and runs each tool by calling the existing admin API through `app.inject()` with `ADMIN_TOKEN`. Two new read-only admin routes expose drafts as JSON and block trees; a tree-to-markdown converter gives flat pages a markdown view.

**Tech Stack:** TypeScript (Node 22, `--experimental-strip-types`), Fastify 5, `jose` 6, `node:test`. No new dependencies.

**Spec:** `docs/spec-mcp-drafts.md`

## Global Constraints

- Worktree `/home/john/src/rkr-blog-wt-mcp`, branch `mcp-drafts`. Do not touch `/home/john/src/rkr-blog`. Never push, never merge.
- Commit gate is lefthook (biome, tsc, knip, circular, 500-line cap on `src/`, c8 per-file 90% lines / 75% branches / 90% functions). Never `--no-verify`. A gate failure is fixed, not bypassed.
- Run one test file: `node --test --no-warnings=ExperimentalWarning --experimental-strip-types --conditions=development test/<path>.test.ts`
- No new npm dependencies.
- Slugs match `^[a-z0-9-]+$`.
- Route tests build the app with `buildApp({ siteRoot, db, startWorker: false, auth: { exchange: noopAuthExchange, secureCookies: false, allowedOrigins: ['http://localhost'] } })` and set `process.env.ADMIN_TOKEN`; copy `setup()` from `test/routes/admin-archive.test.ts`.
- Comments: none unless they say why. Kebab-case filenames, ES modules, no top-level side effects (`docs/developer-quickstart.md §4`).
- Never log tokens, tickets, or page bodies.

## Review Focus

1. A save to a published slug must be refused with the page file byte-identical afterwards (Task 5).
2. A legacy markdown stub's first save creates its block twin; a later save with the old `version` is refused, not silently overwritten (Task 5).
3. Markdown without frontmatter, or with no `title`, returns a tool error naming the problem, never a 500 or a JSON-RPC internal error (Task 5).
4. A `/mcp` POST with a valid OAuth token and no `Origin` header passes; a `/mcp` POST bearing `ADMIN_TOKEN` gets 401 (Task 4).
5. `upload_image` with `url: http://127.0.0.1/...` is refused by `safeFetch`; base64 over 50 MB is refused before ingest (Task 5).

---

### Task 1: Tree to markdown

**Files:**
- Create: `src/lib/tree-markdown.ts`
- Test: `test/lib/tree-markdown.test.ts`

**Model:** `sonnet` — inverse of an existing converter; round trip must hold.

**Interfaces:**
- Consumes: `BlockTree`, `BlockNode` from `src/lib/blocks.ts`; `migratePostToTree` from `src/lib/markdown-migrate.ts`.
- Produces: `treeToMarkdown(tree: BlockTree & { fields: Record<string, unknown> }): string | null`

- [ ] **Step 1: Write the failing tests**

```ts
test('flat tree round-trips through migratePostToTree', () => {
  const md = '---\ntitle: Hello\nslug: hello\nstatus: draft\ntags:\n  - a\n---\n\n::figure{ids="abc123"}\n\nFirst para.\n\n## Head\n\n::video{id="v1"}\n';
  const tree = migratePostToTree(md);
  assert.deepEqual(migratePostToTree(treeToMarkdown(tree)!), tree);
});
test('tree with a grid returns null', () => {
  assert.equal(treeToMarkdown({ version: 1, body: [{ type: 'grid', slots: {}, children: [] }], fields: { title: 't', slug: 't' } }), null);
});
test('tree with a macro instance returns null', ...); // body: [{ type: 'macro', macro: 'cards' }]
test('tree with a button leaf returns null', ...);   // only text, figure, video are flat
test('subtitle and extra frontmatter keys survive the round trip', ...);
```

- [ ] **Step 2: Run, expect FAIL** (module not found).

- [ ] **Step 3: Implement `treeToMarkdown`**

Frontmatter: `yaml` package `stringify(fields)` between `---` lines. Body: `text` → its `markdown`; `figure`/`video` → `::figure{k="v" …}` / `::video{…}` from string-valued slots in key order; any other node type → return null. Join with `\n\n`, end with `\n`.

- [ ] **Step 4: Run, expect PASS.**

- [ ] **Step 5: Commit** — `feat: tree-markdown converts flat block trees back to markdown`

---

### Task 2: Admin drafts routes

**Files:**
- Create: `src/routes/admin-drafts.ts`
- Modify: `src/server.ts` (register inside the `if (opts.db)` block, next to `registerAdminBlockRoutes`)
- Test: `test/routes/admin-drafts.test.ts`

**Model:** `sonnet` — two routes over existing libs.

**Interfaces:**
- Consumes: `treeToMarkdown` (Task 1); `readAllIndexedPosts`, `readIndexedPostBySlug` (`src/lib/post-index.ts`); `readBlockPage` (`src/lib/block-pages.ts`); `migratePostToTree`; `requireUser`.
- Produces:
  - `registerAdminDraftRoutes(fastify, { siteRoot: string; db: Db; requireAuth: boolean }): void`
  - `GET /admin/drafts.json` → `DraftRow[]`, `interface DraftRow { slug: string; title: string; status: 'draft' | 'published'; kind: 'post' | 'page'; updatedAt: string; format: 'blocks' | 'markdown' }`, newest `updatedAt` first.
  - `GET /admin/drafts/:slug` → `DraftDoc`, `interface DraftDoc { slug: string; status: 'draft' | 'published'; format: 'blocks' | 'markdown'; version: string | null; tree: BlockTree & { fields: Record<string, unknown> }; markdown: string | null }`; 404 `{ error: 'not found' }` for an unindexed or invalid slug.

Format rule: `readBlockPage(siteRoot, slug)` non-null → `blocks` (tree = `{ ...page.tree, fields: page.fields }`, version = `page.version`). Otherwise read `path.join(siteRoot, row.path)` → `markdown` (tree = `migratePostToTree(raw)`, version null). `markdown` = `treeToMarkdown(tree)`.

- [ ] **Step 1: Write the failing tests**
  - `drafts.json lists a legacy markdown post with format markdown` (write `content/posts/2026-09-16-stub.md` with `status: draft`, call `runReindex(root)`, expect one row `{ slug: 'stub', format: 'markdown', status: 'draft' }`).
  - `drafts.json marks a page with a block file as blocks`.
  - `drafts/:slug returns tree, markdown and null version for a legacy post`.
  - `drafts/:slug returns version and null markdown for a page with a grid`.
  - `drafts/:slug is 404 for an unknown slug`.
  - `both routes are 401 without a session or bearer`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement and register.**
- [ ] **Step 4: Run, expect PASS. Also run `test/server.test.ts`.**
- [ ] **Step 5: Commit** — `feat: admin drafts routes list pages and return them as block trees`

---

### Task 3: Shared admin client and resource auth

**Files:**
- Create: `src/lib/admin-client.ts`, `src/mcp/resource-auth.ts`
- Modify: `src/lib/wp-push.ts` (use `uploadImage` and `saveBlocks`; delete `uploadOriginal`)
- Test: `test/lib/admin-client.test.ts`, `test/mcp/resource-auth.test.ts`

**Model:** `opus` — token verification is security-critical.

**Interfaces:**
- Produces (admin-client):
  - `interface AdminApi { fetcher: typeof fetch; base: string; token: string }`
  - `interface UploadResult { id: string; ext: string; bytes: number; deduplicated: boolean }`
  - `uploadImage(api: AdminApi, bytes: Uint8Array, filename: string): Promise<UploadResult>` — multipart field `file` to `${base}/admin/upload`; non-2xx throws `AdminApiError`.
  - `saveBlocks(api: AdminApi, slug: string, tree: { body: unknown; fields: Record<string, unknown> }, baseVersion?: string): Promise<{ slug: string; inserted: boolean; version: string }>` — POST `${base}/admin/blocks/${encodeURIComponent(slug)}` with `{ tree, baseVersion }`.
  - `class AdminApiError extends Error { status: number; body: unknown }` — `body` is the parsed JSON response or the text.
  - `injectFetch(app: FastifyInstance): typeof fetch` — converts a `Request` into `app.inject({ method, url: pathname + search, headers, payload })` and the result into a `Response`.
- Produces (resource-auth), shaped like the simple-oauth kit:
  - `interface AccessClaims { sub: string; client_id: string; scope: string; exp: number }`
  - `interface ResourceAuth { verifyAccessToken(token: string, resource: string): Promise<AccessClaims>; protectedResourceMetadata(resource: string): { resource: string; authorization_servers: string[]; bearer_methods_supported: ['header'] }; challengeHeader(metadataUrl: string, error?: 'invalid_token'): string }`
  - `createResourceAuth(issuer: string, getKey?: JWTVerifyGetKey): ResourceAuth` — default `getKey` is `createRemoteJWKSet(new URL('/jwks.json', issuer))`; `jwtVerify` with `{ issuer, audience: resource }`; missing `sub` or `client_id` throws.
  - `challengeHeader('https://x/.well-known/oauth-protected-resource', 'invalid_token')` → `Bearer resource_metadata="https://x/.well-known/oauth-protected-resource", error="invalid_token"`; without error, no `error=` part.

- [ ] **Step 1: Write the failing tests**
  - admin-client against a `buildApp` instance through `injectFetch`: `uploadImage` of a 1×1 PNG (generate with `sharp`) returns a 64-hex `id`; `saveBlocks` returns `inserted: true` then `false`; a stale `baseVersion` throws `AdminApiError` with `status === 409`.
  - resource-auth with `generateKeyPair('EdDSA')` and `createLocalJWKSet`: accepts a good token; rejects wrong `aud`, wrong `iss`, expired, signature from another key, missing `client_id`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement both; switch wp-push to `uploadImage` + `saveBlocks`** (wp-push keeps building its own `AdminApi` from `fetcher`, `targetBase`, `token`).
- [ ] **Step 4: Run new tests plus the existing wp-push tests (`grep -l wp-push test -r`), expect PASS.**
- [ ] **Step 5: Commit** — `feat: shared admin client and OAuth resource verification`

---

### Task 4: MCP endpoint with read tools

**Files:**
- Create: `src/mcp/plugin.ts` (routes, auth, JSON-RPC), `src/mcp/tools.ts` (tool table)
- Modify: `src/lib/csrf.ts` (exempt `/mcp` and `/mcp/*`), `src/server.ts` (`BuildAppOpts.mcp`, registration, `startServer` env), `deploy/sites/code.env`
- Test: `test/mcp/plugin.test.ts`

**Model:** `opus` — protocol and auth surface.

**Interfaces:**
- Consumes: `AdminApi`, `injectFetch`, `AdminApiError` (Task 3); `ResourceAuth`, `createResourceAuth` (Task 3); `DraftRow`, `DraftDoc` (Task 2).
- Produces:
  - `BuildAppOpts.mcp?: { resource: string; issuer: string; auth?: ResourceAuth }`. Registered only when set, `opts.db` is set and `process.env.ADMIN_TOKEN` is non-empty. `startServer` sets it when both `MCP_RESOURCE_URL` and `OAUTH_ISSUER` are in env.
  - `interface ToolContext { api: AdminApi; origin: string; log: FastifyBaseLogger }`
  - `interface Tool { name: string; description: string; inputSchema: object; run(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown> }`
  - `class ToolError extends Error {}` — message goes to the client as `isError: true`.
  - `tools: Tool[]` exported from `tools.ts`; Task 5 appends to it.

Routes:
- `GET /.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` → `protectedResourceMetadata(resource)`.
- `POST /mcp`, rate limit `{ max: 120, timeWindow: '1 minute' }`. Missing bearer → 401 + `challengeHeader(metadataUrl)`. Failed verify → 401 + `challengeHeader(metadataUrl, 'invalid_token')`. `metadataUrl` = `${origin}/.well-known/oauth-protected-resource`, `origin` = `new URL(resource).origin`.
- `GET /mcp`, `DELETE /mcp` → 405.

JSON-RPC: body must be an object (array → error `-32600`). No `id` → 202 empty. `initialize` → `{ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'rkr-blog-drafts', version: '1.0.0' }, instructions }` where `protocolVersion` echoes the request's if in `['2025-11-25', '2025-06-18', '2025-03-26']`, else `'2025-11-25'`, and `instructions` is the post shape paragraph from the spec. `ping` → `{}`. `tools/list` → `{ tools: [{ name, description, inputSchema }] }`. `tools/call` → `{ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }`; `ToolError` or `AdminApiError` → `{ content: [{ type: 'text', text: message }], isError: true }`; unknown tool → `isError` result. Unknown method → `-32601`. Log `{ tool, slug, sub, client_id }` per call.

Read tools in this task:
- `list_drafts { query?: string }` → `DraftRow[]` filtered to `status === 'draft'` and case-insensitive title match, without `format`.
- `get_draft { slug }` → `{ slug, version, tree, markdown }`; published → `ToolError('published pages are read-only')`; 404 → `ToolError('no page with slug …')`.
- `list_sections {}` → body of `GET /admin/blocks/macros`.

Every tool validates its args by hand against its `inputSchema` (required strings, slug regex) and throws `ToolError` on a mismatch.

- [ ] **Step 1: Write the failing tests** (verifier injected via `createResourceAuth(issuer, createLocalJWKSet(...))`)
  - `unauthenticated POST /mcp is 401 with resource_metadata challenge`
  - `ADMIN_TOKEN as bearer on /mcp is 401`
  - `metadata document names resource and issuer` (both well-known paths)
  - `initialize echoes a supported protocol version and falls back otherwise`
  - `notification returns 202 with an empty body`
  - `POST /mcp with a valid token and no Origin header is not blocked by CSRF`
  - `tools/list names list_drafts, get_draft, list_sections`
  - `list_drafts returns drafts only`, `get_draft refuses a published page`, `list_sections returns the macro library`
  - `unknown method is -32601`, `array body is -32600`, `GET /mcp is 405`
  - `mcp routes are absent when opts.mcp is not set`
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** plugin, tools, CSRF exemption, server wiring; add `MCP_RESOURCE_URL=https://code.rkroll.com/mcp` and `OAUTH_ISSUER=https://auth.rkroll.com` to `deploy/sites/code.env`.
- [ ] **Step 4: Run plugin tests plus `test/routes/csrf*.test.ts` and `test/server.test.ts`, expect PASS.**
- [ ] **Step 5: Commit** — `feat: MCP endpoint at /mcp with OAuth and read-only draft tools`

---

### Task 5: Write tools and upload tickets

**Files:**
- Create: `src/mcp/tickets.ts`, `src/mcp/write-tools.ts`
- Modify: `src/mcp/plugin.ts` (ticket route, append write tools)
- Test: `test/mcp/tickets.test.ts`, `test/mcp/write-tools.test.ts`

**Model:** `opus` — data-safety guards on writes.

**Interfaces:**
- Consumes: Task 3 and Task 4 interfaces; `migratePostToTree`; `RESERVED_SLUGS`; `safeFetch`.
- Produces:
  - `createTickets(ttlMs = 600_000, now = Date.now): { issue(): { ticket: string; expiresAt: string }; take(ticket: string): boolean }` — ticket is `randomBytes(32).toString('base64url')`; `take` deletes and returns true only for a live ticket; `issue` prunes expired ones.
  - `writeTools(tickets): Tool[]` — `save_draft`, `upload_image`, `begin_upload`.
  - `POST /mcp/upload/:ticket` — no bearer; `take` false → 404 `{ error: 'not found' }`; reads `request.file({ limits: { fileSize: 50 * 1024 * 1024 } })`, truncated → 413; then `uploadImage` → `{ id, ext, deduplicated, figure }`. Rate limit `{ max: 30, timeWindow: '1 minute' }`.

`save_draft { slug, tree?, markdown?, version? }`:
1. Slug regex, not in `RESERVED_SLUGS`, not `_`-prefixed; exactly one of `tree` / `markdown`.
2. `GET /admin/drafts/:slug`: `status === 'published'` → `ToolError('… is published; only John can change it')`. 404 → new page.
3. Markdown: `migratePostToTree` inside try; a throw or a missing `fields.title` → `ToolError('markdown needs frontmatter with title')`.
4. Set `fields.status = 'draft'`, `fields.slug = slug`; `saveBlocks(api, slug, tree, version)`.
5. `AdminApiError` 400 → `ToolError` carrying `body.message` and `body.path`; 409 → `ToolError('page changed since get_draft; call get_draft again')`.
6. Return `{ slug, inserted, version, editUrl: `${origin}/admin/blocks/edit/${slug}` }`.

`upload_image { url } | { data, filename }`: `url` via `safeFetch`, reject non-2xx, reject when `content-length` or the read body exceeds 50 MB; `data` base64-decoded, reject over 50 MB; filename from `filename` or the URL's last path segment. Returns `{ id, ext, deduplicated, figure: '::figure{ids="<id>"}' }`.

`begin_upload { filename? }` → `{ uploadUrl: `${origin}/mcp/upload/${ticket}`, expiresAt }`.

- [ ] **Step 1: Write the failing tests**
  - tickets: `take succeeds once`, `expired ticket is refused` (inject `now`), `unknown ticket is refused`.
  - `save_draft creates a new draft from markdown and get_draft returns it`
  - `save_draft on a legacy stub creates its block twin`
  - `save_draft with a stale version is refused`
  - `save_draft on a published page is refused and the file is unchanged` (compare bytes before/after)
  - `save_draft forces status draft even when frontmatter says published`
  - `save_draft without frontmatter title is a tool error, not a 500`
  - `save_draft with a grid tree saves and round-trips through get_draft`
  - `save_draft rejects a reserved slug and both tree and markdown`
  - `upload_image with base64 returns an id and a figure directive`
  - `upload_image refuses http://127.0.0.1 URLs`
  - `begin_upload ticket accepts one multipart POST and then 404s`
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all `test/mcp/*.test.ts`, then `npm run typecheck` and `npm run lint`, expect PASS.**
- [ ] **Step 5: Commit** — `feat: MCP save_draft, upload_image and begin_upload`

---

### Task 6: Docs and cleanup

**Files:**
- Modify: `docs/RUNBOOK.md` (connector setup: env values, `claude mcp add --transport http code https://code.rkroll.com/mcp`, claude.ai custom connector), `docs/implementation.md` (where it runs, inject-based writes, block trees as the tool format, ticket uploads), `docs/DEFERRED.md` (one line: swap `src/mcp/resource-auth.ts` to the simple-oauth kit, `_revisit when:_ the kit ships`)
- Delete: `docs/spec-mcp-drafts.md`, this plan

**Model:** `sonnet` — folding the spec into existing docs.

- [ ] **Step 1: Fold the spec into the three docs.**
- [ ] **Step 2: Delete the spec and plan.**
- [ ] **Step 3: Run `npm run check`, expect PASS.**
- [ ] **Step 4: Commit** — `docs: MCP drafts connector in runbook and implementation notes`
