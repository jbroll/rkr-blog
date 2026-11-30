import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTickets } from '../../src/mcp/tickets.ts';

test('take succeeds once', () => {
  const tickets = createTickets();
  const { ticket } = tickets.issue();
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(tickets.take(ticket), true);
  assert.equal(tickets.take(ticket), false);
});

test('expired ticket is refused', () => {
  let now = 1_000;
  const tickets = createTickets(100, () => now);
  const { ticket, expiresAt } = tickets.issue();
  const other = tickets.issue().ticket;
  assert.equal(expiresAt, new Date(1_100).toISOString());
  now = 1_100;
  assert.equal(tickets.take(ticket), false);
  tickets.issue();
  assert.equal(tickets.take(other), false);
});

test('unknown ticket is refused', () => {
  assert.equal(createTickets().take('nope'), false);
});
