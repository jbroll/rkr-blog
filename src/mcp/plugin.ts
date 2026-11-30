import type { FastifyInstance } from 'fastify';
import { AdminApiError, injectFetch } from '../lib/admin-client.ts';
import { parseBearerToken } from '../lib/bearer.ts';
import { type AccessClaims, createResourceAuth, type ResourceAuth } from './resource-auth.ts';
import { POST_SHAPE, type ToolContext, ToolError, tools } from './tools.ts';

export interface McpOpts {
  resource: string;
  issuer: string;
  auth?: ResourceAuth;
  adminToken: string;
}

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

type Params = Record<string, unknown>;
type Method = (params: Params, claims: AccessClaims, ctx: ToolContext) => unknown;

const isObject = (v: unknown): v is Params =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const textResult = (text: string, isError?: true) => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError } : {})
});

async function callTool(params: Params, claims: AccessClaims, ctx: ToolContext) {
  const name = String(params.name);
  const args = isObject(params.arguments) ? params.arguments : {};
  ctx.log.info(
    {
      tool: name,
      slug: typeof args.slug === 'string' ? args.slug : undefined,
      sub: claims.sub,
      client_id: claims.client_id
    },
    'mcp tool call'
  );
  const tool = tools.find((t) => t.name === name);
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
}

const methods = new Map<string, Method>([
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
      tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
    })
  ],
  ['tools/call', callTool]
]);

export function registerMcpRoutes(app: FastifyInstance, opts: McpOpts): void {
  const auth = opts.auth ?? createResourceAuth(opts.issuer);
  const origin = new URL(opts.resource).origin;
  const metadataUrl = `${origin}/.well-known/oauth-protected-resource`;
  const api = { fetcher: injectFetch(app), base: 'http://localhost', token: opts.adminToken };

  const metadata = async () => auth.protectedResourceMetadata(opts.resource);
  app.get('/.well-known/oauth-protected-resource', metadata);
  app.get('/.well-known/oauth-protected-resource/mcp', metadata);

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
          : await auth.verifyAccessToken(token, opts.resource).catch(() => undefined);
      if (!claims) {
        const error = token === undefined ? undefined : 'invalid_token';
        return reply
          .code(401)
          .header('www-authenticate', auth.challengeHeader(metadataUrl, error))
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
      const result = await method(params, claims, { api, origin, log: req.log });
      return { jsonrpc: '2.0', id: msg.id, result };
    }
  );
}
