import type { Env } from './types';

type Actor={subject:string;role:string};
type Row={id:string;name:string;description:string|null;position:number;memberCount:number;createdAt:string;updatedAt:string};
const fail=(message:string,status=400)=>Response.json({errors:[{message}]},{status});
export async function crmMessageLists(op:string,vars:Record<string,unknown>,env:Env,workspaceId:string,actor:Actor):Promise<Response|null>{
  if(op!=='DuplicateMessageList')return null;
  if(!['owner','admin'].includes(actor.role))return fail('workspace administrator required',403);
  const id=String(vars.id??'');const source=await env.CRM_DB!.prepare('SELECT id,name,description,position FROM crm_message_lists WHERE id=? AND workspace_id=?').bind(id,workspaceId).first<{id:string;name:string;description:string|null;position:number}>();if(!source)return fail('message list not found',404);
  const timestamp=new Date().toISOString(),copyId=crypto.randomUUID();let name=`${source.name} (copy)`;for(let suffix=2;suffix<100;suffix++){const exists=await env.CRM_DB!.prepare('SELECT 1 FROM crm_message_lists WHERE workspace_id=? AND name=?').bind(workspaceId,name).first();if(!exists)break;name=`${source.name} (copy ${suffix})`;}
  await env.CRM_DB!.batch([env.CRM_DB!.prepare('INSERT INTO crm_message_lists (id,workspace_id,name,description,position,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)').bind(copyId,workspaceId,name,source.description,source.position+1,actor.subject,timestamp,timestamp),env.CRM_DB!.prepare('INSERT INTO crm_message_list_members (workspace_id,message_list_id,record_type,record_id,added_at) SELECT workspace_id,?,record_type,record_id,? FROM crm_message_list_members WHERE workspace_id=? AND message_list_id=?').bind(copyId,timestamp,workspaceId,id)]);
  const stored=await env.CRM_DB!.prepare('SELECT l.id,l.name,l.description,l.position,COUNT(m.record_id) as memberCount,l.created_at as createdAt,l.updated_at as updatedAt FROM crm_message_lists l LEFT JOIN crm_message_list_members m ON m.workspace_id=l.workspace_id AND m.message_list_id=l.id WHERE l.id=? AND l.workspace_id=? GROUP BY l.id').bind(copyId,workspaceId).first<Row>();return Response.json({data:{duplicateMessageList:stored}});
}
