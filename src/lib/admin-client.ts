import type { FastifyInstance, InjectOptions } from 'fastify';

export interface AdminApi {
  fetcher: typeof fetch;
  base: string;
  token: string;
}

export interface UploadResult {
  id: string;
  ext: string;
  bytes: number;
  deduplicated: boolean;
}

export class AdminApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
    this.body = body;
  }
}

async function call<T>(api: AdminApi, path: string, init: RequestInit): Promise<T> {
  const res = await api.fetcher(`${api.base}${path}`, {
    ...init,
    method: 'POST',
    headers: { ...init.headers, authorization: `Bearer ${api.token}` }
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  if (!res.ok) throw new AdminApiError(`POST ${path}: ${res.status} ${text}`, res.status, body);
  return body as T;
}

export function uploadImage(
  api: AdminApi,
  bytes: Uint8Array,
  filename: string
): Promise<UploadResult> {
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(bytes)]), filename);
  return call(api, '/admin/upload', { body: fd });
}

export function saveBlocks(
  api: AdminApi,
  slug: string,
  tree: { body: unknown; fields: Record<string, unknown> },
  baseVersion?: string
): Promise<{ slug: string; inserted: boolean; version: string }> {
  return call(api, `/admin/blocks/${encodeURIComponent(slug)}`, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tree, baseVersion })
  });
}

export function injectFetch(app: FastifyInstance): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const res = await app.inject({
      method: req.method as InjectOptions['method'],
      url: url.pathname + url.search,
      headers: Object.fromEntries(req.headers),
      ...(req.body ? { payload: Buffer.from(await req.arrayBuffer()) } : {})
    });
    const headers = new Headers();
    for (const [name, value] of Object.entries(res.headers)) {
      for (const v of [value ?? []].flat()) headers.append(name, String(v));
    }
    const nullBody = [204, 205, 304].includes(res.statusCode);
    return new Response(nullBody ? null : res.rawPayload, { status: res.statusCode, headers });
  };
}
