import { DatabaseSync } from 'node:sqlite';
import { readFileSync,readdirSync } from 'node:fs';
import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { handleProviderIntegrationApi, validProviderReturnPath } from '../src/provider-integrations';
import { handleGraphql } from '../src/graphql-compat';
import type { Env } from '../src/types';

const workspace='provider-workspace',userId='11111111-1111-4111-8111-111111111111',subject=`user:${userId}`,session='provider-session',now='2026-09-17T00:00:00.000Z';
let db:DatabaseSync;let env:Env;
beforeEach(()=>{db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort())db.exec(readFileSync(new URL(`../migrations/${name}`,import.meta.url),'utf8'));const prepare=(sql:string)=>({bind:(...values:unknown[])=>{const statement=db.prepare(sql);return{first:async()=>statement.get(...values as never[])??null,all:async()=>({results:statement.all(...values as never[])}),run:async()=>({success:true,meta:statement.run(...values as never[])})};}});env={ACCESS_REQUIRED:'true',SERVER_URL:'https://crm.example.test',GOOGLE_OAUTH_CLIENT_ID:'google-client',GOOGLE_OAUTH_CLIENT_SECRET:'google-secret',INTEGRATION_ENCRYPTION_KEY:btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),CRM_DB:{prepare,batch:async(statements:{run:()=>Promise<unknown>}[])=>{db.exec('BEGIN');try{const result=[];for(const statement of statements)result.push(await statement.run());db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}}} as unknown as Env;db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(workspace,'Provider',now);db.prepare('INSERT INTO native_users (id,email,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(userId,'owner@example.test','x','x',now,now);db.prepare("INSERT INTO workspace_members VALUES (?,?,'owner','active',?)").run(workspace,subject,now);db.prepare('INSERT INTO native_sessions VALUES (?,?,?,?,?,?,NULL)').run(session,workspace,subject,now,now,'2099-01-01T00:00:00.000Z');});
afterEach(()=>{vi.unstubAllGlobals();db.close();});
const request=(path:string,method='GET')=>new Request(`https://crm.example.test${path}`,{method,headers:{cookie:`twenty_session=${session}`,'x-workspace-id':workspace}});

it('uses PKCE, one-time state, real provider validation, and encrypted credential storage',async()=>{
  const started=(await handleProviderIntegrationApi(request('/api/integrations/oauth/google/start','POST'),env))!;expect(started.status).toBe(200);const startBody=await started.json() as any;const authorization=new URL(startBody.data.authorizationUrl);expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');expect(authorization.searchParams.get('client_secret')).toBeNull();const state=authorization.searchParams.get('state')!;
  const storedState=db.prepare('SELECT encrypted_verifier,verifier_iv,consumed_at FROM provider_oauth_states').get() as any;expect(storedState.encrypted_verifier).not.toContain('google-secret');expect(storedState.consumed_at).toBeNull();
  const providerFetch=vi.fn().mockResolvedValueOnce(Response.json({access_token:'access-value',refresh_token:'refresh-value',expires_in:3600,scope:'openid email'})).mockResolvedValueOnce(Response.json({sub:'google-user-1',email:'verified@example.test',name:'Verified User'}));vi.stubGlobal('fetch',providerFetch);
  const callback=(await handleProviderIntegrationApi(request(`/api/integrations/oauth/google/callback?state=${encodeURIComponent(state)}&code=provider-code`),env))!;expect(callback.status).toBe(303);expect(callback.headers.get('location')).toContain('providerConnected=google');expect(providerFetch).toHaveBeenCalledTimes(2);
  const account=db.prepare('SELECT account_type,status,config_json FROM integration_accounts').get();expect(account).toEqual({account_type:'google',status:'connected',config_json:'{}'});const credential=db.prepare('SELECT encrypted_tokens,token_iv FROM integration_credentials').get() as any;expect(credential.encrypted_tokens).not.toContain('access-value');expect(credential.encrypted_tokens).not.toContain('refresh-value');expect(db.prepare('SELECT identity_subject FROM integration_account_owners').get()).toEqual({identity_subject:subject});
  const listed=(await handleProviderIntegrationApi(request('/api/integrations'),env))!,listedBody=await listed.json()as any;expect(listedBody.data[0]).toMatchObject({provider:'google',verified:true,connectionState:'connected',hasMessagingCursor:false});db.prepare("UPDATE integration_sync_state SET last_error_code='provider_timeout' WHERE account_id=(SELECT id FROM integration_accounts LIMIT 1)").run();const degraded=await (await handleProviderIntegrationApi(request('/api/integrations'),env))!.json()as any;expect(degraded.data[0]).toMatchObject({verified:true,connectionState:'degraded',lastErrorCode:'provider_timeout'});
  expect(db.prepare("SELECT action,object_type FROM crm_audit_events WHERE workspace_id=?").get(workspace)).toEqual({action:'connect',object_type:'integration_account'});
  const replay=(await handleProviderIntegrationApi(request(`/api/integrations/oauth/google/callback?state=${encodeURIComponent(state)}&code=provider-code`),env))!;expect(replay.status).toBe(400);
});

it('denies provider configuration to standard members',async()=>{db.prepare("UPDATE workspace_members SET role='member' WHERE workspace_id=? AND identity_subject=?").run(workspace,subject);const response=(await handleProviderIntegrationApi(request('/api/integrations/oauth/google/start','POST'),env))!;expect(response.status).toBe(403);expect(db.prepare('SELECT COUNT(*) AS count FROM provider_oauth_states').get()).toEqual({count:0});});

it('rejects cross-origin provider mutations before changing state',async()=>{const response=(await handleProviderIntegrationApi(new Request('https://crm.example.test/api/integrations/oauth/google/start',{method:'POST',headers:{cookie:`twenty_session=${session}`,'x-workspace-id':workspace,origin:'https://attacker.example'}}),env))!;expect(response.status).toBe(403);expect(db.prepare('SELECT COUNT(*) AS count FROM provider_oauth_states').get()).toEqual({count:0});});

it('does not intercept the signed calendar integration namespace',async()=>{expect(await handleProviderIntegrationApi(new Request('https://crm.example.test/api/integrations/calendar/webhook',{method:'POST'}),env)).toBeNull();});

it('binds OAuth callbacks to the hostname that owns the initiating session',async()=>{const started=(await handleProviderIntegrationApi(request('/api/integrations/oauth/google/start','POST'),env))!;const authorization=new URL((await started.json() as any).data.authorizationUrl);const state=authorization.searchParams.get('state')!;expect(authorization.searchParams.get('redirect_uri')).toBe('https://crm.example.test/api/integrations/oauth/google/callback');const mismatched=(await handleProviderIntegrationApi(new Request(`https://other.example.test/api/integrations/oauth/google/callback?state=${encodeURIComponent(state)}&code=provider-code`,{headers:{cookie:`twenty_session=${session}`,'x-workspace-id':workspace}}),env))!;expect(mismatched.status).toBe(403);expect(db.prepare('SELECT consumed_at FROM provider_oauth_states').get()).toEqual({consumed_at:null});});

it('binds management to the native session without a workspace header and denies members',async()=>{
  const response=(await handleProviderIntegrationApi(new Request('https://crm.example.test/settings/provider-connections',{headers:{cookie:`twenty_session=${session}`}}),env))!;
  expect(response.status).toBe(200);expect(await response.text()).toContain('Connect Google');
  expect(response.headers.get('cache-control')).toContain('no-store');expect(response.headers.get('content-security-policy')).toContain('sha256-');
  db.prepare("UPDATE workspace_members SET role='member'").run();
  for(const path of ['/settings/provider-connections','/api/integrations','/auth/google-apis'])expect((await handleProviderIntegrationApi(request(path),env))!.status).toBe(403);
});

it('never accepts an external or control-character OAuth return path',()=>{
  for(const path of ['//attacker.test','/\\attacker.test','/\\\\attacker.test','/\n/attacker.test','https://attacker.test'])expect(validProviderReturnPath(path)).toBe('/settings/provider-connections');
  expect(validProviderReturnPath('/settings/accounts?tab=mail')).toBe('/settings/accounts?tab=mail');
});

it('commits connection and first sync intent together even if the queue is unavailable',async()=>{
  const started=(await handleProviderIntegrationApi(request('/api/integrations/oauth/google/start','POST'),env))!;
  const state=new URL((await started.json()as any).data.authorizationUrl).searchParams.get('state');
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json({access_token:'access',refresh_token:'refresh',expires_in:3600})).mockResolvedValueOnce(Response.json({sub:'google-user-1',email:'owner@example.test'})));
  const callback=(await handleProviderIntegrationApi(request(`/api/integrations/oauth/google/callback?state=${state}&code=code`),env))!;
  expect(callback.status).toBe(303);expect(callback.headers.get('location')).toContain('/settings/provider-connections');
  expect(db.prepare('SELECT account_id FROM provider_sync_dispatch').get()).toEqual({account_id:(db.prepare('SELECT id FROM integration_accounts').get()as any).id});
});

it('rejects a callback if membership is revoked during provider exchange',async()=>{
  const started=(await handleProviderIntegrationApi(request('/api/integrations/oauth/google/start','POST'),env))!;
  const state=new URL((await started.json()as any).data.authorizationUrl).searchParams.get('state');
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json({access_token:'access'})).mockImplementationOnce(async()=>{db.prepare("UPDATE workspace_members SET status='suspended'").run();return Response.json({sub:'google-user-1',email:'owner@example.test'});}));
  expect((await handleProviderIntegrationApi(request(`/api/integrations/oauth/google/callback?state=${state}&code=code`),env))!.status).toBe(403);
  expect(db.prepare('SELECT COUNT(*) AS count FROM integration_accounts').get()).toEqual({count:0});
});

it('keeps unauthenticated management inaccessible',async()=>{
  expect((await handleProviderIntegrationApi(new Request('https://crm.example.test/settings/provider-connections'),env))!.status).toBe(401);
});

it('refuses duplicate active connections and reuses a disconnected provider identity',async()=>{
  let accountId='';
  for(let round=0;round<3;round++){
    if(round===2){vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(null,{status:200})));expect((await handleProviderIntegrationApi(request(`/api/integrations/${accountId}/disconnect`,'POST'),env))!.status).toBe(200);}
    const started=(await handleProviderIntegrationApi(request('/api/integrations/oauth/google/start','POST'),env))!;
    const state=new URL((await started.json()as any).data.authorizationUrl).searchParams.get('state');
    vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json({access_token:'access',refresh_token:'refresh'})).mockResolvedValueOnce(Response.json({sub:'stable-google-id',email:'owner@example.test'})));
    expect((await handleProviderIntegrationApi(request(`/api/integrations/oauth/google/callback?state=${state}&code=code`),env))!.status).toBe(round===1?409:303);
    const saved=(db.prepare('SELECT id FROM integration_accounts').get()as any).id;
    if(accountId)expect(saved).toBe(accountId);accountId=saved;
  }
  expect(db.prepare('SELECT COUNT(*) AS count FROM integration_accounts').get()).toEqual({count:1});
  expect(db.prepare('SELECT COUNT(*) AS count FROM provider_sync_dispatch').get()).toEqual({count:1});
});

it('does not claim a durable connection when offline access was not granted',async()=>{
  const started=(await handleProviderIntegrationApi(request('/api/integrations/oauth/google/start','POST'),env))!;
  const state=new URL((await started.json()as any).data.authorizationUrl).searchParams.get('state');
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json({access_token:'access'})).mockResolvedValueOnce(Response.json({sub:'stable-google-id'})));
  expect((await handleProviderIntegrationApi(request(`/api/integrations/oauth/google/callback?state=${state}&code=code`),env))!.status).toBe(502);
  expect(db.prepare('SELECT COUNT(*) AS count FROM integration_accounts').get()).toEqual({count:0});
});

async function beginGoogle(){
  const started=(await handleProviderIntegrationApi(request('/api/integrations/oauth/google/start','POST'),env))!;
  return new URL((await started.json()as any).data.authorizationUrl).searchParams.get('state');
}
function providerResponses(){return vi.fn(async(input:unknown)=>String(input).includes('/token')?Response.json({access_token:'access',refresh_token:'refresh'}):Response.json({sub:'race-google-id',email:'owner@example.test'}));}
async function connectGoogle(){const state=await beginGoogle();return(await handleProviderIntegrationApi(request(`/api/integrations/oauth/google/callback?state=${state}&code=code`),env))!;}

it('allows only one of two simultaneous reconnect transactions',async()=>{
  vi.stubGlobal('fetch',providerResponses());expect((await connectGoogle()).status).toBe(303);
  const id=(db.prepare('SELECT id FROM integration_accounts').get()as any).id;
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(null,{status:200})));
  expect((await handleProviderIntegrationApi(request(`/api/integrations/${id}/disconnect`,'POST'),env))!.status).toBe(200);
  const state1=await beginGoogle(),state2=await beginGoogle();vi.stubGlobal('fetch',providerResponses());
  const original=env.CRM_DB!.batch.bind(env.CRM_DB),pending:any[]=[];
  env.CRM_DB!.batch=((statements:any[])=>new Promise((resolve,reject)=>{pending.push({statements,resolve,reject});if(pending.length===2){void(async()=>{for(const item of pending){try{item.resolve(await original(item.statements));}catch(error){item.reject(error);}}})();}}))as any;
  const results=await Promise.all([state1,state2].map(state=>handleProviderIntegrationApi(request(`/api/integrations/oauth/google/callback?state=${state}&code=code`),env)));
  expect(results.map(result=>result!.status).sort()).toEqual([303,409]);
  expect(db.prepare("SELECT COUNT(*) AS count FROM crm_audit_events WHERE action='connect'").get()).toEqual({count:2});
});

it('does not let an old disconnect erase a newly consented credential generation',async()=>{
  vi.stubGlobal('fetch',providerResponses());expect((await connectGoogle()).status).toBe(303);
  const id=(db.prepare('SELECT id FROM integration_accounts').get()as any).id;
  let release:()=>void=()=>{},signal:()=>void=()=>{};
  const started=new Promise<void>(resolve=>{signal=resolve;});
  const paused=new Promise<Response>(resolve=>{release=()=>resolve(new Response(null,{status:200}));});
  let revoked=0;
  vi.stubGlobal('fetch',vi.fn(async(input:unknown)=>{if(String(input).includes('/revoke')){if(++revoked===1){signal();return paused;}return new Response(null,{status:200});}return providerResponses()(input);}));
  const oldDisconnect=handleProviderIntegrationApi(request(`/api/integrations/${id}/disconnect`,'POST'),env);
  await started;
  expect((await handleProviderIntegrationApi(request(`/api/integrations/${id}/disconnect`,'POST'),env))!.status).toBe(200);
  expect((await connectGoogle()).status).toBe(303);
  const fresh=db.prepare('SELECT token_iv FROM integration_credentials').get();release();
  expect((await oldDisconnect)!.status).toBe(409);
  expect(db.prepare('SELECT token_iv FROM integration_credentials').get()).toEqual(fresh);
  expect(db.prepare('SELECT status FROM integration_accounts').get()).toEqual({status:'connected'});
  expect(db.prepare('SELECT COUNT(*) AS count FROM provider_sync_dispatch').get()).toEqual({count:1});
});

it('keeps the Settings Accounts alias session-scoped and preserves unauthenticated SPA fallback',async()=>{
  const redirected=(await handleProviderIntegrationApi(new Request('https://crm.example.test/settings/accounts',{headers:{cookie:`twenty_session=${session}`,'x-workspace-id':'stale-other-workspace'}}),env))!;
  expect(redirected.status).toBe(303);expect(redirected.headers.get('location')).toBe('https://crm.example.test/settings/provider-connections');
  db.prepare("UPDATE workspace_members SET role='member'").run();
  expect((await handleProviderIntegrationApi(request('/settings/accounts'),env))!.status).toBe(403);
  expect(await handleProviderIntegrationApi(new Request('https://crm.example.test/settings/accounts'),env)).toBeNull();
  expect((await handleProviderIntegrationApi(new Request('https://crm.example.test/settings/provider-connections'),env))!.status).toBe(401);
});

it('returns personal verified accounts without leaking other owners, workspaces, or credentials',async()=>{
  const query=async()=>{const response=(await handleGraphql(new Request('https://crm.example.test/graphql',{method:'POST',headers:{cookie:`twenty_session=${session}`,'content-type':'application/json','x-workspace-id':'other'},body:JSON.stringify({operationName:'MyConnectedAccounts',query:'query MyConnectedAccounts { myConnectedAccounts { id handle scopes } }'})}),env))!;expect(response.status).toBe(200);return await response.json()as any;};
  db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run('other','Other',now);
  db.prepare("INSERT INTO workspace_members VALUES (?,?,'member','active',?)").run('other',subject,now);
  expect((await query()).data.myConnectedAccounts).toEqual([]);
  for(const [id,ws,owner,credential]of [['own',workspace,subject,true],['colleague',workspace,'user:other',true],['foreign','other',subject,true],['unverified',workspace,subject,false]]as const){
    db.prepare('INSERT INTO integration_accounts VALUES (?,?,?,?,?,?,?,?)').run(id,ws,'google',id,'connected','{}',now,now);
    db.prepare('INSERT INTO integration_account_owners (account_id,workspace_id,identity_subject,created_at) VALUES (?,?,?,?)').run(id,ws,owner,now);
    if(credential)db.prepare('INSERT INTO integration_credentials (account_id,workspace_id,provider,encrypted_tokens,token_iv,scopes_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)').run(id,ws,'google','SECRET-TOKEN','SECRET-IV','["email"]',now,now);
    db.prepare('INSERT INTO integration_provider_identities (workspace_id,provider,provider_subject,connection_generation,account_id,provider_handle) VALUES (?,?,?,?,?,?)').run(ws,'google',id,'generation',id,`${id}@example.test`);
  }
  for(const role of ['owner','member']){
    db.prepare('UPDATE workspace_members SET role=? WHERE workspace_id=?').run(role,workspace);
    const result=await query();expect(result.data.myConnectedAccounts).toHaveLength(1);expect(result.data.myConnectedAccounts[0]).toMatchObject({id:'own',handle:'own@example.test',scopes:['email'],connectionParameters:null});expect(result.data.myMessageChannels).toEqual([]);expect(JSON.stringify(result)).not.toContain('SECRET');
  }
});
it('routes all legacy account subpaths to native setup with the same authorization',async()=>{
 for(const path of ['/settings/accounts/emails','/settings/accounts/calendars','/settings/accounts/new']){expect((await handleProviderIntegrationApi(request(path),env))!.status).toBe(303);expect(await handleProviderIntegrationApi(new Request(`https://crm.example.test${path}`),env)).toBeNull();}
 db.prepare("UPDATE workspace_members SET role='member'").run();expect((await handleProviderIntegrationApi(request('/settings/accounts/emails'),env))!.status).toBe(403);
});
