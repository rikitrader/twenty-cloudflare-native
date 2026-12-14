import { emailText } from './composer-document';
import type {CloudflareTwentyJob,Env} from './types';
import {compatibilityId} from './compatibility-id';
import {brandBody,brandEmail,brandFor} from './branding';

const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const addresses=(value:unknown):string[]=>typeof value==='string'?value.split(',').map(item=>item.trim().toLowerCase()).filter(Boolean):Array.isArray(value)?value.map(String).map(item=>item.trim().toLowerCase()).filter(Boolean):[];
const validEmail=(value:string)=>/^\S+@\S+\.\S+$/.test(value)&&value.length<=254;

export function emailRecipients(input:Record<string,unknown>):{to:string[];cc:string[];bcc:string[]}|null{
  const result={to:addresses(input.to),cc:addresses(input.cc),bcc:addresses(input.bcc)};
  const all=[...result.to,...result.cc,...result.bcc];
  return result.to.length&&all.length<=50&&all.every(validEmail)?result:null;
}

/** 'repeated': accepted by an earlier call; this one sent nothing. */
export type EmailOutcome='accepted'|'repeated'|'rejected'|'unknown';
const OUTCOME='x-email-outcome',UNKNOWN='OUTCOME_UNKNOWN';
const outcome=(value:EmailOutcome,status:number,body:string|null=null)=>new Response(body,{status,headers:{[OUTCOME]:value}});
/** Codes the Email Service documents as a refusal (developers.cloudflare.com/email-service/api/send-emails/workers-api,
 * 2026-11-17). Anything else, E_INTERNAL_SERVER_ERROR included, may have happened after the message was accepted. */
const REJECTED=/VALIDATION|FIELD_MISSING|SENDER_NOT_VERIFIED|SENDER_DOMAIN_NOT_AVAILABLE|SENDER_DOMAIN_NOT_CONFIGURED|EMAIL_SENDING_NOT_READY|RECIPIENT_NOT_ALLOWED|RECIPIENT_PLAN_RESTRICTED|RECIPIENT_SUPPRESSED|ACCOUNT_SUSPENDED|TOO_MANY_RECIPIENTS|TOO_MANY_ATTACHMENTS|CONTENT_TOO_LARGE|HEADERS?_|DELIVERY_FAILED|RATE_LIMIT_EXCEEDED|DAILY_LIMIT_EXCEEDED/;

/** An identical message from the same person inside this window is a retry of the same send; later it is a new one. */
const REPEAT_WINDOW_MS=10*60_000;

/**
 * Sends one composed message at most once per operation. A client operationId names the operation: repeating it
 * gets the first answer, retries a known refusal and resumes a delivery that never left the queue.
 *
 * Whatever the operationId, an identical payload (sender, recipients, subject, body, thread) is not sent while an
 * earlier delivery of it is unresolved, however old that is, nor within REPEAT_WINDOW_MS of one that was sent.
 * `confirmed` sends it all the same; it needs an operationId that started no delivery yet, so that a retry of the
 * confirmed copy is not a third one. Such a copy is then the latest delivery, and the older unresolved one no
 * longer blocks. An operation that was answered with another one's delivery belongs to that delivery from then on,
 * until it is confirmed.
 */
export async function sendComposedEmail(env:Env,workspaceId:string,actor:string,mail:{recipients:{to:string[];cc:string[];bcc:string[]};subject:string;bodyHtml:string;inReplyTo:string;operationId:string|null;confirmed?:boolean}):Promise<{outcome:EmailOutcome|'conflict';id:string;status:number;at?:string}>{
  const db=env.CRM_DB!,id=crypto.randomUUID(),now=new Date().toISOString(),since=new Date(Date.now()-REPEAT_WINDOW_MS).toISOString();
  const fingerprint=await compatibilityId(`email:${JSON.stringify([workspaceId,actor,mail.recipients,mail.subject,mail.bodyHtml,mail.inReplyTo])}`);
  // The latest delivery of this payload that was not refused, if it stands in the way.
  const earlier=`SELECT id FROM (SELECT id,status,COALESCE(sent_at,created_at) as at FROM email_deliveries WHERE workspace_id=? AND actor_subject=? AND payload_fingerprint=? AND (status IN ('queued','sending','sent') OR status='failed' AND last_error LIKE '${UNKNOWN}%') ORDER BY created_at DESC,rowid DESC LIMIT 1) WHERE status<>'sent' OR at>?`;
  const operation=[workspaceId,actor,mail.operationId],started='SELECT id,0 as repeated FROM email_deliveries WHERE workspace_id=? AND actor_subject=? AND operation_id=?',joined='SELECT delivery_id as id,repeated FROM email_delivery_operations WHERE workspace_id=? AND actor_subject=? AND operation_id=?';
  // One statement decides and inserts, so a double click cannot start two deliveries.
  const inserted=await db.prepare(`INSERT INTO email_deliveries (id,workspace_id,actor_subject,recipient_json,subject,body_html,status,created_at,updated_at,operation_id,payload_fingerprint) SELECT ?,?,?,?,?,?,'queued',?,?,?,? WHERE NOT EXISTS (${started}) AND (? OR NOT EXISTS (${joined}) AND NOT EXISTS (${earlier}))`).bind(id,workspaceId,actor,JSON.stringify(mail.recipients),mail.subject,mail.bodyHtml,now,now,mail.operationId,fingerprint,...operation,mail.confirmed?1:0,...operation,workspaceId,actor,fingerprint,since).run();
  const own=Number(inserted.meta?.changes??0)===1?{id,repeated:0}:mail.operationId?await db.prepare(started).bind(...operation).first<{id:string;repeated:number}>()??await db.prepare(joined).bind(...operation).first<{id:string;repeated:number}>():null;
  const found=own??await db.prepare(earlier).bind(workspaceId,actor,fingerprint,since).first<{id:string}>();
  const read=(deliveryId:string)=>db.prepare('SELECT id,status,payload_fingerprint as fingerprint,COALESCE(sent_at,updated_at) as at FROM email_deliveries WHERE id=? AND workspace_id=?').bind(deliveryId,workspaceId).first<{id:string;status:string;fingerprint:string;at:string}>();
  const row=found&&await read(found.id);
  if(!row)throw new Error('email delivery was not recorded');
  if(row.fingerprint!==fingerprint)return{outcome:'conflict',id:row.id,status:409};
  const same=mail.operationId!==null&&own!==null&&!own.repeated;
  // Refused for good at the time, so it was never sent; the same operation may try again once the cause is fixed.
  if(same&&row.status==='dead')await db.prepare("UPDATE email_deliveries SET status='queued',updated_at=? WHERE id=? AND workspace_id=? AND status='dead'").bind(now,row.id,workspaceId).run();
  if(!own&&mail.operationId)await db.prepare('INSERT OR IGNORE INTO email_delivery_operations (workspace_id,actor_subject,operation_id,delivery_id,repeated,created_at) VALUES (?,?,?,?,?,?)').bind(workspaceId,actor,mail.operationId,row.id,row.status==='sent'?1:0,now).run();
  const response=await executeEmailDelivery({schemaVersion:1,id:row.id,queueName:'twenty-jobs',jobName:'email.send',data:{deliveryId:row.id,workspaceId},createdAt:now,retryLimit:0,priority:0},env);
  const result=(response.headers.get(OUTCOME) as EmailOutcome|null)??'rejected',at=(await read(row.id))?.at??row.at;
  return{outcome:result==='repeated'&&same?'accepted':result,id:row.id,status:response.status,at};
}

export async function executeEmailDelivery(job:CloudflareTwentyJob,env:Env):Promise<Response>{
  const data=object(job.data),id=String(data.deliveryId??job.id),workspaceId=String(data.workspaceId??'');
  if(!id||!workspaceId)return new Response('invalid email job',{status:409});
  if(!env.CRM_EMAIL||!env.CRM_EMAIL_FROM)return new Response('CRM email binding unavailable',{status:503,headers:{'x-twenty-execution-outcome':'not-started'}});
  const row=await env.CRM_DB!.prepare('SELECT status,recipient_json as recipients,subject,body_html as bodyHtml,last_error as lastError,sent_at as sentAt,payload_fingerprint as fingerprint,actor_subject as actor FROM email_deliveries WHERE id=? AND workspace_id=?').bind(id,workspaceId).first<{actor:string;status:string;recipients:string;subject:string;bodyHtml:string;lastError:string|null;sentAt:string|null;fingerprint:string|null}>();
  if(!row)return new Response('email delivery not found',{status:409});
  if(row.status==='sent'||row.status==='dead'){
    await env.CRM_DB!.prepare("UPDATE crm_notification_deliveries SET status=?,last_error=?,delivered_at=?,updated_at=? WHERE id=? AND workspace_id=? AND channel='email'").bind(row.status==='sent'?'delivered':'failed',row.lastError,row.sentAt,new Date().toISOString(),id,workspaceId).run();
    return outcome(row.status==='sent'?'repeated':'rejected',204);
  }
  // An earlier attempt reached the provider and its result was never recorded. Sending again could
  // deliver a second copy, so it stays unresolved. Notification mail keeps its own bounded retry.
  if(row.status==='sending'||row.status==='failed'&&row.fingerprint&&row.lastError?.startsWith(UNKNOWN))return outcome('unknown',503,'email delivery outcome unknown');
  let recipients:{to:string[];cc:string[];bcc:string[]};
  try{recipients=JSON.parse(row.recipients);}catch{
    const now=new Date().toISOString();
    await env.CRM_DB!.batch([env.CRM_DB!.prepare("UPDATE email_deliveries SET status='dead',last_error='invalid email recipients',updated_at=? WHERE id=? AND workspace_id=?").bind(now,id,workspaceId),env.CRM_DB!.prepare("UPDATE crm_notification_deliveries SET status='failed',attempts=attempts+1,last_error='invalid email recipients',updated_at=? WHERE id=? AND workspace_id=? AND channel='email'").bind(now,id,workspaceId)]);
    return outcome('rejected',204);
  }
  const text=row.fingerprint?emailText(row.bodyHtml).slice(0,100_000):row.bodyHtml.replace(/<style[\s\S]*?<\/style>/gi,'').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim().slice(0,100_000);
  // Kit deployments (ACME) send composed mail inside the house layout; bodies already wrapped (notifications) go as stored.
  const brand=brandFor(env),wrap=!/^\s*<!doctype/i.test(row.bodyHtml);
  const mail=wrap?brandEmail(brand,{title:row.subject,bodyHtml:brandBody(row.bodyHtml)},{html:row.bodyHtml,text:text||row.subject}):{html:row.bodyHtml,text:text||row.subject};
  // The CRM's own address is not read by anyone, so answers to composed mail go to the person who wrote it.
  const writer=row.fingerprint?await env.CRM_DB!.prepare("SELECT u.email,p.display_name as name FROM native_users u LEFT JOIN voter_profiles p ON p.workspace_id=? AND p.identity_subject='user:'||u.id WHERE 'user:'||u.id=?").bind(workspaceId,row.actor).first<{email:string;name:string|null}>():null;
  const replyTo=writer&&validEmail(writer.email)?{email:writer.email,name:(writer.name??'').replace(/[\u0000-\u001f\u007f]+/g,' ').trim()||writer.email}:undefined;
  const startedAt=new Date().toISOString();
  const [claim]=await env.CRM_DB!.batch([env.CRM_DB!.prepare("UPDATE email_deliveries SET status='sending',attempts=attempts+1,updated_at=? WHERE id=? AND workspace_id=? AND status IN ('queued','failed')").bind(startedAt,id,workspaceId),env.CRM_DB!.prepare("UPDATE crm_notification_deliveries SET status='pending',attempts=attempts+1,updated_at=? WHERE id=? AND workspace_id=? AND channel='email' AND EXISTS (SELECT 1 FROM email_deliveries WHERE id=? AND status='sending' AND updated_at=?)").bind(startedAt,id,workspaceId,id,startedAt)]);
  if(Number(claim.meta?.changes??0)!==1)return outcome('unknown',503,'email delivery already in progress');
  let messageId:string;
  try{
    const result=await env.CRM_EMAIL.send({from:{email:env.CRM_EMAIL_FROM,name:brand.name},...replyTo?{replyTo}:{},to:recipients.to,cc:recipients.cc.length?recipients.cc:undefined,bcc:recipients.bcc.length?recipients.bcc:undefined,subject:row.subject,html:mail.html,text:mail.text});
    messageId=String((result as {messageId?:unknown})?.messageId??'');
  }catch(error){
    const code=String((error as {code?:unknown})?.code??'');
    const terminal=/VALIDATION|FIELD_MISSING|SENDER_NOT_VERIFIED|RECIPIENT_NOT_ALLOWED|RECIPIENT_SUPPRESSED|CONTENT_TOO_LARGE|HEADER_/.test(code);
    // A malformed send() argument is a TypeError without a code, thrown before anything is sent.
    const refused=REJECTED.test(code)||!code&&error instanceof TypeError;
    const message=`${refused?'':`${UNKNOWN} `}${code} ${String(error)}`.trim().slice(0,500),now=new Date().toISOString();
    // If this write fails the row stays 'sending', which is never resent automatically.
    await env.CRM_DB!.batch([env.CRM_DB!.prepare('UPDATE email_deliveries SET status=?,last_error=?,updated_at=? WHERE id=? AND workspace_id=?').bind(terminal?'dead':'failed',message,now,id,workspaceId),env.CRM_DB!.prepare("UPDATE crm_notification_deliveries SET status='failed',last_error=?,updated_at=? WHERE id=? AND workspace_id=? AND channel='email'").bind(message,now,id,workspaceId)]).catch(failure=>console.error('email refusal was not recorded',id,String(failure)));
    return terminal?outcome('rejected',204):outcome(refused?'rejected':'unknown',503,'email delivery failed');
  }
  const now=new Date().toISOString();
  // The provider has the message: a failed write here must not turn into a refusal or a second send.
  await env.CRM_DB!.batch([env.CRM_DB!.prepare("UPDATE email_deliveries SET status='sent',provider_message_id=?,last_error=NULL,sent_at=?,updated_at=? WHERE id=? AND workspace_id=?").bind(messageId,now,now,id,workspaceId),env.CRM_DB!.prepare("UPDATE crm_notification_deliveries SET status='delivered',last_error=NULL,delivered_at=?,updated_at=? WHERE id=? AND workspace_id=? AND channel='email'").bind(now,now,id,workspaceId)]).catch(error=>console.error('accepted email was not recorded as sent',id,messageId,String(error)));
  return outcome('accepted',204);
}
