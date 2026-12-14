import type { CloudflareTwentyJob, Env } from './types';

const INTERVAL_MS = 15 * 60_000;
const LEASE_MS = 2 * 60_000;
const RETRY_MS = 60_000;

/** Include this statement in the same batch that creates an OAuth connection. */
export function providerSyncIntent(env: Env, workspaceId: string, accountId: string, now = new Date()) {
  const at = now.toISOString();
  return env.CRM_DB!.prepare(`INSERT INTO provider_sync_dispatch (workspace_id,account_id,next_due_at,updated_at)
    VALUES (?,?,?,?) ON CONFLICT(workspace_id,account_id) DO UPDATE SET
    next_due_at=MIN(provider_sync_dispatch.next_due_at,excluded.next_due_at),updated_at=excluded.updated_at`)
    .bind(workspaceId, accountId, at, at);
}

/** Continuations schedule another bounded pass without making an untracked queue send. */
export async function requestProviderSync(env: Env, workspaceId: string, accountId: string, now = new Date()) {
  await providerSyncIntent(env, workspaceId, accountId, now).run();
}

type Due = { workspaceId: string; accountId: string; dispatchId: string | null };

/** One cron pass sends at most 20 jobs. A stable dispatch id makes uncertain sends deduplicable.
 * This lease protects queue publication; the sync executor separately serializes cursor updates.
 */
export async function dispatchDueProviderSync(env: Env, now = new Date(), accountId?: string) {
  if (!env.CRM_DB || !env.JOBS_QUEUE) return { queued: 0, failed: 0, unavailable: true };
  const at = now.toISOString();
  // Backfill existing consented connections only; configuration alone never creates an import.
  await env.CRM_DB.prepare(`INSERT INTO provider_sync_dispatch (workspace_id,account_id,next_due_at,updated_at)
    SELECT a.workspace_id,a.id,?,? FROM integration_accounts a
    JOIN integration_credentials c ON c.account_id=a.id AND c.workspace_id=a.workspace_id
    WHERE a.status='connected' AND a.account_type IN ('google','microsoft')
      AND NOT EXISTS (SELECT 1 FROM provider_sync_dispatch d WHERE d.workspace_id=a.workspace_id AND d.account_id=a.id)
    ORDER BY a.updated_at LIMIT 20 ON CONFLICT(workspace_id,account_id) DO NOTHING`).bind(at, at).run();
  const rows = await env.CRM_DB.prepare(`SELECT d.workspace_id AS workspaceId,d.account_id AS accountId,d.dispatch_id AS dispatchId
    FROM provider_sync_dispatch d JOIN integration_accounts a ON a.id=d.account_id AND a.workspace_id=d.workspace_id
    JOIN integration_credentials c ON c.account_id=a.id AND c.workspace_id=a.workspace_id
    WHERE a.status='connected' AND (d.next_due_at<=? OR (d.dispatch_id IS NOT NULL AND d.lease_until<=?)) AND (d.lease_until IS NULL OR d.lease_until<=?)
      AND (? IS NULL OR d.account_id=?) ORDER BY d.next_due_at,d.account_id LIMIT 20`)
    .bind(at, at, at, accountId ?? null, accountId ?? null).all<Due>();
  let queued = 0, failed = 0;
  for (const row of rows.results) {
    const lease = crypto.randomUUID(), id = row.dispatchId ?? crypto.randomUUID();
    const claimed = await env.CRM_DB.prepare(`UPDATE provider_sync_dispatch SET dispatch_id=?,lease_token=?,lease_until=?,
      next_due_at=?,updated_at=? WHERE workspace_id=? AND account_id=? AND (next_due_at<=? OR (dispatch_id IS NOT NULL AND lease_until<=?))
      AND (lease_until IS NULL OR lease_until<=?)`)
      .bind(id, lease, new Date(now.getTime() + LEASE_MS).toISOString(), new Date(now.getTime() + INTERVAL_MS).toISOString(), at, row.workspaceId, row.accountId, at, at, at).run();
    if (Number(claimed.meta?.changes ?? 0) !== 1) continue;
    const job: CloudflareTwentyJob = { schemaVersion: 1, id, queueName: 'twenty-jobs', jobName: 'provider.sync',
      data: { workspaceId: row.workspaceId, accountId: row.accountId }, createdAt: at, retryLimit: 5, priority: 0,
      dedupeKey: `provider-sync-dispatch:${row.workspaceId}:${row.accountId}:${id}`, retainDedupe: true };
    try {
      await env.JOBS_QUEUE.send(job);
      // Do not move next_due_at here: an executor may already have requested a continuation.
      await env.CRM_DB.prepare(`UPDATE provider_sync_dispatch SET dispatch_id=NULL,lease_token=NULL,lease_until=NULL,
        last_queued_at=?,last_error=NULL,updated_at=? WHERE workspace_id=? AND account_id=? AND lease_token=?`)
        .bind(at, at, row.workspaceId, row.accountId, lease).run();
      queued++;
    } catch {
      // Keep the same dispatch id even if send succeeded but acknowledgement storage failed.
      await env.CRM_DB.prepare(`UPDATE provider_sync_dispatch SET lease_token=NULL,lease_until=NULL,next_due_at=MIN(next_due_at,?),
        last_error='queue_dispatch_failed',updated_at=? WHERE workspace_id=? AND account_id=? AND lease_token=?`)
        .bind(new Date(now.getTime() + RETRY_MS).toISOString(), at, row.workspaceId, row.accountId, lease).run();
      failed++;
    }
  }
  return { queued, failed, unavailable: false };
}
