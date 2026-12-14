import { compatibilityId } from './compatibility-id';
import { publicationLease, publishAiChat, publishStored, reclaimAiChat } from './queue-publication';
import type { Env } from './types';

export const aiChatModel = (env: Env) => env.AI_MODEL || '@cf/meta/llama-3.1-8b-instruct-fast';
export const assistantMessageId = (workspaceId: string, threadId: string, messageId: string) => compatibilityId(`ai-assistant:${workspaceId}:${threadId}:${messageId}`);

type Status = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
type Execution = { id: string; threadId: string; actorSubject: string; status: Status; generation: number; createdAt: string };
export type ChatSend = { workspaceId: string; threadId: string; messageId: string; actorSubject: string; text: string; dailyLimit: number; provenance: Record<string, unknown> };

const readExecution = (env: Env, workspaceId: string, messageId: string) => env.CRM_DB!.prepare('SELECT id,thread_id as threadId,actor_subject as actorSubject,status,publication_generation as generation,created_at as createdAt FROM ai_chat_executions WHERE workspace_id=? AND message_id=?').bind(workspaceId, messageId).first<Execution>();
const INSERT_EXECUTION = "INSERT OR IGNORE INTO ai_chat_executions (id,workspace_id,thread_id,message_id,actor_subject,status,model,input_characters,provenance_json,created_at,updated_at,publication_state,publication_lease_until,publication_generation) SELECT ?,m.workspace_id,m.thread_id,m.id,?,'queued',?,?,?,?,?,'pending',?,? FROM ai_chat_messages m";

/** Stores a chat message with its quota charge and execution, or nothing, then queues its job. Sending
 * the same message again never charges twice: it reports the execution, and restores a missing one. */
export async function sendAiChat(env: Env, input: ChatSend): Promise<Status | 'conflict' | 'quota' | 'thread-gone'> {
  const { workspaceId, threadId, messageId, actorSubject, text } = input;
  const db = env.CRM_DB!; const started = new Date(); const now = started.toISOString(); const day = now.slice(0, 10); const id = crypto.randomUUID();
  const execution = (executionId: string, generation: number) => [executionId, actorSubject, aiChatModel(env), text.length, JSON.stringify(input.provenance), now, now, publicationLease(started), generation];
  const isNew = ' WHERE EXISTS (SELECT 1 FROM ai_chat_executions WHERE id=?)';
  const [, created] = await db.batch([
    // A cancelled execution outlives its deleted message; that id must not be used again.
    db.prepare("INSERT OR IGNORE INTO ai_chat_messages (id,thread_id,workspace_id,role,content,created_at) SELECT ?,t.id,t.workspace_id,'user',?,? FROM ai_chat_threads t WHERE t.id=? AND t.workspace_id=? AND t.status='active' AND NOT EXISTS (SELECT 1 FROM ai_chat_executions WHERE workspace_id=? AND message_id=?) AND COALESCE((SELECT requests FROM ai_daily_usage WHERE workspace_id=? AND usage_date=?),0)<?")
      .bind(messageId, text, now, threadId, workspaceId, workspaceId, messageId, workspaceId, day, input.dailyLimit),
    // Only for the message stored just above; everything after depends on this row.
    db.prepare(`${INSERT_EXECUTION} WHERE m.id=? AND m.workspace_id=? AND m.thread_id=? AND m.role='user' AND m.content=? AND m.created_at=?`).bind(...execution(id, 0), messageId, workspaceId, threadId, text, now),
    db.prepare(`INSERT INTO ai_daily_usage (workspace_id,usage_date,requests,input_characters,updated_at) SELECT ?,?,1,?,?${isNew} ON CONFLICT(workspace_id,usage_date) DO UPDATE SET requests=requests+1,input_characters=input_characters+excluded.input_characters,updated_at=excluded.updated_at`).bind(workspaceId, day, text.length, now, id),
    db.prepare('UPDATE ai_chat_threads SET updated_at=? WHERE workspace_id=? AND id=? AND EXISTS (SELECT 1 FROM ai_chat_executions WHERE id=?)').bind(now, workspaceId, threadId, id),
  ]);
  const publication = { id, workspaceId, threadId, messageId, actorSubject, createdAt: now, generation: 0 };
  if (Number(created.meta?.changes ?? 0) === 1) { await publishStored(id, () => publishAiChat(env, publication, started)); return 'queued'; }

  const stored = await db.prepare('SELECT workspace_id as workspaceId,thread_id as threadId,role,content FROM ai_chat_messages WHERE id=?').bind(messageId).first<{ workspaceId: string; threadId: string; role: string; content: string }>();
  if (stored && (stored.workspaceId !== workspaceId || stored.threadId !== threadId || stored.role !== 'user' || stored.content !== text)) return 'conflict';
  let current = await readExecution(env, workspaceId, messageId);
  if (current && current.threadId !== threadId) return 'conflict';
  if (!current && !stored) return await db.prepare("SELECT 1 FROM ai_chat_threads WHERE id=? AND workspace_id=? AND status='active'").bind(threadId, workspaceId).first() ? 'quota' : 'thread-gone';
  if (!current) {
    if (await db.prepare('SELECT 1 FROM ai_chat_messages WHERE id=? AND workspace_id=?').bind(await assistantMessageId(workspaceId, threadId, messageId), workspaceId).first()) return 'completed';
    // An older Worker stored the message and stopped. Generation 1 retires any job it may still have sent.
    const inserted = await db.prepare(`${INSERT_EXECUTION} WHERE m.id=? AND m.workspace_id=?`).bind(...execution(id, 1), messageId, workspaceId).run();
    if (Number(inserted.meta?.changes ?? 0) === 1) { await publishStored(id, () => publishAiChat(env, { ...publication, generation: 1 }, started)); return 'queued'; }
    current = await readExecution(env, workspaceId, messageId);
    if (!current) return 'cancelled'; // deleted meanwhile
  }
  if (current.status === 'queued') {
    const found = current; const generation = await reclaimAiChat(env, found.id, workspaceId, found.generation, started);
    if (generation === null) return (await readExecution(env, workspaceId, messageId))?.status ?? 'cancelled';
    await publishStored(found.id, () => publishAiChat(env, { ...found, workspaceId, messageId, generation }, started));
  }
  return current.status;
}

/** A reply that failed, or that failed once and waits for its automatic retry. */
const FAILED = "(status='failed' OR (status='queued' AND failure_code IS NOT NULL))";
/** Queues the thread's latest failed reply again, as a new generation: jobs of earlier ones no longer run. */
export async function retryAiChat(env: Env, workspaceId: string, threadId: string): Promise<{ messageId: string } | 'not-found' | 'conflict'> {
  const failed = await env.CRM_DB!.prepare(`SELECT id,message_id as messageId,actor_subject as actorSubject,publication_generation as generation FROM ai_chat_executions WHERE workspace_id=? AND thread_id=? AND ${FAILED} ORDER BY updated_at DESC LIMIT 1`).bind(workspaceId, threadId).first<{ id: string; messageId: string; actorSubject: string; generation: number }>();
  if (!failed) return 'not-found';
  const started = new Date(); const now = started.toISOString(); const generation = failed.generation + 1;
  const changed = await env.CRM_DB!.prepare(`UPDATE ai_chat_executions SET status='queued',failure_code=NULL,failure_message=NULL,completed_at=NULL,updated_at=?,publication_generation=?,publication_state='pending',publication_lease_until=? WHERE id=? AND workspace_id=? AND ${FAILED} AND publication_generation=?`).bind(now, generation, publicationLease(started), failed.id, workspaceId, failed.generation).run();
  if (Number(changed.meta?.changes ?? 0) !== 1) return 'conflict';
  await publishStored(failed.id, () => publishAiChat(env, { ...failed, workspaceId, threadId, createdAt: now, generation }, started));
  return { messageId: failed.messageId };
}

/** Deletes a message whose reply has not started. Once a job has claimed it, the message stays. */
export async function deleteQueuedAiChat(env: Env, workspaceId: string, messageId: string): Promise<boolean> {
  const now = new Date().toISOString();
  const [, removed] = await env.CRM_DB!.batch([
    env.CRM_DB!.prepare("UPDATE ai_chat_executions SET status='cancelled',failure_code='USER_CANCELLED',updated_at=?,completed_at=? WHERE workspace_id=? AND message_id=? AND status='queued'").bind(now, now, workspaceId, messageId),
    env.CRM_DB!.prepare("DELETE FROM ai_chat_messages WHERE workspace_id=? AND id=? AND role='user' AND EXISTS (SELECT 1 FROM ai_chat_executions WHERE workspace_id=? AND message_id=? AND status='cancelled' AND completed_at=?)").bind(workspaceId, messageId, workspaceId, messageId, now),
  ]);
  return Number(removed.meta?.changes ?? 0) === 1;
}
