import { compatibilityId } from './compatibility-id';
import { importedRowsState, importErrorKey, importErrorPrefix, importRowRefusal, mapImportRecord, recordChunkErrors, writeImportRecord, type CrmImportType, type ImportMapping } from './crm-import';
import type { Env } from './types';

export interface ImportBatch {
  runId: string | null; batchId: string | null; objectType: CrmImportType; records: Record<string, unknown>[];
  mapping: ImportMapping; cursor: string | null; total: number | null; done: boolean; resume: boolean;
}
type Receipt = { fingerprint: string; result: string | null; base: number | null; commitId: string | null; createdAt: string; unnamed: string | null };
type Result = { processed: number; failed: number; errors: { index: number; message: string }[]; written?: { ids: string[]; state: string } };

/** A batch that names no run is a retry of the same one sent before for this long. */
const UNNAMED_RETRY_MS = 60 * 60_000;
const refuse = (error: string) => Response.json({ error }, { status: 409 });

/**
 * Imports one batch of records and counts it once, however often it is sent.
 *
 * A batch is identified inside its run by the client's batchId, or else by its cursor, or else by its whole
 * payload (type, mapping, records, total, done). Two batches under one batchId or cursor are the same batch: the
 * second answer says `replayed`, or 409 if the content differs and the first was counted.
 * A batch without a runId joins the run of the same one sent in the last hour, unless a record that one wrote
 * was edited or deleted since: then it is sent again on purpose and starts a run of its own.
 *
 * The receipt is written first and gets its result in the transaction that moves the run's counters. Until
 * then a retry writes the same rows again under the same IDs, so an interrupted batch resumes without
 * duplicates and of two concurrent copies only one is counted. Until then, too, a batch may be corrected: the
 * ID of a row without one depends on its own content, so the rows beside the corrected one keep theirs. If the
 * original is still running it loses its place: only the content the receipt names is counted.
 *
 * Nothing here reopens a run that was completed, nor a cancelled one unless the request says `resume`.
 */
export async function importCrmBatch(env: Env, workspaceId: string, batch: ImportBatch): Promise<Response> {
  const db = env.CRM_DB!, now = new Date().toISOString();
  const { batchId, cursor, done, mapping, objectType, records, total } = batch;
  const fingerprint = await compatibilityId(`import-batch:${JSON.stringify([objectType, mapping, records, cursor, total, done])}`);
  const contentKey = `content:${fingerprint}`, batchKey = batchId ? `id:${batchId}` : cursor !== null ? `cursor:${cursor}` : contentKey, named = batchId ? 'batchId' : 'cursor';
  // A batch without records counts nothing: it may close or reopen the run as often as it is sent.
  const tracked = records.length > 0 || batchId !== null;
  let runId = batch.runId ?? crypto.randomUUID(), index: number | undefined;
  try {
    if (!batch.runId && tracked) {
      const unnamed = await compatibilityId(`import-unnamed:${batchId ? batchKey : contentKey}`), since = new Date(Date.now() - UNNAMED_RETRY_MS).toISOString();
      const newest = () => db.prepare('SELECT rowid as position,run_id as runId,payload_fingerprint as fingerprint,result_json as result FROM import_batches WHERE workspace_id=? AND unnamed_key=? AND created_at>? ORDER BY rowid DESC LIMIT 1').bind(workspaceId, unnamed, since).first<{ position: number; runId: string; fingerprint: string; result: string | null }>();
      const last = await newest(), written = last?.result && last.fingerprint === fingerprint ? (JSON.parse(last.result) as Result).written : undefined;
      if (last && (!written || await importedRowsState(env, workspaceId, objectType, written.ids) === written.state)) runId = last.runId;
      else {
        // One statement decides and inserts, so two copies sent at once share a run.
        await db.prepare('INSERT INTO import_batches (workspace_id,run_id,batch_key,payload_fingerprint,unnamed_key,created_at) SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM import_batches WHERE workspace_id=? AND unnamed_key=? AND created_at>? AND rowid>?)').bind(workspaceId, runId, batchKey, fingerprint, unnamed, now, workspaceId, unnamed, since, last?.position ?? 0).run();
        runId = (await newest())!.runId;
      }
    }
    const run = await db.prepare('SELECT status,workspace_id as workspaceId,artifacts_cleaned_at as cleanedAt FROM migration_runs WHERE id=?').bind(runId).first<{ status: string; workspaceId: string; cleanedAt: string | null }>();
    if (run && run.workspaceId !== workspaceId) return refuse('runId is not available; use a new one');
    const resume = run?.status === 'cancelled' && batch.resume, cancelled = run?.status === 'cancelled' && !batch.resume;
    const status = async () => (await db.prepare('SELECT status FROM migration_runs WHERE id=? AND workspace_id=?').bind(runId, workspaceId).first<{ status: string }>())?.status;

    const find = () => db.prepare('SELECT payload_fingerprint as fingerprint,result_json as result,base,commit_id as commitId,created_at as createdAt,unnamed_key as unnamed FROM import_batches WHERE workspace_id=? AND run_id=? AND batch_key=?').bind(workspaceId, runId, batchKey).first<Receipt>();
    // Marks the run as running unless it has ended meanwhile. The cursor moves only when the batch is counted.
    const start = async () => Number((await db.prepare("INSERT INTO migration_runs (id,workspace_id,status,cursor,processed,failed,total,mapping_json,created_at,updated_at) VALUES (?,?,'running',NULL,0,0,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status='running',total=COALESCE(excluded.total,migration_runs.total),mapping_json=excluded.mapping_json,cancelled_at=NULL,updated_at=excluded.updated_at WHERE migration_runs.workspace_id=excluded.workspace_id AND (migration_runs.status IN ('pending','running','failed') OR migration_runs.status='cancelled' AND ?)").bind(runId, workspaceId, total, JSON.stringify(mapping), now, now, resume ? 1 : 0).run()).meta?.changes ?? 0) === 1;
    const answer = async ({ result, base }: { result: string; base: number | null }, replayed: boolean) => {
      const { processed, failed, errors } = JSON.parse(result) as Result, offset = base ?? 0, ended = await status();
      let errorObjectKey: string | null = null;
      if (errors.length && !(replayed && run?.cleanedAt)) errorObjectKey = await (async () => {
        // The first answer may have been lost before its error list was stored.
        if (replayed && await env.STORAGE.head(importErrorKey(workspaceId, runId, offset))) return importErrorKey(workspaceId, runId, offset);
        return recordChunkErrors(env, { workspaceId, importId: runId }, offset, errors.map(({ index, message }) => ({ offset: offset + index, index, message })));
      })().catch(error => { console.error('import errors were not stored', runId, String(error)); return null; });
      return Response.json({ data: { runId, batchId, replayed, status: ended === 'completed' || ended === 'cancelled' ? ended : 'running', processed, failed, cursor, errorObjectKey, /* The records are written by now, so a list that could not be stored is handed back instead. */ ...(errors.length && !errorObjectKey ? { errors } : {}) } });
    };

    let receipt = tracked ? await find() : null;
    if (tracked && !receipt && !cancelled) {
      await db.prepare('INSERT OR IGNORE INTO import_batches (workspace_id,run_id,batch_key,payload_fingerprint,created_at) VALUES (?,?,?,?,?)').bind(workspaceId, runId, batchKey, fingerprint, now).run();
      receipt = await find();
    }
    if (receipt && !receipt.result && !cancelled && receipt.fingerprint !== fingerprint) {
      await db.prepare('UPDATE import_batches SET payload_fingerprint=? WHERE workspace_id=? AND run_id=? AND batch_key=? AND payload_fingerprint=? AND result_json IS NULL').bind(fingerprint, workspaceId, runId, batchKey, receipt.fingerprint).run();
      receipt = (await find())!;
    }
    if (receipt && (receipt.result || !cancelled) && receipt.fingerprint !== fingerprint) return refuse(`${named} was already used in this run for different content; use a new one`);
    if (receipt?.result) {
      if (resume) await start();
      // The run may have been cancelled when this batch closed it, and resumed since.
      if (done) await db.prepare("UPDATE migration_runs SET status='completed',updated_at=? WHERE id=? AND workspace_id=? AND status IN ('pending','running')").bind(now, runId, workspaceId).run();
      return await answer({ result: receipt.result, base: receipt.base }, true);
    }
    if (cancelled) return refuse('import is cancelled; resume it explicitly');
    if (!await start()) {
      const ended = await status();
      if (ended === 'cancelled') return refuse('import is cancelled; resume it explicitly');
      if (ended !== 'completed') return refuse('runId is not available; use a new one');
    }

    // Without a batchId or a cursor nothing tells a corrected batch from another one that shares a row with it.
    const seen = new Map<string, number>(), ids = new Set<string>();
    const result: Result = { processed: 0, failed: 0, errors: [] };
    for (index = 0; index < records.length; index++) {
      const content = JSON.stringify(records[index]), occurrence = seen.get(content) ?? 0; seen.set(content, occurrence + 1);
      try {
        ids.add(await writeImportRecord(env, workspaceId, objectType, mapImportRecord(objectType, records[index], mapping), receipt!.createdAt, await compatibilityId(`import-row:${JSON.stringify([runId, batchKey, objectType, content, occurrence])}`)));
        result.processed++;
      } catch (error) {
        const message = importRowRefusal(error); if (message === null) throw error;
        result.failed++; result.errors.push({ index, message });
      }
    }
    index = undefined;

    // A run cancelled meanwhile counts the records too, since they are written, and stays cancelled. Only a
    // closing batch sets the status: a slower one that ends after it must not reopen the run.
    const settle = "UPDATE migration_runs SET status=CASE WHEN status='cancelled' OR NOT ? THEN status ELSE 'completed' END,cursor=CASE WHEN status IN ('cancelled','completed') THEN cursor ELSE ? END,updated_at=?";
    if (!receipt) {
      await db.prepare(`${settle} WHERE id=? AND workspace_id=?`).bind(done ? 1 : 0, cursor, now, runId, workspaceId).run();
      return await answer({ result: JSON.stringify(result), base: null }, false);
    }
    if (receipt.unnamed) result.written = { ids: [...ids], state: await importedRowsState(env, workspaceId, objectType, [...ids]) };
    const commitId = crypto.randomUUID(), key = [workspaceId, runId, batchKey];
    await db.batch([
      db.prepare('UPDATE import_batches SET result_json=?,commit_id=?,base=(SELECT processed+failed FROM migration_runs WHERE id=?) WHERE workspace_id=? AND run_id=? AND batch_key=? AND payload_fingerprint=? AND result_json IS NULL').bind(JSON.stringify(result), commitId, runId, ...key, fingerprint),
      db.prepare(`${settle},processed=processed+?,failed=failed+?,error_object_key=CASE WHEN ?>0 THEN ?||printf('%020d',processed+failed)||'.json' ELSE error_object_key END WHERE id=? AND workspace_id=? AND EXISTS (SELECT 1 FROM import_batches WHERE workspace_id=? AND run_id=? AND batch_key=? AND commit_id=?)`).bind(done ? 1 : 0, cursor, now, result.processed, result.failed, result.failed, importErrorPrefix(workspaceId, runId), runId, workspaceId, ...key, commitId),
    ]);
    const counted = (await find())!;
    if (counted.fingerprint !== fingerprint) return refuse(`this batch was replaced by a corrected one with the same ${named} and was not counted`);
    return await answer({ result: counted.result!, base: counted.base }, counted.commitId !== commitId);
  } catch (error) {
    // Not the records' fault. Nothing is marked as refused, and the same batch can be sent again.
    console.error('import batch interrupted', runId, batchKey, index, String(error));
    const id = index === undefined ? null : records[index].id, reason = String(error instanceof Error ? error.message : error).slice(0, 200);
    return Response.json({ error: `The import was interrupted${index === undefined ? '' : ` at record ${index}${typeof id === 'string' ? ` (id ${id.slice(0, 128)})` : ''}`}. Send the same batch again with runId ${runId}: it is counted once. If it keeps stopping at this record, correct the record and keep the rest as it is, with the same batchId or cursor. ${reason}`, retryable: true, runId, batchId, ...(index === undefined ? {} : { index }) }, { status: 503, headers: { 'retry-after': '5' } });
  }
}
