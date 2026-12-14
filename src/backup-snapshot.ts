import { checksumHex, type RecoveryPoint } from "./backup-manifest";
import { STAGING_PREFIX, STAGING_TABLE, isSnapshotTable } from "./lib";
import type { Env } from "./types";

/** R2 wants every part but the last to be the same size, 5 MiB or more. */
const PART_BYTES = 5 * 1024 * 1024;
/** Stored bytes fetched per query. One row may exceed it; D1 caps a row at 2 MB. */
const PAGE_BYTES = 1_000_000;
/** A leftover working copy older than this belongs to a backup that died. */
const STALE_MS = 60 * 60_000;

const TABLE_LIST = "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name";
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
/** Joins SQL terms as a balanced tree: D1 limits expression depth and a table may have 100 columns. */
const joined = (terms: string[], operator: string): string => {
  if (terms.length === 1) return terms[0];
  const middle = terms.length >> 1;
  return `(${joined(terms.slice(0, middle), operator)} ${operator} ${joined(terms.slice(middle), operator)})`;
};
/** Numbers a JSON response cannot carry: integers beyond 2^53 and infinities. */
const inexact = (column: string) =>
  `(typeof(${column})='integer' AND ${column} NOT BETWEEN -9007199254740991 AND 9007199254740991 OR typeof(${column})='real' AND ${column} IN (9e999,-9e999))`;

/** Streams the artifact to R2 in parts and hashes it on the way; holds at most one part. */
class ArtifactWriter {
  bytes = 0;
  private part = new Uint8Array(PART_BYTES);
  private filled = 0;
  private parts: R2UploadedPart[] = [];
  private digest = new crypto.DigestStream("SHA-256");
  private hash = this.digest.getWriter();
  constructor(private upload: R2MultipartUpload) {}

  async write(text: string): Promise<void> {
    const data = new TextEncoder().encode(text);
    for (let read = 0; read < data.byteLength; ) {
      const piece = data.subarray(read, read + PART_BYTES - this.filled);
      this.part.set(piece, this.filled);
      this.filled += piece.byteLength;
      read += piece.byteLength;
      if (this.filled === PART_BYTES) await this.flush();
    }
  }
  private async flush(): Promise<void> {
    const data = this.part.subarray(0, this.filled);
    await this.hash.write(data);
    this.parts.push(await this.upload.uploadPart(this.parts.length + 1, data));
    this.bytes += data.byteLength;
    this.filled = 0;
  }
  async close(): Promise<string> {
    if (this.filled) await this.flush();
    await this.hash.close();
    const sha256 = checksumHex(await this.digest.digest)!;
    if (this.bytes < 128) throw new Error(`snapshot suspiciously small: ${this.bytes}B`);
    await this.upload.complete(this.parts);
    return sha256;
  }
}

async function dropStaging(session: D1DatabaseSession, stale: (startedAt: number) => boolean): Promise<void> {
  const names = (await session.prepare(TABLE_LIST).all<{ name: string }>()).results.map(({ name }) => name)
    .filter((name) => { const copy = STAGING_TABLE.exec(name); return copy && stale(Number(copy[1])); });
  if (names.length) await session.batch(names.map((name) => session.prepare(`DROP TABLE IF EXISTS ${quoted(name)}`)));
}

/**
 * Writes one database as it was at one point in time. A Worker cannot hold a whole database, and
 * reads spread over several queries would see different states, so one D1 batch (one transaction)
 * first copies every table inside D1. The copies never change, so they are then read in pages of
 * bounded size and dropped. The bookmark is the state right after that transaction.
 */
async function writeDatabase(db: D1Database, database: RecoveryPoint["database"], out: ArtifactWriter): Promise<RecoveryPoint> {
  const session = db.withSession("first-primary");
  const startedAt = Date.now();
  await dropStaging(session, (at) => at <= startedAt - STALE_MS);
  const listed = (rows: unknown[]) => (rows as { name: string }[]).map(({ name }) => name).filter(isSnapshotTable);
  const tables = listed((await session.prepare(TABLE_LIST).all()).results);
  // The random part keeps two overlapping backups from ever reading each other's copies.
  const run = `${STAGING_PREFIX}${startedAt}_${crypto.randomUUID().slice(0, 8)}_`;
  try {
    const [schema, violations] = await session.batch([
      session.prepare(TABLE_LIST),
      session.prepare("PRAGMA foreign_key_check"),
      ...tables.map((name, index) => session.prepare(`CREATE TABLE ${quoted(run + index)} AS SELECT * FROM ${quoted(name)}`)),
    ]);
    const bookmark = session.getBookmark();
    const capturedAt = new Date().toISOString();
    if (listed(schema.results).join() !== tables.join())
      throw new Error(`${database} schema changed while the snapshot was being prepared`);
    const copies = await planTables(session, tables.map((_, index) => quoted(run + index)));
    let rows = 0;
    await out.write("{");
    for (const [index, name] of tables.entries()) {
      await out.write(`${index ? "," : ""}${JSON.stringify(name)}:[`);
      rows += await writeTable(session, copies[index], out);
      await out.write("]");
    }
    await out.write("}");
    return { database, bookmark, capturedAt, consistency: "single-transaction", tables: tables.length, rows, foreignKeyViolations: violations.results.length };
  } finally {
    // Best effort: whatever stays behind is dropped by a later backup once it is stale.
    await dropStaging(session, (at) => at === startedAt).catch((error) => console.error("backup working copies were not dropped", database, String(error)));
  }
}

type Page = { low: number; high: number; n: number; x: number };
type Copy = { table: string; names: string[]; pages: Page[] };

/** Plans every table in two batches: D1 allows 1,000 queries per invocation and counts a batch as
 * one, so an empty table costs nothing and the rest cost one query per page. */
async function planTables(session: D1DatabaseSession, tables: string[]): Promise<Copy[]> {
  if (!tables.length) return [];
  const infos = await session.batch<{ name: string }>(tables.map((table) => session.prepare(`PRAGMA table_info(${table})`)));
  const names = infos.map(({ results }) => results.map(({ name }) => name));
  const plans = await session.batch<Page>(tables.map((table, index) => {
    const columns = names[index].map(quoted);
    // A BLOB arrives as an array of numbers, about four characters per byte.
    const size = joined(columns.map((column) => `(16 + coalesce(octet_length(${column}), 0) * CASE typeof(${column}) WHEN 'blob' THEN 4 ELSE 1 END)`), "+");
    return session.prepare(
      `SELECT min(r) AS low, max(r) AS high, count(*) AS n, max(x) AS x FROM (SELECT r, x, sum(s) OVER (ORDER BY r ROWS UNBOUNDED PRECEDING) / ${PAGE_BYTES} AS page FROM (SELECT rowid AS r, ${size} AS s, ${joined(columns.map(inexact), "OR")} AS x FROM ${table})) GROUP BY page ORDER BY low`,
    );
  }));
  return tables.map((table, index) => ({ table, names: names[index], pages: plans[index].results }));
}

async function writeTable(session: D1DatabaseSession, { table, names, pages }: Copy, out: ArtifactWriter): Promise<number> {
  const columns = names.map(quoted);
  let written = 0;
  for (const page of pages) {
    const read = async (select: string) => (await session.prepare(`SELECT ${select} FROM ${table} WHERE rowid BETWEEN ? AND ? ORDER BY rowid`).bind(page.low, page.high).all<Record<string, unknown>>()).results;
    const results = await read(columns.join(","));
    if (results.length !== page.n) throw new Error(`snapshot page is incomplete: ${results.length} of ${page.n} rows`);
    if (page.x) {
      const exact = await read(columns.map((column) => `CASE WHEN ${inexact(column)} THEN CAST(${column} AS TEXT) END AS ${column}`).join(","));
      exact.forEach((row, at) => names.forEach((name) => { if (row[name] !== null) results[at][name] = { $number: row[name] }; }));
    }
    await out.write(`${written ? "," : ""}${JSON.stringify(results).slice(1, -1)}`);
    written += results.length;
  }
  return written;
}

/**
 * Snapshot format 2: `{schemaVersion, createdAt, crm, ops, recoveryPoints}`, tables as arrays of row
 * objects. BLOBs are arrays of bytes as in format 1; numbers JSON cannot carry are `{"$number": text}`.
 * CRM_DB and OPS_DB are independent databases: each gets its own recovery point, never a shared one.
 */
export async function writeSnapshot(env: Env, key: string, createdAt: string): Promise<{ bytes: number; sha256: string; recoveryPoints: RecoveryPoint[] }> {
  const upload = await env.STORAGE.createMultipartUpload(key, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { backupSchemaVersion: "2", createdAt, sourceEngine: "sqlite" },
  });
  try {
    const out = new ArtifactWriter(upload);
    await out.write(`{"schemaVersion":2,"createdAt":${JSON.stringify(createdAt)},"crm":`);
    const crm = await writeDatabase(env.CRM_DB!, "CRM_DB", out);
    await out.write(',"ops":');
    const ops = await writeDatabase(env.OPS_DB, "OPS_DB", out);
    const recoveryPoints = [crm, ops];
    await out.write(`,"recoveryPoints":${JSON.stringify(recoveryPoints)}}`);
    const sha256 = await out.close();
    return { bytes: out.bytes, sha256, recoveryPoints };
  } catch (error) {
    // Nothing exists under the key until the upload completes, so a failed run leaves no artifact.
    await upload.abort().catch(() => undefined);
    throw error;
  }
}
