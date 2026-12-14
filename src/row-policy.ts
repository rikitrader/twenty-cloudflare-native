export type PolicyGroup = { id: string; parentId: string | null };

const MAX_DEPTH = 5;

/** Validates the group graph of one role + object row policy, in which `groups` and
 * `predicates` already share that scope. Returns the groups parents-first, or the reason the
 * graph cannot be trusted: a predicate no root reaches would otherwise restrict nothing. */
export function rowPolicyGraph(groups: PolicyGroup[], predicates: { groupId: string | null }[]): { order: string[] } | { error: string } {
  const ids = new Set(groups.map(group => group.id));
  if (ids.size !== groups.length) return { error: 'Row permission group IDs must be unique' };
  if (groups.some(group => group.parentId !== null && !ids.has(group.parentId))) return { error: 'A row permission group refers to a parent outside this policy' };
  if (predicates.some(predicate => predicate.groupId !== null && !ids.has(predicate.groupId))) return { error: 'A row permission rule refers to a group outside this policy' };
  const used = new Set([...groups.map(group => group.parentId), ...predicates.map(predicate => predicate.groupId)]);
  if (groups.some(group => !used.has(group.id))) return { error: 'A row permission group has no rules' };
  const order: string[] = [];
  let level = groups.filter(group => group.parentId === null).map(group => group.id);
  for (let depth = 0; level.length; depth++) {
    if (depth > MAX_DEPTH) return { error: 'Row permission groups are nested too deeply' };
    order.push(...level);
    const parents = new Set(level);
    level = groups.filter(group => group.parentId !== null && parents.has(group.parentId)).map(group => group.id);
  }
  return order.length === groups.length ? { order } : { error: 'Row permission groups form a cycle' };
}

export type PolicyShape = { groups: (PolicyGroup & { operator: string })[]; rules: { groupId: string | null; rule: string }[] };
/** The policy without ids, order or groups that hold no rules. One that is not a tree reaching every rule keeps its ids. */
function policyShape({ groups, rules }: PolicyShape): string {
  const exact = JSON.stringify([groups, rules].map(list => list.map(item => JSON.stringify(item)).sort()));
  if (new Set(groups.map(group => group.id)).size !== groups.length) return exact;
  let reached = 0;
  const level = (parent: string | null): string[] => [
    ...rules.filter(rule => rule.groupId === parent).map(rule => { reached++; return rule.rule; }),
    ...groups.filter(group => group.parentId === parent).flatMap(group => { const inside = level(group.id); return inside.length ? [JSON.stringify([group.operator, inside])] : []; }),
  ].sort();
  const shape = JSON.stringify(level(null));
  return reached === rules.length ? shape : exact;
}
export const samePolicy = (a: PolicyShape, b: PolicyShape): boolean => policyShape(a) === policyShape(b);

/** A field as a row rule sees it: `column` is its SQL value, `json` where a custom field is stored,
 * `member` whether a relation points at workspace members, `options` the options a select is known to have. */
export type PolicyField = { name: string; type: string; column: string; json?: { base: string; path: string }; member?: boolean; options?: string[] };
/** `memberField` and `memberPart` are the member field a "Me" rule compares with. */
export type PolicyRule = { operand: unknown; value: unknown; subField?: unknown; memberField?: unknown; memberPart?: unknown };
/** `idFields` are the metadata ids of the member fields that hold the member's own id. */
export type PolicyActor = { subject: string; memberId: string; idFields: ReadonlySet<string> };
type Row = Record<string, unknown>;

class InvalidRule extends Error {}
const invalid = (reason: string): never => { throw new InvalidRule(reason); };
const DATES = ['date', 'date_time'];
const COMPOSITE = ['address', 'phones', 'actor', 'rich_text'];
/** The parts a composite field stores, and how each compares. A misspelled part would be empty on every record. */
const PARTS: Record<string, Record<string, string>> = {
  address: { addressStreet1: 'text', addressStreet2: 'text', addressCity: 'text', addressState: 'text', addressPostcode: 'text', addressCountry: 'choice_text', addressLat: 'number', addressLng: 'number' },
  phones: { primaryPhoneNumber: 'text', primaryPhoneCountryCode: 'text', primaryPhoneCallingCode: 'text', additionalPhones: 'phones' },
  actor: { source: 'select', workspaceMemberId: 'relation', name: 'text' },
  currency: { amountMicros: 'currency', currencyCode: 'select' },
};
const OPERANDS: Record<string, string[]> = {
  text: ['IS', 'IS_NOT', 'CONTAINS', 'DOES_NOT_CONTAIN'], choice_text: ['CONTAINS', 'DOES_NOT_CONTAIN'],
  list: ['CONTAINS', 'DOES_NOT_CONTAIN'], composite: ['CONTAINS', 'DOES_NOT_CONTAIN'], choice: ['IS', 'IS_NOT'], boolean: ['IS', 'IS_NOT'],
  number: ['IS', 'IS_NOT', 'LESS_THAN_OR_EQUAL', 'GREATER_THAN_OR_EQUAL'],
  date: ['IS', 'IS_NOT', 'IS_BEFORE', 'IS_AFTER', 'LESS_THAN_OR_EQUAL', 'GREATER_THAN_OR_EQUAL', 'IS_IN_PAST', 'IS_IN_FUTURE', 'IS_TODAY'],
};
const kindOf = (type: string): string => DATES.includes(type) ? 'date' : COMPOSITE.includes(type) ? 'composite' : ['multi_select', 'array'].includes(type) ? 'list'
  : ['select', 'relation', 'uuid'].includes(type) ? 'choice' : type === 'currency' ? 'number' : type in OPERANDS ? type : 'text';

const NO_VALUE = ['IS_EMPTY', 'IS_NOT_EMPTY', 'IS_TODAY', 'IS_IN_PAST', 'IS_IN_FUTURE'];
export type RuleInput = 'text' | 'number' | 'date' | 'boolean' | 'options' | 'me' | 'none';
/** The conditions the record rules page offers on a field, and what it asks for with them. */
export function ruleInputs(field: PolicyField): { operands: string[]; input: RuleInput } {
  const type = field.type, kind = kindOf(type), empty = ['IS_EMPTY', 'IS_NOT_EMPTY'];
  if (type === 'relation' && field.member) return { operands: ['IS', 'IS_NOT', ...empty], input: 'me' };
  if (['relation', 'uuid'].includes(type) || (type === 'select' || type === 'multi_select') && !field.options?.length) return { operands: empty, input: 'none' };
  // "Before" and "on or after" a day say everything. The engine's "less or equal" stops at the start of that
  // day, and "in the future" counts today on a plain date, so neither means what it would seem to.
  const unclear = type === 'date' ? ['LESS_THAN_OR_EQUAL', 'GREATER_THAN_OR_EQUAL', 'IS_IN_FUTURE'] : type === 'date_time' ? ['LESS_THAN_OR_EQUAL', 'GREATER_THAN_OR_EQUAL'] : [];
  const operands = OPERANDS[kind].filter(operand => !unclear.includes(operand));
  const input = kind === 'number' || kind === 'date' || kind === 'boolean' ? kind : type === 'select' || type === 'multi_select' ? 'options' : 'text';
  return { operands: [...operands, ...empty], input };
}
export const needsValue = (operand: string): boolean => !NO_VALUE.includes(operand);

// The role editor stores every value as text: "100", "true", "[\"A\",\"B\"]", {"selectedRecordIds":[…]}.
const PLACEHOLDER = /{{[^{}]*}}/;
const encoded = (value: string): boolean => { try { return typeof JSON.parse(value) === 'object'; } catch { return false; } };
const textValue = (value: unknown, negative: boolean): string => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string' || !value.trim()) return invalid('the value must be text');
  if (PLACEHOLDER.test(value)) return invalid('a {{…}} placeholder has no meaning in a role');
  if (!/^\s*[[{]/.test(value)) return value;
  // Literal text such as "[VIP] client" is fine to look for. To exclude it is not: a damaged list
  // would exclude nothing and show every record.
  if (encoded(value)) return invalid('the value must be plain text, not a list or an object');
  return negative ? invalid('a rule that excludes text cannot start with "[" or "{", because it could be a damaged list') : value;
};
const numberValue = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(value.trim()) ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : invalid('the value must be a number');
};
const dateValue = (value: unknown): string => {
  const match = typeof value === 'string' ? /^\d{4}-\d{2}-\d{2}(T.+)?$/.exec(value) : null, time = match ? Date.parse(match[0]) : NaN;
  if (Number.isNaN(time)) return invalid('the value must be a date');
  const iso = new Date(time).toISOString();
  return match![1] ? iso : iso.startsWith(match![0]) ? match![0] : invalid('the value must be a date');
};
const choices = (value: unknown, type: string, member: boolean, actor: PolicyActor): string[] => {
  let list = value;
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) try { list = JSON.parse(value); } catch { return invalid('the list of choices is damaged'); }
  if (type === 'relation' && list && typeof list === 'object' && !Array.isArray(list)) {
    const picked = list as Row;
    for (const key of ['isCurrentRecordSelected', 'isCurrentWorkspaceMemberSelected']) if (picked[key] !== undefined && typeof picked[key] !== 'boolean') return invalid(`${key} must be true or false`);
    if (picked.isCurrentRecordSelected === true) return invalid('"this record" has no meaning in a role');
    if (picked.isCurrentWorkspaceMemberSelected === true && !member) return invalid('"Me" needs a field that holds a workspace member');
    list = Array.isArray(picked.selectedRecordIds) ? [...picked.selectedRecordIds, ...(picked.isCurrentWorkspaceMemberSelected === true ? [actor.subject, actor.memberId] : [])] : null;
  }
  const items = Array.isArray(list) ? list : [list];
  // An empty option means "no value" and only exists in select lists.
  if (!items.length || items.some(item => typeof item !== 'string' || PLACEHOLDER.test(item) || item !== '' && !item.trim() || item === '' && (type === 'relation' || type === 'uuid' || !Array.isArray(list)))) return invalid('the value must be one or more choices');
  return items as string[];
};

/** Compiles one rule, the same way for native and custom fields. A record without a value matches
 * no comparison, negative ones included. Throws InvalidRule: a rule that cannot be evaluated as
 * written must deny the whole policy, since matching nothing would still widen an OR group. */
function compileRule(field: PolicyField, rule: PolicyRule, actor: PolicyActor, bind: (value: unknown) => { one: string; many: string }): string {
  let { type, column, json, member = false } = field;
  const operand = String(rule.operand), ownerRule = type === 'actor' && json && (rule.subField ? rule.subField === 'workspaceMemberId' : operand === 'IS' || operand === 'IS_NOT');
  // An actor or a relation is stored as an ID or as an object that holds it.
  if (json && (ownerRule || type === 'relation' && !rule.subField)) {
    column = `COALESCE(json_extract(${json.base}, '${json.path}.${ownerRule ? 'workspaceMemberId' : 'id'}'), ${column})`;
    type = 'relation'; member ||= Boolean(ownerRule);
  } else if (rule.subField != null && rule.subField !== '') {
    if (type === 'full_name' && (rule.subField === 'firstName' || rule.subField === 'lastName')) return compileRule({ name: field.name, type: 'text', column: rule.subField === 'firstName' ? 'first_name' : 'last_name' }, { ...rule, subField: null }, actor, bind);
    const part = Object.hasOwn(PARTS, type) && Object.hasOwn(PARTS[type], String(rule.subField)) ? PARTS[type][String(rule.subField)] : invalid(`this field has no part "${String(rule.subField).slice(0, 64)}"`);
    if (!json) return invalid('this field has no parts');
    // An amount is compared in currency units whichever way it is stored, so its own reader is kept.
    if (type !== 'currency' || part !== 'currency') { json = { base: json.base, path: `${json.path}.${rule.subField}` }; column = `json_extract(${json.base}, '${json.path}')`; }
    type = part;
  }
  const kind = kindOf(type), filled = `(${column} IS NOT NULL AND CAST(${column} AS TEXT) NOT IN (''${kind === 'list' || kind === 'composite' ? ",'[]','{}'" : ''}))`;
  if (operand === 'IS_EMPTY') return `NOT ${filled}`;
  if (operand === 'IS_NOT_EMPTY') return filled;
  if (operand === 'IS_NOT_NULL') return `${column} IS NOT NULL`;
  if (!OPERANDS[kind].includes(operand)) return invalid(`${operand} is not supported for this field`);
  let value = rule.value;
  if (rule.memberField) {
    // Only an id identifies the member. Comparing anything else would make "is not" true for everyone.
    if (!actor.idFields.has(String(rule.memberField)) || rule.memberPart) return invalid('"Me" can only be compared by the member\'s ID, not by another member field');
    if (type !== 'relation' || !member) return invalid('"Me" needs a field that holds a workspace member');
    value = [actor.subject, actor.memberId];
  }
  const negative = operand === 'IS_NOT' || operand === 'DOES_NOT_CONTAIN';
  if (kind === 'date') {
    const day = type === 'date', now = day ? "julianday(date('now'))" : "julianday('now')", at = `julianday(${column})`;
    if (operand === 'IS_TODAY') return `date(${column}) = date('now')`;
    if (operand === 'IS_IN_PAST') return `${at} < ${now}`;
    if (operand === 'IS_IN_FUTURE') return `${at} ${day ? '>=' : '>'} ${now}`;
    const date = dateValue(value), bound = bind(date).one;
    if (operand === 'IS' || operand === 'IS_NOT') return `${date.includes('T') ? at : `date(${column})`} ${negative ? '<>' : '='} ${date.includes('T') ? `julianday(${bound})` : bound}`;
    return `${at} ${({ IS_BEFORE: '<', LESS_THAN_OR_EQUAL: '<=' } as Record<string, string>)[operand] ?? '>='} julianday(${bound})`;
  }
  if (kind === 'number') {
    const number = bind(numberValue(value)).one;
    // SQLite sorts any number before any text, so a number stored as text is read as a number first.
    const read = (source: string) => `CASE WHEN typeof(${source}) IN ('integer','real') THEN ${source} WHEN ${source} GLOB '*[0-9]*' AND ${source} NOT GLOB '*[^0-9.eE+-]*' THEN CAST(${source} AS REAL) END`;
    const stored = type === 'currency' && json ? `COALESCE(json_extract(${json.base}, '${json.path}.amountMicros') / 1000000.0, ${read(column)})` : json ? read(column) : column;
    return `(${stored}) ${({ IS: '=', IS_NOT: '<>', LESS_THAN_OR_EQUAL: '<=' } as Record<string, string>)[operand] ?? '>='} ${number}`;
  }
  if (kind === 'boolean') {
    const truth = value === true || value === 'true' ? 1 : value === false || value === 'false' ? 0 : invalid('the value must be true or false');
    return `${column} ${negative ? '<>' : '='} ${truth}`;
  }
  if (kind === 'choice' || type === 'multi_select' || kind === 'choice_text' && typeof value !== 'number' && /^\s*\[/.test(String(value)) || kind === 'choice_text' && Array.isArray(value)) {
    const picked = choices(value, type, member, actor);
    // A choice no record can hold would make "is not" true for everyone.
    const unknown = field.options?.length && type === field.type ? picked.find(item => item !== '' && !field.options!.includes(item)) : undefined;
    if (unknown !== undefined) return invalid(`"${unknown.slice(0, 64)}" is not, or is no longer, an option of ${field.name}`);
    // Without a list to check against, a piece of a damaged list must not pass for a choice.
    if (!(field.options?.length && type === field.type) && picked.some(item => /[[\]{}"]/.test(item))) return invalid('a choice here cannot contain [ ] { } or a double quote, because it could be part of a damaged list');
    const named = bind(picked.filter(item => item !== '')).many;
    const any = type === 'multi_select' ? `EXISTS (SELECT 1 FROM json_each(${json!.base}, '${json!.path}') AS item WHERE item.value IN ${named})` : `${column} IN ${named}`;
    if (picked.includes('')) return negative ? `(${filled} AND NOT ${any})` : `(NOT ${filled} OR ${any})`;
    return negative ? `(${column} IS NOT NULL AND NOT ${any})` : any;
  }
  // instr, not LIKE: D1 refuses LIKE patterns over 50 bytes, and % or _ in a value are plain text.
  const text = bind(textValue(value, negative)).one, within = (source: string) => `instr(lower(${source}), lower(${text})) > 0`;
  if (kind === 'text' || kind === 'choice_text') return operand === 'IS' ? `${column} = ${text}` : operand === 'IS_NOT' ? `${column} <> ${text}` : negative ? `NOT ${within(column)}` : within(column);
  const any = `EXISTS (SELECT 1 FROM json_tree(${json!.base}, '${json!.path}') AS item WHERE item.type = 'text' AND ${within('item.atom')})`;
  return negative ? `(${column} IS NOT NULL AND NOT ${any})` : any;
}

const named = (field: PolicyField, error: unknown): string => { if (error instanceof InvalidRule) return `The rule on "${field.name}" is not valid: ${error.message}`; throw error; };
/** Why this rule can never be evaluated, or null. Used when a policy is saved. */
export function rowRuleError(field: PolicyField, rule: PolicyRule, idFields: ReadonlySet<string>): string | null {
  try { compileRule(field, rule, { subject: 'member', memberId: 'member', idFields }, () => ({ one: '?', many: '(?)' })); return null; } catch (error) { return named(field, error); }
}

// Joined as a balanced tree: D1 allows an expression depth of 100, and a policy may hold 100 rules.
const join = (parts: string[], operator: string): string => parts.length === 1 ? `(${parts[0]})` : `(${join(parts.slice(0, parts.length >> 1), operator)} ${operator} ${join(parts.slice(parts.length >> 1), operator)})`;

/** Compiles a stored row policy to one SQL condition. `fieldFor` returns null for a field that is
 * unknown or hidden from the role. Anything that cannot be evaluated denies every record. */
export function compileRowPolicy(groups: Row[], predicates: Row[], fieldFor: (id: string) => PolicyField | null, actor: PolicyActor): { rowSql: string; rowParams: string[] } {
  const key = (value: unknown) => value == null ? null : String(value), denied = { rowSql: '0 = 1', rowParams: [] };
  if ('error' in rowPolicyGraph(groups.map(group => ({ id: String(group.id), parentId: key(group.parent_group_id) })), predicates.map(predicate => ({ groupId: key(predicate.group_id) })))) return denied;
  const values: unknown[] = [];
  const bind = (value: unknown) => { const path = `'$[${values.push(value) - 1}]'`; return { one: `json_extract(policy_rule.v, ${path})`, many: `(SELECT value FROM json_each(policy_rule.v, ${path}))` }; };
  const compile = (parent: string | null, operator: string): string => join([
    ...predicates.filter(predicate => key(predicate.group_id) === parent).map(predicate => compileRule(fieldFor(String(predicate.field_metadata_id)) ?? invalid('unknown field'), {
      operand: predicate.operand, subField: predicate.sub_field_name, memberField: predicate.workspace_member_field_metadata_id, memberPart: predicate.workspace_member_sub_field_name, value: predicate.value_json == null ? null : JSON.parse(String(predicate.value_json)),
    }, actor, bind)),
    ...groups.filter(group => key(group.parent_group_id) === parent).map(group => compile(String(group.id), group.logical_operator === 'OR' ? 'OR' : 'AND')),
  ], operator);
  try {
    const rowSql = compile(null, 'AND');
    // One parameter however many rules there are: D1 allows 100 per statement.
    return values.length ? { rowSql: `EXISTS (SELECT 1 FROM (SELECT ? AS v) AS policy_rule WHERE ${rowSql})`, rowParams: [JSON.stringify(values)] } : { rowSql, rowParams: [] };
  } catch (error) { if (error instanceof InvalidRule || error instanceof SyntaxError) return denied; throw error; }
}

const reported = new Set<string>();
/** True when D1 refused the statement itself, so every retry fails too: the caller withholds that
 * object alone. False for anything else, which may pass and must not be mistaken for a decision. */
export function policyFailure(error: unknown, role: string, objectType: string): boolean {
  if (/exceeded (its )?(CPU time limit|timeout)/i.test(String(error))) console.error('Row policy ran into a D1 time limit; the request fails and may be retried', { role, objectType, error: String(error) });
  if (!/malformed JSON|bad JSON path|JSON path error|too many SQL variables|too complex|expression tree is too large|parser stack overflow|statement too long|too big|no such column|syntax error|integer overflow/i.test(String(error))) return false;
  if (reported.size > 1000) reported.clear();
  const policy = `${role} ${objectType}`;
  if (!reported.has(policy)) { reported.add(policy); console.error('Row policy could not be evaluated; its records are withheld', { role, objectType, error: String(error) }); }
  return true;
}
