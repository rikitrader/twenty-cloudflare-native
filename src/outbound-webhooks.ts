import type { CloudflareTwentyJob, Env, ExternalEffects } from './types';
import { compatibilityId } from './compatibility-id';
import { handleRegisteredWebhookReceiver } from './webhook-receipt';
import { decryptProviderValue } from './provider-crypto';
import { publicationLease, publishStored, publishWebhookDelivery, reclaimForEvent, webhookDedupeKey, webhookJobId, type WebhookPublication } from './queue-publication';

const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const hex=(bytes:ArrayBuffer)=>[...new Uint8Array(bytes)].map(value=>value.toString(16).padStart(2,'0')).join('');

export function validateWebhookDestination(raw:string,env:Env):URL|null{
  let url:URL;try{url=new URL(raw);}catch{return null;}if(url.protocol!=='https:'||url.username||url.password||url.port&&url.port!=='443'||url.hostname.endsWith('.local')||url.hostname==='localhost'||url.hostname==='0.0.0.0'||url.hostname==='[::1]'||/^(?:10|127|169\.254|192\.168)\./.test(url.hostname)||/^172\.(?:1[6-9]|2\d|3[01])\./.test(url.hostname))return null;
  const allowed=(env.WEBHOOK_ALLOWED_HOSTS??'').split(',').map(value=>value.trim().toLowerCase()).filter(Boolean);if(!allowed.length||!allowed.includes(url.hostname.toLowerCase()))return null;return url;
}

async function signature(secret:string,timestamp:string,body:string){const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);return hex(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(`${timestamp}:${body}`)));}

const PAST: Record<string,string> = { create:'created', created:'created', update:'updated', updated:'updated', delete:'deleted', deleted:'deleted', destroy:'destroyed', destroyed:'destroyed', restore:'restored', restored:'restored', upsert:'upserted', upserted:'upserted' };
/** Twenty operation name for an event: <object>.<past-tense action>, e.g. person.created (contacts are "person"). */
export function twentyOperation(payload:Record<string,unknown>):string|null{
  const object=String(payload.objectType??'').replace(/^contact$/,'person'),action=PAST[String(payload.action??'')];
  return object&&action?`${object}.${action}`:null;
}
/** A webhook subscribes with Twenty operations (person.created, person.*, *.created, *.*) or legacy event types. */
export function webhookMatches(subscriptions:unknown,eventType:string,payload:Record<string,unknown>):boolean{
  if(!Array.isArray(subscriptions)||!subscriptions.length)return true;
  const operation=twentyOperation(payload);const [object,action]=operation?operation.split('.'):['',''];
  return subscriptions.some(item=>{if(typeof item!=='string')return false;if(item==='*'||item==='*.*'||item===eventType)return true;const [o,a]=item.split('.');return Boolean(operation)&&(o==='*'||o===object)&&(a==='*'||a===action);});
}

export async function enqueueOutboundWebhooks(env:Env,eventId:string,eventType:string,payload:Record<string,unknown>,occurredAt:string|null=null):Promise<void>{
  const workspaceId=typeof payload.workspaceId==='string'?payload.workspaceId:'';if(!workspaceId)return;if(!env.CRM_DB||!env.JOBS_QUEUE)throw new Error('outbound webhook persistence or queue is unavailable');
  const hooks=await env.CRM_DB.prepare("SELECT id,events_json as events FROM native_webhooks WHERE workspace_id=? AND active=1 AND (? IS NULL OR created_at<=?)").bind(workspaceId,occurredAt,occurredAt).all<{id:string;events:string}>();const now=new Date(),at=now.toISOString(),stored:WebhookPublication[]=[];
  for(const hook of hooks.results){let events:unknown=[];try{events=JSON.parse(hook.events);}catch{}if(!webhookMatches(events,eventType,payload))continue;const deliveryId=await compatibilityId(`webhook-delivery:${hook.id}:${eventId}`);const inserted=await env.CRM_DB.prepare("INSERT OR IGNORE INTO webhook_deliveries (id,webhook_id,workspace_id,event_id,event_type,status,payload_json,created_at,updated_at,publication_state,publication_lease_until) VALUES (?,?,?,?,?,'queued',?,?,?,'pending',?)").bind(deliveryId,hook.id,workspaceId,eventId,eventType,JSON.stringify(payload),at,at,publicationLease(now)).run();if(Number(inserted.meta?.changes??0)!==1&&!(await reclaimForEvent(env,'webhook_deliveries',deliveryId,workspaceId,now)))continue;stored.push({id:deliveryId,workspaceId,replayCount:0,createdAt:at});}
  for(const delivery of stored)await publishStored(delivery.id,()=>publishWebhookDelivery(env,delivery,now));
}

/** Responses in which the receiver itself says it did not process the request, so sending it again is
 * safe. 425 (Too Early) and 429 (Too Many Requests) mean that by definition: one is an unwillingness to
 * process, the other a limit applied before processing. A 503 does not, since gateways also send it after
 * the work was passed on; it counts only with the header `x-twenty-delivery: not-processed`. Timeouts,
 * network errors, 408 and all other 5xx may follow accepted work: those stay ambiguous and are
 * quarantined for a person to reconcile, whatever Retry-After says. */
const refused=(response:Response)=>response.status===425||response.status===429||response.status===503&&response.headers.get('x-twenty-delivery')?.trim().toLowerCase()==='not-processed';
/** Retry-After in seconds, from either of its forms; the job runner applies the maximum. */
function retryAfter(response:Response):number{
  const value=response.headers.get('retry-after')?.trim()??'';if(/^\d+$/.test(value))return Number(value);
  const at=Date.parse(value);return Number.isNaN(at)?0:Math.max(0,Math.ceil((at-Date.now())/1000));
}

export async function executeWebhookDelivery(job:CloudflareTwentyJob,env:Env,effects?:ExternalEffects):Promise<Response>{
  const data=object(job.data),deliveryId=String(data.deliveryId??job.id),workspaceId=String(data.workspaceId??'');if(!deliveryId||!workspaceId)return new Response('invalid webhook job',{status:409});
  const row=await env.CRM_DB!.prepare("SELECT d.status,d.attempts,d.replay_count as replayCount,d.event_id as eventId,d.event_type as eventType,d.payload_json as payloadJson,w.active,w.url,w.id as webhookId,w.secret_ciphertext as secretCiphertext,w.secret_iv as secretIv FROM webhook_deliveries d JOIN native_webhooks w ON w.id=d.webhook_id AND w.workspace_id=d.workspace_id WHERE d.id=? AND d.workspace_id=?").bind(deliveryId,workspaceId).first<{status:string;attempts:number;replayCount:number;eventId:string;eventType:string;payloadJson:string|null;active:number;url:string;webhookId:string;secretCiphertext:string|null;secretIv:string|null}>();if(!row)return new Response('webhook delivery not found',{status:409});
  // An administrator replay takes the delivery over: a retry still waiting from an earlier send must not send it again.
  // Jobs queued by an older Worker carry no count: their job id, or the dedupe key an operations replay keeps, names the send.
  const current=typeof data.replayCount==='number'?data.replayCount===row.replayCount:job.id===await webhookJobId(deliveryId,row.replayCount)||job.dedupeKey===webhookDedupeKey(deliveryId,row.replayCount);if(!current||row.status==='delivered'||row.status==='dead')return new Response(null,{status:204});
  // Settled, not left waiting: an administrator can replay it once the webhook is active again.
  if(!row.active){await env.CRM_DB!.prepare("UPDATE webhook_deliveries SET status='dead',last_error='webhook is deactivated',updated_at=? WHERE id=? AND workspace_id=? AND replay_count=?").bind(new Date().toISOString(),deliveryId,workspaceId,row.replayCount).run();return new Response(null,{status:204});}
  // A webhook's own secret (set in Settings) signs its deliveries; otherwise the deployment secret does.
  let signingSecret=env.OUTBOUND_WEBHOOK_SECRET??'';if(row.secretCiphertext&&row.secretIv){try{signingSecret=(await decryptProviderValue<{secret:string}>(env,row.secretCiphertext,row.secretIv,`webhook:${row.webhookId}`)).secret||signingSecret;}catch{/* fall back to the deployment secret */}}
  if(!signingSecret)return new Response('outbound webhook secret unavailable',{status:503,headers:{'x-twenty-execution-outcome':'not-started'}});const destination=validateWebhookDestination(row.url,env);if(!destination){await env.CRM_DB!.prepare("UPDATE webhook_deliveries SET status='dead',last_error='destination is not allowlisted',updated_at=? WHERE id=? AND workspace_id=?").bind(new Date().toISOString(),deliveryId,workspaceId).run();return new Response(null,{status:204});}
  let retainedPayload:Record<string,unknown>|null=null;try{const parsed=row.payloadJson?JSON.parse(row.payloadJson):null;if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))retainedPayload=parsed;}catch{}const fallback=object(data.payload);if(!retainedPayload&&!Object.keys(fallback).length){await env.CRM_DB!.prepare("UPDATE webhook_deliveries SET status='dead',last_error='original payload is unavailable',updated_at=? WHERE id=? AND workspace_id=?").bind(new Date().toISOString(),deliveryId,workspaceId).run();return new Response(null,{status:204});}const body=JSON.stringify({id:row.eventId,event:row.eventType,workspaceId,data:retainedPayload??fallback}),timestamp=String(Date.now());const signed=await signature(signingSecret,timestamp,body);const begun=await env.CRM_DB!.prepare("UPDATE webhook_deliveries SET status='delivering',attempts=attempts+1,updated_at=? WHERE id=? AND workspace_id=? AND replay_count=? AND status IN ('queued','failed','delivering')").bind(new Date().toISOString(),deliveryId,workspaceId,row.replayCount).run();if(Number(begun.meta?.changes??0)!==1)return new Response(null,{status:204});
  await effects?.begin();
  // The event id is shared by every webhook of an event; the delivery id stays the same on retries and replays.
  try{const headers={'content-type':'application/json','user-agent':'Twenty-Cloudflare-Webhook/1.0','x-twenty-webhook-id':row.eventId,'x-twenty-webhook-delivery-id':deliveryId,'x-twenty-webhook-timestamp':timestamp,'x-twenty-webhook-signature':signed};const server=env.SERVER_URL?new URL(env.SERVER_URL):null;const isRegisteredLoopback=server&&destination.origin===server.origin&&destination.pathname==='/webhooks/receiver';const response=isRegisteredLoopback?await handleRegisteredWebhookReceiver(new Request(destination,{method:'POST',headers,body}),env):await fetch(destination,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(10_000),headers,body});const now=new Date().toISOString();if(response.ok){await env.CRM_DB!.prepare("UPDATE webhook_deliveries SET status='delivered',response_status=?,last_error=NULL,delivered_at=?,updated_at=? WHERE id=? AND workspace_id=?").bind(response.status,now,now,deliveryId,workspaceId).run();await effects?.settled();return new Response(null,{status:204});}const retry=response.status===408||response.status===425||response.status===429||response.status>=500;await env.CRM_DB!.prepare("UPDATE webhook_deliveries SET status=?,response_status=?,last_error=?,updated_at=? WHERE id=? AND workspace_id=?").bind(retry?'failed':'dead',response.status,`HTTP ${response.status}`,now,deliveryId,workspaceId).run();const unprocessed=refused(response);if(!retry||unprocessed)await effects?.settled();return retry?new Response('webhook transient failure',{status:503,headers:unprocessed?{'x-twenty-execution-outcome':'not-started','x-twenty-retry-after':String(retryAfter(response))}:{}}):new Response(null,{status:204});}
  catch(error){await env.CRM_DB!.prepare("UPDATE webhook_deliveries SET status='failed',last_error=?,updated_at=? WHERE id=? AND workspace_id=?").bind(String(error).slice(0,500),new Date().toISOString(),deliveryId,workspaceId).run();return new Response('webhook delivery failed',{status:503});}
}
