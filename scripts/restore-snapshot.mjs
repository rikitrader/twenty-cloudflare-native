// Loads one database of a backup snapshot (format 1 or 2) into a new local SQLite file.
// Usage: node scripts/restore-snapshot.mjs <snapshot.json> <crm|ops> <new.sqlite> [--partial]
// A restore is complete or it fails. --partial keeps an incomplete one and says what is missing.
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isMain } from './is-main.mjs';

const migrations = new URL('../migrations/', import.meta.url);
/** Working copies a dead backup left behind (STAGING_TABLE in src/lib.ts); old files may hold them. */
const STAGING = /^_backup_\d{13}_[0-9a-f]{8}_\d+$/;
const name = value => `"${value.replaceAll('"', '""')}"`;
const bound = value => {
  if (Array.isArray(value)) return Uint8Array.from(value); // BLOB
  if (value && typeof value === 'object') return /Inf/i.test(value.$number) ? (value.$number.startsWith('-') ? -Infinity : Infinity) : BigInt(value.$number);
  return Number.isSafeInteger(value) && !Object.is(value, -0) ? BigInt(value) : value;
};

/** Creates the schema the snapshot was taken with. Its own migration list decides which files run, so the
 * restored list and schema agree and `wrangler d1 migrations apply` later adds only what is missing. */
export function migrate(db, snapshot, which) {
  const files = readdirSync(migrations).filter(file => file.endsWith('.sql')).sort();
  const applied = snapshot[which]?.d1_migrations?.map(row => row.name) ?? files;
  const unknown = applied.filter(file => !files.includes(file));
  if (unknown.length) throw new Error(`this checkout lacks migrations the snapshot has: ${unknown.join(', ')}`);
  for (const file of files.filter(file => applied.includes(file))) db.exec(readFileSync(new URL(file, migrations), 'utf8'));
  // The table as wrangler creates it.
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
  for (const file of files.filter(file => applied.includes(file))) db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(file);
}

const list = (items, count) => items.map(item => `${item.table} (${item.rows} ${count})`).join(', ');

/** Fills `db`, which must already hold the migrated schema, and checks the result. Throws unless every table and
 * row of the snapshot was restored with its references intact and the recovery point confirms that the snapshot
 * holds all there was; `partial` returns what is missing instead. */
export function loadSnapshot(db, snapshot, which, { partial = false } = {}) {
  if (![1, 2].includes(snapshot.schemaVersion)) throw new Error(`unsupported snapshot schemaVersion ${snapshot.schemaVersion}`);
  const held = Object.entries(snapshot[which] ?? {}).filter(([table]) => !STAGING.test(table));
  if (!held.length) throw new Error(`snapshot holds no ${which} tables`);
  // A table made by hand in production, or one of D1's own, is in no migration.
  const schema = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const tables = held.filter(([table]) => schema.has(table));
  const skippedTables = held.filter(([table]) => !schema.has(table)).map(([table, records]) => ({ table, rows: records.length }));
  const skippedRows = skippedTables.reduce((sum, { rows }) => sum + rows, 0);
  // D1's and SQLite's own tables are in no backup; d1_migrations was filled by migrate().
  const missingTables = [...schema].filter(table => !/^(sqlite_|_cf_|d1_migrations$)/.test(table) && !Object.hasOwn(snapshot[which], table)).sort();
  let restoredRows = 0;
  db.exec('PRAGMA foreign_keys = OFF; BEGIN');
  // Triggers guard live edits; they must not reject or alter rows being put back.
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger'").all();
  for (const trigger of triggers) db.exec(`DROP TRIGGER ${name(trigger.name)}`);
  for (const [table] of tables) db.exec(`DELETE FROM ${name(table)}`);
  for (const [table, records] of tables) {
    const statements = new Map();
    for (const record of records) {
      const columns = Object.keys(record), key = columns.join();
      if (!statements.has(key)) statements.set(key, db.prepare(`INSERT INTO ${name(table)} (${columns.map(name)}) VALUES (${columns.map(() => '?')})`));
      statements.get(key).run(...Object.values(record).map(bound));
      restoredRows++;
    }
  }
  for (const trigger of triggers) db.exec(trigger.sql);
  db.exec('COMMIT');
  const point = snapshot.recoveryPoints?.find(item => item.database === `${which.toUpperCase()}_DB`);
  if (point && point.rows !== restoredRows + skippedRows) throw new Error(`restored ${restoredRows} rows and skipped ${skippedRows}, the recovery point declares ${point.rows}`);
  const broken = new Map();
  for (const { table } of db.prepare('PRAGMA foreign_key_check').all()) broken.set(table, (broken.get(table) ?? 0) + 1);
  const foreignKeyViolations = [...broken].map(([table, rows]) => ({ table, rows }));
  // The backup counts the tables it writes, d1_migrations included, so this is the number of tables in the file.
  const count = Object.keys(snapshot[which]).length, absent = missingTables.length ? `; the schema also has ${missingTables.join(', ')}` : '';
  const problems = [
    ...(point && point.tables !== count ? [`the snapshot holds ${count} tables, the recovery point declares ${point.tables}${absent}`] : []),
    ...(skippedTables.length ? [`no migration creates these tables, so they were not restored: ${list(skippedTables, 'rows')}`] : []),
    ...(foreignKeyViolations.length ? [`rows point at records that do not exist: ${list(foreignKeyViolations, 'violations')}`] : []),
  ];
  const unverified = point ? [] : [`the snapshot has no recovery point, so nothing shows that it holds every table and row${absent}`];
  const reasons = [...problems, ...unverified];
  if (reasons.length && !partial) throw new Error(`${problems.length ? 'the restore is not complete' : 'the restore cannot be verified'}; ${reasons.join('; ')}. Use --partial to keep it anyway`);
  if (reasons.length) console.error(`${problems.length ? 'PARTIAL RESTORE, NOT A COMPLETE COPY' : 'UNVERIFIED RESTORE, MAY NOT BE A COMPLETE COPY'}: ${reasons.join('; ')}`);
  return { status: problems.length ? 'partial' : unverified.length ? 'unverified' : 'complete', reasons, restoredRows, skippedRows, skippedTables, missingTables, foreignKeyViolations, recoveryPoint: point ?? null };
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2), partial = args.includes('--partial');
  const [source, which, target, ...rest] = args.filter(arg => arg !== '--partial');
  if (rest.length || [source, which, target].some(arg => arg?.startsWith('--')) || !source || !['crm', 'ops'].includes(which) || !target) throw new Error('usage: restore-snapshot.mjs <snapshot.json> <crm|ops> <new.sqlite> [--partial]');
  if (existsSync(target)) throw new Error(`${target} already exists`);
  const snapshot = JSON.parse(readFileSync(source, 'utf8'));
  const db = new DatabaseSync(target);
  try {
    migrate(db, snapshot, which);
    console.log(JSON.stringify(loadSnapshot(db, snapshot, which, { partial })));
    db.close();
  } catch (error) {
    // A half-filled file must not be mistaken for a restored database.
    db.close();
    for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(`${target}${suffix}`, { force: true });
    throw error;
  }
}
