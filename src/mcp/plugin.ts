import type { FastifyInstance } from 'fastify';
import {
  type AccessClaims,
  protectedResourceHandler,
  protectedResourceMetadataUrl,
  userCheckHandler,
  userCheckUrl,
  verifyAccessToken
} from 'simple-oauth/kit';
import { AdminApiError, injectFetch } from '../lib/admin-client.ts';
import { parseBearerToken } from '../lib/bearer.ts';
import { createTickets } from './tickets.ts';
import { POST_SHAPE, SLUG, type Tool, type ToolContext, ToolError, tools } from './tools.ts';
import { ingest, MAX_UPLOAD_BYTES, writeTools } from './write-tools.ts';

export interface McpOpts {
  resource: string;
  issuer: string;
  adminToken: string;
  /**
   * Invite-allowlist predicate. When set, the auth server's user check for
   * this resource is answered from it; without it the server sends no
   * sign-in email and denies authorize and refresh.
   */
  isAllowed?: (email: string) => boolean | Promise<boolean>;
}

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

type Params = Record<string, unknown>;
type Method = (params: Params, claims: AccessClaims, ctx: ToolContext) => unknown;

const isObject = (v: unknown): v is Params =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const verifyToken = async (
  token: string,
  resource: string,
  issuer: string
): Promise<AccessClaims> => {
  const claims = await verifyAccessToken(token, resource, issuer);
  if (typeof claims.sub !== 'string' || typeof claims.client_id !== 'string') {
    throw new Error('access token lacks sub or client_id');
  }
  return claims;
};

const textResult = (text: string, isError?: true) => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError } : {})
});

const callTool =
  (all: Tool[]) => async (params: Params, claims: AccessClaims, ctx: ToolContext) => {
    const name = String(params.name);
    const args = isObject(params.arguments) ? params.arguments : {};
    ctx.log.info(
      {
        tool: name,
        slug: typeof args.slug === 'string' && SLUG.test(args.slug) ? args.slug : undefined,
        sub: claims.sub,
        client_id: claims.client_id
      },
      'mcp tool call'
    );
    const tool = all.find((t) => t.name === name);
    if (!tool) return textResult(`unknown tool: ${name}`, true);
    try {
      const result = await tool.run(args, ctx);
      // MCP requires structuredContent to be an object; arrays go out as text only.
      return {
        ...textResult(JSON.stringify(result)),
        ...(isObject(result) ? { structuredContent: result } : {})
      };
    } catch (err) {
      if (err instanceof ToolError) return textResult(err.message, true);
      // Admin API bodies stay server-side; the client gets the status only.
      if (err instanceof AdminApiError) {
        ctx.log.warn({ tool: name, status: err.status }, 'mcp admin api error');
        return textResult(`admin API returned ${err.status}`, true);
      }
      throw err;
    }
  };

const rpcMethods = (all: Tool[]) =>
  new Map<string, Method>([
    [
      'initialize',
      (params) => ({
        protocolVersion:
          PROTOCOL_VERSIONS.find((v) => v === params.protocolVersion) ?? PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'rkr-blog-drafts', version: '1.0.0' },
        instructions: POST_SHAPE
      })
    ],
    ['ping', () => ({})],
    [
      'tools/list',
      () => ({
        tools: all.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
      })
    ],
    ['tools/call', callTool(all)]
  ]);

export function registerMcpRoutes(app: FastifyInstance, opts: McpOpts): void {
  const origin = new URL(opts.resource).origin;
  const metadataUrl = protectedResourceMetadataUrl(opts.resource);
  const api = { fetcher: injectFetch(app), base: 'http://localhost', token: opts.adminToken };
  const tickets = createTickets();
  const methods = rpcMethods([...tools, ...writeTools(tickets)]);

  const metadata = protectedResourceHandler({ resource: opts.resource, issuer: opts.issuer });
  for (const url of new Set([
    '/.well-known/oauth-protected-resource',
    new URL(metadataUrl).pathname
  ])) {
    app.get(url, async (req, reply) => {
      reply.hijack();
      if (!metadata(req.raw, reply.raw)) reply.raw.writeHead(404).end();
    });
  }

  if (opts.isAllowed) {
    const userCheck = userCheckHandler({
      resource: opts.resource,
      issuer: opts.issuer,
      isAllowed: opts.isAllowed
    });
    const checkPath = new URL(userCheckUrl(opts.resource)).pathname;
    app.get(checkPath, async (req, reply) => {
      reply.hijack();
      if (!userCheck(req.raw, reply.raw)) reply.raw.writeHead(404).end();
    });
  }

  app.route({
    method: ['GET', 'DELETE'],
    url: '/mcp',
    handler: async (_req, reply) =>
      reply.code(405).header('allow', 'POST').send({ error: 'method not allowed' })
  });

  app.post(
    '/mcp',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const token = parseBearerToken(req.headers.authorization);
      const claims =
        token === undefined
          ? undefined
          : await verifyToken(token, opts.resource, opts.issuer).catch((err: Error) => {
              req.log.warn({ name: err.name, message: err.message }, 'mcp token rejected');
              return undefined;
            });
      if (!claims) {
        const error = token === undefined ? undefined : 'invalid_token';
        const challenge = `Bearer resource_metadata="${metadataUrl}"${error ? `, error="${error}"` : ''}`;
        return reply
          .code(401)
          .header('www-authenticate', challenge)
          .send({ error: error ?? 'unauthorized' });
      }

      const msg = req.body;
      if (!isObject(msg)) {
        return reply.code(400).send({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'invalid request' }
        });
      }
      // Notifications and client responses carry nothing to answer.
      if (msg.id === undefined || typeof msg.method !== 'string') return reply.code(202).send();
      const method = methods.get(msg.method);
      if (!method) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `method not found: ${msg.method}` }
        };
      }
      const params = isObject(msg.params) ? msg.params : {};
      try {
        const result = await method(params, claims, { api, origin, log: req.log });
        return { jsonrpc: '2.0', id: msg.id, result };
      } catch (err) {
        req.log.error({ err, method: msg.method }, 'mcp internal error');
        return { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'internal error' } };
      }
    }
  );

  app.post<{ Params: { ticket: string } }>(
    '/mcp/upload/:ticket',
    // warn keeps Fastify's per-request info lines, which carry the URL and so the ticket, out of the log.
    { logLevel: 'warn', config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (req, reply) => {
      if (!tickets.take(req.params.ticket)) return reply.code(404).send({ error: 'not found' });
      const part = await req.file({
        limits: { fileSize: MAX_UPLOAD_BYTES },
        throwFileSizeLimit: false
      });
      if (!part) return reply.code(400).send({ error: 'no file part' });
      const bytes = await part.toBuffer();
      if (part.file.truncated) return reply.code(413).send({ error: 'file too large' });
      return ingest(api, bytes, part.filename).catch((err: unknown) => {
        if (!(err instanceof AdminApiError)) throw err;
        req.log.warn({ status: err.status }, 'mcp ticket upload failed');
        const status = err.status === 400 || err.status === 413 ? err.status : 502;
        return reply.code(status).send({ error: 'upload failed' });
      });
    }
  );
}
