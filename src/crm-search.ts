import { activeWorkspaceMembers } from './workspace-members';
import type { Env } from './types';
import { crmCustomRecordAuthorization, crmPermissions, crmRecords, crmSearchAuthorization } from './crm-records';
import { policyFailure } from './row-policy';

type Row = Record<string, any>;
const objects = [
  {name:'person',plural:'people',table:'contacts',label:"first_name || ' ' || last_name",extra:'email',title:'Person'},
  {name:'company',plural:'companies',table:'companies',label:'name',extra:'domain',title:'Company'},
  {name:'opportunity',plural:'opportunities',table:'opportunities',label:'name',extra:'stage',title:'Opportunity'},
  {name:'activity',plural:'activities',table:'activities',label:'title',extra:'body',title:'Activity'},
  // Tasks and notes match on title and on the markdown of their rich-text body, never on its JSON.
  {name:'task',plural:'tasks',table:'crm_tasks',label:"COALESCE(title,'')",extra:"json_extract(body_v2_json,'$.markdown')",title:'Task'},
  {name:'note',plural:'notes',table:'crm_notes',label:"COALESCE(title,'')",extra:"json_extract(body_v2_json,'$.markdown')",title:'Note'},
];
// Same order as SQLite's default BINARY collation, so merged pages agree with the SQL cursor.
const utf8=new TextEncoder();
const binary=(a:unknown,b:unknown)=>{const x=utf8.encode(String(a)),y=utf8.encode(String(b));for(let i=0;i<Math.min(x.length,y.length);i++)if(x[i]!==y[i])return x[i]-y[i];return x.length-y.length;};
const cap=(text:string)=>text[0].toUpperCase()+text.slice(1);
const failure=(message:string,status=400)=>Response.json({errors:[{message}]},{status});
const customFieldPath=(key:string)=>/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)?`json_extract(data_json, '$.${key}')`:null;
async function customSearchControls(env:Env,workspaceId:string,role:string,objectKey:string,subject:string){
  if(!(await crmPermissions(env,workspaceId,role,objectKey)).read)return null;
  const controls=await crmCustomRecordAuthorization(env,workspaceId,role,objectKey,subject);
  const fields=await env.CRM_DB!.prepare('SELECT field_key as fieldKey,field_type as fieldType FROM custom_fields WHERE workspace_id=? AND object_type=? ORDER BY created_at,id').bind(workspaceId,objectKey).all<{fieldKey:string;fieldType:string}>();
  return{...controls,fields:fields.results.filter(field=>!controls.readDenied.has(field.fieldKey)&&customFieldPath(field.fieldKey)&&!['RELATION','ACTOR'].includes(field.fieldType.toUpperCase())).map(field=>field.fieldKey)};
}

/** Generated combined relation-picker query and global command-menu search. */
export async function crmSearch(op:string,query:string,vars:Row,env:Env,workspaceId:string,role:string,subject:string):Promise<Response|null> {
  if(op!=='Search' && op!=='CombinedFindManyRecords') return null;
  if(op==='CombinedFindManyRecords') {
    const selected=objects.filter(object=>new RegExp(`\\b${object.plural}\\s*\\(`).test(query));
    if(!selected.length) return failure('No supported objects in combined record query');
    const data:Row={};
    for(const object of selected) {
      const suffix=cap(object.name);
      const variables=Object.fromEntries(['filter','orderBy','after','before','first','last'].map(key=>[key,vars[`${key}${suffix}`]]));
      const response=await crmRecords(`FindMany${cap(object.plural)}`,`query FindMany${cap(object.plural)} { ${object.plural} { edges { node { id } } } }`,variables,env,workspaceId,role,subject);
      if(!response) return failure('Combined record query is unavailable',500);
      const body=await response.json() as Row;
      if(!response.ok || body.errors) return Response.json(body,{status:response.status});
      Object.assign(data,body.data);
    }
    return Response.json({data});
  }
  if(typeof vars.searchInput!=='string' || vars.searchInput.length>200) return failure('Search input must be a string of at most 200 characters');
  const limit=Number(vars.limit??20);
  if(!Number.isInteger(limit)||limit<1||limit>100) return failure('Search limit must be 1–100');
  const include=vars.includedObjectNameSingulars??[],exclude=vars.excludedObjectNameSingulars??[];
  if(!Array.isArray(include)||!Array.isArray(exclude)||include.length>100||exclude.length>100) return failure('Invalid search object selection');
  // People pickers ask for members by name. Any member may list them already, and ordinary
  // search never names this object, so its results don't change.
  if(include.length===1&&include[0]==='workspaceMember'&&!exclude.includes('workspaceMember')) return memberSearch(vars,env,workspaceId,limit);
  const candidates=objects.filter(object=>(!include.length||include.includes(object.name))&&!exclude.includes(object.name));
  const selected=[] as Array<(typeof objects)[number] & {rowSql:string;rowParams:Array<string|number|null>;searchLabel:boolean;searchExtra:boolean}>;
  for(const candidate of candidates) {
    // Tasks and notes have object-level permissions only, as in crmTasksNotes.
    if(candidate.name==='task'||candidate.name==='note'){if((await crmPermissions(env,workspaceId,role,candidate.name)).read)selected.push({...candidate,rowSql:'1=1',rowParams:[],searchLabel:true,searchExtra:true});continue;}
    const authorization=await crmSearchAuthorization(env,workspaceId,role,candidate.name,subject);
    if(!authorization.allowed) continue;
    const labelFields=candidate.name==='person'?['name','firstName','lastName']:[candidate.label];
    const searchLabel=labelFields.every(field=>!authorization.readDenied.has(field));
    const searchExtra=!authorization.readDenied.has(candidate.extra);
    // A search result must have a readable label. Never substitute a hidden
    // field or leak its existence through matching behavior.
    if(!searchLabel) continue;
    selected.push({...candidate,rowSql:authorization.rowSql,rowParams:authorization.rowParams,searchLabel,searchExtra});
  }
  if(candidates.length&&!selected.length) return failure('Read access denied',403);
  const params:unknown[]=[];
  // instr, not LIKE: D1 refuses LIKE patterns over 50 bytes, which a pasted title easily exceeds.
  const within=(column:string)=>`instr(lower(${column}),lower(?))`;
  const rankOf=(label:string)=>`CASE WHEN lower(${label})=lower(?) THEN 4 WHEN ${within(label)}=1 THEN 3 WHEN ${within(label)}>0 THEN 2 ELSE 1 END`;
  const rankValues=[vars.searchInput,vars.searchInput,vars.searchInput];
  function filter(value:unknown,depth=0):string {
    if(value==null) return '1=1';
    if(typeof value!=='object'||Array.isArray(value)||depth>8||params.length>70) throw new Error('Invalid search filter');
    const clauses:string[]=[];
    for(const [key,condition] of Object.entries(value)) {
      if(key==='and'||key==='or') {
        if(!Array.isArray(condition)||condition.length>20) throw new Error('Invalid search filter group');
        clauses.push(condition.length?`(${condition.map(item=>filter(item,depth+1)).join(key==='and'?' AND ':' OR ')})`:key==='and'?'1=1':'0=1'); continue;
      }
      if(key==='not') {clauses.push(`NOT (${filter(condition,depth+1)})`);continue;}
      const column=({id:'id',createdAt:'created_at',updatedAt:'updated_at',deletedAt:'deleted_at'} as Row)[key];
      if(!column||!condition||typeof condition!=='object'||Array.isArray(condition)) throw new Error('Invalid search filter field');
      for(const [operator,operand] of Object.entries(condition)) {
        if(operator==='is' && (operand==='NULL'||operand==='NOT_NULL')) {clauses.push(`${column} IS ${operand==='NULL'?'':'NOT '}NULL`);continue;}
        if(operator==='in' && Array.isArray(operand)&&operand.length<=50&&operand.every(x=>typeof x==='string')) {
          clauses.push(operand.length?`${column} IN (${operand.map(()=>'?').join(',')})`:'0=1');params.push(...operand);continue;
        }
        const sqlOperator=({eq:'=',neq:'<>',gt:'>',gte:'>=',lt:'<',lte:'<='} as Row)[operator];
        if(!sqlOperator||typeof operand!=='string') throw new Error('Invalid search filter operator');
        clauses.push(`${column} ${sqlOperator} ?`);params.push(operand);
      }
    }
    return clauses.length?clauses.join(' AND '):'1=1';
  }
  try {
    const filterClause=filter(vars.filter);
    const filterParams=[...params];params.length=0;
    // One query per object: D1 caps the terms of a compound SELECT, so a UNION over every
    // searchable object fails once tasks and notes join. Rows are merged and ordered below.
    const queries=selected.map(object=>{
      const objectParams:unknown[]=[];
      const searchable=[`${within(object.label)}>0`];
      const rank=rankOf(object.label);
      objectParams.push(...rankValues,workspaceId,vars.searchInput);
      if(object.searchExtra) { searchable.push(`${within(object.extra)}>0`); objectParams.push(vars.searchInput); }
      objectParams.push(...filterParams,...object.rowParams);
      return {object:object.name,sql:`SELECT id AS recordId, '${object.name}' AS objectNameSingular, '${object.title}' AS objectLabelSingular, ${object.label} AS label, NULL AS imageUrl, ${rank} AS tsRank FROM ${object.table} WHERE workspace_id=? AND deleted_at IS NULL AND (${searchable.join(' OR ')}) AND (${filterClause}) AND (${object.rowSql})`,params:objectParams};
    });
    let cursorClause='';let decodedCursor:string[]|null=null;const cursorParams:unknown[]=[];
    if(vars.after) {
      const cursor=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(String(vars.after)),char=>char.charCodeAt(0))));
      if(!Array.isArray(cursor)||cursor.length!==4||!cursor.every(x=>typeof x==='string'&&x.length<1000)||!/^[1-4]$/.test(cursor[0])) return failure('Invalid search cursor');
      decodedCursor=cursor;cursorClause='WHERE (-tsRank,lower(label),objectNameSingular,recordId) > (?,?,?,?)';cursorParams.push(-Number(cursor[0]),...cursor.slice(1));
    }
    if(queries.some(query=>query.params.length+cursorParams.length>95)) return failure('Search filter exceeds D1 binding budget');
    const rows:Row[]=[];
    // A policy D1 can never run hides its own object; the others are still searched.
    for(const query of queries) try { rows.push(...(await env.CRM_DB!.prepare(`SELECT *,lower(label) AS sortKey FROM (${query.sql}) ${cursorClause} ORDER BY tsRank DESC,lower(label),objectNameSingular,recordId LIMIT ?`).bind(...query.params,...cursorParams,limit+1).all<Row>()).results); } catch(error) { if(!policyFailure(error,role,query.object)) throw error; }
    rows.sort((a,b)=>Number(b.tsRank)-Number(a.tsRank)||binary(a.sortKey,b.sortKey)||binary(a.objectNameSingular,b.objectNameSingular)||binary(a.recordId,b.recordId));
    let customRowsAdded=false;
    const definitions=await env.CRM_DB!.prepare('SELECT object_key as objectKey,label FROM custom_objects WHERE workspace_id=? ORDER BY object_key').bind(workspaceId).all<{objectKey:string;label:string}>();
    for(const definition of definitions.results) {
      if(include.length&&!include.includes(definition.objectKey)||exclude.includes(definition.objectKey))continue;
      const controls=await customSearchControls(env,workspaceId,role,definition.objectKey,subject);if(!controls)continue;
      const fields=controls.fields.length?controls.fields:role.startsWith('custom:')?[]:['name','title'];if(!fields.length)continue;
      const paths=fields.map(customFieldPath).filter((path):path is string=>Boolean(path)),preferred=fields.includes('name')?'name':fields.includes('title')?'title':fields[0],labelExpression=`COALESCE(${customFieldPath(preferred)},id)`,matches=paths.map(path=>`${within(`CAST(${path} AS TEXT)`)}>0`);
      const rank=rankOf(`CAST(${labelExpression} AS TEXT)`);
      let after='';
      if(decodedCursor)after=`AND (-(${rank}),lower(${labelExpression}),?,id) > (?,?,?,?)`;
      let custom:{results:Row[]};
      try { custom=await env.CRM_DB!.prepare(`SELECT id AS recordId,? AS objectNameSingular,? AS objectLabelSingular,${labelExpression} AS label,NULL AS imageUrl,lower(${labelExpression}) AS sortKey,${rank} AS tsRank FROM custom_records WHERE workspace_id=? AND object_key=? AND deleted_at IS NULL AND (${matches.join(' OR ')}) AND (${controls.rowSql}) ${after} ORDER BY tsRank DESC,sortKey,recordId LIMIT ?`).bind(definition.objectKey,definition.label,...rankValues,workspaceId,definition.objectKey,...matches.map(()=>vars.searchInput),...controls.rowParams,...(decodedCursor?[...rankValues,definition.objectKey,-Number(decodedCursor[0]),...decodedCursor.slice(1)]:[]),limit+1).all<Row>(); } catch(error) { if(!policyFailure(error,role,definition.objectKey)) throw error; continue; }
      rows.push(...custom.results);customRowsAdded=customRowsAdded||custom.results.length>0;
    }
    if(customRowsAdded||queries.length>1)rows.sort((a,b)=>Number(b.tsRank)-Number(a.tsRank)||binary(a.sortKey,b.sortKey)||binary(a.objectNameSingular,b.objectNameSingular)||binary(a.recordId,b.recordId));
    const cursor=(row:Row)=>btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify([String(row.tsRank),row.sortKey,row.objectNameSingular,row.recordId]))));
    const nodes=rows.slice(0,limit);
    return Response.json({data:{search:{__typename:'SearchConnection',edges:nodes.map(row=>({__typename:'SearchEdge',node:{__typename:'SearchRecord',recordId:row.recordId,objectNameSingular:row.objectNameSingular,objectLabelSingular:row.objectLabelSingular,label:row.label,imageUrl:null,tsRank:Number(row.tsRank??0),tsRankCD:Number(row.tsRank??0)},cursor:cursor(row)})),pageInfo:{__typename:'PageInfo',hasNextPage:rows.length>limit,endCursor:nodes.length?cursor(nodes[nodes.length-1]):null}}}});
  } catch(error) {
    if(error instanceof SyntaxError||error instanceof DOMException||error instanceof Error && error.message.startsWith('Invalid search')) return failure('Invalid search filter or cursor');
    throw error;
  }
}

/** Whether a member passes a picker's filter, which can only name members by id. */
function memberMatches(value:unknown,id:string,depth=0):boolean {
  if(value==null) return true;
  if(typeof value!=='object'||Array.isArray(value)||depth>8) throw new Error('Invalid search filter');
  return Object.entries(value).every(([key,condition])=>{
    if(key==='and'||key==='or') {
      if(!Array.isArray(condition)||condition.length>20) throw new Error('Invalid search filter group');
      const results=condition.map(item=>memberMatches(item,id,depth+1));
      return key==='and'?results.every(Boolean):results.some(Boolean);
    }
    if(key==='not') return !memberMatches(condition,id,depth+1);
    if(key!=='id'||!condition||typeof condition!=='object'||Array.isArray(condition)) throw new Error('Invalid search filter field');
    return Object.entries(condition).every(([operator,operand])=>{
      if(operator==='in'&&Array.isArray(operand)) return operand.includes(id);
      if((operator==='eq'||operator==='neq')&&typeof operand==='string') return (operand===id)===(operator==='eq');
      throw new Error('Invalid search filter operator');
    });
  });
}

async function memberSearch(vars:Row,env:Env,workspaceId:string,limit:number):Promise<Response> {
  const wanted=String(vars.searchInput).trim().toLowerCase();
  const members=(await activeWorkspaceMembers(env,workspaceId)).map(member=>({id:member.id,email:member.userEmail,imageUrl:member.avatarUrl,label:`${member.name.firstName} ${member.name.lastName}`.trim()}));
  let found:typeof members;
  try { found=members.filter(member=>(member.label.toLowerCase().includes(wanted)||member.email.toLowerCase().includes(wanted))&&memberMatches(vars.filter,member.id)); }
  catch { return failure('Invalid search filter or cursor'); }
  found.sort((a,b)=>binary(a.label.toLowerCase(),b.label.toLowerCase())||binary(a.id,b.id));
  // The cursor is the last member's id; one who left since ends the list.
  const start=vars.after?found.findIndex(member=>member.id===vars.after)+1||found.length:0;
  const nodes=found.slice(start,start+limit);
  return Response.json({data:{search:{__typename:'SearchConnection',edges:nodes.map(member=>({__typename:'SearchEdge',node:{__typename:'SearchRecord',recordId:member.id,objectNameSingular:'workspaceMember',objectLabelSingular:'Workspace member',label:member.label,imageUrl:member.imageUrl,tsRank:1,tsRankCD:1},cursor:member.id})),pageInfo:{__typename:'PageInfo',hasNextPage:found.length>start+limit,endCursor:nodes.at(-1)?.id??null}}}});
}
