import { DatabaseSync } from 'node:sqlite';
import { readFileSync,readdirSync } from 'node:fs';
import { afterEach,beforeEach,expect,it } from 'vitest';
import { collectOperationalContinuity, operationalContinuityStatus } from '../src/continuity';
import type { Env } from '../src/types';

let crm:DatabaseSync;let ops:DatabaseSync;let env:Env;
const adapter=(db:DatabaseSync)=>({prepare:(sql:string)=>({bind:(...values:unknown[])=>{const statement=db.prepare(sql);return{first:async()=>statement.get(...values as never[])??null,all:async()=>({results:statement.all(...values as never[])}),run:async()=>({success:true,meta:statement.run(...values as never[])})};},first:async()=>db.prepare(sql).get()??null})});
beforeEach(()=>{
  crm=new DatabaseSync(':memory:');ops=new DatabaseSync(':memory:');
  const migrations=readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort();
  for(const name of migrations){const sql=readFileSync(new URL(`../migrations/${name}`,import.meta.url),'utf8');crm.exec(sql);ops.exec(sql);}
  env={CRM_DB:adapter(crm),OPS_DB:adapter(ops),AI:{},CRM_EMAIL:{},CRM_EMAIL_FROM:'crm@example.test',ACCESS_REQUIRED:'true',ACCESS_TEAM_DOMAIN:'https://team.cloudflareaccess.com',ACCESS_AUD:'aud',WEBHOOK_TOKEN:'in',OUTBOUND_WEBHOOK_SECRET:'out',WEBHOOK_ALLOWED_HOSTS:'receiver.example.test'} as unknown as Env;
});
afterEach(()=>{crm.close();ops.close();});

it('persists a real passing operational sample without treating optional providers as required',async()=>{
  const sample=await collectOperationalContinuity(env,Date.parse('2026-09-17T00:00:00.000Z'));
  expect(sample).toMatchObject({crmD1Ok:true,opsD1Ok:true,newQuarantinedJobs:0,staleOutboxEvents:0,passed:true});
  expect(sample.providers.google).toMatchObject({configured:false,evidence:'not_configured'});
  expect(ops.prepare('SELECT passed FROM operational_continuity_samples').get()).toEqual({passed:1});
});

it('requires actual seven-day elapsed time and resets the clean window on failure or a large gap',async()=>{
  const insert=ops.prepare('INSERT INTO operational_continuity_samples VALUES (?,?,?,?,?,?,?,?,?,?)');
  const start=Date.parse('2026-09-10T00:00:00.000Z');
  for(let index=0;index<673;index++){
    const at=new Date(start+index*15*60_000).toISOString();
    insert.run(`sample-${index}`,at,'version',1,1,0,0,'{}',1,'{}');
  }
  const completedAt=start+672*15*60_000;
  let response=await operationalContinuityStatus(env,completedAt);let body=await response.json() as any;
  expect(body).toMatchObject({ready:true,status:'passed',consecutivePassedSamples:673,durationMs:604800000});
  expect(await (await operationalContinuityStatus(env,completedAt+30*60_000)).json()).toMatchObject({ready:true});
  for(const now of [completedAt+30*60_000+1,completedAt-1]) {
    expect(await (await operationalContinuityStatus(env,now)).json()).toMatchObject({ready:false,status:'collecting',latestSampleFresh:false});
  }
  insert.run('failure',new Date(start+673*15*60_000).toISOString(),'version',1,1,1,0,'{}',0,'{}');
  response=await operationalContinuityStatus(env);body=await response.json() as any;
  expect(body).toMatchObject({ready:false,status:'collecting',consecutivePassedSamples:0});
});

it('recovers from a large observation gap only after a new complete seven-day window',async()=>{
  const insert=ops.prepare('INSERT INTO operational_continuity_samples VALUES (?,?,?,?,?,?,?,?,?,?)');
  const start=Date.parse('2026-11-01T00:00:00.000Z');
  insert.run('old',new Date(start).toISOString(),'version',1,1,0,0,'{}',1,'{}');
  const restartedAt=start+60*60_000;
  insert.run('new-0',new Date(restartedAt).toISOString(),'version',1,1,0,0,'{}',1,'{}');
  expect(await (await operationalContinuityStatus(env,restartedAt)).json()).toMatchObject({ready:false,consecutivePassedSamples:1,durationMs:0});
  for(let index=1;index<673;index++) {
    insert.run(`new-${index}`,new Date(restartedAt+index*15*60_000).toISOString(),'version',1,1,0,0,'{}',1,'{}');
  }
  expect(await (await operationalContinuityStatus(env,restartedAt+604800000)).json()).toMatchObject({ready:true,consecutivePassedSamples:673,durationMs:604800000});
});

it('passes a native-session deployment that lists only the providers it runs, and still reports Access truthfully',async()=>{
  const native={...env,ACCESS_TEAM_DOMAIN:undefined,ACCESS_AUD:undefined,CONTINUITY_REQUIRED_PROVIDERS:'ai,email,webhooks'} as unknown as Env;
  const sample=await collectOperationalContinuity(native,Date.parse('2026-10-26T00:00:00.000Z'));
  expect(sample.passed).toBe(true);
  expect(sample.providers.access).toMatchObject({configured:false,evidence:'missing_access_configuration'});
  expect(sample.detail.requiredProviders).toEqual(['ai','email','webhooks']);
});

it('fails a sample when a required provider is missing or unknown, and defaults to requiring Access',async()=>{
  const noWebhooks={...env,WEBHOOK_TOKEN:undefined,CONTINUITY_REQUIRED_PROVIDERS:'ai,email,webhooks'} as unknown as Env;
  expect((await collectOperationalContinuity(noWebhooks)).passed).toBe(false);
  const unknown={...env,CONTINUITY_REQUIRED_PROVIDERS:'ai,email,telepathy'} as unknown as Env;
  expect((await collectOperationalContinuity(unknown)).passed).toBe(false);
  const defaulted={...env,ACCESS_TEAM_DOMAIN:undefined} as unknown as Env;
  const sample=await collectOperationalContinuity(defaulted);
  expect(sample.passed).toBe(false);
  expect(sample.detail.requiredProviders).toEqual(['ai','email','access','webhooks']);
});
