import { DatabaseSync } from 'node:sqlite';
import { readFileSync,readdirSync } from 'node:fs';
import { afterEach,beforeEach,expect,it } from 'vitest';
import { crmSearch } from '../src/crm-search';
import { compatibilityId } from '../src/compatibility-id';
import type { Env } from '../src/types';
// @ts-expect-error Shared operator fixture script.
import { seedSql } from '../scripts/seed-crm-sample.mjs';
let db:DatabaseSync; let env:Env;
const workspace='75c22091-10d6-4791-bd04-43ffd8ef0926';
const subject='user:11111111-1111-4111-8111-111111111111';
beforeEach(()=>{
  db=new DatabaseSync(':memory:');
  for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(`../migrations/${name}`,import.meta.url),'utf8'));
  db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(workspace,'Test','2026-09-17');
  db.prepare("INSERT INTO workspace_members VALUES (?,?,'owner','active',?)").run(workspace,subject,'2026-09-17');
  db.exec(seedSql(workspace,subject));
  env={CRM_DB:{prepare:(sql:string)=>({bind:(...values:any[])=>({first:async()=>db.prepare(sql).get(...values)??null,all:async()=>({results:db.prepare(sql).all(...values)})})})}} as unknown as Env;
});
afterEach(()=>db.close());
it('returns real search edges and stable continuation without duplicating records',async()=>{
  const run=async(vars:any)=>{const r=(await crmSearch('Search','query Search { search { edges { node { recordId } } } }',vars,env,workspace,'owner',subject))!;expect(r.status).toBe(200);return await r.json() as any;};
  const first=await run({searchInput:'DEMO',limit:3});
  expect(first.data.search.edges).toHaveLength(3);
  expect(first.data.search.pageInfo.hasNextPage).toBe(true);
  const next=await run({searchInput:'DEMO',limit:3,after:first.data.search.pageInfo.endCursor});
  expect(new Set([...first.data.search.edges,...next.data.search.edges].map((edge:any)=>edge.node.recordId)).size).toBe(6);
  const companies=await run({searchInput:'DEMO',limit:100,includedObjectNameSingulars:['company']});
  expect(companies.data.search.edges).toHaveLength(3);
  expect(companies.data.search.edges[0].node.objectNameSingular).toBe('company');
});
it('ranks exact and prefix matches before contains matches across core and custom objects',async()=>{
  const now='2026-09-17';
  db.prepare('INSERT INTO custom_objects VALUES (?,?,?,?,?,?,?)').run('rank-object',workspace,'district','District','Districts',now,now);
  db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('rank-exact',workspace,'district',JSON.stringify({name:'DEMO'}),now,now);
  db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('rank-prefix',workspace,'district',JSON.stringify({name:'DEMO District'}),now,now);
  db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('rank-contains',workspace,'district',JSON.stringify({name:'Capital DEMO District'}),now,now);
  const response=(await crmSearch('Search','',{searchInput:'DEMO',limit:100},env,workspace,'owner',subject))!;
  const nodes=(await response.json() as any).data.search.edges.map((edge:any)=>edge.node);
  const rankById=new Map(nodes.map((node:any)=>[node.recordId,node.tsRank]));
  expect(rankById.get('rank-exact')).toBe(4);expect(rankById.get('rank-prefix')).toBe(3);expect(rankById.get('rank-contains')).toBe(2);
  expect(nodes.findIndex((node:any)=>node.recordId==='rank-exact')).toBeLessThan(nodes.findIndex((node:any)=>node.recordId==='rank-prefix'));
  expect(nodes.findIndex((node:any)=>node.recordId==='rank-prefix')).toBeLessThan(nodes.findIndex((node:any)=>node.recordId==='rank-contains'));
});
it('does not return another tenant or bypass a stored read denial',async()=>{
  const result=(await crmSearch('Search','',{searchInput:'DEMO',limit:10},env,'another-workspace','owner',subject))!;
  expect((await result.json() as any).data.search.edges).toEqual([]);
  db.prepare('INSERT INTO workspace_settings VALUES (?,?,?,?,?)').run(workspace,'permissions',JSON.stringify({member:{read:false}}),'2026-09-17',subject);
  expect((await crmSearch('Search','',{searchInput:'DEMO',limit:10},env,workspace,'member',subject))!.status).toBe(403);
});
it('enforces custom-role row predicates and field restrictions in global search',async()=>{
  const now='2026-09-17';
  db.prepare('INSERT INTO custom_roles VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'search-role',workspace,'Search restricted',null,null,0,0,0,0,0,0,1,0,0,now,now,
  );
  const objectId=await compatibilityId(`object:${workspace}:company`);
  const nameFieldId=await compatibilityId(`field:${objectId}:name`);
  const domainFieldId=await compatibilityId(`field:${objectId}:domain`);
  db.prepare('INSERT INTO object_permissions VALUES (?,?,?,?,?,?,?,?)').run(workspace,'search-role',objectId,1,0,0,0,now);
  db.prepare('INSERT INTO field_permissions VALUES (?,?,?,?,?,?,?,?)').run(crypto.randomUUID(),workspace,'search-role',objectId,domainFieldId,0,0,now);
  db.prepare('INSERT INTO row_permission_predicates VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
    crypto.randomUUID(),workspace,'search-role',objectId,nameFieldId,'CONTAINS',JSON.stringify('Aurora'),null,null,null,null,0,
  );
  const allowed=(await crmSearch('Search','',{searchInput:'DEMO',limit:20,includedObjectNameSingulars:['company']},env,workspace,'custom:search-role',subject))!;
  expect(allowed.status).toBe(200);
  const allowedBody=await allowed.json() as any;
  expect(allowedBody.data.search.edges.map((edge:any)=>edge.node.label)).toEqual(['DEMO · Aurora Labs']);
  const hidden=(await crmSearch('Search','',{searchInput:'aurora.example',limit:20,includedObjectNameSingulars:['company']},env,workspace,'custom:search-role',subject))!;
  expect(hidden.status).toBe(200);
  expect((await hidden.json() as any).data.search.edges).toEqual([]);
});
it('maps combined relation-picker queries to tenant-scoped core connections',async()=>{
  const result=(await crmSearch('CombinedFindManyRecords','query CombinedFindManyRecords { companies(filter:$filterCompany) {edges{node{id}}} people(filter:$filterPerson){edges{node{id}}}}',
    {firstCompany:2,firstPerson:2,filterCompany:{name:{ilike:'%Aurora%'}}},env,workspace,'owner',subject))!;
  const body=await result.json() as any;
  expect(result.status).toBe(200);
  expect(body.data.companies.edges).toHaveLength(1);
  expect(body.data.companies.edges[0].node.name).toBe('DEMO · Aurora Labs');
  expect(body.data.people.edges).toHaveLength(2);
});
it('rejects malformed filters, cursors and identifiers instead of ignoring them',async()=>{
  for(const input of [{after:'badcursor'},{filter:{"id; DROP TABLE companies":{eq:'x'}}},{filter:{id:{eq:42}}},{limit:101}]) {
    const response=(await crmSearch('Search','',{searchInput:'DEMO',limit:10,...input},env,workspace,'owner',subject))!;
    expect(response.status).toBe(400);
  }
});
it('paginates Unicode labels without corrupting cursor encoding or SQL ordering',async()=>{
  db.prepare('INSERT INTO companies (id,workspace_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(crypto.randomUUID(),workspace,'DEMO · Équipe 中文 🚀','2026-09-17','2026-09-17');
  db.prepare('INSERT INTO companies (id,workspace_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(crypto.randomUUID(),workspace,'DEMO · école 中文 🌟','2026-09-17','2026-09-17');
  let after=null; const labels:string[]=[];
  for(let page=0;page<6;page++) {
    const result=(await crmSearch('Search','',{searchInput:'DEMO',limit:1,includedObjectNameSingulars:['company'],after},env,workspace,'owner',subject))!;
    expect(result.status).toBe(200);
    const body=await result.json() as any;
    labels.push(...body.data.search.edges.map((edge:any)=>edge.node.label));
    if(!body.data.search.pageInfo.hasNextPage) break;
    after=body.data.search.pageInfo.endCursor;
  }
  expect(labels).toHaveLength(5);expect(new Set(labels).size).toBe(5);
  expect(labels).toContain('DEMO · Équipe 中文 🚀');
});
it('searches metadata-driven custom records for authorized standard roles and keeps custom roles fail-closed',async()=>{
  const now='2026-09-17';
  db.prepare('INSERT INTO custom_objects VALUES (?,?,?,?,?,?,?)').run(crypto.randomUUID(),workspace,'district','District','Districts',now,now);
  db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,NULL)').run(crypto.randomUUID(),workspace,'district',JSON.stringify({name:'DEMO · Distrito Capital'}),now,now);
  const owner=(await crmSearch('Search','',{searchInput:'Distrito',limit:20,includedObjectNameSingulars:['district']},env,workspace,'owner',subject))!;
  expect(owner.status).toBe(200);expect((await owner.json() as any).data.search.edges[0].node).toMatchObject({objectNameSingular:'district',label:'DEMO · Distrito Capital'});
  const restricted=(await crmSearch('Search','',{searchInput:'Distrito',limit:20,includedObjectNameSingulars:['district']},env,workspace,'custom:missing',subject))!;
  expect(restricted.status).toBe(200);expect((await restricted.json() as any).data.search.edges).toEqual([]);
});

it('applies custom-role field and row predicates to JSON-backed custom-object search',async()=>{const now='2026-09-17',roleId='district-role',objectKey='district',objectId=await compatibilityId(`object:${workspace}:${objectKey}`),nameId=crypto.randomUUID(),secretId=crypto.randomUUID();db.prepare('INSERT INTO custom_objects VALUES (?,?,?,?,?,?,?)').run(crypto.randomUUID(),workspace,objectKey,'District','Districts',now,now);db.prepare('INSERT INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,is_nullable,is_unique,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(nameId,workspace,objectKey,'name','Name','text',0,0,now);db.prepare('INSERT INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,is_nullable,is_unique,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(secretId,workspace,objectKey,'secret','Secret','text',1,0,now);db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('allowed-district',workspace,objectKey,JSON.stringify({name:'Distrito Capital',secret:'classified-match'}),now,now);db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('blocked-district',workspace,objectKey,JSON.stringify({name:'Distrito Zulia',secret:'classified-match'}),now,now);db.prepare('INSERT INTO custom_roles VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(roleId,workspace,'District viewer',null,null,0,0,0,0,0,0,0,0,0,now,now);db.prepare('INSERT INTO object_permissions VALUES (?,?,?,?,?,?,?,?)').run(workspace,roleId,objectId,1,0,0,0,now);db.prepare('INSERT INTO field_permissions VALUES (?,?,?,?,?,?,?,?)').run(crypto.randomUUID(),workspace,roleId,objectId,secretId,0,0,now);db.prepare('INSERT INTO row_permission_predicates VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(crypto.randomUUID(),workspace,roleId,objectId,nameId,'CONTAINS',JSON.stringify('Capital'),null,null,null,null,0);const visible=(await crmSearch('Search','',{searchInput:'Distrito',limit:20,includedObjectNameSingulars:[objectKey]},env,workspace,`custom:${roleId}`,subject))!;expect(visible.status).toBe(200);expect((await visible.json() as any).data.search.edges.map((edge:any)=>edge.node.recordId)).toEqual(['allowed-district']);const hidden=(await crmSearch('Search','',{searchInput:'classified-match',limit:20,includedObjectNameSingulars:[objectKey]},env,workspace,`custom:${roleId}`,subject))!;expect((await hidden.json() as any).data.search.edges).toEqual([]);});

it('paginates ranked custom-object results without duplicates and preserves labels for client highlighting',async()=>{
  const now='2026-09-17',objectKey='district';
  db.prepare('INSERT INTO custom_objects VALUES (?,?,?,?,?,?,?)').run('paged-object',workspace,objectKey,'District','Districts',now,now);
  for(const [id,name] of [['exact','DEMO'],['prefix','DEMO Capital'],['contains','Capital DEMO']]) db.prepare('INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id,workspace,objectKey,JSON.stringify({name}),now,now);
  let after:string|null=null;const records:any[]=[];
  for(let page=0;page<4;page++){
    const response=(await crmSearch('Search','',{searchInput:'DEMO',limit:1,includedObjectNameSingulars:[objectKey],after},env,workspace,'owner',subject))!;
    const body=await response.json() as any;records.push(...body.data.search.edges.map((edge:any)=>edge.node));
    if(!body.data.search.pageInfo.hasNextPage)break;after=body.data.search.pageInfo.endCursor;
  }
  expect(records.map(record=>record.recordId)).toEqual(['exact','prefix','contains']);
  expect(new Set(records.map(record=>record.recordId)).size).toBe(3);
  expect(records.map(record=>record.label)).toEqual(['DEMO','DEMO Capital','Capital DEMO']);
  expect(records.map(record=>record.tsRank)).toEqual([4,3,2]);
});
