import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dispatchDueProviderSync, requestProviderSync } from '../src/provider-sync-dispatch';
import type { Env } from '../src/types';
let db: DatabaseSync; let env: Env;
const now = new Date('2026-11-14T00:00:00.000Z');
beforeEach(()=>{
  db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');
  for(const file of readdirSync('migrations').filter(file=>file.endsWith('.sql')).sort())db.exec(readFileSync(`migrations/${file}`,'utf8'));
  const prepare=(sql:string)=>({bind:(...values:unknown[])=>{const statement=db.prepare(sql);return{first:async()=>statement.get(...values as never[])??null,all:async()=>({results:statement.all(...values as never[])}),run:async()=>({success:true,meta:statement.run(...values as never[])})};}});
  env={CRM_DB:{prepare},JOBS_QUEUE:{send:vi.fn().mockResolvedValue(undefined)}}as unknown as Env;
  db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run('ws','Workspace',now.toISOString());
});
afterEach(()=>db.close());
function account(id='account',status='connected'){
  db.prepare('INSERT INTO integration_accounts VALUES (?,?,?,?,?,?,?,?)').run(id,'ws','google','Account',status,'{}',now.toISOString(),now.toISOString());
  db.prepare('INSERT INTO integration_credentials (account_id,workspace_id,provider,encrypted_tokens,token_iv,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id,'ws','google','encrypted','iv',now.toISOString(),now.toISOString());
}
it('backfills only consented connections and sends one job per account per window',async()=>{
  account();account('disconnected','disconnected');
  expect((await dispatchDueProviderSync(env,now)).queued).toBe(1);
  expect((await dispatchDueProviderSync(env,now)).queued).toBe(0);
  expect((await dispatchDueProviderSync(env,new Date(now.getTime()+15*60_000))).queued).toBe(1);
  const sent=vi.mocked(env.JOBS_QUEUE!.send).mock.calls;
  expect(sent[0][0]).toMatchObject({data:{workspaceId:'ws',accountId:'account'},retainDedupe:true});
  expect((sent[0][0]as any).id).not.toBe((sent[1][0]as any).id);
});
it('persists retries using the same dispatch id without storming failed queue sends',async()=>{
  account();vi.mocked(env.JOBS_QUEUE!.send).mockRejectedValue(new Error('secret-provider-detail'));
  expect((await dispatchDueProviderSync(env,now)).failed).toBe(1);
  expect((await dispatchDueProviderSync(env,now)).failed).toBe(0);
  expect((await dispatchDueProviderSync(env,new Date(now.getTime()+60_000))).failed).toBe(1);
  const sent=vi.mocked(env.JOBS_QUEUE!.send).mock.calls;
  expect((sent[0][0]as any).id).toBe((sent[1][0]as any).id);
  expect(db.prepare('SELECT last_error FROM provider_sync_dispatch').get()).toEqual({last_error:'queue_dispatch_failed'});
});
it('does not overwrite a continuation requested while the queue send is in flight',async()=>{
  account();vi.mocked(env.JOBS_QUEUE!.send).mockImplementationOnce(async()=>{await requestProviderSync(env,'ws','account',now);});
  expect((await dispatchDueProviderSync(env,now)).queued).toBe(1);
  expect(db.prepare('SELECT next_due_at,dispatch_id FROM provider_sync_dispatch').get()).toEqual({next_due_at:now.toISOString(),dispatch_id:null});
  expect((await dispatchDueProviderSync(env,now)).queued).toBe(1);
});
it('recovers a crashed dispatcher at lease expiry with the original job id',async()=>{
  account();await requestProviderSync(env,'ws','account',now);
  db.prepare('UPDATE provider_sync_dispatch SET dispatch_id=?,lease_token=?,lease_until=?,next_due_at=?').run('stable-job','old-lease',new Date(now.getTime()-1).toISOString(),new Date(now.getTime()+15*60_000).toISOString());
  expect((await dispatchDueProviderSync(env,now)).queued).toBe(1);
  expect(vi.mocked(env.JOBS_QUEUE!.send).mock.calls[0][0]).toMatchObject({id:'stable-job'});
});
it('bounds each dispatch to twenty accounts and leaves the remainder due',async()=>{
  for(let i=0;i<25;i++)account(`account-${i}`);
  expect((await dispatchDueProviderSync(env,now)).queued).toBe(20);
  expect((await dispatchDueProviderSync(env,now)).queued).toBe(5);
});
it('does not consume a durable intent without a queue binding',async()=>{
  account();await requestProviderSync(env,'ws','account',now);
  const result=await dispatchDueProviderSync({...env,JOBS_QUEUE:undefined}as Env,now);
  expect(result.unavailable).toBe(true);
  expect(db.prepare('SELECT next_due_at,last_queued_at FROM provider_sync_dispatch').get()).toEqual({next_due_at:now.toISOString(),last_queued_at:null});
});
