# Backlog — review findings 2026-08-30

Source: full codebase review at `main` 33b77b5. Every item below was either flagged by the review or already in `DEFERRED.md` and re-surfaced. Grouped by area, ordered by urgency inside each group. Check off when shipped. For one-line deferred format with revisit triggers see `DEFERRED.md`.

Build hygiene, security, video, the WordPress permalink redirect and the dump converter's binary literals are done, along with group 4's sync and PWA items. What remains is per-instance crops and cross-figure image move in group 4, and the long-tail items in groups 5-9.

## 0. Build hygiene — quick wins (no spec needed)

- [x] **knip: remove 9 redundant entry patterns** — `.claude/**`, `.claire/**`, `src/admin/opfs-worker.ts`, `scripts/gen-precache.ts`, `test/playwright.config.ts`, `packages/image-edit` and `apps/image-pwa` entries in `package.json#knip`. Gate passes but hints confuse contributors.
- [x] **`check-bundle-size.ts --write` not implemented** — error message tells caller to re-run with `--write` but `argv` is never parsed. Implement the flag or drop the hint. (`DEFERRED.md: Performance`)
- [x] **500-line cap pressure** — `src/lib/archive.ts` 500, `src/routes/public.ts` 485, `src/routes/admin.ts` 473, `src/routes/auth.ts` 461. Next feature will trip the hook. Split `public.ts` (index/search/post) and `admin.ts` (upload vs posts) pre-emptively.

## 1. Security

- [x] **Roles stored but never enforced** — `owner`/`editor` on `users` but no route checks `role`. Single-author safe; inviting an `editor` currently grants full admin. (`DEFERRED.md: Security`)
- [x] **Provider media fetches follow redirects without per-hop SSRF re-validation** — `url-safety.ts` guards initial URL only. Trusted-author model today. (`DEFERRED.md: Security`)
- [x] **Integration OAuth PKCE verifier in browser cookie** — gdrive + onedrive store `code_verifier` in JSON cookie; `state` not bound to `userId`. Auth flow already server-side (`auth.ts#pendingFlows`). Mirror that pattern. (`DEFERRED.md: Security`)
- [ ] **Multi-tenant deployability gaps** — no infra rate-limit (only in-process `@fastify/rate-limit`), in-process PKCE state, no auth-write logging. (`DEFERRED.md: Security`)
- [x] **CSRF `publicOnlyOrigins` + `isAdminPath` edge** — `src/lib/csrf.ts:82` lowercases + collapses slashes; verify against Fastify's normalized `request.url` vs raw URL so `/Admin//settings` cannot bypass `publicOnly` confinement. Audit + add test.
- [ ] **Upgrade `fastify` and `@fastify/static`** — rkr-blog, code and stockademade on apps run `fastify` 5.8.5 and `@fastify/static` 9.1.3 (read from `/opt/<site>/node_modules` on 2026-11-30), flagged by the 2026-10-07 host audit. Bump both, redeploy all three sites.
- [ ] **Image editor ships source maps with `sourcesContent`** — `apps/image-pwa`'s build passes `--sourcemap` to esbuild, so `https://roll-along.rkroll.com/image-editor/dist/main.js.map` answers 200 with the full sources (checked 2026-11-30). Drop the flag for the deployed build, or keep the maps off the server.
- [ ] **Deploy as each site's own user** — since 2026-11-30 the three units on apps run as `rkr-blog`, `code` and `stockademade` through `/etc/systemd/system/<site>.service.d/user.conf`, not `www-data`, the Apache user. The unit's `User=` survives a deploy because the drop-in overrides it, but file ownership does not: `common.conf` sets `FASTIFY_APP_USER="www-data"`, so the next deploy's `node_app` install runs `chown -R www-data` on `/var/www/<site>` (data, `data/` mode 700), `/opt/<site>` and `/etc/<site>.env`, and the site then cannot write its own data or start. Before the next deploy of any site, give each site its own user (`FASTIFY_APP_USER`/`FASTIFY_APP_GROUP` per site conf, matching the drop-in). deploy.sh still chowns the code directory to that user; the host keeps `/opt/<site>` root-owned, so ask deploy.sh for a separate code owner. `letsencrypt.start.pre.sh` also chowns `/var/www/<site>` to `www-data`; make it the site user.

## 2. Data integrity & image pipeline

- [x] **Slug rename + comment orphan cascade** — renaming `.md` file and changing `slug` frontmatter simultaneously triggers orphan-delete and `CASCADE` deletes comments. Fix: update slug column first (reindex) then rename file. (`DEFERRED.md: Security`)
- [x] **GC never reclaims orphaned originals** — `src/cli/gc.ts` prunes cache only; `originals/<aa>/<bb>/<id>.<ext>` accumulates forever. Add cross-referencing pass over sidecars. (`DEFERRED.md: Performance`)
- [x] **Prepass-equivalence test doesn't cover variant fidelity** — `test/lib/image-map-equivalence.test.ts` strips `<source>` before compare; WebP/AVIF divergence invisible. (`DEFERRED.md: Image pipeline`)
- [ ] **`buildImageMapFromOpfs` blob: URLs never revoked** — nothing to revoke while the preview renders once per page load; the URLs must outlive the document. (`DEFERRED.md: Image pipeline`)
- [x] **`scanPostForImageIds` duplicates prefix resolution** — third copy of `id-resolve.ts` rule in `src/lib/posts.ts`. Unify on next touch. (`DEFERRED.md: Image pipeline`)
- [x] **`console.warn` vs structured log** — `src/lib/image-map-fs.ts` uses `console.warn` for bake recreation; should be `app.log.warn`.

## 3. Video (isolated v1 follow-ups)

- [x] **Video sidecars not synced to OPFS** — `admin-post-bundle.ts` ships only image sidecars; `video-map-opfs.ts` empty, `/admin/view/:slug` shows `<!-- missing video -->`. Wire video sidecars into bundle + `pin.ts`. (`DEFERRED.md: Video`) — highest user-visible deferred.
- [x] **No admin toolbar button to insert video** — authors use hook/API or raw `::video` markdown today. Add toolbar + drop handler. (`DEFERRED.md: Video`)
- [x] **`video gc` not implemented** — `bin/site-admin video probe` ships; orphaned video GC does not. Mirror image GC over `originals/videos` + `sidecars/videos`. (`DEFERRED.md: Video`)
- [x] **Video derivatives not prewarmed on post save** — `admin-prewarm.ts` walks image refs only; trimmed video hits 202+retry on first read. (`DEFERRED.md: Video`)

## 4. Editor, offline sync & PWA

- [x] **`admin/main.js` + `main.css` double-cached (bare and `?v=`)** — ~475 KB duplicate in precache from `scripts/gen-precache.ts` relative imports vs shell stamping. (`DEFERRED.md: Local-first`)
- [x] **`forceConflictedSave` re-POST sends no `x-rkr-last-synced-at`** — concurrent other-device edit between conflict and force can be overwritten. (`DEFERRED.md: Local-first`)
- [x] **Offline-launched client can drain stale bundle to newer server** — network-first narrows window; fix is build-hash check at drain time in `/admin/posts`, `/admin/upload`, `/admin/sidecar/:id/commit`. (`DEFERRED.md: Local-first`)
- [x] **parseHTML doesn't recover attrs** — moot: it was a TipTap clipboard round-trip, and the TipTap editor is gone. The block editor edits the server-rendered DOM in place and stores figure slots in the tree.
- [ ] **Per-instance crops** — crops per-sidecar globally; same image cannot be cropped differently on two pages. Still open; the figure dialog edits the shared sidecar. (`DEFERRED.md: Editor`)
- [ ] **Cross-figure image move** — the figure dialog reorders and removes within one figure; moving an image between figures is remove then add. Still open. The container-directive half shipped: the figure dialog carries per-image captions and alt text. (`DEFERRED.md: Editor`)
- [x] **Tilt slider delta-from-last semantics** — `appendRotate(newVal - prevVal)` diverges from absolute after 90° buttons. Track dedicated tilt op. (`DEFERRED.md: image-pwa`)
- [x] **Package canvas layer not c8-gated** — `packages/image-edit/src/canvas/**` excluded like `src/admin`; only `src/core` gated. Now measured by the e2e report and held by the seeded union ratchet baseline. (`DEFERRED.md: image-pwa`)
- [x] **PWA installability (SW scope + icons)** — `sw.js` scope is `dist/`, manifest has no icons due to `eof-ws` hook rejecting PNGs. (`DEFERRED.md: image-pwa`)

## 5. WordPress import & deployment

- [x] **Legacy WordPress permalinks 404** — `/%year%/%monthnum%/%day%/%postname%/` → `/:slug` without redirect; ~47 in-content links broken. Add `GET /:y/:m/:d/:slug` 301. (`DEFERRED.md: Deployment`)
- [x] **Push drops resolved tags** — `import-wp push` doesn't forward tag names to `/admin/posts`. (`DEFERRED.md: WordPress import`)
- [x] **`_binary`/`0x` hex literals stored as text** — dump converter writes blob literals verbatim into TEXT. (`DEFERRED.md: WordPress import`)
- [x] **Failed conversion leaves partial `.db`** — `convertDump` writes in place. Fix: temp + rename. (`DEFERRED.md: WordPress import`)
- [ ] **Website: no app CTA** — no "Try it" / sign-up button; the app has no public entry flow yet. (`DEFERRED.md: Website`)

## 6. Performance / reliability

- [ ] **Module-level mutable singletons** — `liveInflight` + `events` in `jobs.ts`, theme cache in `themes.ts` are process-singletons. (`DEFERRED.md: Performance`)
- [ ] **Per-process scaling ceiling** — `inflightRenders`/`renderSemaphore` per-process; `listSidecars`/`listPosts` O(n) scans. (`DEFERRED.md: Performance`)
- [ ] **SW `networkFirst` doesn't fall back on non-200** — only on throw/offline; 5xx during deploy won't degrade to cache. (`DEFERRED.md: Performance`)

## 7. Tests

- [x] **Flaky: `offline ops bake drains on reconnect`** — save-btn disabled races `ensureLocalState`. (`DEFERRED.md: Test coverage`)
- [x] **Flaky: `rotate single image then save edits`** — 404 on `loadOriginal` races OPFS drain under CI load. (`DEFERRED.md: Test coverage`)
- [x] **Flaky: `online-save 409 surfaces conflict`** — mtime-bump + 409 timing-sensitive under CI. (`DEFERRED.md: Test coverage`)
- [ ] **Flaky: `blocks-unified` "conflict dialog on concurrent edit"** — failed 2 of 3 local runs during the org-site branch; not touched by that branch.
- [ ] **Flaky: `about-page.spec.ts:46`** — timed out once. (`DEFERRED.md: Test coverage`)
- [x] **PWA e2e smoke not in CI** — `apps/image-pwa` verified via workflow tests + manual smoke, no Playwright spec. (`DEFERRED.md: image-pwa`)
- [ ] **Uncovered: perspective-rectify, Google OAuth callback, perspective-modal WebGL UI** — math unit-tested, shell uncovered. (`DEFERRED.md: Test coverage` — 2 items)

## 8. UI / UX

- [ ] **Owner / user management UI** — DB/CLI only. (`DEFERRED.md: UI`)
- [ ] **User-facing theme picker** — env/ops only. (`DEFERRED.md: UI`)

## 9. Spam classifier

From the 2026-09-12 infra review. The evidence is in `~/Install/services.md`, under "The spam classifier timed out on every real comment".

- [ ] **Requeue failed classify jobs with backoff.** `classifyComment` in `src/lib/spam-classifier.ts` retries at `(attempt - 1) * 200` ms, so all three attempts land within 0.6s and see the same contention when gpu is busy with chatterbox, gpt-sovits or openrouteservice. The jobs table has no auto-retry, so a failed comment queues for a human instead of being tried again later. Requeue the job with exponential backoff in minutes, capped at a few attempts, and cut the in-request retries to one or two. `SPAM_TIMEOUT_MS=120000` covers a 30s cold ollama load, but no fixed timeout covers a busy GPU.
- [ ] **Log classify failures.** The `catch` in `src/lib/classify-handler.ts` writes the error only to the comment's `spam_reason` column, so a broken classifier is invisible unless someone opens the comment. One error log line puts it in the journal.
- [ ] **Confirm a real comment classifies in production.** `SPAM_TIMEOUT_MS` went from 8000 to 120000 in `/etc/rkr-blog.env` on apps on 2026-09-12. No comment has arrived since 2026-05-16 to prove the path. That env file defines the variable twice and systemd takes the last, so edit both.

## 10. Proposals from the co-op website move

- [ ] **Decide on static publishing with auth at the proxy.** Readers get only static files, sign-in moves to a separate service in front of the editor, and comments become an optional separate service. Written up for later consideration in [proposal-static-publishing.md](./proposal-static-publishing.md).
- [x] **Decide on richer page design.** Header and footer filled from settings, sections with fixed layouts, a tag-driven listing block, events with dates and calendar links, and a few smaller blocks, sized from a full inventory of the co-op's Squarespace site. Written up in [proposal-page-design.md](./proposal-page-design.md).
- [x] **Listings and collections.** A `list` block rendering one card per page with a tag, nested URLs such as `/recipes/pad-thai`, previous and next links, and collection tags kept off the home index. Starts from section 3 of the page-design proposal.
- [ ] **Events and calendar.** Events with dates, addresses, and Google Calendar and ICS links (section 4 of the page-design proposal). Follows listings.
- [ ] **Forms.** Newsletter signup through Mailchimp's own form, and a contact form. Waits on the static publishing decision, because a static site has nowhere to post.

---

Verification for every item: `npm run typecheck && npm run lint && npm run knip:gate && npm run circular && npm test` green; add/extend a test that would have caught the bug; update `DEFERRED.md` (delete the line) and this file (check the box) in the same commit.
