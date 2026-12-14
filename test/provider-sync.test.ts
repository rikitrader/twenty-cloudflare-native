import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { encryptProviderValue } from '../src/provider-crypto';
import { executeProviderSync } from '../src/provider-sync';
import type { Env } from '../src/types';

const workspace = 'provider-sync-workspace';
const account = 'provider-sync-account';
const now = '2026-09-17T00:00:00.000Z';
let db: DatabaseSync;
let env: Env;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  const prepare = (sql: string) => ({ bind: (...values: unknown[]) => {
    const statement = db.prepare(sql);
    return {
      first: async () => statement.get(...values as never[]) ?? null,
      all: async () => ({ results: statement.all(...values as never[]) }),
      run: async () => ({ success: true, meta: statement.run(...values as never[]) }),
    };
  } });
  env = {
    INTEGRATION_ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(11))),
    CRM_DB: { prepare, batch: async (statements: Array<{ run: () => Promise<unknown> }>) => { db.exec('BEGIN'); try { const results = []; for (const statement of statements) results.push(await statement.run()); db.exec('COMMIT'); return results; } catch (error) { db.exec('ROLLBACK'); throw error; } } },
  } as unknown as Env;
  db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(workspace, 'Provider sync', now);
  db.prepare('INSERT INTO integration_accounts VALUES (?,?,?,?,?,?,?,?)')
    .run(account, workspace, 'google', 'Provider Owner', 'connected', '{}', now, now);
  db.prepare('INSERT INTO integration_sync_state (account_id,workspace_id,updated_at) VALUES (?,?,?)')
    .run(account, workspace, now);
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

async function storeTokens(provider:'google'|'microsoft'='google') {
  db.prepare('UPDATE integration_accounts SET account_type=? WHERE id=?').run(provider,account);
  const encrypted = await encryptProviderValue(env, {
    access_token: 'real-access-token',
    refresh_token: 'real-refresh-token',
    expires_at: '2099-01-01T00:00:00.000Z',
  }, `integration:${workspace}:${account}:${provider}`);
  db.prepare('INSERT INTO integration_credentials (account_id,workspace_id,provider,encrypted_tokens,token_iv,scopes_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(account, workspace, provider, encrypted.ciphertext, encrypted.iv, '["calendar","mail"]', now, now);
}

function googleFetch(count=1){return vi.fn(async(raw:string|URL)=>{
 const url=new URL(String(raw));
 if(url.pathname.includes('/calendar/'))return Response.json({items:[{id:'event-1',summary:'Provider meeting',start:{dateTime:'2026-11-18T14:00:00-08:00'},end:{dateTime:'2026-11-18T15:00:00-08:00'}}],nextSyncToken:'calendar-42'});
 if(url.pathname.endsWith('/labels'))return Response.json({labels:[{id:'INBOX',name:'Inbox',type:'system'}]});
 if(url.pathname.endsWith('/profile'))return Response.json({historyId:'100'});
 if(url.pathname.endsWith('/messages'))return Response.json({messages:Array.from({length:count},(_,i)=>({id:`message-${i}`}))});
 if(url.pathname.endsWith('/history'))return Response.json({historyId:'200',history:[]});
 return Response.json({id:url.pathname.split('/').at(-1),threadId:'thread-1',labelIds:['INBOX','UNREAD'],payload:{headers:[{name:'Subject',value:'Provider message'},{name:'From',value:'sender@example.test'}],body:{data:btoa('Message body')}}});
});}
const job=()=>({schemaVersion:1,id:crypto.randomUUID(),queueName:'twenty-jobs',jobName:'provider.sync',data:{workspaceId:workspace,accountId:account},createdAt:new Date().toISOString(),retryLimit:5,priority:0});
it('synchronizes encrypted Google credentials into scoped records and completes only after history replay',async()=>{
 await storeTokens();const fetch=googleFetch();vi.stubGlobal('fetch',fetch);
 expect((await executeProviderSync(job(),env)).status).toBe(204);
 expect(db.prepare('SELECT workspace_id,title,starts_at FROM native_calendar_events').get()).toEqual({workspace_id:workspace,title:'Provider meeting',starts_at:'2026-11-18T14:00:00-08:00'});
 expect(db.prepare('SELECT subject,body_text,is_read FROM integration_messages').get()).toEqual({subject:'Provider message',body_text:'Message body',is_read:0});
 const stored=db.prepare('SELECT messaging_cursor,last_completed_at,last_error_code FROM integration_sync_state').get() as any;
 expect(JSON.parse(stored.messaging_cursor)).toMatchObject({phase:'complete',google:{historyId:'200'}});expect(stored.last_completed_at).toBeTruthy();expect(stored.last_error_code).toBeNull();
 expect(fetch.mock.calls.find(call=>String(call[0]).includes('/profile'))).toBeTruthy();
});
it('checkpoints long synchronization and durably requests continuation without false completion',async()=>{
 await storeTokens();vi.stubGlobal('fetch',googleFetch(100));
 expect((await executeProviderSync(job(),env)).status).toBe(202);
 const first=db.prepare('SELECT messaging_cursor,last_completed_at FROM integration_sync_state').get() as any;
 expect(first.last_completed_at).toBeNull();expect(JSON.parse(first.messaging_cursor).google.pending.length).toBeGreaterThan(0);
 expect(db.prepare('SELECT COUNT(*) as count FROM provider_sync_dispatch').get()).toEqual({count:1});
 for(let i=0;i<4;i++){const result=await executeProviderSync(job(),env);if(result.status===204)break;expect(result.status).toBe(202);}
 expect(db.prepare('SELECT COUNT(*) as count FROM integration_messages').get()).toEqual({count:100});expect((db.prepare('SELECT last_completed_at FROM integration_sync_state').get() as any).last_completed_at).toBeTruthy();
});
it('preserves the last durable checkpoint on provider failure, then retries successfully',async()=>{
 await storeTokens();const original=googleFetch();let failed=false;
 vi.stubGlobal('fetch',vi.fn(async(raw:string|URL)=>{if(String(raw).includes('format=full')&&!failed){failed=true;return new Response(null,{status:503});}return original(raw);}));
 expect((await executeProviderSync(job(),env)).status).toBe(503);
 const saved=JSON.parse((db.prepare('SELECT messaging_cursor FROM integration_sync_state').get() as any).messaging_cursor);
 expect(saved.google.pending).toEqual([{id:'message-0',deleted:false}]);expect(saved.lease).toBeUndefined();
 expect((await executeProviderSync(job(),env)).status).toBe(204);
 expect(db.prepare('SELECT COUNT(*) as count FROM integration_messages').get()).toEqual({count:1});
});
it('rejects a concurrent account execution before provider calls',async()=>{
 await storeTokens();const fetch=googleFetch();vi.stubGlobal('fetch',fetch);
 const checkpoint={version:1,provider:'google',phase:'calendar',calendar:{},lease:{owner:'other',until:Date.now()+60000}};
 db.prepare('UPDATE integration_sync_state SET messaging_cursor=?').run(JSON.stringify(checkpoint));
 expect((await executeProviderSync(job(),env)).status).toBe(503);expect(fetch).not.toHaveBeenCalled();
 expect(JSON.parse((db.prepare('SELECT messaging_cursor FROM integration_sync_state').get() as any).messaging_cursor).lease.owner).toBe('other');
});
it('does not persist provider data after disconnect during an in-flight request',async()=>{
 await storeTokens();vi.stubGlobal('fetch',vi.fn(async()=>{db.prepare("UPDATE integration_accounts SET status='disconnected'").run();return Response.json({items:[{id:'event',summary:'Should not persist',start:{dateTime:'2026-11-18T14:00:00Z'}}],nextSyncToken:'s'});}));
 expect((await executeProviderSync(job(),env)).status).toBe(503);expect(db.prepare('SELECT COUNT(*) as count FROM native_calendar_events').get()).toEqual({count:0});
});
it('fails closed on malicious continuation URLs without sending credentials to them',async()=>{
 await storeTokens();db.prepare('UPDATE integration_sync_state SET messaging_cursor=?').run(JSON.stringify({version:1,provider:'google',phase:'calendar',calendar:{url:'https://graph.microsoft.com/v1.0/me/messages',start:now,end:now,full:false,startedAt:now}}));
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);expect((await executeProviderSync(job(),env)).status).toBe(503);expect(fetch).not.toHaveBeenCalled();
});
it('applies calendar cancellation tombstones without requiring start fields and queues deletes',async()=>{
 await storeTokens();vi.stubGlobal('fetch',googleFetch());expect((await executeProviderSync(job(),env)).status).toBe(204);
 const original=googleFetch();vi.stubGlobal('fetch',vi.fn(async(raw:string|URL)=>String(raw).includes('/calendar/')?Response.json({items:[{id:'event-1',status:'cancelled'}],nextSyncToken:'calendar-43'}):original(raw)));
 expect((await executeProviderSync(job(),env)).status).toBe(204);expect(db.prepare('SELECT status FROM native_calendar_events').get()).toEqual({status:'cancelled'});
 expect(db.prepare("SELECT COUNT(*) as count FROM calendar_sync_outbox WHERE action='delete'").get()).toEqual({count:1});
});
it('uses folder-scoped Microsoft deltas with immutable IDs and explicit UTC calendar timestamps',async()=>{
 await storeTokens('microsoft');const fetch=vi.fn(async(raw:string|URL)=>{const url=new URL(String(raw));if(url.pathname.includes('/calendarView/'))return Response.json({value:[{id:'event-1',subject:'UTC meeting',start:{dateTime:'2026-11-18T22:00:00',timeZone:'UTC'},end:{dateTime:'2026-11-18T23:00:00',timeZone:'UTC'}}],'@odata.deltaLink':'https://graph.microsoft.com/v1.0/me/calendarView/delta?done=1'});if(url.pathname.endsWith('/mailFolders'))return Response.json({value:[{id:'INBOX',displayName:'Inbox'}]});expect(url.pathname).toBe('/v1.0/me/mailFolders/INBOX/messages/delta');return Response.json({value:[{id:'message',subject:'Graph message',parentFolderId:'INBOX',body:{contentType:'text',content:'Full plain text'}}],'@odata.deltaLink':'https://graph.microsoft.com/v1.0/me/mailFolders/INBOX/messages/delta?done=1'});});vi.stubGlobal('fetch',fetch);
 expect((await executeProviderSync(job(),env)).status).toBe(204);expect(db.prepare('SELECT starts_at FROM native_calendar_events').get()).toEqual({starts_at:'2026-11-18T22:00:00Z'});expect(db.prepare('SELECT body_text FROM integration_messages').get()).toEqual({body_text:'Full plain text'});
 expect((fetch.mock.calls[0] as any)[1]).toMatchObject({redirect:'error',headers:{Prefer:'IdType="ImmutableId", outlook.timezone="UTC", odata.maxpagesize=25'}});
});

it.each(['disconnect','steal','expire','reconnect'] as const)('atomically fences data and outbox writes when %s occurs after the pre-write guard',async mode=>{
 await storeTokens();vi.stubGlobal('fetch',googleFetch());const batch=env.CRM_DB!.batch.bind(env.CRM_DB);let injected=false;
 env.CRM_DB!.batch=(async(statements:any[])=>{
   if(!injected){injected=true;
    if(mode==='disconnect')db.prepare("UPDATE integration_accounts SET status='disconnected'").run();
    if(mode==='reconnect')db.prepare("UPDATE integration_credentials SET token_iv='new-generation'").run();
    if(mode==='steal'||mode==='expire'){const saved=JSON.parse((db.prepare('SELECT messaging_cursor FROM integration_sync_state').get() as any).messaging_cursor);saved.lease={owner:'successor',until:mode==='expire'?0:Date.now()+60000};db.prepare('UPDATE integration_sync_state SET messaging_cursor=?').run(JSON.stringify(saved));}
   }
   return batch(statements);
 }) as any;
 expect((await executeProviderSync(job(),env)).status).toBe(503);
 expect(db.prepare('SELECT COUNT(*) as count FROM native_calendar_events').get()).toEqual({count:0});
 expect(db.prepare('SELECT COUNT(*) as count FROM calendar_sync_outbox').get()).toEqual({count:0});
 expect((db.prepare('SELECT last_completed_at FROM integration_sync_state').get() as any).last_completed_at).toBeNull();
});

it('does not overwrite tokens or refresh claim after reconnect during refresh',async()=>{
 await storeTokens();env.GOOGLE_OAUTH_CLIENT_ID='client';env.GOOGLE_OAUTH_CLIENT_SECRET='client-secret';
 const replacement=await encryptProviderValue(env,{access_token:'new-access',refresh_token:'new-refresh',expires_at:'2099-01-01T00:00:00Z'},`integration:${workspace}:${account}:google`);
 vi.stubGlobal('fetch',vi.fn(async(raw:string|URL)=>{
  if(String(raw).includes('oauth2.googleapis.com')){db.prepare('UPDATE integration_credentials SET encrypted_tokens=?,token_iv=?,refresh_claimed_at=?').run(replacement.ciphertext,replacement.iv,'new-refresh-claim');return Response.json({access_token:'stale-refreshed',refresh_token:'stale-refresh',expires_in:3600});}
  return new Response(null,{status:401});
 }));
 expect((await executeProviderSync(job(),env)).status).toBe(503);
 expect(db.prepare('SELECT encrypted_tokens,token_iv,refresh_claimed_at FROM integration_credentials').get()).toEqual({encrypted_tokens:replacement.ciphertext,token_iv:replacement.iv,refresh_claimed_at:'new-refresh-claim'});
});

it('preserves excluded Microsoft folder preferences across disappearance and restoration',async()=>{
 await storeTokens('microsoft');
 db.prepare('INSERT INTO integration_message_folders (account_id,workspace_id,provider_folder_id,name,is_synced,updated_at) VALUES (?,?,?,?,0,?)').run(account,workspace,'private','Private',now);
 db.prepare('UPDATE integration_sync_state SET messaging_cursor=?').run(JSON.stringify({version:1,provider:'microsoft',phase:'complete',calendar:{url:'https://graph.microsoft.com/v1.0/me/calendarView/delta?done=1',start:'2026-11-01T00:00:00Z',end:'2027-11-01T00:00:00Z',full:false,startedAt:now},microsoft:{folders:{private:'https://graph.microsoft.com/v1.0/me/mailFolders/private/messages/delta?old=1'},order:['private'],index:1,discover:[],discovering:false}}));
 let restored=false;const fetch=vi.fn(async(raw:string|URL)=>{const url=String(raw);if(url.includes('/calendarView/'))return Response.json({value:[],'@odata.deltaLink':'https://graph.microsoft.com/v1.0/me/calendarView/delta?done=2'});if(url.includes('/mailFolders?'))return Response.json({value:restored?[{id:'private',displayName:'Private'}]:[]});throw new Error('excluded mailbox content requested');});vi.stubGlobal('fetch',fetch);
 expect((await executeProviderSync(job(),env)).status).toBe(204);expect(db.prepare("SELECT is_synced FROM integration_message_folders WHERE provider_folder_id='private'").get()).toEqual({is_synced:0});
 restored=true;expect((await executeProviderSync(job(),env)).status).toBe(204);expect(db.prepare("SELECT is_synced FROM integration_message_folders WHERE provider_folder_id='private'").get()).toEqual({is_synced:0});
});
