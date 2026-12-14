import { readFile, writeFile } from 'node:fs/promises';
import { isMain } from './is-main.mjs';

// Adds Settings › Record rules, which opens this Worker's own page (src/record-rules-page.ts). The bundle's record-level
// section on a role belongs to Twenty's paid plans and is left alone.
// Deterministic and idempotent, like the other patch-twenty-* scripts.
const MEMBERS = 'path:Fe.WorkspaceMembersPage,Icon:E6,isHidden:!c[rn.WORKSPACE_MEMBERS]},';
export const ITEM = '{label:"Record rules",onClick:()=>window.location.assign("/settings/record-rules"),Icon:E6,isHidden:!c[rn.ROLES]},';

export function addRecordRules(source) {
  if (source.includes(MEMBERS + ITEM)) return source;
  const count = source.split(MEMBERS).length - 1;
  if (count !== 1) throw new Error(`Expected one Members settings item, found ${count}`);
  return source.replace(MEMBERS, () => MEMBERS + ITEM);
}

if (isMain(import.meta.url)) {
  const path = new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url);
  const source = await readFile(path, 'utf8');
  const patched = addRecordRules(source);
  if (patched !== source) await writeFile(path, patched);
}
