/** Twenty record filters (field: { eq | neq | in | is | like | ilike | gt | gte | lt | lte },
 * nested and / or / not) over custom_records. Field keys go into JSON paths only as bound
 * parameters; unknown or read-denied fields are refused, never silently dropped. */
export class CustomFilterError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const COLUMNS: Record<string, string> = { id: 'id', createdAt: 'created_at', updatedAt: 'updated_at', deletedAt: 'deleted_at' };
const COMPARE: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

export function customFilterSql(filter: unknown, fields: ReadonlySet<string>, denied: ReadonlySet<string>): { sql: string; params: unknown[]; mentionsDeleted: boolean } {
  const params: unknown[] = []; let mentionsDeleted = false;
  const build = (value: unknown, depth: number): string => {
    if (value == null) return '1=1';
    if (typeof value !== 'object' || Array.isArray(value) || depth > 8 || params.length > 80) throw new CustomFilterError('Invalid filter', 400);
    const clauses: string[] = [];
    for (const [key, condition] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'and' || key === 'or') {
        if (!Array.isArray(condition) || condition.length > 20) throw new CustomFilterError('Invalid filter group', 400);
        if (condition.length) clauses.push(`(${condition.map(item => build(item, depth + 1)).join(key === 'and' ? ' AND ' : ' OR ')})`);
        continue;
      }
      if (key === 'not') { clauses.push(`NOT (${build(condition, depth + 1)})`); continue; }
      const column = COLUMNS[key];
      if (!column && (!fields.has(key) || denied.has(key))) throw new CustomFilterError(`Filter access denied: ${key}`, 403);
      if (!condition || typeof condition !== 'object' || Array.isArray(condition)) throw new CustomFilterError(`Invalid filter for ${key}`, 400);
      if (key === 'deletedAt') mentionsDeleted = true;
      const target = column ?? 'json_extract(data_json, ?)';
      const path = column ? [] : [`$.${key}`];
      for (const [operator, operand] of Object.entries(condition as Record<string, unknown>)) {
        if (operator === 'is' && (operand === 'NULL' || operand === 'NOT_NULL')) { clauses.push(`${target} IS ${operand === 'NULL' ? '' : 'NOT '}NULL`); params.push(...path); }
        else if (operator === 'in' && Array.isArray(operand) && operand.length <= 100) {
          if (!operand.length) { clauses.push('0=1'); continue; }
          clauses.push(`${target} IN (${operand.map(() => '?').join(',')})`); params.push(...path, ...operand);
        } else if ((operator === 'like' || operator === 'ilike') && typeof operand === 'string') {
          // Twenty sends SQL-style patterns (%term%); a bare term is treated as a substring.
          clauses.push(`CAST(${target} AS TEXT) LIKE ?`); params.push(...path, operand.includes('%') ? operand.slice(0, 200) : `%${operand.slice(0, 200)}%`);
        } else if (COMPARE[operator] && ['string', 'number', 'boolean'].includes(typeof operand)) { clauses.push(`${target} ${COMPARE[operator]} ?`); params.push(...path, operand); }
        else throw new CustomFilterError(`Unsupported filter for ${key}`, 400);
      }
    }
    return clauses.length ? clauses.join(' AND ') : '1=1';
  };
  const sql = build(filter, 0);
  return { sql, params, mentionsDeleted };
}
