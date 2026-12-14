import { readFile, writeFile, readdir } from 'node:fs/promises';
import { isMain } from './is-main.mjs';

export const START = 'Ut=()=>{const{i18n:t,_:s}=N(),{accounts:o,loading:r}=te();';
export const END = ';export{Ut as SettingsAccounts};';
export const REPLACEMENT = 'Ut=()=>{(0,F.useEffect)(()=>{window.location.replace("/settings/provider-connections")},[]);return(0,e.jsx)("p",{children:"Opening email and calendar connections…"})}';

export function patchProviderConnections(source) {
  if (source.includes(REPLACEMENT)) return source;
  if (source.split(START).length !== 2 || source.split(END).length !== 2) throw new Error('Provider connection entry point changed; inspect the compiled asset before patching');
  const begin = source.indexOf(START), end = source.indexOf(END, begin);
  if (end < begin) throw new Error('Provider connection entry point markers are out of order');
  return source.slice(0, begin) + REPLACEMENT + source.slice(end);
}

export const SUBROUTES = ['SettingsAccountsEmails', 'SettingsAccountsCalendars', 'SettingsAccountsConfiguration',
  'SettingsAccountsNewImapSmtpCaldavConnection', 'SettingsAccountsEditImapSmtpCaldavConnection', 'SettingsAccountsNewEmailGroupChannel', 'SettingsNewAccount'];
export function patchProviderSubroute(source, name) {
  const marker = `export{ProviderConnectionsRedirect as ${name}}`;
  if (source.includes(marker)) return source;
  const expression = new RegExp(`export\\{[A-Za-z_$][\\w$]* as ${name}\\}`,'g');
  const matches = [...source.matchAll(expression)];
  if (matches.length !== 1) throw new Error(`Expected one ${name} route export, found ${matches.length}`);
  return 'import{ProviderConnectionsRedirect}from"./native-provider-connections-redirect.js";'+source.replace(expression, marker);
}

if (isMain(import.meta.url)) {
  const file = new URL('../frontend/assets/SettingsAccounts-CPz61_SS.js', import.meta.url);
  const source = await readFile(file, 'utf8'), patched = patchProviderConnections(source);
  if (patched !== source) await writeFile(file, patched);
  const directory = new URL('../frontend/assets/', import.meta.url), files = await readdir(directory);
  for (const name of SUBROUTES) {
    const matches = files.filter(file => file.startsWith(`${name}-`) && file.endsWith('.js'));
    if (matches.length !== 1) throw new Error(`Expected one ${name} asset, found ${matches.length}`);
    const path = new URL(matches[0], directory), original = await readFile(path, 'utf8');
    const output = patchProviderSubroute(original, name);
    if (output !== original) await writeFile(path, output);
  }
}
