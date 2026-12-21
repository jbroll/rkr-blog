# Operator runbook

Procedures for the live-site operator, not the day-to-day developer.
Day-to-day setup is in [`developer-quickstart.md`](developer-quickstart.md).

## Deploying a site

Three sites are configured in this tree, each as its own systemd service.
All are deployed.

| Site | Domain | `APP_NAME` | Port | Deployed |
|---|---|---|---|---|
| roll-along | roll-along.rkroll.com, admin on rkr-blog.rkroll.com | `rkr-blog` | 3000 | yes |
| stockademade | stockademade.com (`www.` 301s to apex) | `stockademade` | 3004 | yes |
| code | code.rkroll.com | `code` | 3005 | yes |

`APP_NAME` is `rkr-blog`, not `roll-along` — it names the unit and the
server-side paths, and predates the domain move. Renaming it would move
`/var/www/rkr-blog` and orphan the site's data.

### Per-site image editor

The standalone image editor (`apps/image-pwa`) ships only where a site
config sets `DEPLOY_IMAGE_EDITOR="yes"` — roll-along, at
`https://roll-along.rkroll.com/image-editor/`. The flag gates both halves:
`fastify_app.build.post.sh` builds and stages the static files under
`/opt/<app>/image-editor`, and `apache.build.post.sh` emits the `Alias` +
`ProxyPass !` pair that serves them. Unset (the default) means neither
runs, so nothing is built, shipped, or routed.

The app is installable: `sw.js` builds to the app root rather than
`dist/` so its scope covers the manifest's `start_url`, and the
manifest ships 192/512 icons plus a maskable variant from `icons/`.
Both must reach `/opt/<app>/image-editor` or the browser withholds the
install prompt without saying why.

### Marketing site

`website/` is a separate static deploy at `rkr-blog-www.rkroll.com`:
`deploy.sh init website/` once DNS resolves, `deploy.sh update website/`
after. It shares no vhost, unit, env, or OAuth client with the app.
See `website/README.md`.

### Split public / admin hostnames

roll-along serves both its hostnames directly — no canonical redirect —
with only `/admin` pinned to `rkr-blog.rkroll.com`. Sign-in has to start
and finish on one host: the OAuth state cookie is host-only, so a flow
begun on the public host loses it when the provider returns to the admin
host and the callback 400s.

These settings have to agree, and the tests in
`test/deploy/site-config.test.ts` check that they do:

| Setting | Where | roll-along |
|---|---|---|
| `DOMAIN_NAME` | `<site>.conf` | `roll-along.rkroll.com` |
| `APACHE_SERVER_ALIASES` | `<site>.conf` | `rkr-blog.rkroll.com` |
| `APACHE_CANONICAL_REDIRECT` | `<site>.conf` | `no` — serve aliases, don't 301 them |
| `APACHE_ADMIN_HOST` | `<site>.conf` | `rkr-blog.rkroll.com` — must be the domain or one of its aliases, or the cert won't cover it |
| `PUBLIC_BASE_URL` | `<site>.env` | `https://roll-along.rkroll.com` |
| `ADMIN_BASE_URL` | `<site>.env` | `https://rkr-blog.rkroll.com` |

Keeping `ADMIN_BASE_URL` on the original hostname is what lets the Google
and Microsoft clients stay as they are — every `redirect_uri` is built
from it. Moving it means re-authorising all three callbacks.

The CSRF guard follows the same split: the admin origin may POST
anywhere, the reader origin only outside `/admin`. Both hostnames sit
under `rkroll.com`, so `SameSite=Lax` would not stop a page on the
reader host from forging an admin POST on its own.

Neither base URL may appear in `deploy/secrets/<site>.secrets.env`:
secrets win the merge, so a stale copy there silently overrides the site
env. `fastify_app.build.post.sh` fails the deploy if it finds one.

```bash
# one site (rkr-blog | stockademade | code | website), update by default
./deploy-full.sh code
./deploy-full.sh rkr-blog init

# everything
./deploy-full.sh all
```

`deploy-full.sh` deploys each target with its `deploy/sites/<site>.conf`
and then proves it with `scripts/verify-deploy.sh` — hash-pinned to the
just-deployed commit when the tree is clean, with `--expect-gdrive` /
`--expect-onedrive` derived from non-empty values in that site's own
secrets file. Never pass a `user@host` argument to the underlying
`deploy.sh`; each site config sets `REMOTE_HOST` to the VPS, and an
argument overrides it.

Raw `deploy.sh` (without the wrapper) is for emergencies only:

```bash
DEPLOY_SH_CONF=deploy/sites/stockademade.conf ~/src/deploy.sh/deploy.sh update .
```

### Standard update (every deploy ends here)

`update` ships; `verify-deploy.sh` proves the running process picked it
up. That pairing is the standard — no deploy is done until verify
passes. This exists because editing `deploy/secrets/<site>.secrets.env`
does nothing on its own: the secrets only reach the server when an
update copies them into `/etc/<APP_NAME>.env` and restarts the unit. A
missing redeploy/restart is the usual cause of integration Connect
buttons 404ing while the secrets file looks correct locally.

```bash
# after every update, from this repo:
scripts/verify-deploy.sh https://<domain> [--expect-gdrive] [--expect-onedrive]
```

Pass `--expect-<provider>` for each provider whose `*_CLIENT_ID` /
`*_CLIENT_SECRET` is present in that site's secrets file. The probe is
logged-out on purpose: a registered route 401s behind its auth gate,
an unregistered one 404s for everyone. So:

- `ok gdrive: registered` — routes live, Connect works.
- `FAIL gdrive: NOT REGISTERED (expected registered …)` — the server
  booted without the provider env: redeploy (`update`) and re-verify.
  If it persists, `cut -d= -f1 /etc/<APP_NAME>.env` on the VPS shows
  which keys the process actually received (key names only — never
  print values).

`--expect-hash <sha>` additionally pins the build, e.g. `--expect-hash
$(git rev-parse HEAD)` to confirm the just-pushed commit is what's
serving.

**Upgrading across a migration.** A release that adds a database
migration (such as 010, which adds `posts.excerpt`, `posts.sort_order`,
`posts.image` and `post_tags.position`) leaves existing rows empty in
the new columns. After deploying it, run `bin/site-admin reindex` so
listings get excerpts, images, order and tag order.

### JSON page cutover (first deploy of the block editor)

The first deploy that serves posts from JSON block pages converts every
markdown post. Do it one site at a time, in this order. Run the
`site-admin` steps on the VPS as the service user, from
`/opt/<APP_NAME>`.

1. **Back up**, with the build that is still running:
   `bin/site-admin export -o /var/backups/<APP_NAME>-pre-cutover.sqlite`.
   The archive holds the markdown posts, sidecars, originals, config,
   comments, users and invites. Keep it until the cutover has run for a
   while.
2. **Check authoring browsers.** Confirm each browser that edited
   offline with the old editor has no unsynced work: open the admin
   online and let it sync. The new editor skips a queued `savePost`
   from the old one, so anything still queued stays in that browser.
3. **Deploy and verify** (`./deploy-full.sh <site>`, which runs
   `verify-deploy.sh`). Posts still render from markdown.
4. **Convert:** `bin/site-admin blocks-migrate --all --dry-run` lists
   the twins it would write, any slug it skips because a page already
   holds it, and any reserved slug (a fixed route answers its URL).
   Then `bin/site-admin blocks-migrate --all`. A rerun never overwrites
   a page; `--force` replaces the file a slug resolves to.
5. **Spot-check** a few posts in a browser; each now renders from its
   twin. Look at the hero banner (a leading figure stays in the banner
   slot), links (reference-style links included), the subtitle under
   the title, and the date and position on the index. To back out one
   post, delete its file in `content/blocks/` and run `reindex`; the
   markdown serves again until it is archived.
6. **Archive:** `bin/site-admin blocks-migrate --archive --dry-run`, then
   `bin/site-admin blocks-migrate --archive`. It moves each twinned
   `content/posts/*.md` to `content/posts-legacy/` and refuses the whole
   run, moving nothing, if a post has no JSON twin or its name is
   already in `content/posts-legacy/`. `--include-untwinned` moves
   untwinned posts anyway, and they drop out of the index, so use it
   only for posts you are retiring. `_about.md` and `_site-banner.md`
   stay in `content/posts/`: `/about` and the index banner read them
   directly. The server never reads `content/posts-legacy/`.
7. **Reindex:** `bin/site-admin reindex`. Each row now points at its
   JSON file; slugs, permalinks and comment threads are keyed by slug and
   carry over.

After the cutover, `content/blocks/` is what makes posts readable, and
`site-admin export` includes it along with `macros/` and
`content/posts-legacy/`.

**Rollback.**

1. Redeploy the previous build (`./deploy-full.sh <site>` from that
   commit).
2. Move the JSON pages out of the read path:
   `mv content/blocks content/blocks.rolled-back` under `SITE_ROOT`.
3. `bin/site-admin import /var/backups/<APP_NAME>-pre-cutover.sqlite`.
   The archived markdown is no longer in `content/posts/`, so the import
   writes it back, merges comments (new ones stay) and rebuilds the
   index. Page edits made since the export stay only in
   `content/blocks.rolled-back`. Pages created after the cutover have no
   markdown source, so the reindex drops their index rows and, with
   them, their comments. `--replace` would instead discard everything
   since the export, and refuses an archive with no owner user.

### First deploy of a new site

1. OAuth clients are shared across all three sites — one Google OAuth
   client, one Microsoft Entra app registration. Both providers allow
   multiple redirect URIs per registration, so register every admin
   host's callbacks and paste the same id/secret pair into each
   `deploy/secrets/<site>.secrets.env`:
   - Google (login + Drive + Photos, per admin host): `https://<admin-host>/admin/auth/google/callback`, `https://<admin-host>/admin/integrations/gdrive/callback`, and `https://<admin-host>/admin/integrations/gphotos/callback`. Admin hosts: `rkr-blog.rkroll.com`, `code.rkroll.com`, `stockademade.com`. Authorized domains must include `rkroll.com` and `stockademade.com`. Google Photos picking additionally needs the **Google Photos Picker API** enabled in the shared Cloud project (the Library API alone is not enough — since 2025-04 it returns app-created items only).
   - Microsoft (OneDrive only — login is Google-only, per admin host): `https://<admin-host>/admin/integrations/onedrive/callback`. The Entra app must allow personal Microsoft accounts (the `common` tenant the server uses).
   All three callbacks derive from `ADMIN_BASE_URL` (which defaults to
   `PUBLIC_BASE_URL`), so changing a site's admin hostname means
   re-authorising its URIs. Leaving `GOOGLE_CLIENT_ID` /
   `GOOGLE_CLIENT_SECRET` unset gives a token-only site: the site boots,
   `/login` offers just the `ADMIN_TOKEN` form, and the two
   `/admin/auth/google/*` routes 404.
2. `cp deploy/secrets.env.example deploy/secrets/<site>.secrets.env` and
   fill it in; generate `ADMIN_TOKEN` with `openssl rand -hex 32`.
3. Point DNS at the VPS — certbot's webroot challenge needs the name to
   resolve before `init` runs. If the site has `APACHE_SERVER_ALIASES`
   (e.g. stockademade's `www.`), that alias needs an A record too:
   certbot requests the apex and the alias as one SAN cert, so a missing
   alias record fails issuance and leaves the vhost SSL-stripped.
4. Pick a `FASTIFY_APP_PORT` no other service on the VPS claims — the
   registry is `/var/lib/deploy.sh/ports`, one file per port named after
   its owner. `deploy.sh` refuses the deploy on a conflict, but only
   after it has already issued the cert and reloaded Apache. Set
   `APP_USER` and `APP_GROUP` to the site name in the site conf; the
   deploy creates the user and owns the code as root.
5. `DEPLOY_SH_CONF=deploy/sites/<site>.conf ~/src/deploy.sh/deploy.sh init .`
6. Verify: the unit is active, `https://<domain>/` returns 200, admin
   sign-in works (Google, or the `ADMIN_TOKEN` form on a token-only
   site), and **the other sites are still up** — an `init` reloads
   Apache, so a broken vhost takes every site with it.
7. Confirm the sites are not sharing configuration:

   ```bash
   sudo grep -hE '^(SITE_ROOT|PUBLIC_BASE_URL|ADMIN_TOKEN|GOOGLE_CLIENT_ID)=' \
     /etc/rkr-blog.env /etc/<site>.env | sort | uniq -d
   ```

   Expected: no output. Any duplicate line means two sites share a value
   they must not — most damagingly `SITE_ROOT`, which would have them
   writing over each other.

Server-side paths all derive from `APP_NAME`: app `/opt/<APP_NAME>`, data
`/var/www/<APP_NAME>`, env `/etc/<APP_NAME>.env`, unit
`<APP_NAME>.service`.

## Authorized users

Google sign-in on its own grants nothing. The callback resolves the
verified identity against an invite allowlist in the site DB, and an
uninvited email gets a 403. There is no first-login-becomes-owner
bootstrap, so a fresh deployment has an empty allowlist and **nobody can
sign in with Google until an invite exists** — only `ADMIN_TOKEN` login
works. Invite your own email before your first login.

```bash
# on the VPS, as the service user, from /opt/<APP_NAME>
bin/site-admin user invite <email> [--role owner|editor]
bin/site-admin user list
bin/site-admin user remove <email>
```

`user remove` deletes the allowlist row and that user's sessions in one
transaction, so access ends immediately rather than at session expiry.
It does not delete the user row — a re-invite restores access to the
same account.

Roles are recorded but not enforced: an `editor` invite has the same
access as an `owner` today. See `DEFERRED.md`.

Two guards worth knowing when a login is rejected:

- Emails are NFKC-normalised and lowercased before every comparison, so
  an invite and a login that differ only in Unicode form still match.
- A new Google identity presenting an email that already belongs to a
  user from a different provider is refused rather than silently linked
  (`email already linked to another provider`). Cross-provider linking
  has no UI yet.

### Sign in with email

When `EMAIL_SIGNIN_ISSUER` is set (the `deploy/sites/*.env` files set it to
`https://auth.rkroll.com`), `/login` offers "Sign in with email". The
address auth.rkroll.com verifies goes through the same allowlist as Google:
an existing user is signed in, a new address needs an invite, anything else
gets a 403. The site also serves `/.well-known/oauth-client.json` and
`/.well-known/oauth-user-check`, so its origin must be in auth.rkroll.com's
`origins`. Unset, there is no button and no `.well-known` route.

The auth.rkroll.com client kit is the `simple-oauth` git dependency, tracked
at `#main` in `package.json` and pinned to a commit in `package-lock.json`.
Move the lock with `npm update simple-oauth`. `.npmrc` sets `allow-git=all`,
which npm 12 needs to install it; the deploy ships `.npmrc` and the box needs
`git`.

## Reset → seed → walk

The end-to-end "wipe a site, repopulate from a WordPress source, verify
every post and image renders" cycle. Use this:

- After an import-pipeline change, to confirm a known WP fixture
  round-trips end-to-end on real infrastructure.
- After a deploy, to confirm the public surface is healthy.

The commands run against your local dev server. The old second target —
the Fly demo at `rkr-blog.fly.dev` — was retired in August 2026; how it
was configured is archived in [`archive/fly-demo.md`](archive/fly-demo.md).

### Target

| Target    | Base URL                              | `ADMIN_TOKEN` source                        |
|-----------|---------------------------------------|---------------------------------------------|
| Local dev | `http://127.0.0.1:3000` (or your `PORT`) | your `.env` / shell — whatever you started the server with |

### 1. Reset

Wipes posts, originals, sidecars, and cached derivatives on the target.
Idempotent — the only side effect is "everything is gone, again."

```bash
# Local dev
SITE_ROOT=$HOME/site bin/site-admin reset \
  --to http://127.0.0.1:3000 --token "$ADMIN_TOKEN" --force
```

`--force` is required; without it the CLI prints a warning and exits
non-zero. The token is read from `--token` or `$ADMIN_TOKEN`.

A successful reset prints:

```
reset ok: posts=N, originals=N, sidecars=N, cache=N (db rows cleared: N)
```

Empty `originals/<aa>/<bb>/` shard dirs are expected after a reset; the
actual blob files are gone. `bin/site-admin gc` will tidy them later.

### 2. Seed (import 3 posts from a WordPress source)

`site-admin import-wp` has three subcommands; the operator path uses
`list` + `push`:

```bash
# (a) discover what's available
bin/site-admin import-wp list <wp-base-url> --per-page 10

# Output: numbered list of (id, slug, date, title) tuples for the
# latest published posts on the WP site.

# (b) push three slugs to the target
for slug in slug-a slug-b slug-c; do
  bin/site-admin import-wp push <wp-base-url> "$slug" \
    --to <target-url> --token "$ADMIN_TOKEN"
done
```

Each `push` invocation:

1. Fetches the WP REST payload for the slug.
2. Runs the local importer into a temp directory (extracts every
   `<img>`, ingests the bytes, emits `::figure` directives in markdown).
3. Uploads each unique original to `<target>/admin/upload` (multipart,
   bearer auth).
4. Converts the body to a JSON block tree (`lib/markdown-migrate`) and
   POSTs it to `<target>/admin/blocks/<slug>` (JSON, bearer auth) with
   `status=published`, then POSTs `<target>/admin/reindex` so the page
   is listed and publicly visible.
5. Cleans up the temp directory.

Output per slug: `pushed <slug> (inserted): images=N (failed=0)`.

The target's `<target>/admin/upload` is bearer-auth only — the bearer
token is the same `ADMIN_TOKEN` the reset step used.

The two system posts seed the same way, from a WordPress page and the
header image respectively:

```bash
bin/site-admin import-wp about <wp-base-url> --to <target-url> --token "$ADMIN_TOKEN"
bin/site-admin import-wp site-banner <wp-base-url> --to <target-url> --token "$ADMIN_TOKEN"
```

`about` needs a page with slug `about` on the source and lands it as
`_about`, served at `/about`. Either can also be created empty from
`/admin/settings` and written in the editor.

### Importing comments

```bash
# on the VPS, as the service user, from /opt/<APP_NAME>
bin/site-admin import-wp-comments <wp-base-url> [--from-dump <db>]
```

Writes to the local site DB directly, so it runs on the host, not
against a `--to` target. Only approved comments are imported; re-runs
skip anything already present. Comments on posts that have not been
imported yet are skipped, so run it after the posts.

### Importing from a database backup

When the WordPress install is gone, the importer can read a
`mariadb-dump` file plus the site's uploads tree instead. Convert the
dump once:

```bash
bin/site-admin wp-dump ../roll-along/db/rollalong.sql /tmp/rollalong.db
```

Then pass `--from-dump` and `--uploads` to any `import-wp` subcommand.
The base-URL argument is still required, but it only labels output:
nothing is fetched over the network, and the `source_url` in the emitted
frontmatter comes from the backup's own recorded site URL (`home`) and
`permalink_structure`:

```bash
UPLOADS=../roll-along/site/wp-content/uploads

bin/site-admin import-wp list https://roll-along.rkroll.com \
  --from-dump /tmp/rollalong.db --uploads "$UPLOADS" --status any

bin/site-admin import-wp push https://roll-along.rkroll.com one-final-day \
  --to https://rkr-blog.rkroll.com --token "$ADMIN_TOKEN" \
  --from-dump /tmp/rollalong.db --uploads "$UPLOADS"
```

A WordPress draft has no stored slug — WordPress leaves `post_name`
empty until a post is first published — so `import-wp list --status
draft` prints one derived from the title. That derived slug works
directly with `post` and `push`.

`--status draft` on `push` lands the post unpublished. A WP draft is
never published without an explicit `--status published`.

### 3. Walk (verify)

`scripts/walk-site.sh` traverses every published post on the target,
fetches each post's HTML, and HEADs every image referenced from it.
No auth needed — everything walked here is public.

```bash
# Local dev
scripts/walk-site.sh http://127.0.0.1:3000
```

Output:

```
==> http://127.0.0.1:3000 — 3 posts across 1 page(s)
post-slug-a                              200 Title A · imgs=4 failed=0
post-slug-b                              200 Title B · imgs=2 failed=0
post-slug-c                              200 Title C · imgs=7 failed=0
----
summary: posts=3 post_failures=0 images=13 image_failures=0
```

Exit 0 only if every post returned 2xx and every image HEADed 2xx.
Non-zero post or image counts on the failure line trigger exit 1.

The walk follows pagination from `/?page=1` until a page yields no
slugs, so it covers every published post — useful well beyond the
3-post seed flow.

### 4. End-to-end smoke (full cycle)

The canonical seed script is dead: `roll-along.rkroll.com` now serves
this app rather than the WordPress site it imported from, so
`reseed-from-roll-along.sh` would re-import the app from itself. Repoint
`WP_BASE` at an archive, or use the three-step form:

```bash
bin/site-admin reset --to "$TARGET" --token "$ADMIN_TOKEN" --force

mapfile -t slugs < <(bin/site-admin import-wp list "$WP_BASE" --per-page 3 \
  | awk '/^[0-9]+ /{ print $2 }')

for slug in "${slugs[@]}"; do
  bin/site-admin import-wp push "$WP_BASE" "$slug" \
    --to "$TARGET" --token "$ADMIN_TOKEN"
done

scripts/walk-site.sh "$TARGET"
```

If walk-site exits 0, the reset + seed + render path is healthy.

A walk over an image-heavy seed can trip the per-IP rate limit on
`/img/:filename` (600 req/min). The walk script handles this
transparently — on a 429 it sleeps until `x-ratelimit-reset` and
retries once — but the wall-clock time scales with how often it has to
back off. A 125-image seed stays under the limit and finishes without
backing off at all.

### 5. Refresh a single slug

A full reset wipes every post on the target. When a bug only repros
on one specific slug — say, after a `wp-import` change — overwriting
that single post is faster and leaves the other demo posts in place:

```bash
bin/site-admin import-wp push "$WP_BASE" first-2-days-on-the-boats \
  --to "$TARGET" --token "$ADMIN_TOKEN"
```

The remote `/admin/posts` accepts the slug in-place: the response
`inserted: false` confirms an overwrite (vs. `true` for a fresh
insert). The new image originals are content-addressed, so re-pushing
the same bytes is a dedup hit on the target.

Caveat: image IDs that the *previous* version of the post referenced
but the *new* version doesn't end up orphaned in `originals/` +
`sidecars/`. Run `bin/site-admin gc` (against the target) to reclaim
them.

### 5a. Repair entity-encoded titles

Posts imported before the WP importer decoded HTML entities kept
WordPress's encoded form in their frontmatter — `title: "Day 12 &#8211;
31 Years!"`. The renderer escapes titles on output, so the entity
reaches the browser literally. `parsePost` deliberately does not decode
(that would put live `<`/`>`/`"` into in-memory titles), so the fix is
to rewrite the stored file:

```bash
# on the host, against the live content tree
site-admin fix-wp-titles /var/www/rkr-blog --dry-run   # list every change
site-admin fix-wp-titles /var/www/rkr-blog             # apply
site-admin reindex                                     # refresh the SQLite index
```

Only `title:` and `subtitle:` inside the frontmatter block are touched;
bodies are left alone. There is no provenance filter — posts pushed
through `/admin/posts` carry no `source_kind` — so read the `--dry-run`
output before applying. (For the same reason, `fix-wp-dates`, which does
gate on `source_kind: wordpress`, is a no-op on pushed posts.)

### 6. Check image orientations

`walk-site.sh` only HEADs each image for a 2xx — a photo rendered
sideways still resolves, so the walk can't catch rotation regressions.
`scripts/check-orientation.mjs` cross-references the target's rendered
image bytes against the WP source's `<img width="…" height="…">`
declarations and flags any pair whose landscape ↔ portrait
orientation flipped:

```bash
# All posts on the target
scripts/check-orientation.mjs "$WP_BASE" "$TARGET"

# Just the slug under investigation
scripts/check-orientation.mjs "$WP_BASE" "$TARGET" first-2-days-on-the-boats
```

Exit codes: 0 if every paired image's orientation matches, 1 if any
flipped (regression), 2 if a post couldn't be retrieved from either
end. Per-image FAIL lines name the slug, image index, and both pairs
of dimensions:

```
first-2-days-on-the-boats img[0] FAIL: wp=768×1024 (portrait) target=1200×900 (landscape) /img/4074552f….jpeg
```

Aspect comparison is intentionally coarse — landscape vs. portrait vs.
square (with a 5% square tolerance). The render pipeline resizes
freely; only an orientation flip indicates the rotation pipeline lost
information.

Recommended cadence: run after every `wp-import` change, and after
any reseed of the canonical demo. Bare-bones eyeball still wins for
non-rotation regressions (cropping, colour shifts), but this catches
the specific class of bug (`srcset` parsing dropping a `-rotated.jpeg`
variant) that surfaced on /first-2-days-on-the-boats.

### 7. Filesystem reset (local dev)

`bin/site-admin reset` is HTTP-based and requires a running server.
When the server itself is in a weird state (mid-migration, lock-file
left over, port conflict from a runaway test process), wipe directly
on disk and reinitialize:

```bash
SITE_ROOT="${SITE_ROOT:-$HOME/site}"
rm -rf "$SITE_ROOT"/{content,originals,sidecars,cache,data}
bin/site-admin init       # recreates the dir tree + runs migrations
```

`init` is idempotent: it only generates `data/secret.key` when absent,
so existing sessions survive a re-run (provided you preserved that
file). The other writable subtrees — `content/posts`, `originals`,
`sidecars`, `cache/img`, `data` — are recreated empty.

This is local-dev only: on the deployed VPS the site root is owned by
the service user and managed via deploy, not by an interactive wipe.

## Block pages and macros

Pages live in `<SITE_ROOT>/content/blocks/*.json` and macros in
`<SITE_ROOT>/macros/*.json`. `site-admin export` archives both. Moving a
site from markdown posts to pages is the JSON page cutover under
Deploying a site.

- **Authoring.** `/admin/blocks` lists pages. New page creates a draft
  and opens it in the editor. A draft stays off the public site until
  Page settings sets its status to published. Page settings also has
  Delete page, which removes the file and its comments.
- **Macros.** `site-admin init` copies the repo's `macros/` seeds into
  `<SITE_ROOT>/macros/` and never overwrites an existing file. To add or
  change a macro, edit its JSON file. The palette (Sections group) and
  the public render read the file on each request. A new seed in the repo
  reaches an existing site only if you copy the file. Format and
  placeholder syntax: `spec.md §8a`. A broken macro file is skipped with a
  `macro-library: <file>` warning in the server log; fix the file and
  the next request picks it up.
- **Hand edits.** A page file can be edited on disk. An open editor sees
  the change as a conflict on its next save and offers Load latest or
  Keep mine. Run `site-admin reindex` afterward so the public index
  follows.
- **Scripted writes.** `POST /admin/blocks/:slug` with a bearer token and
  `{ "tree": ... }` overwrites the page. Adding `baseVersion` makes the
  write conflict-checked.
- **Unsaved work.** Each browser keeps its unsent tree in IndexedDB until
  the server has it. Clearing site data discards it. Logout drops the
  cached editor pages; when this browser holds drafts the server lacks,
  it lists them and deletes them only if the author picks Sign out and
  delete. An edit page opens
  offline only if an earlier online visit cached it; otherwise it
  answers 503.
- **Old URLs.** `/admin/editor` answers 404, `/admin/view/:slug`
  redirects to the editor, and `/admin` redirects to `/admin/blocks`.

## Claude drafts connector

`code.rkroll.com/mcp` lets Claude read and save draft pages and upload
images. It cannot publish or delete. It registers only when
`deploy/sites/code.env` has both of these, which a normal deploy of the
`code` site carries:

```
MCP_RESOURCE_URL=https://code.rkroll.com/mcp
OAUTH_ISSUER=https://auth.rkroll.com
```

`ADMIN_TOKEN` must also be set. Without it the plugin does not register and
`/mcp` is 404. `auth.rkroll.com` must list `https://code.rkroll.com/mcp` as an
allowed resource.

Sign-in goes through `auth.rkroll.com`, so the connector does not work
while that service is down. No Apache change is needed. Each address
authorizes against the site's invite allowlist (`bin/site-admin user
invite`), asked at `/.well-known/oauth-user-check/mcp`; an uninvited
address gets `access_denied` and no sign-in email.

- **Claude Code:**
  `claude mcp add --transport http code https://code.rkroll.com/mcp`,
  then authorize in the browser when prompted.
- **claude.ai:** Settings, Connectors, add a custom connector with the URL
  `https://code.rkroll.com/mcp`.

Saved pages are always drafts. Publish them from the editor. Large local
images go through `begin_upload`, which returns a one-time `curl` target
good for 10 minutes. Restarting the service voids open upload URLs.

## Comments

### Spam classifier

`OLLAMA_BASE_URL` (site env) and `OLLAMA_TOKEN` (secrets) point at
the token-authenticated Apache proxy in front of the GPU box's Ollama;
the blog VPS cannot reach the LAN directly. With them unset every
comment lands in the moderation queue. `SPAM_MODEL`, `SPAM_TIMEOUT_MS`
and `SPAM_MAX_ATTEMPTS` tune the call; a proxy outage never blocks a
submission, it only queues the comment.

### Notifications

Two independent switches, both needed:

1. Transport: `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` in
   `deploy/secrets/<site>.secrets.env`; `SMTP_PORT` in the site env.
2. Level and recipient: `/admin/settings` → "Email me about comments"
   (off / ham / queued / all, default ham) and the notification
   address. `NOTIFY_TO` in secrets is the fallback when the Settings
   address is empty.

`journalctl -u <APP_NAME>` shows `[mailer] SMTP_HOST or NOTIFY_TO unset`
once at first send when transport is missing, and `[mailer] send
failed:` per delivery error. A failed send is dropped, not retried.

### Moderation

`/admin/comments` lists queued comments first. Approving from there
never sends a notification.

## Troubleshooting

- **`reset failed: 401 invalid token`** — The bearer token doesn't
  match `ADMIN_TOKEN` on the target. For the deployed VPS, check
  `/etc/rkr-blog.env` on the host.
- **`POST /admin/upload: 413`** — The target rejected an image as too
  large. Source has an oversize asset; either clean it up upstream or
  raise the multipart limit in `src/server.ts`.
- **`render failed` (HTTP 500 from `/img/<id>.<hash>.<fmt>`)** — sharp
  threw on the derivative. Almost always a corrupt or pathologically
  small original. The walk script reports it as a per-image failure;
  check `journalctl -u rkr-blog` on the VPS for the underlying sharp
  error.
- **Walk reports `posts=0`** — Either the import didn't run (check
  `import-wp push` exit codes) or the posts landed as `draft`. Without
  `--status`, the target status follows the WordPress post: `publish`
  imports as `published`, anything else (including the drafts a
  `--from-dump` backup exposes) as `draft`. Pass `--status published`
  to override.
