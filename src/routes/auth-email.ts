// "Sign in with email" through auth.rkroll.com. Registers nothing unless
// EMAIL_SIGNIN_ISSUER is set.
//
//   GET /admin/auth/email/start           → redirect to <issuer>/authorize
//   GET /admin/auth/email/callback        → exchange code, create session
//   GET /.well-known/oauth-client.json    → client metadata document
//   GET /.well-known/oauth-user-check     → "would this email be let in?"

import { createHash } from 'node:crypto';

import cookiePlugin from '@fastify/cookie';
import { generateCodeVerifier, generateState } from 'arctic';
import type { FastifyInstance } from 'fastify';

import { adminBaseUrl } from '../lib/config.ts';
import type { Db } from '../lib/db.ts';
import { safeErr } from '../lib/safe-err.ts';
import { SESSION_COOKIE_NAME as SESSION_COOKIE } from '../lib/session-constants.ts';
import { createSession } from '../lib/sessions.ts';
import { findUserByEmail, isAllowed, NotInvitedError, signInByEmail } from '../lib/users.ts';
import { emailSignIn } from '../vendor/simple-oauth-kit/email-sign-in.js';
import { verifyAccessToken } from '../vendor/simple-oauth-kit/resource-server.js';
import { authBust, clearCookie, readCookie, setCookie } from './auth.ts';

const OAUTH_STATE_COOKIE = 'rkr_oauth_state';
const OAUTH_STATE_TTL_S = 600;
const RATE_LIMIT = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

export interface EmailAuthRoutesOpts {
  db: Db;
  secureCookies?: boolean;
}

export default async function emailAuthRoutes(
  fastify: FastifyInstance,
  opts: EmailAuthRoutesOpts
): Promise<void> {
  const { db, secureCookies = true } = opts;
  const issuer = process.env.EMAIL_SIGNIN_ISSUER?.replace(/\/+$/, '');
  const base = adminBaseUrl();
  if (!issuer || !base) return;

  const redirectUri = `${base}/admin/auth/email/callback`;
  const { provider, handle, resource } = emailSignIn({
    issuer,
    origin: new URL(base).origin,
    clientName: 'rkr-blog',
    redirectUri,
    isAllowed: (email) => !!findUserByEmail(db, email) || !!isAllowed(db, email)
  });

  if (!fastify.hasReplyDecorator('setCookie')) {
    await fastify.register(cookiePlugin);
  }

  // Verifier stays server-side, keyed by state; the cookie only proves the same browser returned.
  const pendingFlows = new Map<string, { codeVerifier: string; expiresAt: number }>();
  function takeFlow(state: string): string | undefined {
    const now = Date.now();
    for (const [k, v] of pendingFlows) if (v.expiresAt < now) pendingFlows.delete(k);
    const entry = pendingFlows.get(state);
    pendingFlows.delete(state);
    return entry?.codeVerifier;
  }

  for (const path of ['/.well-known/oauth-client.json', '/.well-known/oauth-user-check']) {
    fastify.get(path, async (req, reply) => {
      reply.hijack();
      if (!handle(req.raw, reply.raw)) reply.raw.writeHead(404).end();
    });
  }

  fastify.get('/admin/auth/email/start', RATE_LIMIT, async (_req, reply) => {
    const state = generateState();
    const codeVerifier = generateCodeVerifier();
    if (pendingFlows.size >= 1000) pendingFlows.delete(pendingFlows.keys().next().value as string);
    pendingFlows.set(state, { codeVerifier, expiresAt: Date.now() + OAUTH_STATE_TTL_S * 1000 });

    const url = new URL(provider.authorizationUrl);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: provider.clientId,
      redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      ...provider.authorizationUrlParams
    }).toString();
    setCookie(reply, OAUTH_STATE_COOKIE, state, {
      maxAge: OAUTH_STATE_TTL_S,
      secure: secureCookies
    });
    return reply.redirect(url.toString(), 302);
  });

  fastify.get<{ Querystring: { code?: string; state?: string; iss?: string; error?: string } }>(
    '/admin/auth/email/callback',
    RATE_LIMIT,
    async (req, reply) => {
      const { code, state, iss, error } = req.query;
      if (error) return reply.code(400).send({ error: `provider error: ${error}` });
      if (typeof code !== 'string' || typeof state !== 'string') {
        return reply.code(400).send({ error: 'missing code or state' });
      }
      if (readCookie(req, OAUTH_STATE_COOKIE) !== state) {
        return reply.code(400).send({ error: 'oauth state mismatch' });
      }
      clearCookie(reply, OAUTH_STATE_COOKIE, { secure: secureCookies });
      if (iss !== issuer) return reply.code(400).send({ error: 'issuer mismatch' });
      const codeVerifier = takeFlow(state);
      if (!codeVerifier) return reply.code(400).send({ error: 'oauth flow expired or unknown' });

      let email: string;
      try {
        const res = await fetch(provider.tokenUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            client_id: provider.clientId,
            redirect_uri: redirectUri,
            code_verifier: codeVerifier
          })
        });
        if (!res.ok) throw new Error(`token endpoint answered ${res.status}`);
        const { access_token } = (await res.json()) as { access_token?: string };
        email = (await verifyAccessToken(access_token ?? '', resource, issuer)).sub;
      } catch (err) {
        req.log.warn({ err: safeErr(err) }, 'email sign-in failed');
        return reply.code(400).send({ error: 'email sign-in failed' });
      }

      let userId: number;
      try {
        userId = signInByEmail(db, email).id;
      } catch (err) {
        if (err instanceof NotInvitedError) return reply.code(403).send({ error: err.message });
        /* c8 ignore next -- defensive: signInByEmail throws only NotInvitedError */
        throw err;
      }
      const session = createSession(db, {
        userId,
        ip: req.ip ?? null,
        userAgent: req.headers['user-agent'] ?? null
      });
      setCookie(reply, SESSION_COOKIE, session.id, {
        maxAge: Math.floor((Date.parse(session.expires_at) - Date.now()) / 1000),
        secure: secureCookies
      });
      return reply.redirect(authBust('/', 'login'), 302);
    }
  );
}
