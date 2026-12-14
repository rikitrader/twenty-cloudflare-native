import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const assets = resolve(import.meta.dirname, '../frontend/assets');
const file = readdirSync(assets).find((name) => /^ImageInput-.*\.js$/.test(name));
if (!file) throw new Error('Missing Twenty ImageInput asset');

const path = resolve(assets, file);
const source = readFileSync(path, 'utf8');
const needle = '[j,S]=(0,l.useState)(!1),e=(0,B.isNonEmptyString)(s)?';
const broken = '[j,S]=(0,l.useState)(!1),(0,l.useEffect)(()=>{S(!1)},[s]),e=(0,B.isNonEmptyString)(s)?A({imageUrl:s,baseUrl:w}):null;return';
const previousPatch = '[j,S]=(0,l.useState)(!1),e=((0,l.useEffect)(()=>{S(!1)},[s]),(0,B.isNonEmptyString)(s)?A({imageUrl:s,baseUrl:w}):null);return';
const replacement = '[j,S]=(0,l.useState)(!1),e=((0,l.useEffect)(()=>{S(!1)},[s]),(0,B.isNonEmptyString)(s)?s.startsWith("/file/")?`${w}${s}`:A({imageUrl:s,baseUrl:w}):null);return';

if (source.includes(replacement)) {
  console.log(JSON.stringify({ result: 'passed', patched: 0, file }));
  process.exit(0);
}
if (source.includes(broken)) {
  writeFileSync(path, source.replace(broken, replacement));
  console.log(JSON.stringify({ result: 'passed', patched: 1, repaired: true, file }));
  process.exit(0);
}
if (source.includes(previousPatch)) {
  writeFileSync(path, source.replace(previousPatch, replacement));
  console.log(JSON.stringify({ result: 'passed', patched: 1, canonicalCorePicture: true, file }));
  process.exit(0);
}
if (!source.includes(needle)) throw new Error(`ImageInput load-error reset patch did not match ${file}`);

writeFileSync(path, source.replace(`${needle}A({imageUrl:s,baseUrl:w}):null;return`, replacement));
console.log(JSON.stringify({ result: 'passed', patched: 1, file }));
