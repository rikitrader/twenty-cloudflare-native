import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { EDITS, roleSave } from '../scripts/patch-twenty-role-save.mjs';

// The upstream bundle, also in a checkout where `npm run patch:twenty` has already run.
const source = EDITS.reduce((code: string, [from, to]: string[]) => code.replace(to, () => from), readFileSync('frontend/assets/useSaveDraftRoleToDB-CniTSlzr.js', 'utf8'));
type Sent = { name: string; input: any };
/** Runs the compiled hook with its imports replaced, and records the mutations it sends. */
async function save(code: string, refuse: (sent: Sent) => boolean, persistedRules: object[], draftRules: object[], isCreateMode = false) {
  const names = [...code.matchAll(/import\{([^}]*)\}from/g)].flatMap(match => match[1].split(',').map(part => part.split(' as ').pop()!));
  const role = { id: 'r', label: 'Scoped', fieldPermissions: [], rowLevelPermissionPredicateGroups: [] };
  const persisted = { ...role, permissionFlags: [], canReadAllObjectRecords: false, objectPermissions: [], rowLevelPermissionPredicates: persistedRules };
  const draft = { ...role, permissionFlags: [{ flag: 'X' }], canReadAllObjectRecords: true, objectPermissions: [{ objectMetadataId: 'people', canReadObjectRecords: true }], rowLevelPermissionPredicates: draftRules };
  const sent: Sent[] = [], any: any = new Proxy(function () {}, { get: (_, key) => key === Symbol.toPrimitive ? () => '' : any, apply: () => any });
  const stubs: Record<string, unknown> = {
    P: (text: TemplateStringsArray) => text.join(''), l: (value: unknown) => value != null, G: (list: unknown[]) => list?.length > 0,
    ce: (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b), N: 'persisted', w: 'draft', j: (state: string) => state !== 'persisted' ? draft : isCreateMode ? undefined : persisted, D: () => () => {}, A: () => 'GetRoles',
    g: (document: unknown) => [async ({ variables, refetchQueries }: any) => {
      const name = typeof document === 'string' && document.includes('mutation UpsertRowLevel') ? 'rows' : Object.keys(variables)[0], input = Object.values(variables)[0] as any;
      const call = { name: input.validateOnly ? 'check' : name, input }; sent.push(call);
      if (input.validateOnly) expect(refetchQueries).toEqual([]);
      if (refuse(call)) throw new Error('refused');
      return { data: { createOneRole: { id: 'r' } } };
    }],
  };
  const body = code.replace(/import\{[^}]*\}from"[^"]+";/g, '').replace(/export\{[^}]*\};?/, 'return qe;');
  const hook = new Function(...names, body)(...names.map(name => name in stubs ? stubs[name] : any));
  const error = await hook({ roleId: 'r', isCreateMode }).saveDraftRoleToDB().then(() => null, (reason: Error) => reason.message);
  return { order: sent.map(call => call.input.objectMetadataId ? `${call.name} ${call.input.objectMetadataId}` : call.name), error };
}
const rule = (objectMetadataId: string, value: string) => ({ id: value, objectMetadataId, fieldMetadataId: 'f', operand: 'IS', value });
const permissions = ['upsertPermissionFlagsInput', 'updateRoleInput', 'upsertObjectPermissionsInput'];

it('checks every row rule before the role editor saves anything, and then saves in the old order', async () => {
  const run = (code: string, refuse = (_: Sent) => false) => save(code, refuse, [rule('task', 'a'), rule('people', 'b')], [rule('task', 'a'), rule('people', 'c')]);
  expect(await run(source)).toEqual({ order: [...permissions, 'rows task', 'rows people'], error: null });
  expect(await run(roleSave(source))).toEqual({ order: ['check task', 'check people', ...permissions, 'rows task', 'rows people'], error: null });
  const people = (sent: Sent) => sent.input.objectMetadataId === 'people';
  expect(await run(source, people)).toEqual({ order: [...permissions, 'rows task', 'rows people'], error: 'refused' });
  expect(await run(roleSave(source), people)).toEqual({ order: ['check task', 'check people'], error: 'refused' });
});
it('checks the row rules of a new role before it creates the role', async () => {
  const run = (code: string, refuse = (_: Sent) => false) => save(code, refuse, [], [rule('people', 'b')], true);
  const writes = ['createRoleInput', 'upsertPermissionFlagsInput', 'upsertObjectPermissionsInput', 'rows people'], people = (sent: Sent) => sent.input.objectMetadataId === 'people';
  expect(await run(roleSave(source))).toEqual({ order: ['check people', ...writes], error: null });
  expect(await run(source, people)).toEqual({ order: writes, error: 'refused' });
  expect(await run(roleSave(source), people)).toEqual({ order: ['check people'], error: 'refused' });
  expect((await save(roleSave(source), () => false, [], [], true)).order).toEqual(writes.slice(0, 3));
});
it('sends no check when no row rule changed', async () => {
  expect((await save(roleSave(source), () => false, [rule('task', 'a')], [rule('task', 'a')])).order).toEqual(permissions);
});
it('is idempotent and refuses a changed bundle', () => {
  expect(roleSave(roleSave(source))).toBe(roleSave(source)); expect(() => roleSave('different upstream bundle')).toThrow('role save expression');
});
