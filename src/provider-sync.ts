import { compatibilityId } from './compatibility-id';
import { decryptProviderValue, encryptProviderValue } from './provider-crypto';
import type { CloudflareTwentyJob, Env } from './types';
import { beginRound, readCheckpoint, syncStep, type SyncCheckpoint, type SyncIO } from './provider-sync-engine';
import { requestProviderSync } from './provider-sync-dispatch';
import { calendarOutboxStatement, calendarServicePayload, drainCalendarSyncOutbox } from './calendar-service';

type Provider='google'|'microsoft';
type Tokens={access_token:string;refresh_token?:string;expires_in?:number;expires_at?:string;scope?:string;token_type?:string};
type Credential={provider:Provider;encryptedTokens:string;tokenIv:string};
const object=(value:unknown):Record<string,any>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,any>:{};
const timeout=()=>AbortSignal.timeout(15_000);
const tokenEndpoint=(provider:Provider,env:Env)=>provider==='google'?'https://oauth2.googleapis.com/token':`https://login.microsoftonline.com/${env.MICROSOFT_OAUTH_TENANT_ID||'common'}/oauth2/v2.0/token`;
const client=(provider:Provider,env:Env)=>provider==='google'?{id:env.GOOGLE_OAUTH_CLIENT_ID,secret:env.GOOGLE_OAUTH_CLIENT_SECRET}:{id:env.MICROSOFT_OAUTH_CLIENT_ID,secret:env.MICROSOFT_OAUTH_CLIENT_SECRET};

async function credential(env:Env,workspaceId:string,accountId:string):Promise<Credential|null>{return env.CRM_DB!.prepare("SELECT c.provider,c.encrypted_tokens as encryptedTokens,c.token_iv as tokenIv FROM integration_credentials c JOIN integration_accounts a ON a.id=c.account_id AND a.workspace_id=c.workspace_id WHERE c.account_id=? AND c.workspace_id=? AND a.status='connected'").bind(accountId,workspaceId).first<Credential>();}
async function refresh(env:Env,workspaceId:string,accountId:string,provider:Provider,tokens:Tokens,tokenIv:string):Promise<{tokens:Tokens;tokenIv:string}>{
  if(!tokens.refresh_token)throw new Error('refresh_token_missing');const providerClient=client(provider,env);if(!providerClient.id||!providerClient.secret)throw new Error('oauth_client_missing');
  const now=new Date(),claimedAt=now.toISOString(),stale=new Date(now.getTime()-2*60_000).toISOString();
  const claimed=await env.CRM_DB!.prepare("UPDATE integration_credentials SET refresh_claimed_at=? WHERE account_id=? AND workspace_id=? AND token_iv=? AND (refresh_claimed_at IS NULL OR refresh_claimed_at<?) AND EXISTS(SELECT 1 FROM integration_accounts WHERE id=? AND workspace_id=? AND status='connected')").bind(claimedAt,accountId,workspaceId,tokenIv,stale,accountId,workspaceId).run();
  if(Number(claimed.meta?.changes??0)!==1)throw new Error('refresh_in_progress_or_reconnected');
  try{
    const body=new URLSearchParams({client_id:providerClient.id,client_secret:providerClient.secret,grant_type:'refresh_token',refresh_token:tokens.refresh_token});
    if(provider==='microsoft')body.set('scope','openid email profile offline_access User.Read Calendars.Read Mail.Read');
    const response=await fetch(tokenEndpoint(provider,env),{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','accept':'application/json'},body,redirect:'error',signal:timeout()});
    const value=await response.json().catch(()=>({})) as Partial<Tokens>;if(!response.ok||typeof value.access_token!=='string')throw new Error(`refresh_http_${response.status}`);
    const updated:Tokens={...tokens,...value,access_token:value.access_token,refresh_token:value.refresh_token??tokens.refresh_token,expires_at:value.expires_in?new Date(Date.now()+Number(value.expires_in)*1000).toISOString():tokens.expires_at};
    const encrypted=await encryptProviderValue(env,updated,`integration:${workspaceId}:${accountId}:${provider}`);
    const saved=await env.CRM_DB!.prepare("UPDATE integration_credentials SET encrypted_tokens=?,token_iv=?,token_expires_at=?,refresh_claimed_at=NULL,updated_at=? WHERE account_id=? AND workspace_id=? AND token_iv=? AND refresh_claimed_at=? AND EXISTS(SELECT 1 FROM integration_accounts WHERE id=? AND workspace_id=? AND status='connected')").bind(encrypted.ciphertext,encrypted.iv,updated.expires_at??null,new Date().toISOString(),accountId,workspaceId,tokenIv,claimedAt,accountId,workspaceId).run();
    if(Number(saved.meta?.changes??0)!==1)throw new Error('refresh_credential_changed');
    return {tokens:updated,tokenIv:encrypted.iv};
  }catch(error){await env.CRM_DB!.prepare('UPDATE integration_credentials SET refresh_claimed_at=NULL WHERE account_id=? AND workspace_id=? AND token_iv=? AND refresh_claimed_at=?').bind(accountId,workspaceId,tokenIv,claimedAt).run();throw error;}
}
async function providerFetch(url:string,token:string,provider:Provider){
  const parsed=new URL(url);
  const allowed=provider==='google'
    ? parsed.hostname==='www.googleapis.com' && (parsed.pathname.startsWith('/gmail/v1/users/me/')||parsed.pathname.startsWith('/calendar/v3/calendars/primary/'))
    : parsed.hostname==='graph.microsoft.com' && parsed.pathname.startsWith('/v1.0/me/');
  if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.port||!allowed)throw new Error('provider_url_rejected');
  return fetch(parsed,{headers:{authorization:`Bearer ${token}`,accept:'application/json',...(provider==='microsoft'?{Prefer:'IdType="ImmutableId", outlook.timezone="UTC", odata.maxpagesize=25'}:{})},redirect:'error',signal:timeout()});
}
async function upsertFolder(env:Env,workspaceId:string,accountId:string,id:string,name:string,type:string|null){await env.CRM_DB!.prepare('INSERT INTO integration_message_folders (account_id,workspace_id,provider_folder_id,name,folder_type,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(account_id,provider_folder_id) DO UPDATE SET name=excluded.name,folder_type=excluded.folder_type,updated_at=excluded.updated_at').bind(accountId,workspaceId,id,name.slice(0,255),type?.slice(0,80)??null,new Date().toISOString()).run();}
// Bound decoding before allocation; 800k UTF-8 bytes cover at most 200k four-byte code points.
const decodeBase64Url=(value:string)=>{value=value.slice(0,1_066_668);try{return new TextDecoder().decode(Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/').padEnd(Math.ceil(value.length/4)*4,'=')),char=>char.charCodeAt(0)));}catch{return'';}};
const header=(headers:unknown,name:string)=>Array.isArray(headers)?String(headers.map(object).find(item=>String(item.name??'').toLowerCase()===name.toLowerCase())?.value??''):'';
function googleBody(payload:Record<string,any>):{text:string|null;html:string|null}{let text:string|null=null,html:string|null=null;const visit=(part:unknown,depth=0)=>{if(depth>12)return;const value=object(part),mime=String(value.mimeType??'').toLowerCase(),data=String(object(value.body).data??'');if(data){const decoded=decodeBase64Url(data).slice(0,200_000);if(mime==='text/html'&&!html)html=decoded;else if((mime==='text/plain'||!mime)&&!text)text=decoded;}if(Array.isArray(value.parts))for(const child of value.parts.slice(0,100))visit(child,depth+1);};visit(payload);return{text,html};}
async function upsertMessage(env:Env,workspaceId:string,accountId:string,provider:Provider,message:Record<string,any>){
  const providerId=String(message.id??'');if(!providerId)return;const now=new Date().toISOString(),id=await compatibilityId(`provider-message:${workspaceId}:${accountId}:${providerId}`);
  if(provider==='google'){
    const headers=object(message.payload).headers,body=googleBody(object(message.payload));const labels=Array.isArray(message.labelIds)?message.labelIds.map(String):[];
    await env.CRM_DB!.prepare("INSERT INTO integration_messages (id,workspace_id,account_id,provider_message_id,provider_thread_id,folder_id,subject,sender_json,recipients_json,body_text,body_html,received_at,sent_at,is_read,is_draft,deleted_at,provider_updated_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,account_id,provider_message_id) DO UPDATE SET provider_thread_id=excluded.provider_thread_id,folder_id=excluded.folder_id,subject=excluded.subject,sender_json=excluded.sender_json,recipients_json=excluded.recipients_json,body_text=excluded.body_text,body_html=excluded.body_html,received_at=excluded.received_at,is_read=excluded.is_read,is_draft=excluded.is_draft,deleted_at=excluded.deleted_at,provider_updated_at=excluded.provider_updated_at,updated_at=excluded.updated_at").bind(id,workspaceId,accountId,providerId,String(message.threadId??'')||null,labels[0]??null,header(headers,'subject').slice(0,1000),JSON.stringify({raw:header(headers,'from').slice(0,1000)}),JSON.stringify({to:header(headers,'to').slice(0,2000),cc:header(headers,'cc').slice(0,2000)}),body.text,body.html,message.internalDate?new Date(Number(message.internalDate)).toISOString():null,null,labels.includes('UNREAD')?0:1,labels.includes('DRAFT')?1:0,labels.includes('TRASH')?now:null,String(message.historyId??'')||null,now,now).run();return;
  }
  const sender=object(object(message.from).emailAddress),recipients=[...(Array.isArray(message.toRecipients)?message.toRecipients:[]),...(Array.isArray(message.ccRecipients)?message.ccRecipients:[])].slice(0,200).map(item=>object(object(item).emailAddress));const body=object(message.body);
  await env.CRM_DB!.prepare("INSERT INTO integration_messages (id,workspace_id,account_id,provider_message_id,provider_thread_id,folder_id,subject,sender_json,recipients_json,body_text,body_html,received_at,sent_at,is_read,is_draft,deleted_at,provider_updated_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,account_id,provider_message_id) DO UPDATE SET provider_thread_id=excluded.provider_thread_id,folder_id=excluded.folder_id,subject=excluded.subject,sender_json=excluded.sender_json,recipients_json=excluded.recipients_json,body_text=excluded.body_text,body_html=excluded.body_html,received_at=excluded.received_at,sent_at=excluded.sent_at,is_read=excluded.is_read,is_draft=excluded.is_draft,deleted_at=excluded.deleted_at,provider_updated_at=excluded.provider_updated_at,updated_at=excluded.updated_at").bind(id,workspaceId,accountId,providerId,String(message.conversationId??'')||null,String(message.parentFolderId??'')||null,String(message.subject??'').slice(0,1000),JSON.stringify(sender),JSON.stringify(recipients),String(String(body.contentType??'').toLowerCase()==='text'?body.content??'':message.bodyPreview??'').slice(0,200_000),String(body.contentType??'').toLowerCase()==='html'?String(body.content??'').slice(0,200_000):null,message.receivedDateTime??null,message.sentDateTime??null,message.isRead?1:0,message.isDraft?1:0,message['@removed']?now:null,message.lastModifiedDateTime??null,now,now).run();
}
async function upsertEvent(env:Env,workspaceId:string,accountId:string,provider:Provider,event:Record<string,any>){
  const providerId=String(event.id??'');if(!providerId)return;const id=await compatibilityId(`provider-event:${workspaceId}:${accountId}:${providerId}`);
  if(event.status==='cancelled'||event['@removed']){await cancelProviderEvent(env,workspaceId,accountId,id);return;}
  const googleStart=object(event.start),googleEnd=object(event.end),microsoftStart=object(event.start),microsoftEnd=object(event.end);
  const startsAt=provider==='google'?String(googleStart.dateTime??googleStart.date??''):graphDateTime(microsoftStart);if(!startsAt||Number.isNaN(Date.parse(startsAt)))return;
  const endsAt=provider==='google'?String(googleEnd.dateTime??googleEnd.date??''):graphDateTime(microsoftEnd);
  const title=String((provider==='google'?event.summary:event.subject)??'Untitled event').slice(0,255),description=String(provider==='google'?event.description??'':object(event.bodyPreview).content??event.bodyPreview??'').slice(0,5000),location=String(provider==='google'?event.location??'':object(event.location).displayName??'').slice(0,500);
  const attendees=Array.isArray(event.attendees)?event.attendees:Array.isArray(event.attendees?.value)?event.attendees.value:[];const participants=attendees.slice(0,100).map((item:unknown)=>{const value=object(item);return{email:String(value.email??object(value.emailAddress).address??'').slice(0,254),name:String(value.displayName??object(value.emailAddress).name??'').slice(0,160)};}).filter((item:{email:string})=>item.email);
  const now=new Date().toISOString(),ends=endsAt&&!Number.isNaN(Date.parse(endsAt))?endsAt:null,allDay=provider==='google'?Number(Boolean(googleStart.date)):Number(Boolean(event.isAllDay));const existing=await env.CRM_DB!.prepare('SELECT sync_revision as revision FROM native_calendar_events WHERE id=? AND workspace_id=?').bind(id,workspaceId).first<{revision:number}>();const revision=Math.max(1,Number(existing?.revision??0)+1);const calendarRow={id,workspace_id:workspaceId,title,description,starts_at:startsAt,ends_at:ends,all_day:allDay,location:location||null,sync_revision:revision,updated_at:now};await env.CRM_DB!.batch([env.CRM_DB!.prepare("INSERT INTO native_calendar_events (id,workspace_id,title,description,starts_at,ends_at,all_day,location,participants_json,status,created_by,created_at,updated_at,sync_revision,sync_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'provider') ON CONFLICT(workspace_id,id) DO UPDATE SET title=excluded.title,description=excluded.description,starts_at=excluded.starts_at,ends_at=excluded.ends_at,all_day=excluded.all_day,location=excluded.location,participants_json=excluded.participants_json,status=excluded.status,updated_at=excluded.updated_at,sync_revision=excluded.sync_revision,sync_source='provider'").bind(id,workspaceId,title,description,startsAt,ends,allDay,location||null,JSON.stringify(participants),String(event.status??'confirmed').slice(0,40),`integration:${accountId}`,now,now,revision),calendarOutboxStatement(env,workspaceId,id,'upsert',calendarServicePayload(calendarRow),now)]);
}

// Graph is explicitly requested in UTC. Reject an unexpected offset-less zone
// instead of interpreting the provider's wall time in the Worker's timezone.
function graphDateTime(value:Record<string,any>):string {
  const raw=String(value.dateTime??'');if(!raw)return '';
  if(/[zZ]$|[+-]\d\d:\d\d$/.test(raw))return raw;
  if(!value.timeZone||['UTC','Etc/UTC','GMT'].includes(String(value.timeZone)))return `${raw}Z`;
  throw new Error('microsoft_calendar_timezone_not_utc');
}
async function cancelProviderEvent(env:Env,workspaceId:string,accountId:string,id:string){
  const row=await env.CRM_DB!.prepare("SELECT sync_revision as revision,status FROM native_calendar_events WHERE workspace_id=? AND id=? AND created_by=?").bind(workspaceId,id,`integration:${accountId}`).first<{revision:number;status:string}>();
  if(!row||row.status==='cancelled')return;
  const now=new Date().toISOString(),revision=Number(row.revision??0)+1;
  await env.CRM_DB!.batch([
    env.CRM_DB!.prepare("UPDATE native_calendar_events SET status='cancelled',sync_revision=?,sync_source='provider',updated_at=? WHERE workspace_id=? AND id=? AND created_by=?").bind(revision,now,workspaceId,id,`integration:${accountId}`),
    calendarOutboxStatement(env,workspaceId,id,'delete',{id,workspaceId,revision},now),
  ]);
}

const SYNC_LEASE_MS=120_000;
const SYNC_RUN_MS=20_000;
const SYNC_STEPS=50;
export async function executeProviderSync(job:CloudflareTwentyJob,env:Env):Promise<Response>{
  const data=object(job.data),workspaceId=String(data.workspaceId??''),accountId=String(data.accountId??'');
  if(!workspaceId||!accountId)return new Response('invalid provider sync job',{status:409});
  let expected:string|null=null,state:SyncCheckpoint|undefined,claimed=false,credentialIv='';
  const owner=crypto.randomUUID(),deadline=Date.now()+SYNC_RUN_MS;
  const save=async()=>{
    if(!state)throw new Error('sync_checkpoint_missing');
    state.lease={owner,until:Date.now()+SYNC_LEASE_MS};
    const next=JSON.stringify(state);
    const result=await env.CRM_DB!.prepare("UPDATE integration_sync_state SET messaging_cursor=?,updated_at=? WHERE account_id=? AND workspace_id=? AND messaging_cursor IS ? AND EXISTS(SELECT 1 FROM integration_accounts a JOIN integration_credentials c ON c.account_id=a.id AND c.workspace_id=a.workspace_id WHERE a.id=? AND a.workspace_id=? AND a.status='connected' AND c.token_iv=?)")
      .bind(next,new Date().toISOString(),accountId,workspaceId,expected,accountId,workspaceId,credentialIv).run();
    if(Number(result.meta?.changes??0)!==1)throw new Error('sync_lease_lost');
    expected=next;
  };
  const guard=async()=>{
    if(!state?.lease||state.lease.owner!==owner||state.lease.until<=Date.now())throw new Error('sync_lease_expired');
    const row=await env.CRM_DB!.prepare("SELECT 1 AS ok FROM integration_sync_state s JOIN integration_accounts a ON a.id=s.account_id AND a.workspace_id=s.workspace_id JOIN integration_credentials c ON c.account_id=a.id AND c.workspace_id=a.workspace_id WHERE s.account_id=? AND s.workspace_id=? AND s.messaging_cursor=? AND a.status='connected' AND c.token_iv=?").bind(accountId,workspaceId,expected,credentialIv).first();
    if(!row)throw new Error('sync_lease_lost');
  };
  try{
    const row=await credential(env,workspaceId,accountId);
    if(!row)return new Response(null,{status:204}); // Disconnected queued work is inert.
    credentialIv=row.tokenIv;
    const prior=await env.CRM_DB!.prepare('SELECT messaging_cursor as messagingCursor FROM integration_sync_state WHERE account_id=? AND workspace_id=?').bind(accountId,workspaceId).first<{messagingCursor:string|null}>();
    if(!prior)throw new Error('sync_state_missing');expected=prior.messagingCursor;
    state=readCheckpoint(expected,row.provider);
    if(state.lease&&state.lease.until>Date.now())throw new Error('sync_in_progress');
    beginRound(state);await save();claimed=true;
    const started=new Date().toISOString();
    await env.CRM_DB!.prepare('UPDATE integration_sync_state SET last_started_at=?,last_error_code=NULL WHERE account_id=? AND workspace_id=? AND messaging_cursor=?').bind(started,accountId,workspaceId,expected).run();
    const provider=row.provider;let tokens=await decryptProviderValue<Tokens>(env,row.encryptedTokens,row.tokenIv,`integration:${workspaceId}:${accountId}:${provider}`);
    if(tokens.expires_at&&Date.parse(tokens.expires_at)<=Date.now()+120000){const result=await refresh(env,workspaceId,accountId,provider,tokens,credentialIv);tokens=result.tokens;credentialIv=result.tokenIv;}
    let refreshed=false;
    const selectedFolders=async()=>{await guard();const rows=await env.CRM_DB!.prepare('SELECT provider_folder_id as id FROM integration_message_folders WHERE workspace_id=? AND account_id=? AND is_synced=1 ORDER BY provider_folder_id').bind(workspaceId,accountId).all<{id:string}>();return rows.results.map(row=>row.id);};
    const dataEnv={...env,CRM_DB:fencedProviderDatabase(env,workspaceId,accountId,()=>expected!,()=>credentialIv)};
    const io:SyncIO={
      get:async(url)=>{await guard();let response=await providerFetch(url,tokens.access_token,provider);if(response.status===401&&!refreshed&&tokens.refresh_token){refreshed=true;await guard();const result=await refresh(env,workspaceId,accountId,provider,tokens,credentialIv);tokens=result.tokens;credentialIv=result.tokenIv;response=await providerFetch(url,tokens.access_token,provider);}await guard();return response;},
      selectedFolders,
      removeFolder:async(id)=>{await guard();await dataEnv.CRM_DB!.prepare('DELETE FROM integration_message_folders WHERE account_id=? AND workspace_id=? AND provider_folder_id=? AND is_synced=1').bind(accountId,workspaceId,id).run();},
      shouldReadMessage:async(message)=>{const selected=await selectedFolders();return (Array.isArray(message.labelIds)?message.labelIds:[]).some((id:unknown)=>selected.includes(String(id)));},
      folder:async(folder)=>{await guard();await upsertFolder(dataEnv,workspaceId,accountId,String(folder.id),String(folder.name??folder.displayName??folder.id),provider==='google'?String(folder.type??''):null);if(provider==='microsoft')await dataEnv.CRM_DB!.prepare('UPDATE integration_message_folders SET parent_folder_id=? WHERE account_id=? AND workspace_id=? AND provider_folder_id=?').bind(folder.parentFolderId??null,accountId,workspaceId,String(folder.id)).run();},
      event:async(event)=>{await guard();await upsertEvent(dataEnv,workspaceId,accountId,provider,event);},
      message:async(message)=>{await guard();const selected=await selectedFolders();if(provider==='google'){const labels=Array.isArray(message.labelIds)?message.labelIds.map(String):[];const chosen=labels.filter((id:string)=>selected.includes(id));if(!chosen.length)return;message={...message,labelIds:[...chosen,...labels.filter((id:string)=>!chosen.includes(id))]};}else if(!selected.includes(String(message.parentFolderId??'')))return;await upsertMessage(dataEnv,workspaceId,accountId,provider,message);},
      deleteMessage:async(id,folder)=>{await guard();await dataEnv.CRM_DB!.prepare("UPDATE integration_messages SET deleted_at=?,updated_at=? WHERE workspace_id=? AND account_id=? AND provider_message_id=? AND (? IS NULL OR folder_id=?) AND folder_id IN (SELECT provider_folder_id FROM integration_message_folders WHERE workspace_id=? AND account_id=? AND is_synced=1)").bind(new Date().toISOString(),new Date().toISOString(),workspaceId,accountId,id,folder??null,folder??null,workspaceId,accountId).run();},
      reconcileCalendar:async(at,start,end)=>{await guard();const rows=await env.CRM_DB!.prepare("SELECT id FROM native_calendar_events WHERE workspace_id=? AND created_by=? AND status!='cancelled' AND updated_at<? AND starts_at>=? AND starts_at<? ORDER BY id LIMIT 25").bind(workspaceId,`integration:${accountId}`,at,start,end).all<{id:string}>();for(const row of rows.results){await guard();await cancelProviderEvent(dataEnv,workspaceId,accountId,row.id);}return rows.results.length<25;},
      reconcileMail:async(at,folder)=>{await guard();const rows=await env.CRM_DB!.prepare("SELECT provider_message_id as id FROM integration_messages WHERE workspace_id=? AND account_id=? AND deleted_at IS NULL AND updated_at<? AND (? IS NULL OR folder_id=?) AND folder_id IN (SELECT provider_folder_id FROM integration_message_folders WHERE workspace_id=? AND account_id=? AND is_synced=1) ORDER BY id LIMIT 25").bind(workspaceId,accountId,at,folder??null,folder??null,workspaceId,accountId).all<{id:string}>();for(const row of rows.results)await io.deleteMessage(row.id,folder);return rows.results.length<25;},
    };
    for(let step=0;step<SYNC_STEPS&&Date.now()<deadline&&state.phase!=='complete';step++){await syncStep(state,io);await save();}
    await guard();
    if(state.phase!=='complete'){
      await requestProviderSync(dataEnv,workspaceId,accountId);
      return new Response(null,{status:202});
    }
    const completed=new Date().toISOString();
    const completion=await dataEnv.CRM_DB!.prepare('UPDATE integration_sync_state SET calendar_cursor=?,last_completed_at=?,last_error_code=NULL,updated_at=? WHERE account_id=? AND workspace_id=? AND messaging_cursor=?').bind(JSON.stringify(state.calendar),completed,completed,accountId,workspaceId,expected).run();
    if(Number(completion.meta?.changes??0)!==1)throw new Error('sync_completion_fence_rejected');
    await drainCalendarSyncOutbox(env);
    return new Response(null,{status:204});
  }catch(error){
    const code=String(error instanceof Error?error.message:error).replace(/[^A-Za-z0-9_-]/g,'_').slice(0,120);
    if(claimed)await env.CRM_DB!.prepare('UPDATE integration_sync_state SET last_error_code=?,updated_at=? WHERE account_id=? AND workspace_id=? AND messaging_cursor=?').bind(code,new Date().toISOString(),accountId,workspaceId,expected).run();
    return new Response('provider synchronization failed',{status:503,headers:{'x-twenty-execution-outcome':'not-started'}});
  }finally{
    if(claimed&&expected){const persisted=JSON.parse(expected) as SyncCheckpoint;delete persisted.lease;await env.CRM_DB!.prepare('UPDATE integration_sync_state SET messaging_cursor=? WHERE account_id=? AND workspace_id=? AND messaging_cursor=?').bind(JSON.stringify(persisted),accountId,workspaceId,expected).run();}
  }
}

/** The fence and mutations execute in one D1 transaction. A stale executor can
 * neither import records nor enqueue calendar writes after reconnect/disconnect
 * or lease expiry, even if it passed a pre-fetch guard earlier. */
function fencedProviderDatabase(env:Env,workspaceId:string,accountId:string,checkpoint:()=>string,credentialIv:()=>string):D1Database {
  const db=env.CRM_DB!;
  const originals=new WeakMap<object,D1PreparedStatement>();
  const fence=()=>db.prepare(`SELECT CASE WHEN EXISTS(
    SELECT 1 FROM integration_sync_state s JOIN integration_accounts a ON a.id=s.account_id AND a.workspace_id=s.workspace_id
    JOIN integration_credentials c ON c.account_id=a.id AND c.workspace_id=a.workspace_id
    WHERE s.account_id=? AND s.workspace_id=? AND s.messaging_cursor=? AND c.token_iv=? AND a.status='connected'
      AND json_extract(s.messaging_cursor,'$.lease.until') > CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
    ) THEN 1 ELSE json_extract('provider_sync_fence_rejected','$') END AS active`)
    .bind(accountId,workspaceId,checkpoint(),credentialIv());
  const wrap=(statement:D1PreparedStatement):D1PreparedStatement=>{
    const proxy=new Proxy(statement,{get(target,key){
      if(key==='bind')return(...values:unknown[])=>wrap(target.bind(...values));
      if(key==='run')return async()=>{const results=await db.batch([fence(),target]);return results[1];};
      const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    }});
    originals.set(proxy,statement);return proxy;
  };
  return {prepare:(sql:string)=>wrap(db.prepare(sql)),batch:async(statements:D1PreparedStatement[])=>{const results=await db.batch([fence(),...statements.map(statement=>originals.get(statement)??statement)]);return results.slice(1);}} as D1Database;
}
