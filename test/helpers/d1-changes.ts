import { DatabaseSync } from 'node:sqlite';

/** D1 reports every row a statement changed, including those changed by cascades and triggers
 * (total_changes). node:sqlite leaves them out, so a check like `changes !== 1` passes here and fails
 * in production. Loaded for every test file: run() counts as D1 does. */
const prepare = DatabaseSync.prototype.prepare;
const counters = new WeakMap<DatabaseSync, ReturnType<typeof prepare>>();
const total = (db: DatabaseSync) => {
  if (!counters.has(db)) counters.set(db, prepare.call(db, 'SELECT total_changes() AS n'));
  return (counters.get(db)!.get() as { n: number }).n;
};
DatabaseSync.prototype.prepare = function (this: DatabaseSync, ...args: Parameters<typeof prepare>) {
  const statement = prepare.apply(this, args); const run = statement.run.bind(statement);
  statement.run = ((...values: never[]) => { const before = total(this); const result = run(...values); return { ...result, changes: total(this) - before }; }) as typeof statement.run;
  return statement;
};
