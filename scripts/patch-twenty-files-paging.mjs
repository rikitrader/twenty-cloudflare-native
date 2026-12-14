import { readFile, writeFile } from 'node:fs/promises';
import { isMain } from './is-main.mjs';

// Twenty's Files tab asks for one page of attachments (60) and never for the next, so later files
// cannot be reached. Like the Notes tab, it now ends in the bundle's load-more trigger (`wk`), which
// is keyed by the number of rows so a page too short to push it out of view still loads the next.
// Deterministic and idempotent, like the other patch-twenty-* scripts.
const EDITS = [
  ['zjn=({attachments:e,canUploadFiles:t,loading:n,onUploadFiles:r,targetRecord:a})=>', 'zjn=({attachments:e,canUploadFiles:t,loading:n,onUploadFiles:r,targetRecord:a,loadMore:f})=>'],
  ['(0,i.jsx)(Bjn,{children:(0,i.jsx)(Vjn,{targetableObject:a,attachments:e})})', '(0,i.jsxs)(Bjn,{children:[(0,i.jsx)(Vjn,{targetableObject:a,attachments:e}),f]})'],
  ['{records:n,loading:r,totalCount:a}=ns({objectNameSingular:Ce.Attachment,', '{records:n,loading:r,totalCount:a,fetchMoreRecords:s,hasNextPage:o}=ns({objectNameSingular:Ce.Attachment,'],
  ['return{attachments:n,loading:r,totalCountAttachments:a}}', 'return{attachments:n,loading:r,totalCountAttachments:a,loadMore:o&&(0,i.jsx)(wk,{loading:!0,onLastRowVisible:s},n.length)}}'],
  ['{attachments:t,loading:n,totalCountAttachments:r}=Hjn(e)', '{attachments:t,loading:n,totalCountAttachments:r,loadMore:c}=Hjn(e)'],
  ['(0,i.jsx)(zjn,{attachments:t,canUploadFiles:s,loading:n,onUploadFiles:o,targetRecord:e})', '(0,i.jsx)(zjn,{attachments:t,canUploadFiles:s,loading:n,onUploadFiles:o,targetRecord:e,loadMore:c})'],
];
/** The trigger the edits call. Under another name or shape the tab would break only when opened. */
const LOAD_MORE = ',wk=({loading:e,onLastRowVisible:t})=>{const{ref:n}=RD({onChange:r=>{r&&t()}});return';

export function pageFilesTab(source) {
  const count = (text) => source.split(text).length - 1;
  const requireOne = (text) => { if (count(text) !== 1) throw new Error(`Expected one Files tab anchor, found ${count(text)}: ${text.slice(0, 60)}`); };
  requireOne(LOAD_MORE);
  if (EDITS.every(([, after]) => count(after) === 1)) return source;
  for (const [before] of EDITS) requireOne(before);
  return EDITS.reduce((text, [before, after]) => text.replace(before, () => after), source);
}

if (isMain(import.meta.url)) {
  const path = new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url);
  const source = await readFile(path, 'utf8');
  const patched = pageFilesTab(source);
  if (patched !== source) await writeFile(path, patched);
}
