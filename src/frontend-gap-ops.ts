import type { Env } from './types';
import { crmCommands } from './crm-metadata';

type Row = Record<string, any>;
type Member = { role: string };
const json = (data: Row) => Response.json({ data });
const fail = (message: string, status: number, code: string) => Response.json({ errors: [{ message, extensions: { code } }] }, { status });
const admin = (member: Member) => member.role === 'owner' || member.role === 'admin';
const input = (vars: Row): Row => vars.input && typeof vars.input === 'object' ? vars.input : {};
const COMMAND_OVERRIDE = 'crm.command-menu-item:';
const COMMAND_FIELDS = ['label', 'shortLabel', 'icon', 'position', 'isPinned', 'hotKeys', 'isActive'];

/** Command menu items with this workspace's Settings edits applied. */
export async function commandMenuItems(env: Env, workspaceId: string): Promise<Row[]> {
  const defaults = await crmCommands(workspaceId, Boolean(env.CRM_EMAIL && env.CRM_EMAIL_FROM));
  const rows = await env.CRM_DB!.prepare('SELECT setting_key, value_json FROM workspace_settings WHERE workspace_id = ? AND setting_key LIKE ?').bind(workspaceId, `${COMMAND_OVERRIDE}%`).all<{ setting_key: string; value_json: string }>();
  const overrides = new Map(rows.results.map(row => { try { return [row.setting_key.slice(COMMAND_OVERRIDE.length), JSON.parse(row.value_json) as Row] as const; } catch { return [row.setting_key, {}] as const; } }));
  return defaults.map(item => ({ ...item, ...overrides.get(item.id) }));
}

/** Frontend operations that were unrouted or answered under the wrong root key. Shapes follow
 * the bundle's own selection sets. Caller has authorized workspace membership. */
export async function frontendGapOps(op: string, vars: Row, env: Env, workspaceId: string, member: Member): Promise<Response | null> {
  const db = env.CRM_DB!;
  switch (op) {
    case 'GetInviteSuggestions': return json({ getInviteSuggestions: [] });
    case 'GetWorkspaceInvitations': {
      const rows = await db.prepare("SELECT id, email, role, expires_at FROM workspace_invitations WHERE workspace_id = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 200").bind(workspaceId, new Date().toISOString()).all<Row>();
      return json({ findWorkspaceInvitations: rows.results.map(row => ({ __typename: 'WorkspaceInvitation', id: row.id, email: row.email, roleId: row.role, expiresAt: row.expires_at })) });
    }
    case 'GetApprovedAccessDomains': {
      const rows = await db.prepare('SELECT id, domain, created_at FROM approved_access_domains WHERE workspace_id = ? ORDER BY created_at DESC').bind(workspaceId).all<Row>();
      return json({ getApprovedAccessDomains: rows.results.map(row => ({ __typename: 'ApprovedAccessDomain', id: row.id, domain: row.domain, createdAt: row.created_at, isValidated: false })) });
    }
    case 'DeleteApprovedAccessDomain': {
      if (!admin(member)) return fail('admin access required', 403, 'FORBIDDEN');
      const changed = await db.prepare('DELETE FROM approved_access_domains WHERE workspace_id = ? AND id = ?').bind(workspaceId, String(input(vars).id ?? '')).run();
      if (Number(changed.meta?.changes ?? 0) !== 1) return fail('approved access domain not found', 404, 'NOT_FOUND');
      return json({ deleteApprovedAccessDomain: true });
    }
    // No AI agents exist in this deployment (Settings › AI is hidden); reads are empty, writes 404.
    case 'FindManyAgents': return json({ findManyAgents: [] });
    case 'FindOneAgent': case 'UpdateOneAgent': case 'DeleteOneAgent': return fail('Agent not found', 404, 'NOT_FOUND');
    case 'GetAdminChatThreads': case 'GetAdminWorkspaceChatThreads': case 'GetAdminChatThreadMessages': {
      if (!admin(member)) return fail('admin access required', 403, 'FORBIDDEN');
      const thread = (row: Row, messageCount: number) => ({ __typename: 'AdminChatThread', id: row.id, title: row.title ?? null, totalInputTokens: 0, totalOutputTokens: 0, conversationSize: messageCount, messageCount, createdAt: row.created_at, updatedAt: row.updated_at });
      const count = async (threadId: string) => Number((await db.prepare('SELECT COUNT(*) AS n FROM ai_chat_messages WHERE workspace_id = ? AND thread_id = ?').bind(workspaceId, threadId).first<{ n: number }>())?.n ?? 0);
      if (op === 'GetAdminChatThreadMessages') {
        const row = await db.prepare('SELECT * FROM ai_chat_threads WHERE workspace_id = ? AND id = ?').bind(workspaceId, String(vars.threadId ?? '')).first<Row>();
        if (!row) return fail('Chat thread not found', 404, 'NOT_FOUND');
        const messages = await db.prepare('SELECT id, role, content, created_at FROM ai_chat_messages WHERE workspace_id = ? AND thread_id = ? ORDER BY created_at').bind(workspaceId, row.id).all<Row>();
        return json({ getAdminChatThreadMessages: { thread: thread(row, messages.results.length), messages: messages.results.map(message => ({ __typename: 'AdminChatMessage', id: message.id, role: message.role, isHidden: false, createdAt: message.created_at,
          parts: [{ __typename: 'AdminChatMessagePart', type: 'text', orderIndex: 0, textContent: message.content, reasoningContent: null, toolName: null, toolCallId: null, toolInput: null, toolOutput: null, state: null, errorMessage: null }] })) } });
      }
      const limit = Math.min(100, Math.max(1, Number(vars.limit ?? 50) || 50)); const offset = Math.max(0, Number(vars.offset ?? 0) || 0);
      const rows = await db.prepare('SELECT t.*, u.email FROM ai_chat_threads t LEFT JOIN native_users u ON u.id = REPLACE(t.created_by, \'user:\', \'\') WHERE t.workspace_id = ? ORDER BY t.updated_at DESC LIMIT ? OFFSET ?').bind(workspaceId, limit + 1, offset).all<Row>();
      const page = await Promise.all(rows.results.slice(0, limit).map(async row => ({ row, messages: await count(row.id) })));
      if (op === 'GetAdminWorkspaceChatThreads') return json({ getAdminWorkspaceChatThreads: page.map(({ row, messages }) => thread(row, messages)) });
      const total = Number((await db.prepare('SELECT COUNT(*) AS n FROM ai_chat_threads WHERE workspace_id = ?').bind(workspaceId).first<{ n: number }>())?.n ?? 0);
      return json({ getAdminChatThreads: { totalCount: total, hasMore: rows.results.length > limit, threads: page.map(({ row, messages }) => ({ __typename: 'AdminChatThreadSummary', id: row.id, title: row.title ?? null, workspaceId, workspaceDisplayName: null,
        userWorkspaceId: null, userEmail: row.email ?? null, userFirstName: null, userLastName: null, messageCount: messages, userReplyCount: 0, hasError: false, isOnboardingThread: false, deletedAt: null, createdAt: row.created_at, updatedAt: row.updated_at })) } });
    }
    case 'GetQueueJobs': {
      if (!admin(member)) return fail('admin access required', 403, 'FORBIDDEN');
      const limit = Math.min(100, Math.max(1, Number(vars.limit ?? 50) || 50)); const offset = Math.max(0, Number(vars.offset ?? 0) || 0);
      const scope = "FROM job_failures WHERE json_valid(job_json) AND json_extract(job_json, '$.data.workspaceId') = ?";
      const rows = await env.OPS_DB.prepare(`SELECT id, job_name, status, reason, delivery_count, first_seen_at, last_seen_at ${scope} ORDER BY last_seen_at DESC LIMIT ? OFFSET ?`).bind(workspaceId, limit, offset).all<Row>();
      const total = Number((await env.OPS_DB.prepare(`SELECT COUNT(*) AS n ${scope}`).bind(workspaceId).first<{ n: number }>())?.n ?? 0);
      return json({ getQueueJobs: { count: rows.results.length, totalCount: total, hasMore: offset + rows.results.length < total, retentionConfig: null,
        jobs: rows.results.map(row => ({ __typename: 'QueueJob', id: row.id, name: row.job_name, data: null, state: 'FAILED', timestamp: Date.parse(row.first_seen_at) || null, failedReason: row.reason,
          processedOn: null, finishedOn: Date.parse(row.last_seen_at) || null, attemptsMade: row.delivery_count, returnValue: null, logs: [], stackTrace: [] })) } });
    }
    // No mail or calendar sync runs here, so timelines are empty (not an error).
    case 'GetTimelineThreadsFromObjectRecord': return json({ getTimelineThreadsFromObjectRecord: { __typename: 'TimelineThreadsWithTotal', totalNumberOfThreads: 0, relatedPersonIds: [], timelineThreads: [] } });
    case 'GetTimelineCalendarEventsFromObjectRecord': return json({ getTimelineCalendarEventsFromObjectRecord: { __typename: 'TimelineCalendarEventsWithTotal', totalNumberOfCalendarEvents: 0, relatedPersonIds: [], timelineCalendarEvents: [] } });
    // The guided setup agent isn't available; the frontend skips it on UNAVAILABLE.
    case 'StartWorkspaceSetupChat': return json({ startWorkspaceSetupChat: { __typename: 'StartWorkspaceSetupChatResult', outcome: 'UNAVAILABLE', thread: null } });
    case 'UnsubscribeTopics': {
      const rows = await db.prepare('SELECT id, name, description FROM native_unsubscribe_topics WHERE workspace_id = ? AND active = 1 ORDER BY updated_at DESC LIMIT 200').bind(workspaceId).all<Row>();
      return json({ unsubscribeTopics: rows.results.map(row => ({ __typename: 'UnsubscribeTopic', ...row, visibility: 'PUBLIC' })) });
    }
    case 'UpdateUnsubscribeTopic': {
      if (!admin(member)) return fail('admin access required', 403, 'FORBIDDEN');
      const values = input(vars); const id = String(values.id ?? '');
      const name = typeof values.name === 'string' && values.name.trim() ? values.name.trim().slice(0, 160) : null;
      const description = typeof values.description === 'string' ? values.description.slice(0, 1000) : null;
      const changed = await db.prepare('UPDATE native_unsubscribe_topics SET name = COALESCE(?, name), description = COALESCE(?, description), updated_at = ? WHERE workspace_id = ? AND id = ? AND active = 1').bind(name, description, new Date().toISOString(), workspaceId, id).run();
      if (Number(changed.meta?.changes ?? 0) !== 1) return fail('unsubscribe topic not found', 404, 'NOT_FOUND');
      const row = await db.prepare('SELECT id, name, description FROM native_unsubscribe_topics WHERE workspace_id = ? AND id = ?').bind(workspaceId, id).first<Row>();
      return json({ updateUnsubscribeTopic: { __typename: 'UnsubscribeTopic', ...row, visibility: 'PUBLIC' } });
    }
    case 'MessageSuppressions': return json({ messageSuppressions: { __typename: 'MessageSuppressionConnection', records: [], totalCount: 0 } });
    case 'CancelMessageCampaign': {
      if (!admin(member)) return fail('admin access required', 403, 'FORBIDDEN');
      const id = String(input(vars).campaignId ?? input(vars).id ?? '');
      const changed = await db.prepare("UPDATE native_message_campaigns SET status = 'cancelled', updated_at = ? WHERE workspace_id = ? AND id = ? AND status NOT IN ('cancelled','deleted')").bind(new Date().toISOString(), workspaceId, id).run();
      if (Number(changed.meta?.changes ?? 0) !== 1) return fail('message campaign not found', 404, 'NOT_FOUND');
      // Campaign sending is disabled here, so nothing was queued to cancel.
      return json({ cancelMessageCampaign: { __typename: 'CancelMessageCampaignResult', campaignId: id, canceledMessageCount: 0 } });
    }
    case 'UpdateCommandMenuItem': case 'ResetCommandMenuItem': {
      if (!admin(member)) return fail('admin access required', 403, 'FORBIDDEN');
      const id = String(op === 'ResetCommandMenuItem' ? vars.id ?? '' : input(vars).id ?? '');
      if (!(await crmCommands(workspaceId, Boolean(env.CRM_EMAIL && env.CRM_EMAIL_FROM))).some(item => item.id === id)) return fail('Command menu item not found', 404, 'NOT_FOUND');
      const key = `${COMMAND_OVERRIDE}${id}`;
      if (op === 'ResetCommandMenuItem') await db.prepare('DELETE FROM workspace_settings WHERE workspace_id = ? AND setting_key = ?').bind(workspaceId, key).run();
      else {
        const current = (await commandMenuItems(env, workspaceId)).find(item => item.id === id)!;
        const changes = Object.fromEntries(Object.entries(input(vars)).filter(([field]) => COMMAND_FIELDS.includes(field)));
        const override = Object.fromEntries(COMMAND_FIELDS.filter(field => field in changes || field in current).map(field => [field, field in changes ? changes[field] : current[field]]));
        await db.prepare('INSERT INTO workspace_settings (workspace_id, setting_key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at').bind(workspaceId, key, JSON.stringify(override), new Date().toISOString(), 'settings').run();
      }
      const item = (await commandMenuItems(env, workspaceId)).find(entry => entry.id === id);
      return json({ [op === 'ResetCommandMenuItem' ? 'resetCommandMenuItem' : 'updateCommandMenuItem']: item });
    }
  }
  return null;
}
