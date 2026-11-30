import type { FastifyBaseLogger } from 'fastify';
import { type AdminApi, AdminApiError, getJson } from '../lib/admin-client.ts';
import type { DraftDoc, DraftRow } from '../routes/admin-drafts.ts';

export interface ToolContext {
  api: AdminApi;
  origin: string;
  log: FastifyBaseLogger;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: object;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown>;
}

/** Its message reaches the MCP client as an `isError` tool result. */
export class ToolError extends Error {}

export const POST_SHAPE =
  'Posts are block trees. Fields: title, optional subtitle and tags. The first body node is a ' +
  'figure, which becomes the banner; then two paragraphs on why; then the technical details ' +
  'with more figures.';

export const SLUG = /^[a-z0-9-]+$/;
export const slugSchema = { type: 'string', pattern: SLUG.source };

export function slugArg(args: Record<string, unknown>): string {
  const { slug } = args;
  if (typeof slug !== 'string' || !SLUG.test(slug)) {
    throw new ToolError(`slug must be a string matching ${SLUG.source}`);
  }
  return slug;
}

export function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value !== undefined && typeof value !== 'string')
    throw new ToolError(`${key} must be a string`);
  return value;
}

export const tools: Tool[] = [
  {
    name: 'list_drafts',
    description:
      'List draft posts and pages (slug, title, kind, updatedAt), newest first. `query` filters ' +
      'on title, case-insensitively. Published pages are not listed.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    async run(args, { api }) {
      const query = (optionalString(args, 'query') ?? '').toLowerCase();
      const rows = await getJson<DraftRow[]>(api, '/admin/drafts.json');
      return rows
        .filter((r) => r.status === 'draft' && r.title.toLowerCase().includes(query))
        .map(({ slug, title, kind, updatedAt }) => ({ slug, title, kind, updatedAt }));
    }
  },
  {
    name: 'get_draft',
    description:
      'Read one draft as a block tree, plus markdown when the tree is flat (only text, figure ' +
      'and video nodes). Pass `version` back to save_draft so edits made in between are not ' +
      `overwritten. Published pages are read-only. ${POST_SHAPE}`,
    inputSchema: {
      type: 'object',
      properties: { slug: slugSchema },
      required: ['slug']
    },
    async run(args, { api }) {
      const slug = slugArg(args);
      const doc = await getJson<DraftDoc>(api, `/admin/drafts/${slug}`).catch((err: unknown) => {
        if (err instanceof AdminApiError && err.status === 404) {
          throw new ToolError(`no page with slug ${slug}`);
        }
        throw err;
      });
      if (doc.status === 'published') throw new ToolError('published pages are read-only');
      return { slug, version: doc.version, tree: doc.tree, markdown: doc.markdown };
    }
  },
  {
    name: 'list_sections',
    description:
      'List the macro sections a tree may use: name, label, description, defaults and ' +
      'fieldSchema. Use these names for macro nodes in save_draft and put the field values in ' +
      "the node's `slots`, keyed by fieldSchema key.",
    inputSchema: { type: 'object', properties: {} },
    run: (_args, { api }) => getJson(api, '/admin/blocks/macros')
  }
];
