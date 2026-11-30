import { randomBytes } from 'node:crypto';

export interface Tickets {
  issue(): { ticket: string; expiresAt: string };
  take(ticket: string): boolean;
}

/** Single-use upload URLs, held in memory; a restart voids them all. */
export function createTickets(ttlMs = 600_000, now = Date.now): Tickets {
  const live = new Map<string, number>();
  return {
    issue() {
      for (const [ticket, expires] of live) if (expires <= now()) live.delete(ticket);
      const ticket = randomBytes(32).toString('base64url');
      const expires = now() + ttlMs;
      live.set(ticket, expires);
      return { ticket, expiresAt: new Date(expires).toISOString() };
    },
    take(ticket) {
      const expires = live.get(ticket);
      live.delete(ticket);
      return expires !== undefined && expires > now();
    }
  };
}
