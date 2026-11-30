import type { FastifyRequest } from 'fastify';

/** Whether the request targets `prefix` or a path under it. Prefers Fastify's
 * matched route (request.routeOptions.url) over the raw URL so encoded or
 * case-variant paths like /Admin//settings or /admin%2Fsettings cannot slip
 * past. Falls back to raw URL with decode + slash-collapse + lowercasing. */
export function isUnderPath(request: FastifyRequest, prefix: string): boolean {
  const under = (p: string) => p === prefix || p.startsWith(`${prefix}/`);
  const routeUrl = (request.routeOptions as { url?: string } | undefined)?.url;
  if (typeof routeUrl === 'string' && routeUrl.length > 0) return under(routeUrl.toLowerCase());
  const path = (request.url.split(/[?#]/)[0] ?? '').replace(/\/{2,}/g, '/').toLowerCase();
  try {
    return under(
      decodeURIComponent(path)
        .replace(/\/{2,}/g, '/')
        .toLowerCase()
    );
  } catch {
    return under(path);
  }
}
