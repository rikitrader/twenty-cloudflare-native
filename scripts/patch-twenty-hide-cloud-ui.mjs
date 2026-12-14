import { readFile, writeFile } from 'node:fs/promises';
import { isMain } from './is-main.mjs';

// Settings › Communications (email group channels, campaigns) depends on Twenty Cloud's messaging
// stack, which this Worker doesn't run. Its menu item shares the general WORKSPACE permission,
// so it can't be hidden through permission flags like Applications, Accounts or AI settings.
// Deterministic and idempotent, like the other patch-twenty-* scripts.
export const COMMUNICATIONS_ITEM = 'path:Fe.WorkspaceCommunications,Icon:Ege,isHidden:!c[rn.WORKSPACE]';
export const COMMUNICATIONS_HIDDEN = 'path:Fe.WorkspaceCommunications,Icon:Ege,isHidden:!0/* cloudflare-native: no messaging stack */';

export function hideCloudUi(source) {
  if (source.includes(COMMUNICATIONS_HIDDEN)) return source;
  const count = source.split(COMMUNICATIONS_ITEM).length - 1;
  if (count !== 1) throw new Error(`Expected one Communications settings item, found ${count}`);
  return source.replace(COMMUNICATIONS_ITEM, COMMUNICATIONS_HIDDEN);
}

if (isMain(import.meta.url)) {
  const path = new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url);
  const source = await readFile(path, 'utf8');
  const patched = hideCloudUi(source);
  if (patched !== source) await writeFile(path, patched);
}
