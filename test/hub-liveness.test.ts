import { afterEach, beforeEach, expect, it } from 'vitest';
import { hubLinkAllows } from '../src/hub-sso';
import { crmHarness } from './helpers/crm-harness';

// Codex audit P2 #1: a hub RPC blip must not revoke CRM sessions. Only a definitive
// "session not active" answer from the hub revokes; an error fails this request only.
let h: ReturnType<typeof crmHarness>;
let answers: (boolean | Error)[];
let calls: number;
const env = () => ({ ...h.env, HUB_REQUIRED: 'true', HUB: { sessionActive: async () => { calls += 1; const next = answers.shift(); if (next instanceof Error) throw next; return next ?? true; } } }) as never;
const revokedAt = (id: string) => (h.db.prepare('SELECT revoked_at FROM native_sessions WHERE id = ?').get(id) as { revoked_at: string | null }).revoked_at;
let seq = 0;
const linked = () => {
  const id = h.sessions.member; const hub = `ses_blip_${++seq}`; // a fresh hub id per test sidesteps the liveness cache
  h.db.prepare('INSERT INTO hub_session_links (native_session_id,hub_session_id,created_at) VALUES (?,?,?)').run(id, hub, h.now);
  return id;
};
beforeEach(() => { h = crmHarness(); answers = []; calls = 0; });
afterEach(() => h.db.close());

it('retries a failed hub call once and keeps the session when the hub then answers live', async () => {
  const id = linked(); answers = [new Error('hub unreachable'), true];
  expect(await hubLinkAllows(env(), id)).toBe(true);
  expect(calls).toBe(2);
  expect(revokedAt(id)).toBeNull();
});

it('fails the request but does not revoke when the hub stays unreachable', async () => {
  const id = linked(); answers = [new Error('hub unreachable'), new Error('hub unreachable')];
  expect(await hubLinkAllows(env(), id)).toBe(false);
  expect(revokedAt(id)).toBeNull();
  answers = [true];
  expect(await hubLinkAllows(env(), id)).toBe(true);
});

it('revokes only on a definitive inactive answer', async () => {
  const id = linked(); answers = [false];
  expect(await hubLinkAllows(env(), id)).toBe(false);
  expect(revokedAt(id)).not.toBeNull();
});
