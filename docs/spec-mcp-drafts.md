# MCP drafts connector

A remote MCP server at `https://code.rkroll.com/mcp` that lets Claude read and
write draft posts on code.rkroll.com. Claude can list drafts, read one, save
one as a draft, see which sections it can use, and upload images. It cannot
publish, unpublish, or delete. Publishing stays with John in the editor.

## Where it runs

Inside the existing rkr-blog Fastify process, as a route plugin under
`src/mcp/`. It registers only when `MCP_RESOURCE_URL` and `OAUTH_ISSUER` are
set, so roll-along and stockademade are unchanged. Apache already proxies `/`
to port 3005, so `/mcp`, `/mcp/upload/*` and
`/.well-known/oauth-protected-resource` need no deploy changes beyond the env
values.

Tool handlers call the admin API through `fastify.inject()` with
`Authorization: Bearer $ADMIN_TOKEN`. Every write goes through the same
routes, guard, validation and reindexing as the editor and `wp-push`, without
a network hop. The token is already in `/etc/code.env`. The MCP layer never
writes content files or the database itself.

## Pages are block trees

Block trees are what the tools read and write. Markdown is an input and
output convenience for pages simple enough to express it.

- A page on disk is either a block file (`content/blocks/*.json`) or a legacy
  markdown post (`content/posts/*.md`) with no block twin. The tools hide the
  difference. A legacy post is converted with `migratePostToTree` when read.
- `get_draft` always returns the tree. It also returns markdown when the tree
  is flat: only `text`, `figure` and `video` nodes at the top level.
- `save_draft` accepts a tree or markdown. Markdown is converted with
  `migratePostToTree` before saving, so every save stores a block file. The
  first save of a legacy post creates its block twin, which then wins over
  the `.md` file.
- Grids and macro sections are written as trees. `list_sections` tells
  Claude which macros exist and what fields each takes. The save route
  already validates macro names and fields against the site's macro library.

## Transport

Streamable HTTP, stateless: no session IDs, no SSE stream, every response
is `application/json`. `POST /mcp` takes one JSON-RPC message and handles
`initialize`, `ping`, `tools/list`, `tools/call` and notifications (202, no
body). `GET /mcp` and `DELETE /mcp` return 405.

The JSON-RPC handling is written in the plugin rather than taken from
`@modelcontextprotocol/sdk`. The SDK brings express, hono and a dozen more
packages to serve five methods.

`/mcp` and `/mcp/upload/*` are exempt from the CSRF Origin check. Neither
uses cookies, and Claude's servers send no Origin header, so the guard would
403 every call.

## Auth

The simple-oauth resource-server kit (`~/src/simple-oauth/SPEC.md`,
"Resource-server kit") does the verification. Issuer
`https://auth.rkroll.com`, resource `https://code.rkroll.com/mcp`.

- `GET /.well-known/oauth-protected-resource` and the path-suffixed
  `/.well-known/oauth-protected-resource/mcp` return
  `{ resource, authorization_servers: [issuer], bearer_methods_supported: ["header"] }`.
- Every `/mcp` request needs `Authorization: Bearer <jwt>` that passes
  `verifyAccessToken(token, resource)`. A missing or failing token gets 401
  with `WWW-Authenticate: Bearer resource_metadata="https://code.rkroll.com/.well-known/oauth-protected-resource"`.
  An invalid token adds `error="invalid_token"`.
- The OAuth token never reaches the admin API, which sees only `ADMIN_TOKEN`.
- `ADMIN_TOKEN` is not accepted on `/mcp`.

The kit does not exist yet. `src/mcp/resource-auth.ts` defines the calls the
plugin uses (`verifyAccessToken`, `protectedResourceMetadata`,
`challengeHeader`). Until the kit ships, that file implements them with
`jose` (already a dependency) against `${issuer}/jwks.json`, checking
signature, `iss`, `aud === resource` and `exp`. When the kit lands, the file
becomes a re-export and nothing else changes.

## Admin API additions

The admin API has no JSON listing, and `GET /admin/blocks/:slug` reads only
block files. One new route file, `src/routes/admin-drafts.ts`, adds two
read-only routes behind the existing `requireUser` guard:

- `GET /admin/drafts.json` returns
  `[{ slug, title, status, kind, updatedAt, format }]` from the post index,
  newest first. `format` is `blocks` or `markdown` (legacy, no twin).
- `GET /admin/drafts/:slug` returns
  `{ slug, status, format, version, tree, markdown }`. `tree` is the stored
  tree, or the converted tree for a legacy post. `markdown` is set when the
  tree is flat, otherwise null. `version` is the block file version, or null
  for a legacy post.

Writes reuse the existing `POST /admin/blocks/:slug`, `POST /admin/upload`
and `GET /admin/blocks/macros` as they are.

## Tree to markdown

`src/lib/tree-markdown.ts` is the inverse of `migratePostToTree` for flat
trees. Fields become YAML frontmatter, `text` nodes emit their markdown,
`figure` and `video` nodes emit `::figure{…}` and `::video{…}` from their
slots, joined by blank lines. It returns null for any tree with a `grid` or
macro node. The test is a round trip: `migratePostToTree(treeToMarkdown(t))`
equals `t` for flat trees.

## Tools

Slugs must match `^[a-z0-9-]+$`.

**list_drafts** `{ query?: string }`
Drafts only (`status: draft`): slug, title, kind, updatedAt. `query` filters
on title, case-insensitively.

**get_draft** `{ slug }`
Returns `{ slug, version, tree, markdown }`. Errors if the slug is missing or
the page is published.

**save_draft** `{ slug, tree } | { slug, markdown }`, plus optional `version`
Builds the tree (converting markdown if given), sets `fields.status = "draft"`
and `fields.slug = slug`, and posts it to `/admin/blocks/:slug`. Returns
`{ slug, inserted, version, editUrl }`. New slugs are allowed and become new
drafts.

Refuses when:
- the slug belongs to a published page, so a save can never unpublish
  anything;
- the slug is in `RESERVED_SLUGS` or starts with `_`;
- both or neither of `tree` and `markdown` are given;
- `version` is given and no longer matches (409 from the save route). Claude
  should pass the version from `get_draft` so an edit John made in between
  is not overwritten. A legacy post has no version until its first save.

Tree validation errors from the save route come back with their message and
node path so Claude can fix the tree.

**list_sections** `{}`
The macro library from `GET /admin/blocks/macros`: name, label, description,
defaults, fieldSchema.

**upload_image** `{ url } | { data, filename }`
Ingests one image and returns
`{ id, ext, deduplicated, figure: '::figure{ids="<id>"}' }`. `url` is fetched
with `safeFetch`, which blocks private addresses, with a 50 MB cap. `data` is
base64. Both go to `/admin/upload` as multipart.

**begin_upload** `{ filename? }`
Returns `{ uploadUrl, expiresAt }`. The URL is
`https://code.rkroll.com/mcp/upload/<ticket>`, valid for 10 minutes and for
one file. The client posts the file as multipart field `file`, for example
`curl -F file=@photo.jpg <uploadUrl>`, and gets the same JSON as
`upload_image`. This is the path for local files in Claude Code, where base64
would put the whole image into the conversation.

The ticket is random (32 bytes, base64url), kept in memory with its expiry,
and deleted on first use or expiry. A server restart drops open tickets,
which only means asking for a new one. `POST /mcp/upload/:ticket` needs no
other auth. An unknown, used or expired ticket gets 404.

The upload helper `uploadOriginal` moves from `wp-push.ts` to a shared
`src/lib/admin-client.ts` that `wp-push` and the MCP tools both use.

Tool errors come back as MCP tool results with `isError: true` and a
one-line message. Admin API bodies are not passed through verbatim, except
tree validation messages.

## Post shape

The tool descriptions carry the house format so Claude writes posts that
render: fields `title`, optional `subtitle` and `tags`; the first body node is
a figure, which becomes the banner; then two paragraphs on why, then the
technical details with more figures.

## Limits and logging

- `/mcp` and `/mcp/upload/:ticket` are rate limited per IP through
  `@fastify/rate-limit`'s `config.rateLimit`.
- Each tool call logs the tool name, slug, and the token's `sub` and
  `client_id`. Tokens and page bodies are never logged. Ticket URLs are kept out of the app's request logs; they appear in the web server's access log and on 5xx errors, by which time the ticket is spent.

## Testing

- Unit: `tree-markdown` round trip and null for layout trees;
  `resource-auth` against a local JWKS (good token, wrong `aud`, expired,
  wrong `iss`, bad signature); upload tickets (single use, expiry).
- Route: `/admin/drafts.json` and `/admin/drafts/:slug` for legacy,
  flat-block and layout pages, and unauthenticated requests.
- MCP: the plugin with an injected verifier. 401 plus `WWW-Authenticate`
  without a token, the metadata document, each tool's happy path and
  refusals, especially that save_draft never changes a published page.
- End to end after deploy: `claude mcp add --transport http` against
  `https://code.rkroll.com/mcp` once auth.rkroll.com is up, then the
  claude.ai custom connector.

## Configuration

`deploy/sites/code.env` gains:

```
MCP_RESOURCE_URL=https://code.rkroll.com/mcp
OAUTH_ISSUER=https://auth.rkroll.com
```
