import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';

import { requireUser } from '../lib/auth-middleware.ts';
import { isEditableSlug, readBlockPage } from '../lib/block-pages.ts';
import type { BlockTree } from '../lib/blocks.ts';
import type { Db } from '../lib/db.ts';
import { migratePostToTree } from '../lib/markdown-migrate.ts';
import { readAllIndexedPosts, readIndexedPostBySlug } from '../lib/post-index.ts';
import { treeToMarkdown } from '../lib/tree-markdown.ts';

export interface DraftRow {
  slug: string;
  title: string;
  status: 'draft' | 'published';
  kind: 'post' | 'page';
  updatedAt: string;
  format: 'blocks' | 'markdown';
}

export interface DraftDoc {
  slug: string;
  status: 'draft' | 'published';
  format: 'blocks' | 'markdown';
  version: string | null;
  tree: BlockTree & { fields: Record<string, unknown> };
  markdown: string | null;
}

export interface AdminDraftRoutesOpts {
  siteRoot: string;
  db: Db;
  requireAuth: boolean;
}

export function registerAdminDraftRoutes(
  fastify: FastifyInstance,
  { siteRoot, db, requireAuth }: AdminDraftRoutesOpts
): void {
  const guard = requireAuth ? { preHandler: requireUser } : {};

  fastify.get(
    '/admin/drafts.json',
    { ...guard },
    async (): Promise<DraftRow[]> =>
      readAllIndexedPosts(db)
        .map((p) => ({
          slug: p.slug,
          title: p.title,
          status: p.status,
          kind: p.kind,
          updatedAt: p.updated_at,
          format: readBlockPage(siteRoot, p.slug) ? ('blocks' as const) : ('markdown' as const)
        }))
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
  );

  fastify.get<{ Params: { slug: string } }>(
    '/admin/drafts/:slug',
    { ...guard },
    async (req, reply) => {
      const { slug } = req.params;
      if (!isEditableSlug(slug)) return reply.code(404).send({ error: 'not found' });
      const doc = (status: DraftDoc['status'], version: string | null, tree: DraftDoc['tree']) =>
        ({
          slug,
          status,
          format: version === null ? 'markdown' : 'blocks',
          version,
          tree,
          markdown: treeToMarkdown(tree)
        }) satisfies DraftDoc;
      // The block file decides, not the index, which lags a file written outside the editor.
      const page = readBlockPage(siteRoot, slug);
      if (page) {
        const status = page.fields.status === 'published' ? 'published' : 'draft';
        return doc(status, page.version, { ...page.tree, fields: page.fields });
      }
      const row = readIndexedPostBySlug(db, slug);
      if (!row) return reply.code(404).send({ error: 'not found' });
      const raw = fs.readFileSync(path.join(siteRoot, row.path), 'utf8');
      return doc(row.status, null, migratePostToTree(raw));
    }
  );
}
