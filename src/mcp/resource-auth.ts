// Stands in for the simple-oauth resource-server kit. When the kit ships,
// plugin.ts wraps it; the no-reexports hook rules out a re-export here.
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from 'jose';

export interface AccessClaims {
  sub: string;
  client_id: string;
  scope: string;
  exp: number;
}

export interface ResourceAuth {
  verifyAccessToken(token: string, resource: string): Promise<AccessClaims>;
  protectedResourceMetadata(resource: string): {
    resource: string;
    authorization_servers: string[];
    bearer_methods_supported: ['header'];
  };
  challengeHeader(metadataUrl: string, error?: 'invalid_token'): string;
}

export function createResourceAuth(
  issuer: string,
  getKey: JWTVerifyGetKey = createRemoteJWKSet(new URL('/jwks.json', issuer))
): ResourceAuth {
  return {
    async verifyAccessToken(token, resource) {
      const { payload } = await jwtVerify(token, getKey, {
        issuer,
        audience: resource,
        algorithms: ['EdDSA', 'ES256'],
        requiredClaims: ['exp']
      });
      // jose accepts an aud array that merely contains the resource.
      if (payload.aud !== resource) throw new Error('access token audience is not this resource');
      const { sub, client_id, scope, exp } = payload;
      if (typeof sub !== 'string' || typeof client_id !== 'string') {
        throw new Error('access token lacks sub or client_id');
      }
      return { sub, client_id, scope: typeof scope === 'string' ? scope : '', exp: exp as number };
    },
    protectedResourceMetadata: (resource) => ({
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header']
    }),
    challengeHeader: (metadataUrl, error) =>
      `Bearer resource_metadata="${metadataUrl}"${error ? `, error="${error}"` : ''}`
  };
}
