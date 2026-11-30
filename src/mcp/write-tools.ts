import {
  type AdminApi,
  AdminApiError,
  getJson,
  saveBlocks,
  uploadImage
} from '../lib/admin-client.ts';
import { migratePostToTree } from '../lib/markdown-migrate.ts';
import { RESERVED_SLUGS } from '../lib/reserved-slugs.ts';
import { safeFetch } from '../lib/url-safety.ts';
import type { DraftDoc } from '../routes/admin-drafts.ts';
import type { Tickets } from './tickets.ts';
import { optionalString, POST_SHAPE, slugArg, slugSchema, type Tool, ToolError } from './tools.ts';

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const TOO_BIG = 'image is over 50 MB';

interface Page {
  body: unknown;
  fields: Record<string, unknown>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function treeArg(tree: unknown): Page {
  if (!isRecord(tree)) throw new ToolError('tree must be an object');
  return { body: tree.body, fields: isRecord(tree.fields) ? tree.fields : {} };
}

function markdownArg(markdown: string, slug: string): Page {
  // parsePost demands a frontmatter slug; the slug argument stands in when it is absent.
  for (const raw of [markdown, markdown.replace(/^---\r?\n/, `---\nslug: "${slug}"\n`)]) {
    try {
      const page = migratePostToTree(raw);
      if (page.fields.title) return page;
    } catch {}
  }
  throw new ToolError('markdown needs frontmatter with title');
}

function saveError(err: unknown): never {
  if (err instanceof AdminApiError && isRecord(err.body)) {
    const { message, path } = err.body;
    if (err.status === 400) {
      throw new ToolError(Array.isArray(path) ? `${message} (path [${path}])` : String(message));
    }
    if (err.status === 409 && err.body.error === 'conflict') {
      throw new ToolError('page changed since get_draft; call get_draft again');
    }
  }
  throw err;
}

export async function ingest(api: AdminApi, bytes: Uint8Array, filename: string) {
  const { id, ext, deduplicated } = await uploadImage(api, bytes, filename);
  return { id, ext, deduplicated, figure: `::figure{ids="${id}"}` };
}

async function download(url: string, fetcher: typeof fetch): Promise<Uint8Array> {
  const res = await safeFetch(url, { fetcher }).catch((err: Error) => {
    throw new ToolError(`could not fetch ${url}: ${err.message}`);
  });
  if (!res.ok) throw new ToolError(`fetching the image returned ${res.status}`);
  if (Number(res.headers.get('content-length')) > MAX_UPLOAD_BYTES) throw new ToolError(TOO_BIG);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_UPLOAD_BYTES) throw new ToolError(TOO_BIG);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function writeTools(tickets: Tickets, fetcher: typeof fetch = fetch): Tool[] {
  return [
    {
      name: 'save_draft',
      description:
        'Save a draft from a block tree or from markdown with frontmatter (title required). ' +
        'A new slug makes a new draft. Pass the `version` from get_draft so edits made since ' +
        'are not overwritten. The page is always saved as a draft; published pages are ' +
        'refused. tree is { version: 1, body: BlockNode[], fields: { title, subtitle?, tags? } }. ' +
        "Nodes: { type: 'text', markdown }; { type: 'figure', slots: { ids: '<id>' } } (also " +
        "'video'); { type: 'grid', slots: {...}, children: [...] }; { type: 'macro', macro: " +
        "'<name>', slots: { <fieldSchema keys> } }. Other leaf types: button, list, marquee, " +
        'accordion, progress, embed. Call get_draft on an existing page to copy its shape. ' +
        POST_SHAPE,
      inputSchema: {
        type: 'object',
        properties: {
          slug: slugSchema,
          tree: { type: 'object' },
          markdown: { type: 'string' },
          version: { type: ['string', 'null'] }
        },
        required: ['slug']
      },
      async run(args, { api, origin }) {
        const slug = slugArg(args);
        if (RESERVED_SLUGS.has(slug)) throw new ToolError(`slug ${slug} is reserved by the site`);
        const markdown = optionalString(args, 'markdown');
        // get_draft returns version null for a legacy post that has no block file yet.
        const version = args.version === null ? undefined : optionalString(args, 'version');
        if ((args.tree === undefined) === (markdown === undefined)) {
          throw new ToolError('give exactly one of tree or markdown');
        }
        const doc = await getJson<DraftDoc>(api, `/admin/drafts/${slug}`).catch((err: unknown) => {
          if (err instanceof AdminApiError && err.status === 404) return null;
          throw err;
        });
        if (doc?.status === 'published') {
          throw new ToolError(`${slug} is published; only John can change it`);
        }
        const page = markdown === undefined ? treeArg(args.tree) : markdownArg(markdown, slug);
        const fields = { ...page.fields, status: 'draft', slug };
        // Without a caller version, send the one just checked so a publish in between gets a 409.
        const base = version ?? doc?.version ?? undefined;
        const saved = await saveBlocks(api, slug, { body: page.body, fields }, base).catch(
          saveError
        );
        return { ...saved, editUrl: `${origin}/admin/blocks/edit/${slug}` };
      }
    },
    {
      name: 'upload_image',
      description:
        'Add one image to the media library from a public `url` (up to 50 MB), or from base64 ' +
        '`data` with a `filename` for small images only (under about 700 KB). For larger local ' +
        'files use begin_upload. Returns the id and a `figure` directive to put in a post.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          data: { type: 'string' },
          filename: { type: 'string' }
        }
      },
      async run(args, { api }) {
        const url = optionalString(args, 'url');
        const data = optionalString(args, 'data');
        const filename = optionalString(args, 'filename');
        if (url !== undefined && data === undefined) {
          const bytes = await download(url, fetcher);
          return ingest(
            api,
            bytes,
            filename ?? (new URL(url).pathname.split('/').pop() || 'image')
          );
        }
        if (data !== undefined && url === undefined && filename) {
          const bytes = Buffer.from(data, 'base64');
          if (bytes.length > MAX_UPLOAD_BYTES) throw new ToolError(TOO_BIG);
          return ingest(api, bytes, filename);
        }
        throw new ToolError('give url, or data with filename');
      }
    },
    {
      name: 'begin_upload',
      description:
        'Get a one-time URL, valid for 10 minutes, to upload one local image as multipart ' +
        'field `file` (curl -F file=@photo.jpg <uploadUrl>). The response is the same JSON ' +
        'as upload_image.',
      inputSchema: { type: 'object', properties: { filename: { type: 'string' } } },
      async run(_args, { origin }) {
        const { ticket, expiresAt } = tickets.issue();
        return { uploadUrl: `${origin}/mcp/upload/${ticket}`, expiresAt };
      }
    }
  ];
}
