import { readFileSync, readdirSync } from 'node:fs';
import { expect,it } from 'vitest';
import { patchProviderConnections, patchProviderSubroute, SUBROUTES, REPLACEMENT } from '../scripts/patch-twenty-provider-connections.mjs';
it('routes compiled Settings Accounts to the authenticated native connections UI idempotently',()=>{
  const source=readFileSync('frontend/assets/SettingsAccounts-CPz61_SS.js','utf8'),patched=patchProviderConnections(source);
  expect(patched).toContain(REPLACEMENT);expect(patchProviderConnections(patched)).toBe(patched);
  expect(patched).toContain(';export{Ut as SettingsAccounts};');
});
it('refuses a changed entry point instead of silently shipping broken navigation',()=>{expect(()=>patchProviderConnections('different upstream bundle')).toThrow('entry point changed');});

it('redirects every legacy account settings subroute idempotently',()=>{for(const name of SUBROUTES){const file=readdirSync('frontend/assets').find(file=>file.startsWith(`${name}-`)&&file.endsWith('.js'))!;const patched=patchProviderSubroute(readFileSync(`frontend/assets/${file}`,'utf8'),name);expect(patched).toContain(`export{ProviderConnectionsRedirect as ${name}}`);expect(patchProviderSubroute(patched,name)).toBe(patched);}expect(()=>patchProviderSubroute('changed','SettingsAccountsEmails')).toThrow('Expected one');});
