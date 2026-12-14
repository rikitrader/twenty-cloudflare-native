import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {executeWebhookDelivery,validateWebhookDestination} from '../src/outbound-webhooks';
import { consumeJobBatch } from '../src/jobs';
import type {CloudflareTwentyJob,Env} from '../src/types';
let db:DatabaseSync;let env:Env;const workspace='webhook-workspace',now='2026-09-17T12:00:00.000Z';
beforeEach(()=>{db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort())db.exec(readFileSync(new URL(`../migrations/${name}`,import.meta.url),'utf8'));const prepare=(sql:string)=>({bind(...values:unknown[]){const statement=db.prepare(sql);return{first:async()=>statement.get(...values as never[])??null,all:async()=>({results:statement.all(...values as never[])}),run:async()=>({success:true,meta:statement.run(...values as never[])})};}});env={CRM_DB:{prepare},OUTBOUND_WEBHOOK_SECRET:'test-secret',WEBHOOK_ALLOWED_HOSTS:'hooks.example.test'} as unknown as Env;db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(workspace,'Webhook',now);db.prepare('INSERT INTO native_webhooks (id,workspace_id,name,url,events_json,active,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)').run('hook',workspace,'Hook','https://hooks.example.test/twenty','["crm.create"]',1,now,now);db.prepare("INSERT INTO webhook_deliveries (id,webhook_id,workspace_id,event_id,event_type,status,created_at,updated_at) VALUES ('delivery','hook',?,'event','crm.create','queued',?,?)").run(workspace,now,now);});afterEach(()=>{db.close();vi.unstubAllGlobals();});
const job:CloudflareTwentyJob={schemaVersion:1,id:'delivery',queueName:'twenty-jobs',jobName:'webhook.deliver',data:{deliveryId:'delivery',workspaceId:workspace,eventType:'crm.create',payload:{workspaceId:workspace,objectId:'record'}},createdAt:now,retryLimit:8,priority:0};
it('requires an explicit HTTPS host allowlist',()=>{expect(validateWebhookDestination('https://hooks.example.test/twenty',env)?.hostname).toBe('hooks.example.test');expect(validateWebhookDestination('https://127.0.0.1/internal',env)).toBeNull();expect(validateWebhookDestination('https://evil.example/twenty',env)).toBeNull();});
it('signs and records successful outbound delivery exactly once',async()=>{const calls:RequestInit[]=[];vi.stubGlobal('fetch',async(_url:URL|RequestInfo,init?:RequestInit)=>{calls.push(init??{});return new Response(null,{status:204});});expect((await executeWebhookDelivery(job,env)).status).toBe(204);expect(calls).toHaveLength(1);const headers=new Headers(calls[0].headers);expect(headers.get('x-twenty-webhook-signature')).toMatch(/^[0-9a-f]{64}$/);expect(db.prepare('SELECT status,attempts,response_status FROM webhook_deliveries WHERE id=?').get('delivery')).toEqual({status:'delivered',attempts:1,response_status:204});expect((await executeWebhookDelivery(job,env)).status).toBe(204);expect(calls).toHaveLength(1);});

/** One queue delivery of the job through the real runner, with its Durable Object calls recorded. */
async function runJob(attempts=1){
  const state={acquireLock:vi.fn(async()=>({acquired:true})),releaseLock:vi.fn(async()=>true),beginJobExecution:vi.fn(async()=>({disposition:'started',attempts})),markJobExecutionStarted:vi.fn(async()=>true),completeJobExecution:vi.fn(async()=>true),abandonJobExecution:vi.fn(async()=>true),abandonReservedJobExecution:vi.fn(async()=>false),quarantineJobExecution:vi.fn(async(_input:{failureCode:string})=>true)};
  const deadLetters:{reason:string}[]=[],message={id:'m',timestamp:new Date(),body:job,attempts,ack:vi.fn(),retry:vi.fn()};
  await consumeJobBatch({queue:'twenty-jobs',messages:[message]} as never,{...env,STATE_DO:{idFromName:()=>'id',get:()=>state},JOBS_DLQ:{send:async(failure:{reason:string})=>{deadLetters.push(failure);}}} as never);
  return{retry:message.retry.mock.calls.map(([options])=>options.delaySeconds),acked:message.ack.mock.calls.length,deadLetters:deadLetters.map(({reason})=>reason)};
}
const delivery=()=>db.prepare('SELECT status,attempts,response_status AS response FROM webhook_deliveries').get();
const notProcessed={'x-twenty-delivery':'not-processed'};
it.each([[425,{}],[429,{}],[503,notProcessed]] as const)('retries a receiver that answered %i with %j with bounded backoff, then delivers once',async(status,headers)=>{
  const receiver=vi.fn(async()=>new Response(null,{status,headers}));vi.stubGlobal('fetch',receiver);
  expect(await runJob(1)).toEqual({retry:[1],acked:0,deadLetters:[]});
  expect(await runJob(4)).toEqual({retry:[8],acked:0,deadLetters:[]});
  receiver.mockImplementation(async()=>new Response(null,{status:204}));
  expect(await runJob(5)).toEqual({retry:[],acked:1,deadLetters:[]});
  expect(delivery()).toEqual({status:'delivered',attempts:3,response:204});
});
it('stops retrying a throttled receiver at the job retry limit and leaves the delivery replayable',async()=>{
  vi.stubGlobal('fetch',async()=>new Response(null,{status:429}));
  expect(await runJob(job.retryLimit+1)).toEqual({retry:[],acked:1,deadLetters:['retry-limit-exceeded']});
  expect(delivery()).toEqual({status:'failed',attempts:1,response:429});
});
it.each([
  ['a timeout',async()=>{throw new DOMException('timed out','TimeoutError');}],
  ['a lost connection',async()=>{throw new TypeError('network connection lost');}],
  ...[408,500,502,503,504].map(status=>[`HTTP ${status}`,async()=>new Response(null,{status})] as const),
  ['HTTP 503 with only Retry-After',async()=>new Response(null,{status:503,headers:{'retry-after':'5'}})],
  ['HTTP 500 that claims it was not processed',async()=>new Response(null,{status:500,headers:notProcessed})],
] as const)('quarantines %s instead of resending work the receiver may have accepted',async(_name,receiver)=>{
  vi.stubGlobal('fetch',receiver);
  expect(await runJob()).toEqual({retry:[],acked:1,deadLetters:['executor-outcome-ambiguous']});
  expect(delivery()).toMatchObject({status:'failed',attempts:1});
});
it('names the delivery in a header that stays the same when it is sent again',async()=>{
  const sent:Headers[]=[];vi.stubGlobal('fetch',async(_url:unknown,init:RequestInit)=>{sent.push(new Headers(init.headers));return new Response(null,{status:sent.length===1?429:204});});
  await runJob(1);await runJob(2);
  expect(sent.map(headers=>headers.get('x-twenty-webhook-delivery-id'))).toEqual(['delivery','delivery']);
});
