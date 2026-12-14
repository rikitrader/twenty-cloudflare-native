import { DatabaseSync } from 'node:sqlite';
import { readFileSync,readdirSync } from 'node:fs';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { handleCorporateOsApi } from '../src/corporate-os';
import { corporateOsPage } from '../src/corporate-os-page';
import { provisionCorporateOs } from '../src/corporate-os-provisioner';
import { CORPORATE_AGENTS,CORPORATE_WORKFLOWS,profileSchema } from '../src/corporate-os-manifest';
import { executeNativeJob } from '../src/native-job-executor';
import { compatibilityId } from '../src/compatibility-id';
import { handleGraphql } from '../src/graphql-compat';
import { crmMetadata } from '../src/crm-metadata';
import type { CloudflareTwentyJob,Env } from '../src/types';

const hq='corporate-hq',lab='automation-lab',other='other-workspace',ownerId='11111111-1111-4111-8111-111111111111',adminId='22222222-2222-4222-8222-222222222222',memberId='33333333-3333-4333-8333-333333333333',now='2026-09-18T12:00:00.000Z';
const owner=`user:${ownerId}`,admin=`user:${adminId}`,member=`user:${memberId}`;
let db:DatabaseSync;let env:Env;const queued:CloudflareTwentyJob[]=[];

beforeEach(()=>{
  queued.length=0;db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort())db.exec(readFileSync(new URL(`../migrations/${name}`,import.meta.url),'utf8'));
  const prepare=(sql:string)=>({bind(...values:unknown[]){const statement=db.prepare(sql);return{first:async()=>statement.get(...values as never[])??null,all:async()=>({results:statement.all(...values as never[])}),run:async()=>({success:true,meta:statement.run(...values as never[])})};}});
  env={ACCESS_REQUIRED:'true',AI_MODEL:'@cf/test/model',CRM_DB:{prepare,batch:async(statements:{run:()=>Promise<unknown>}[])=>{db.exec('BEGIN');try{const out=[];for(const statement of statements)out.push(await statement.run());db.exec('COMMIT');return out;}catch(error){db.exec('ROLLBACK');throw error;}}},JOBS_QUEUE:{send:vi.fn(async(job:CloudflareTwentyJob)=>{queued.push(job);})}} as unknown as Env;
  for(const workspace of [hq,lab,other])db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(workspace,workspace,now);
  for(const [id,email] of [[ownerId,'owner@example.test'],[adminId,'admin@example.test'],[memberId,'member@example.test']]as const)db.prepare('INSERT INTO native_users (id,email,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id,email,'x','x',now,now);
  for(const workspace of [hq,lab])for(const [subject,role]of[[owner,'owner'],[admin,'admin'],[member,'member']]as const)db.prepare('INSERT INTO workspace_members VALUES (?,?,?,?,?)').run(workspace,subject,role,'active',now);
  db.prepare('INSERT INTO native_sessions VALUES (?,?,?,?,?,?,NULL)').run('owner-session-token',hq,owner,now,now,'2099-01-01T00:00:00.000Z');db.prepare('INSERT INTO native_sessions VALUES (?,?,?,?,?,?,NULL)').run('admin-session-token',hq,admin,now,now,'2099-01-01T00:00:00.000Z');db.prepare('INSERT INTO native_sessions VALUES (?,?,?,?,?,?,NULL)').run('member-session-token',hq,member,now,now,'2099-01-01T00:00:00.000Z');
});
afterEach(()=>{vi.unstubAllGlobals();db.close();});
const request=(path:string,method='GET',payload?:unknown,session='owner-session-token',workspace=hq)=>new Request(`https://crm.example.test${path}`,{method,headers:{cookie:`twenty_session=${session}`,'x-workspace-id':workspace,'content-type':'application/json',origin:'https://crm.example.test'},body:payload===undefined?undefined:JSON.stringify(payload)});

describe('Corporate OS provisioning',()=>{
  it('provisions the Corporate HQ schema, roles, views and truthful adapters idempotently',async()=>{
    const schema=profileSchema('corporate_hq');
    const first=await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner});
    expect(first.summary.modules).toBe(schema.modules.length);expect(first.summary.agents).toBe(schema.agents.length);expect(first.summary.workflows).toBe(schema.workflows.length);expect(first.summary.syntheticRecords).toBe(0);
    expect(db.prepare('SELECT COUNT(*) count FROM corporate_os_modules WHERE workspace_id=?').get(hq)).toEqual({count:schema.modules.length});
    expect(db.prepare('SELECT COUNT(*) count FROM corporate_agent_definitions WHERE workspace_id=?').get(hq)).toEqual({count:schema.agents.length});
    expect(db.prepare('SELECT COUNT(*) count FROM native_workflows WHERE workspace_id=?').get(hq)).toEqual({count:schema.workflows.length});
    expect(db.prepare("SELECT COUNT(*) count FROM corporate_integration_adapters WHERE workspace_id=? AND status='not_connected'").get(hq)).toEqual({count:schema.integrations.length});
    expect(db.prepare('SELECT COUNT(*) count FROM custom_records WHERE workspace_id=?').get(hq)).toEqual({count:0});
    const countsBefore={objects:(db.prepare('SELECT COUNT(*) count FROM custom_objects WHERE workspace_id=?').get(hq)as{count:number}).count,fields:(db.prepare('SELECT COUNT(*) count FROM custom_fields WHERE workspace_id=?').get(hq)as{count:number}).count,views:(db.prepare('SELECT COUNT(*) count FROM saved_views WHERE workspace_id=?').get(hq)as{count:number}).count};
    db.prepare("UPDATE custom_objects SET label='User customized goal' WHERE workspace_id=? AND object_key='strategy_goal'").run(hq);
    await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner});
    expect({objects:(db.prepare('SELECT COUNT(*) count FROM custom_objects WHERE workspace_id=?').get(hq)as{count:number}).count,fields:(db.prepare('SELECT COUNT(*) count FROM custom_fields WHERE workspace_id=?').get(hq)as{count:number}).count,views:(db.prepare('SELECT COUNT(*) count FROM saved_views WHERE workspace_id=?').get(hq)as{count:number}).count}).toEqual(countsBefore);
    expect(db.prepare("SELECT label FROM custom_objects WHERE workspace_id=? AND object_key='strategy_goal'").get(hq)).toEqual({label:'User customized goal'});
  });

  it('isolates Automation Lab, seeds synthetic records, and never enables external actions',async()=>{
    const labSchema=profileSchema('automation_lab');
    await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner});await provisionCorporateOs(env,{workspaceId:lab,profile:'automation_lab',actorSubject:owner});
    expect(db.prepare('SELECT profile,lab_only,external_actions_enabled FROM corporate_os_installations WHERE workspace_id=?').get(lab)).toEqual({profile:'automation_lab',lab_only:1,external_actions_enabled:0});
    expect(db.prepare('SELECT COUNT(*) count FROM custom_records WHERE workspace_id=?').get(lab)).toEqual({count:labSchema.objects.length});expect(db.prepare('SELECT COUNT(*) count FROM custom_records WHERE workspace_id=?').get(hq)).toEqual({count:0});
    const sample=db.prepare('SELECT data_json FROM custom_records WHERE workspace_id=? LIMIT 1').get(lab)as{data_json:string};expect(JSON.parse(sample.data_json).sourceProvenance).toContain('Synthetic Automation Lab');
  });

  it('resolves Twenty camel-case custom-object roots and keeps their records workspace-isolated',async()=>{
    await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner});
    await provisionCorporateOs(env,{workspaceId:lab,profile:'automation_lab',actorSubject:owner});
    db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,NULL)').run('lab-execution-record',lab,'lab_execution',JSON.stringify({name:'LAB execution record',status:'queued'}),now,now);
    db.prepare('INSERT INTO native_sessions VALUES (?,?,?,?,?,?,NULL)').run('lab-owner-session-token',lab,owner,now,now,'2099-01-01T00:00:00.000Z');
    const query='query FindManyLabExecutions { labExecutions { nodes { id name } totalCount } }';
    const labRequest=new Request('https://crm.example.test/graphql',{method:'POST',headers:{cookie:'twenty_session=lab-owner-session-token','content-type':'application/json'},body:JSON.stringify({operationName:'FindManyLabExecutions',query,variables:{objectName:'labExecution'}})});
    const labResponse=(await handleGraphql(labRequest,env))!;
    expect(labResponse.status).toBe(200);
    const labPayload=await labResponse.json() as any;
    expect(labPayload.data.labExecutions.nodes.some((row:any)=>row.name==='LAB execution record')).toBe(true);

    const hqRequest=new Request('https://crm.example.test/graphql',{method:'POST',headers:{cookie:'twenty_session=owner-session-token','content-type':'application/json'},body:JSON.stringify({operationName:'FindManyLabExecutions',query,variables:{}})});
    const hqResponse=(await handleGraphql(hqRequest,env))!;
    expect(hqResponse.status).toBe(400);
  });

  it('gives each profile its own schema, view IDs, metadata IDs, and relation graph',async()=>{
    await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner});
    await provisionCorporateOs(env,{workspaceId:other,profile:'restricted_corporate',actorSubject:owner});
    const hqObjects=await crmMetadata(env,hq);
    const restrictedObjects=await crmMetadata(env,other);
    expect(hqObjects.some(object=>object.nameSingular==='invoice_reference')).toBe(true);
    expect(restrictedObjects.some(object=>object.nameSingular==='invoice_reference')).toBe(false);
    expect(hqObjects.some(object=>object.nameSingular==='compensation_change')).toBe(false);
    expect(restrictedObjects.some(object=>object.nameSingular==='compensation_change')).toBe(true);
    const hqMatter=hqObjects.find(object=>object.nameSingular==='legal_matter');
    const restrictedMatter=restrictedObjects.find(object=>object.nameSingular==='legal_matter');
    const hqContract=hqObjects.find(object=>object.nameSingular==='contract');
    const restrictedContract=restrictedObjects.find(object=>object.nameSingular==='contract');
    const hqContractField=hqMatter.fieldsList.find((field:any)=>field.name==='contractId');
    const restrictedContractField=restrictedMatter.fieldsList.find((field:any)=>field.name==='contractId');
    expect(hqContractField.relation.targetObjectMetadata.id).toBe(hqContract.id);
    expect(restrictedContractField.relation.targetObjectMetadata.id).toBe(restrictedContract.id);
    expect(hqContractField.relation.targetObjectMetadata.id).not.toBe(restrictedContractField.relation.targetObjectMetadata.id);
    expect(hqContractField.settings).toEqual(expect.objectContaining({relationType:'MANY_TO_ONE',joinColumnName:'contractId'}));
    const hqView=db.prepare("SELECT id FROM saved_views WHERE workspace_id=? AND object_type='contract' ORDER BY id LIMIT 1").get(hq)as{id:string};
    const restrictedView=db.prepare("SELECT id FROM saved_views WHERE workspace_id=? AND object_type='contract' ORDER BY id LIMIT 1").get(other)as{id:string};
    expect(hqView.id).not.toBe(restrictedView.id);
  });

  it('reconciles a legacy shared catalog into the Automation Lab schema without leaving stale metadata',async()=>{
    await provisionCorporateOs(env,{workspaceId:lab,profile:'corporate_hq',actorSubject:owner});
    const staleKey='invoice_reference';
    const staleSyntheticId=await compatibilityId(`corporate-os:synthetic:${lab}:${staleKey}`);
    db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,NULL)').run(staleSyntheticId,lab,staleKey,JSON.stringify({name:'LAB legacy invoice',sourceProvenance:'Synthetic Automation Lab legacy fixture'}),now,now);
    await provisionCorporateOs(env,{workspaceId:lab,profile:'automation_lab',actorSubject:owner});
    const expectedKeys=profileSchema('automation_lab').objects.map(object=>object.key).sort();
    const actualKeys=(db.prepare('SELECT object_key FROM custom_objects WHERE workspace_id=? ORDER BY object_key').all(lab)as{object_key:string}[]).map(row=>row.object_key);
    expect(actualKeys).toEqual(expectedKeys);
    expect(db.prepare('SELECT COUNT(*) count FROM custom_objects WHERE workspace_id=? AND object_key=?').get(lab,staleKey)).toEqual({count:0});
    expect(db.prepare('SELECT COUNT(*) count FROM custom_fields WHERE workspace_id=? AND object_type=?').get(lab,staleKey)).toEqual({count:0});
    expect(db.prepare('SELECT COUNT(*) count FROM saved_views WHERE workspace_id=? AND object_type=?').get(lab,staleKey)).toEqual({count:0});
    expect(db.prepare('SELECT COUNT(*) count FROM custom_records WHERE workspace_id=? AND object_key=?').get(lab,staleKey)).toEqual({count:0});
  });

  it('refuses profile reconciliation when it would orphan a real workspace record',async()=>{
    await provisionCorporateOs(env,{workspaceId:other,profile:'corporate_hq',actorSubject:owner});
    db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,NULL)').run('real-invoice',other,'invoice_reference',JSON.stringify({name:'Real invoice',sourceProvenance:'Imported accounting system'}),now,now);
    await expect(provisionCorporateOs(env,{workspaceId:other,profile:'restricted_corporate',actorSubject:owner})).rejects.toThrow('PROFILE_SCHEMA_HAS_RECORDS:invoice_reference');
    expect(db.prepare('SELECT COUNT(*) count FROM custom_objects WHERE workspace_id=? AND object_key=?').get(other,'invoice_reference')).toEqual({count:1});
    expect(db.prepare('SELECT COUNT(*) count FROM custom_records WHERE workspace_id=? AND object_key=?').get(other,'invoice_reference')).toEqual({count:1});
  });

  it('supports a dry run without persisting anything and denies member provisioning',async()=>{
    const before=(await (await handleCorporateOsApi(request('/api/corporate-os/status'),env))!.json()as any).data;expect(before).toEqual(expect.objectContaining({installed:false,status:'not_installed'}));
    const dry=await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner,dryRun:true});expect(dry.dryRun).toBe(true);expect(db.prepare('SELECT COUNT(*) count FROM corporate_os_installations').get()).toEqual({count:0});
    const denied=(await handleCorporateOsApi(request('/api/corporate-os/provision','POST',{profile:'corporate_hq'},'member-session-token'),env))!;expect(denied.status).toBe(403);expect(db.prepare('SELECT COUNT(*) count FROM corporate_os_installations').get()).toEqual({count:0});
  });

  it('serves an authenticated operations page without exposing another workspace',async()=>{
    await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner});const installed=(await (await handleCorporateOsApi(request('/api/corporate-os/status'),env))!.json()as any).data;expect(installed).toEqual(expect.objectContaining({installed:true,profile:'corporate_hq'}));
    const page=await corporateOsPage(request('/_ops/corporate-os'),env);expect(page.status).toBe(200);expect(await page.text()).toContain('Corporate operating system');
    const staleHeader=await corporateOsPage(request('/_ops/corporate-os','GET',undefined,'member-session-token',other),env);expect(staleHeader.status).toBe(200);expect(await staleHeader.text()).toContain(`const workspaceId=${JSON.stringify(hq)}`);
  });

  it('keeps dashboard details private and calculates money without floating-point coercion',async()=>{
    await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner});
    db.prepare('INSERT INTO opportunities (id,workspace_id,name,amount_cents,stage,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run('pipeline-1',hq,'Authorized pipeline',12345,'prospecting',now,now);
    const invoice=(db.prepare("SELECT object_key FROM custom_objects WHERE workspace_id=? AND object_key='invoice_reference'").get(hq)as{object_key:string}).object_key;
    expect(invoice).toBe('invoice_reference');
    for(const [id,amount]of[['invoice-a','9007199254740993.01'],['invoice-b','0.09']]as const)db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,NULL)').run(id,hq,'invoice_reference',JSON.stringify({name:id,amount,currency:'USD',status:'overdue'}),now,now);
    const ownerDashboard=(await (await handleCorporateOsApi(request('/api/corporate-os/dashboard'),env))!.json()as any).data;expect(ownerDashboard.integrationHealth).toHaveLength(profileSchema('corporate_hq').integrations.length);expect(ownerDashboard.metrics.find((row:any)=>row.metricKey==='active_pipeline').value.amountMinor).toBe('12345');expect(ownerDashboard.metrics.find((row:any)=>row.metricKey==='overdue_receivables').value.USD).toBe('9007199254740993.10');
    const memberDashboard=(await (await handleCorporateOsApi(request('/api/corporate-os/dashboard','GET',undefined,'member-session-token'),env))!.json()as any).data;expect(memberDashboard.integrationHealth).toEqual([]);expect(memberDashboard.upcomingDeadlines).toEqual([]);expect(memberDashboard.aiActivity).toEqual([]);
  });

  it('gives a role with a record rule no dashboard totals or record lists, and forgets its permissions with the object',async()=>{
    await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner});
    db.prepare('INSERT INTO opportunities (id,workspace_id,name,amount_cents,stage,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run('pipeline-1',hq,'Pipeline',12345,'prospecting',now,now);
    db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,NULL)').run('risk',hq,'risk_item',JSON.stringify({name:'Hidden risk',priority:'critical',dueAt:new Date(Date.now()+86400_000).toISOString()}),now,now);
    const role=await compatibilityId(`corporate-os:role:${hq}:executive`);db.prepare('INSERT OR REPLACE INTO role_assignments (workspace_id,role_id,identity_subject,created_at,updated_at) VALUES (?,?,?,?,?)').run(hq,role,member,now,now);
    const read=async()=>(await (await handleCorporateOsApi(request('/api/corporate-os/dashboard','GET',undefined,'member-session-token'),env))!.json()as any).data;
    const open=await read();expect(open.exceptions).toHaveLength(1);expect(open.upcomingDeadlines).toHaveLength(1);expect(open.metrics.length).toBeGreaterThan(0);
    const object=db.prepare("SELECT id FROM custom_objects WHERE workspace_id=? AND object_key='risk_item'").get(hq)as{id:string};
    db.prepare("INSERT INTO row_permission_predicates VALUES ('p',?,?,?,'f','IS','\"x\"',NULL,NULL,NULL,NULL,0)").run(hq,role,object.id);
    const ruled=await read();expect([ruled.exceptions,ruled.upcomingDeadlines,ruled.metrics]).toEqual([[],[],[]]);expect(JSON.stringify(ruled)).not.toContain('Hidden risk');
    const gone=profileSchema('corporate_hq').objects.find(item=>!profileSchema('client_workspace').objects.some(kept=>kept.key===item.key))!;const goneId=(db.prepare('SELECT id FROM custom_objects WHERE workspace_id=? AND object_key=?').get(hq,gone.key)as{id:string}).id;
    db.prepare('DELETE FROM custom_records').run();db.prepare("UPDATE row_permission_predicates SET object_metadata_id=?").run(goneId);
    await provisionCorporateOs(env,{workspaceId:hq,profile:'client_workspace',actorSubject:owner});
    expect(db.prepare('SELECT COUNT(*) count FROM row_permission_predicates').get()).toEqual({count:0});
  });
});

describe('Corporate OS approvals and agents',()=>{
  beforeEach(async()=>{await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner});await provisionCorporateOs(env,{workspaceId:lab,profile:'automation_lab',actorSubject:owner});});

  it('binds approval to canonical payload, requires separation of duties, rejects changes, and prevents execution in Lab',async()=>{
    const payload={amount:'1250.00',currency:'USD',invoiceId:'invoice-1'};const created=await handleCorporateOsApi(request('/api/corporate-os/approvals','POST',{actionType:'payment.execute',targetType:'invoice_reference',targetId:'invoice-1',payload,idempotencyKey:'payment:invoice-1:v1'}),env);expect(created!.status).toBe(201);const approvalId=(await created!.json()as any).data.id;
    const self=await handleCorporateOsApi(request(`/api/corporate-os/approvals/${approvalId}/decision`,'POST',{decision:'approved'}),env);expect(self!.status).toBe(403);
    const approved=await handleCorporateOsApi(request(`/api/corporate-os/approvals/${approvalId}/decision`,'POST',{decision:'approved'},'admin-session-token'),env);expect(approved!.status).toBe(200);
    const changed=await handleCorporateOsApi(request('/api/corporate-os/actions/execute','POST',{approvalId,idempotencyKey:'execute:invoice-1:v1',payload:{...payload,amount:'1251.00'}}),env);expect(changed!.status).toBe(409);expect((await changed!.json()as any).error).toContain('does not match');
    const labCreate=await handleCorporateOsApi(request('/api/corporate-os/approvals','POST',{actionType:'payment.execute',targetType:'invoice_reference',payload,idempotencyKey:'lab-payment:v1'},'owner-session-token',lab),env);const labId=(await labCreate!.json()as any).data.id;await handleCorporateOsApi(request(`/api/corporate-os/approvals/${labId}/decision`,'POST',{decision:'approved'},'admin-session-token',lab),env);const labExecute=await handleCorporateOsApi(request('/api/corporate-os/actions/execute','POST',{approvalId:labId,idempotencyKey:'lab-execute:v1',payload},'owner-session-token',lab),env);expect(labExecute!.status).toBe(409);expect((await labExecute!.json()as any).code).toBe('ACTION_NOT_ACTIVATED');
  });

  it('queues an authorized Lab assistant idempotently and persists validated structured output',async()=>{
    const submitted=await handleCorporateOsApi(request('/api/corporate-os/agents/executive_assistant/execute','POST',{request:'Summarize authorized open risks.',idempotencyKey:'agent:briefing:2026-09-18'},'owner-session-token',lab),env);expect(submitted!.status).toBe(202);expect(queued).toHaveLength(1);
    const replay=await handleCorporateOsApi(request('/api/corporate-os/agents/executive_assistant/execute','POST',{request:'Summarize authorized open risks.',idempotencyKey:'agent:briefing:2026-09-18'},'owner-session-token',lab),env);expect(replay!.status).toBe(200);expect(queued).toHaveLength(1);
    env.AI={run:vi.fn(async()=>({response:JSON.stringify({facts:[{statement:'No verified source data was supplied.',source:null}],missingInformation:['Risk records'],suggestions:['Review the risk register'],citations:[]})}))}as never;
    expect((await executeNativeJob(queued[0],env)).status).toBe(204);const execution=db.prepare('SELECT status,output_json,attempts FROM corporate_agent_executions WHERE workspace_id=?').get(lab)as any;expect(execution.status).toBe('completed');expect(execution.attempts).toBe(1);expect(JSON.parse(execution.output_json).suggestions).toEqual(['Review the risk register']);
  });

  it('refuses unauthorized or approval-gated agent tools',async()=>{
    const unknown=await handleCorporateOsApi(request('/api/corporate-os/agents/sales_assistant/execute','POST',{request:'Do something',toolKey:'admin.everything',idempotencyKey:'agent:unknown-tool'},'owner-session-token',lab),env);expect(unknown!.status).toBe(403);
    const external=await handleCorporateOsApi(request('/api/corporate-os/agents/sales_assistant/execute','POST',{request:'Send this message',toolKey:'message.request',idempotencyKey:'agent:message-tool'},'owner-session-token',lab),env);expect(external!.status).toBe(409);expect((await external!.json()as any).code).toBe('APPROVAL_REQUIRED');
  });
});

describe('Corporate workflow and custom role enforcement',()=>{
  it('executes a custom-object workflow step idempotently',async()=>{
    await provisionCorporateOs(env,{workspaceId:lab,profile:'automation_lab',actorSubject:owner});const workflow='custom-workflow',run='custom-run',definition={steps:[{id:'project',type:'create_record',config:{objectType:'lab_execution',values:{name:'LAB Delivery',stableId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',status:'queued',priority:'normal',confidentiality:'internal',syncStatus:'not_applicable'}}}]};
    db.prepare('INSERT INTO native_workflows VALUES (?,?,?,?,?,?,?,?,?)').run(workflow,lab,'Custom workflow',null,'active',JSON.stringify(definition),owner,now,now);db.prepare('INSERT INTO native_workflow_runs (id,workflow_id,workspace_id,status,input_json,output_json,error,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(run,workflow,lab,'queued','{}',null,null,owner,now,now);
    const job:CloudflareTwentyJob={schemaVersion:1,id:run,queueName:'twenty-jobs',jobName:'workflow.run',data:{runId:run,workflowId:workflow,workspaceId:lab,actorSubject:owner},createdAt:now,retryLimit:3,priority:0};expect((await executeNativeJob(job,env)).status).toBe(204);expect((await executeNativeJob(job,env)).status).toBe(204);expect(db.prepare("SELECT COUNT(*) count FROM custom_records WHERE workspace_id=? AND object_key='lab_execution' AND id=?").get(lab,await compatibilityId(`workflow-custom-record:${lab}:${run}:project`))).toEqual({count:1});
  });

  it('applies a partial custom-object update_record step over the stored record',async()=>{
    await provisionCorporateOs(env,{workspaceId:lab,profile:'automation_lab',actorSubject:owner});const workflow='update-workflow',run='update-run',recordId='partial-update-record';
    db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,NULL)').run(recordId,lab,'lab_execution',JSON.stringify({name:'LAB Partial',stableId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',status:'queued',priority:'normal',confidentiality:'internal',syncStatus:'not_applicable'}),now,now);
    const definition={steps:[{id:'advance',type:'update_record',config:{objectType:'lab_execution',recordId,values:{status:'passed'}}}]};
    db.prepare('INSERT INTO native_workflows VALUES (?,?,?,?,?,?,?,?,?)').run(workflow,lab,'Update workflow',null,'active',JSON.stringify(definition),owner,now,now);db.prepare('INSERT INTO native_workflow_runs (id,workflow_id,workspace_id,status,input_json,output_json,error,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(run,workflow,lab,'queued','{}',null,null,owner,now,now);
    const job:CloudflareTwentyJob={schemaVersion:1,id:run,queueName:'twenty-jobs',jobName:'workflow.run',data:{runId:run,workflowId:workflow,workspaceId:lab,actorSubject:owner},createdAt:now,retryLimit:3,priority:0};expect((await executeNativeJob(job,env)).status).toBe(204);
    const stored=JSON.parse((db.prepare('SELECT data_json FROM custom_records WHERE id=?').get(recordId)as{data_json:string}).data_json);expect(stored).toMatchObject({name:'LAB Partial',status:'passed'});
  });

  it('runs all twelve connected workflow templates through persistence and durable outcomes in Lab',async()=>{
    await provisionCorporateOs(env,{workspaceId:lab,profile:'automation_lab',actorSubject:owner});
    for(const template of CORPORATE_WORKFLOWS){const workflowId=await compatibilityId(`corporate-os:workflow:${lab}:${template.key}`),row=db.prepare('SELECT definition_json FROM native_workflows WHERE id=? AND workspace_id=?').get(workflowId,lab)as{definition_json:string},runId=await compatibilityId(`corporate-os:test-run:${lab}:${template.key}`);db.prepare('INSERT INTO native_workflow_runs (id,workflow_id,workspace_id,status,input_json,output_json,error,created_by,created_at,updated_at,definition_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(runId,workflowId,lab,'queued',JSON.stringify({projectName:'LAB Project',synthetic:true}),null,null,owner,now,now,row.definition_json);const job:CloudflareTwentyJob={schemaVersion:1,id:runId,queueName:'twenty-jobs',jobName:'workflow.run',data:{runId,workflowId,workspaceId:lab,actorSubject:owner},createdAt:now,retryLimit:3,priority:0};expect((await executeNativeJob(job,env)).status,template.key).toBe(204);}
    expect(db.prepare("SELECT COUNT(*) count FROM native_workflow_runs WHERE workspace_id=? AND status='completed'").get(lab)).toEqual({count:CORPORATE_WORKFLOWS.length});expect(db.prepare("SELECT COUNT(*) count FROM custom_records WHERE workspace_id=? AND object_key='lab_execution'").get(lab)).toEqual({count:2});
  });

  it('stores explicit deny permissions for non-administrative templates',async()=>{
    await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner});const staffId=await compatibilityId(`corporate-os:role:${hq}:staff`),objectId=await compatibilityId(`object:${hq}:security_incident`);expect(db.prepare('SELECT can_read_object_records,can_update_object_records,can_soft_delete_object_records,can_destroy_object_records FROM object_permissions WHERE workspace_id=? AND role_id=? AND object_metadata_id=?').get(hq,staffId,objectId)).toEqual({can_read_object_records:0,can_update_object_records:0,can_soft_delete_object_records:0,can_destroy_object_records:0});
  });

  it('enforces custom-object object, field, and row permissions in GraphQL',async()=>{
    await provisionCorporateOs(env,{workspaceId:hq,profile:'corporate_hq',actorSubject:owner});const staffId=await compatibilityId(`corporate-os:role:${hq}:staff`),objectId=await compatibilityId(`object:${hq}:strategy_goal`),confidentialityId=await compatibilityId(`corporate-os:field:${hq}:strategy_goal:confidentiality`),ownerFieldId=await compatibilityId(`corporate-os:field:${hq}:strategy_goal:ownerSubject`);
    db.prepare('INSERT INTO role_assignments VALUES (?,?,?,?,?)').run(hq,member,staffId,now,now);db.prepare('UPDATE object_permissions SET can_read_object_records=1 WHERE workspace_id=? AND role_id=? AND object_metadata_id=?').run(hq,staffId,objectId);db.prepare('UPDATE field_permissions SET can_read_field_value=0 WHERE workspace_id=? AND role_id=? AND object_metadata_id=? AND field_metadata_id=?').run(hq,staffId,objectId,confidentialityId);
    db.prepare('INSERT INTO row_permission_predicates (id,workspace_id,role_id,object_metadata_id,field_metadata_id,operand,value_json,sub_field_name,workspace_member_field_metadata_id,workspace_member_sub_field_name,group_id,position) VALUES (?,?,?,?,?,?,NULL,NULL,?,NULL,NULL,0)').run('staff-owner-row',hq,staffId,objectId,ownerFieldId,'IS',await compatibilityId(`field:${await compatibilityId(`object:${hq}:workspaceMember`)}:id`));
    for(const [id,ownerSubject,name]of[['member-goal',member,'Visible goal'],['owner-goal',owner,'Hidden goal']]as const)db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,NULL)').run(id,hq,'strategy_goal',JSON.stringify({name,stableId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',status:'active',priority:'normal',ownerSubject,confidentiality:'restricted',syncStatus:'not_applicable'}),now,now);
    const graphRequest=new Request('https://crm.example.test/graphql',{method:'POST',headers:{cookie:'twenty_session=member-session-token','x-workspace-id':hq,'content-type':'application/json'},body:JSON.stringify({operationName:'FindManyStrategyGoals',query:'query FindManyStrategyGoals { strategy_goals { nodes { id name confidentiality ownerSubject } } }',variables:{}})});const result=(await handleGraphql(graphRequest,env))!;expect(result.status).toBe(200);const payload=await result.json()as any;expect(payload.data.strategy_goals.nodes).toEqual([expect.objectContaining({id:'member-goal',name:'Visible goal',ownerSubject:member})]);expect(payload.data.strategy_goals.nodes[0]).not.toHaveProperty('confidentiality');
  });
});
