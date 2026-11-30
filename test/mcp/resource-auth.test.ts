import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose';
import { type AccessClaims, createResourceAuth } from '../../src/mcp/resource-auth.ts';

const ISSUER = 'https://auth.example.com';
const RESOURCE = 'https://code.example.com/mcp';

async function keys() {
  const good = await generateKeyPair('EdDSA');
  const other = await generateKeyPair('EdDSA');
  const jwk = { ...(await exportJWK(good.publicKey)), kid: 'k1', alg: 'EdDSA' };
  const auth = createResourceAuth(ISSUER, createLocalJWKSet({ keys: [jwk] }));
  const sign = (
    claims: JWTPayload,
    opts: { key?: CryptoKey; iss?: string; aud?: string | string[]; exp?: string | number } = {}
  ) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
      .setIssuer(opts.iss ?? ISSUER)
      .setAudience(opts.aud ?? RESOURCE)
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? '5m')
      .sign(opts.key ?? good.privateKey);
  return { auth, sign, other };
}

const claims = { sub: 'user-1', client_id: 'claude', scope: 'drafts' };

test('verifyAccessToken rejects an aud array that also names another resource', async () => {
  const { auth, sign } = await keys();
  const token = await sign(claims, { aud: [RESOURCE, 'https://other'] });
  await assert.rejects(auth.verifyAccessToken(token, RESOURCE), /audience/);
});

test('verifyAccessToken accepts a good token', async () => {
  const { auth, sign } = await keys();
  const got: AccessClaims = await auth.verifyAccessToken(await sign(claims), RESOURCE);
  assert.equal(got.sub, 'user-1');
  assert.equal(got.client_id, 'claude');
  assert.equal(got.scope, 'drafts');
  assert.equal(typeof got.exp, 'number');
});

test('verifyAccessToken reads a missing scope as empty', async () => {
  const { auth, sign } = await keys();
  const got = await auth.verifyAccessToken(await sign({ sub: 'u', client_id: 'c' }), RESOURCE);
  assert.equal(got.scope, '');
});

test('verifyAccessToken rejects a token for another audience', async () => {
  const { auth, sign } = await keys();
  await assert.rejects(
    auth.verifyAccessToken(await sign(claims, { aud: 'https://other/mcp' }), RESOURCE)
  );
});

test('verifyAccessToken rejects a token from another issuer', async () => {
  const { auth, sign } = await keys();
  await assert.rejects(
    auth.verifyAccessToken(await sign(claims, { iss: 'https://evil' }), RESOURCE)
  );
});

test('verifyAccessToken rejects an expired token', async () => {
  const { auth, sign } = await keys();
  const past = Math.floor(Date.now() / 1000) - 60;
  await assert.rejects(auth.verifyAccessToken(await sign(claims, { exp: past }), RESOURCE));
});

test('verifyAccessToken rejects a signature from another key', async () => {
  const { auth, sign, other } = await keys();
  await assert.rejects(
    auth.verifyAccessToken(await sign(claims, { key: other.privateKey }), RESOURCE)
  );
});

test('verifyAccessToken rejects a token without client_id', async () => {
  const { auth, sign } = await keys();
  await assert.rejects(auth.verifyAccessToken(await sign({ sub: 'user-1' }), RESOURCE));
});

test('verifyAccessToken rejects a token without sub', async () => {
  const { auth, sign } = await keys();
  await assert.rejects(auth.verifyAccessToken(await sign({ client_id: 'claude' }), RESOURCE));
});

test('verifyAccessToken rejects an HS256 token', async () => {
  const { auth } = await keys();
  const hs = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setAudience(RESOURCE)
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode('x'.repeat(32)));
  await assert.rejects(auth.verifyAccessToken(hs, RESOURCE));
});

test('protectedResourceMetadata names the issuer', () => {
  const auth = createResourceAuth(ISSUER);
  assert.deepEqual(auth.protectedResourceMetadata(RESOURCE), {
    resource: RESOURCE,
    authorization_servers: [ISSUER],
    bearer_methods_supported: ['header']
  });
});

test('challengeHeader adds error only when given', () => {
  const auth = createResourceAuth(ISSUER);
  const url = 'https://x/.well-known/oauth-protected-resource';
  assert.equal(
    auth.challengeHeader(url, 'invalid_token'),
    `Bearer resource_metadata="${url}", error="invalid_token"`
  );
  assert.equal(auth.challengeHeader(url), `Bearer resource_metadata="${url}"`);
});
