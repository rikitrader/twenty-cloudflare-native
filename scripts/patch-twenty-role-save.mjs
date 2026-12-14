import { readFile, writeFile } from 'node:fs/promises';
import { isMain } from './is-main.mjs';

// The role editor saves object and field permissions first and each object's row rules last, so a
// refused row rule would leave the new permissions applied without it. Before saving anything, send
// the same row rules once with `validateOnly`: the Worker checks them, writes nothing, and a refusal
// stops the whole save. A new role is checked before it is created, under the id it will get. The order of the writes stays as it was, because sending rules first would
// open access when a rule is cleared and a permission tightened in one save.
export const CHUNK = '../frontend/assets/useSaveDraftRoleToDB-CniTSlzr.js';

const CHECK = '(l(m.rowLevelPermissionPredicates)||l(m.rowLevelPermissionPredicateGroups))&&await K(e,!0)';
export const EDITS = [
  ['V=async()=>{const{data:t}=await n(', `V=async()=>{${CHECK};const{data:t}=await n(`],
  ['Q=async()=>{l(m.permissionFlags)', `Q=async()=>{${CHECK},l(m.permissionFlags)`],
  ['K=async t=>{const s=a.rowLevelPermissionPredicates', 'K=async(t,dry)=>{const s=a.rowLevelPermissionPredicates'],
  ['input:{roleId:t,objectMetadataId:R,predicates:', 'input:{roleId:t,objectMetadataId:R,...dry?{validateOnly:!0}:{},predicates:'],
  ['refetchQueries:[A(b)??""],awaitRefetchQueries:!0})}},$=async', 'refetchQueries:dry?[]:[A(b)??""],awaitRefetchQueries:!0})}},$=async'],
];

export function roleSave(source) {
  if (EDITS.every(([, to]) => source.includes(to))) return source;
  for (const [from, to] of EDITS) {
    const count = source.split(from).length - 1;
    if (count !== 1) throw new Error(`Expected one role save expression, found ${count}: ${from}`);
    source = source.replace(from, () => to);
  }
  return source;
}

if (isMain(import.meta.url)) {
  const path = new URL(CHUNK, import.meta.url);
  const source = await readFile(path, 'utf8');
  const patched = roleSave(source);
  if (patched !== source) await writeFile(path, patched);
}
