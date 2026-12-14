import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const assets = resolve(import.meta.dirname, '../frontend/assets');
const file = readdirSync(assets).find((name) => /^WorkspaceMemberPictureUploader-.*\.js$/.test(name));
if (!file) throw new Error('Missing Twenty WorkspaceMemberPictureUploader asset');

const path = resolve(assets, file);
const source = readFileSync(path, 'utf8');
const before = 'S=`${G}/file/${O.CorePicture}/${s.id}`,await M({workspaceMemberId:a,update:{avatarUrl:S}});const _=s.url;i(_)&&P&&A(b=>b&&{...b,avatarUrl:_}),i(e)&&e(_??S),W(null),r(null)';
const previousPatch = 'S=`${G}/file/${O.CorePicture}/${s.id}`;const _=s.url;i(_)&&P&&A(b=>b&&{...b,avatarUrl:_}),i(e)&&e(_??S),await M({workspaceMemberId:a,update:{avatarUrl:S}}),W(null),r(null)';
const after = 'S=`${G}/file/${O.CorePicture}/${s.id}`,P&&A(b=>b&&{...b,avatarUrl:S}),i(e)&&e(S),await M({workspaceMemberId:a,update:{avatarUrl:S}}),W(null),r(null)';

if (source.includes(after)) {
  console.log(JSON.stringify({ result: 'passed', patched: 0, file }));
  process.exit(0);
}
if (!source.includes(before) && !source.includes(previousPatch)) {
  throw new Error(`Profile-picture canonical URL patch did not match ${file}`);
}

writeFileSync(path, source.replace(source.includes(before) ? before : previousPatch, after));
console.log(JSON.stringify({ result: 'passed', patched: 1, file }));
