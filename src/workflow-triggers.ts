import { CronExpressionParser } from 'cron-parser';
import { publicationLease, publishWorkflowRun } from './queue-publication';
import type { Env } from './types';

function cronExpression(trigger: unknown, depth = 0): string | null {
  if (depth > 6 || trigger == null) return null;
  if (typeof trigger === 'string') return /^(@(?:hourly|daily|weekly|monthly)|(?:\S+\s+){4,5}\S+)$/.test(trigger.trim()) ? trigger.trim() : null;
  if (Array.isArray(trigger)) for (const entry of trigger.slice(0, 50)) { const found = cronExpression(entry, depth + 1); if (found) return found; }
  if (typeof trigger === 'object') for (const [key, value] of Object.entries(trigger as Record<string, unknown>)) {
    if (/^(cron|cronExpression|schedule|pattern)$/i.test(key)) { const found = cronExpression(value, depth + 1); if (found) return found; }
    if (/^(settings|config|trigger)$/i.test(key)) { const found = cronExpression(value, depth + 1); if (found) return found; }
  }
  return null;
}

async function runId(workflowId: string, minute: number): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`schedule:${workflowId}:${minute}`));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

export async function dispatchScheduledWorkflows(env: Env, scheduledTime: number): Promise<{ queued: number; invalid: number }> {
  if (!env.CRM_DB || !env.JOBS_QUEUE) return { queued: 0, invalid: 0 };
  const versions = await env.CRM_DB.prepare("SELECT v.id as versionId,v.workflow_id as workflowId,v.workspace_id as workspaceId,v.trigger_json as triggerJson,v.steps_json as stepsJson,v.edges_json as edgesJson,w.created_by as createdBy FROM native_workflow_versions v JOIN native_workflows w ON w.id=v.workflow_id AND w.workspace_id=v.workspace_id WHERE v.status='ACTIVE' AND w.status='active'").bind().all<{versionId:string;workflowId:string;workspaceId:string;triggerJson:string|null;stepsJson:string;edgesJson:string;createdBy:string}>();
  const minute = Math.floor(scheduledTime / 60_000) * 60_000;
  let queued = 0; let invalid = 0;
  for (const version of versions.results) {
    let expression: string | null = null;
    try { expression = cronExpression(version.triggerJson ? JSON.parse(version.triggerJson) : null); } catch { invalid += 1; continue; }
    if (!expression) continue;
    try {
      const previous = CronExpressionParser.parse(expression, { currentDate: new Date(minute + 59_999), tz: 'UTC' }).prev().getTime();
      if (previous < minute || previous >= minute + 60_000) continue;
    } catch { invalid += 1; continue; }
    const id = await runId(version.workflowId, minute); const now = new Date(scheduledTime).toISOString();
    const definition=JSON.stringify({trigger:version.triggerJson?JSON.parse(version.triggerJson):null,steps:JSON.parse(version.stepsJson),edges:JSON.parse(version.edgesJson)});const inserted = await env.CRM_DB.prepare("INSERT OR IGNORE INTO native_workflow_runs (id,workflow_id,workspace_id,status,input_json,created_by,created_at,updated_at,workflow_version_id,definition_json,publication_state,publication_lease_until) VALUES (?,?,?,'queued',?,?,?,?,?,?,'pending',?)")
      .bind(id, version.workflowId, version.workspaceId, JSON.stringify({ trigger: { type: 'schedule', scheduledTime: minute, workflowVersionId: version.versionId } }), version.createdBy, now, now,version.versionId,definition,publicationLease(new Date(scheduledTime))).run();
    if (Number(inserted.meta?.changes ?? 0) !== 1) continue;
    try {
      await publishWorkflowRun(env, { id, workflowId: version.workflowId, workspaceId: version.workspaceId, actorSubject: version.createdBy, createdAt: now, generation: 0 }, new Date(scheduledTime));
      queued += 1;
    } catch (error) {
      // The run keeps its publication intent for the reconciler; other workflows due this minute still get theirs.
      console.error('scheduled workflow publication failed', id, error instanceof Error ? error.message : String(error));
    }
  }
  return { queued, invalid };
}
