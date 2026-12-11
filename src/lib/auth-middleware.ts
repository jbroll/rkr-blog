// Fastify hook that resolves the session cookie to a user and attaches
// it to the request. `requireUser` is the per-route guard that returns
// 401 when no user is present.
//
// Bearer-token path: when the env var ADMIN_TOKEN is set and a request
// arrives with `Authorization: Bearer <ADMIN_TOKEN>`, we attach a
// synthetic admin user (id=0, role=owner). This is for scripted
// clients (the WordPress importer; future migration tooling). The
// token is matched with timingSafeEqual to keep the comparison from
// leaking length/prefix info under timing analysis.

import cookiePlugin from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { adminTokenMatchesEnv } from './admin-token.ts';
import { parseBearerToken } from './bearer.ts';
import type { Db } from './db.ts';
import { clearFailures, isThrottled, recordFailure, WINDOW_MS } from './login-throttle.ts';
import { isUnderPath } from './request-path.ts';
import { SESSION_COOKIE_NAME } from './session-constants.ts';
import { readSessionUser, touchSession } from './sessions.ts';
import { touchLastSeen, type User } from './users.ts';

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
  }
}

const BEARER_USER: User = {
  id: 0,
  email: 'bearer-token@local',
  display_name: 'admin (bearer token)',
  role: 'owner',
  created_at: '1970-01-01T00:00:00Z',
  last_seen_at: null
};

export async function registerAuthMiddleware(app: FastifyInstance, db: Db): Promise<void> {
  // Register the cookie plugin FIRST so its onRequest parser runs before
  // ours; otherwise req.cookies would be undefined here.
  if (!app.hasReplyDecorator('setCookie')) {
    await app.register(cookiePlugin);
  }

  app.decorateRequest('user', null);

  app.addHook('onRequest', async (req, reply) => {
    // /mcp bearers are OAuth tokens, never ADMIN_TOKEN; counting them as
    // failed admin logins would throttle every MCP client after five calls.
    if (isUnderPath(req, '/mcp')) return;
    // Bearer-token path takes precedence over the cookie path. A
    // request that supplies both is treated as a bearer client (the
    // typical case is a script that doesn't carry cookies anyway).
    const bearer = parseBearerToken(req.headers.authorization);
    if (bearer !== undefined) {
      // Validate the token FIRST. A correct ADMIN_TOKEN must never be
      // throttled — gating success on a per-IP failure tally lets an
      // attacker (or a shared NAT) lock the sole operator out (the
      // per-IP key rides on X-Forwarded-For; see login-throttle).
      // The throttle only ever gates the WRONG-token path.
      if (adminTokenMatchesEnv(bearer)) {
        req.user = BEARER_USER;
        req.log.info({ ip: req.ip, method: req.method, url: req.url }, 'bearer auth success');
        clearFailures(req.ip);
        return;
      }
      if (isThrottled(req.ip)) {
        reply
          .code(429)
          .header('retry-after', String(Math.ceil(WINDOW_MS / 1000)))
          .send({ error: 'too many failed login attempts' });
        return;
      }
      // req.ip is a non-empty string here (Fastify + trustProxy:'loopback');
      // the null-guard in the token-login route exists only because that
      // path historically used req.ip ?? '' — same effective key.
      recordFailure(req.ip);
      // Wrong token: user stays null and requireUser will 401. Skip the
      // cookie path regardless — a request that explicitly presents a
      // bearer header must not silently fall through to a cookie session.
      return;
    }

    const sid = (req.cookies as Record<string, string | undefined> | undefined)?.[
      SESSION_COOKIE_NAME
    ];
    if (!sid) return;
    const result = readSessionUser(db, sid);
    if (!result) return;
    req.user = result.user;
    // Sliding session: touch last_seen_at on each authenticated request.
    const now = new Date().toISOString();
    touchSession(db, result.session.id, now);
    touchLastSeen(db, result.user.id, now);
  });
}

/**
 * preHandler that 401s if no user is present. Use on `/admin/*` routes
 * that should not be reachable without a session.
 *
 * A logged-out browser navigation (GET with text/html in Accept) 302s to
 * /login instead: raw JSON is for API clients (fetch and curl send a
 * wildcard Accept), while a person following a deep link needs the
 * sign-in page. POSTs keep the 401 so logged-out form and fetch callers
 * see the machine-readable error.
 */
export async function requireUser(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.user) {
    if (req.method === 'GET' && acceptsHtml(req.headers.accept)) {
      reply.redirect('/login', 302);
      return;
    }
    reply.code(401).send({ error: 'authentication required' });
  }
}

export async function requireOwner(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.user) {
    if (req.method === 'GET' && acceptsHtml(req.headers.accept)) {
      reply.redirect('/login', 302);
      return;
    }
    reply.code(401).send({ error: 'authentication required' });
    return;
  }
  if (req.user.role !== 'owner') {
    reply.code(403).send({ error: 'owner role required' });
  }
}

/** True when the Accept header lists text/html (browser page navigation). */
function acceptsHtml(accept: string | undefined): boolean {
  if (!accept) return false;
  return accept
    .split(',')
    .some((entry) => entry.split(';')[0]?.trim().toLowerCase() === 'text/html');
}
