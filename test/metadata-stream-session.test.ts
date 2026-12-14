import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Codex audit P2 #3: the /metadata realtime stream must end once the session that opened it
// is revoked or expires (logout), not only when membership is revoked.
let h: ReturnType<typeof crmHarness>;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());

it.each([
  ['revoked', () => h.db.prepare("UPDATE native_sessions SET revoked_at = ? WHERE id = ?").run(h.now, h.sessions.member)],
  ['expired', () => h.db.prepare("UPDATE native_sessions SET expires_at = ? WHERE id = ?").run('2000-01-01T00:00:00.000Z', h.sessions.member)],
])('closes the stream once the session is %s', async (_label, end) => {
  let release!: () => void;
  const polled = new Promise<void>(resolve => { release = resolve; });
  let polls = 0;
  const env = { ...h.env, PUBSUB_DO: { idFromName: (id: string) => id, get: () => ({ poll: async () => { polls += 1; if (polls === 1) await polled; return null; } }) } } as never;
  const response = (await handleGraphql(new Request(`https://crm.example.test/metadata?workspaceId=${h.workspace}`, { headers: h.headers('member') }), env))!;
  expect(response.status).toBe(200);
  const reader = response.body!.getReader(); const decoder = new TextDecoder();
  let text = decoder.decode((await reader.read()).value);
  expect(text).toContain('event: ready');
  end(); release();
  for (let i = 0; i < 5 && !text.includes('authorization_revoked'); i++) { const chunk = await reader.read(); if (chunk.done) break; text += decoder.decode(chunk.value); }
  expect(text).toContain('event: authorization_revoked');
});
