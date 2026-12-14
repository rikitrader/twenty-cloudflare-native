import { expect, it } from 'vitest';
import { beginRound, readCheckpoint, syncStep, type SyncIO, type SyncCheckpoint } from '../src/provider-sync-engine';
const GMAIL='https://www.googleapis.com/gmail/v1/users/me';
function io(get:SyncIO['get']):SyncIO{return{get,event:async()=>{},message:async()=>{},deleteMessage:async()=>{},folder:async()=>{},removeFolder:async()=>{},reconcileCalendar:async()=>true,reconcileMail:async()=>true,selectedFolders:async()=>['INBOX','a','b','nested'],shouldReadMessage:async()=>true};}
async function finish(state:SyncCheckpoint,callbacks:SyncIO,max=5000){for(let i=0;i<max&&state.phase!=='complete';i++)await syncStep(state,callbacks);expect(state.phase).toBe('complete');}

it('replays every Gmail history page and all 1001 changes without advancing early',async()=>{
 const state=readCheckpoint('100','google');state.phase='mail';state.google!.labelsLoaded=true;
 const saved:string[]=[];let pages=0;
 const callbacks=io(async raw=>{const u=new URL(raw);if(u.pathname.endsWith('/history')){pages++;const page=Number(u.searchParams.get('pageToken')??0);return Response.json({historyId:'200',...(page<10?{nextPageToken:String(page+1)}:{}),history:[{messagesAdded:Array.from({length:page===0?1001:1},(_,i)=>({message:{id:`m${page}-${i}`}}))}]});}return Response.json({id:u.pathname.split('/').at(-1),labelIds:['INBOX']});});
 callbacks.message=async message=>{saved.push(message.id);};
 await syncStep(state,callbacks);expect(state.google!.historyId).toBe('100');
 // Serialize midway, as the real dispatcher does between bounded invocations.
 for(let i=0;i<50;i++)await syncStep(state,callbacks);
 expect(state.google!.historyId).toBe('100');
 const resumed=readCheckpoint(JSON.stringify(state),'google');await finish(resumed,callbacks);
 expect(saved).toHaveLength(1011);expect(new Set(saved).size).toBe(1011);expect(pages).toBe(11);expect(resumed.google!.historyId).toBe('200');
});

it('captures the initial Gmail baseline before listing and replays mail arriving during the snapshot',async()=>{
 const state=readCheckpoint(null,'google');state.phase='mail';const calls:string[]=[],saved:string[]=[];
 const callbacks=io(async raw=>{const u=new URL(raw);calls.push(u.pathname);if(u.pathname.endsWith('/labels'))return Response.json({labels:[]});if(u.pathname.endsWith('/profile'))return Response.json({historyId:'100'});if(u.pathname.endsWith('/messages'))return Response.json({messages:[{id:'old'}]});if(u.pathname.endsWith('/history')){expect(u.searchParams.get('startHistoryId')).toBe('100');return Response.json({historyId:'200',history:[{messagesAdded:[{message:{id:'arrived'}}]}]});}return Response.json({id:u.pathname.split('/').at(-1),labelIds:['INBOX']});});callbacks.message=async m=>{saved.push(m.id);};await finish(state,callbacks);
 expect(calls.indexOf('/gmail/v1/users/me/profile')).toBeLessThan(calls.indexOf('/gmail/v1/users/me/messages'));expect(saved).toEqual(['old','arrived']);
});

it('processes Gmail deletion-only history and message 404 tombstones',async()=>{
 const state=readCheckpoint('100','google');state.phase='mail';state.google!.labelsLoaded=true;const deleted:string[]=[];
 const callbacks=io(async raw=>new URL(raw).pathname.endsWith('/history')?Response.json({historyId:'200',history:[{messagesDeleted:[{message:{id:'deleted'}}],messagesAdded:[{message:{id:'vanished'}}]}]}):new Response(null,{status:404}));callbacks.deleteMessage=async id=>{deleted.push(id);};await finish(state,callbacks);expect(deleted.sort()).toEqual(['deleted','vanished']);
});

it('discovers nested Microsoft folders and resumes per-folder delta next links beyond twenty pages',async()=>{
 const state=readCheckpoint(null,'microsoft');state.phase='mail';const saved:string[]=[],urls:string[]=[];
 const callbacks=io(async raw=>{urls.push(raw);const u=new URL(raw);if(u.pathname.endsWith('/me/mailFolders'))return Response.json({value:[{id:'a',childFolderCount:1},{id:'b'}]});if(u.pathname.endsWith('/childFolders'))return Response.json({value:[{id:'nested'}]});const folder=u.pathname.split('/')[4];const page=Number(u.searchParams.get('page')??0);return Response.json({value:[{id:`${folder}-${page}`}],...(folder==='a'&&page<21?{'@odata.nextLink':`${u.origin}${u.pathname}?page=${page+1}`}:{'@odata.deltaLink':`${u.origin}${u.pathname}?delta=done`})});});callbacks.message=async m=>{saved.push(m.id);};
 for(let i=0;i<10;i++)await syncStep(state,callbacks);
 const resumed=readCheckpoint(JSON.stringify(state),'microsoft');await finish(resumed,callbacks);
 expect(saved).toHaveLength(24);expect(Object.keys(resumed.microsoft!.folders).sort()).toEqual(['a','b','nested']);expect(urls.every(url=>!url.includes('/me/messages/delta'))).toBe(true);
 beginRound(resumed);expect(resumed.microsoft!.folders.a).toContain('delta=done');
});

it('retains full calendar pagination and forwards start-less deleted event tombstones',async()=>{
 for(const provider of ['google','microsoft'] as const){const state=readCheckpoint(null,provider);const events:any[]=[];let calls=0;
 const callbacks=io(async raw=>{calls++;if(provider==='google')return Response.json(calls===1?{items:[{id:'deleted',status:'cancelled'}],nextPageToken:'page2'}:{items:[],nextSyncToken:'sync'});return Response.json(calls===1?{value:[{id:'deleted','@removed':{reason:'deleted'}}],'@odata.nextLink':'https://graph.microsoft.com/v1.0/me/calendarView/delta?page=2'}:{value:[],'@odata.deltaLink':'https://graph.microsoft.com/v1.0/me/calendarView/delta?token=done'});});callbacks.event=async event=>{events.push(event);};while(state.phase==='calendar')await syncStep(state,callbacks);expect(calls).toBe(2);expect(events[0].id).toBe('deleted');expect(state.calendar.full).toBe(false);}
});

it('does not request bodies for unselected Gmail messages or Microsoft folders',async()=>{
 const google=readCheckpoint('100','google');google.phase='mail';google.google!.labelsLoaded=true;let full=0;
 const callbacks=io(async raw=>{const u=new URL(raw);if(u.pathname.endsWith('/history'))return Response.json({historyId:'200',history:[{messagesAdded:[{message:{id:'skip'}}]}]});if(u.searchParams.get('format')==='full')full++;return Response.json({id:'skip',labelIds:['PRIVATE']});});callbacks.shouldReadMessage=async()=>false;await finish(google,callbacks);expect(full).toBe(0);
 const ms=readCheckpoint(null,'microsoft');ms.phase='mail';ms.microsoft={discover:[],folders:{private:'https://graph.microsoft.com/v1.0/me/mailFolders/private/messages/delta'},order:['private'],index:0,discovering:false};callbacks.get=async()=>{throw new Error('unselected folder fetched');};await finish(ms,callbacks);
});

it('reconciles removed Microsoft folders only after discovery completes',async()=>{
 const state=readCheckpoint(null,'microsoft');state.phase='mail';state.microsoft!.folders={removed:'https://graph.microsoft.com/v1.0/me/mailFolders/removed/messages/delta?old=1'};
 const removed:string[]=[],reconciled:string[]=[];const callbacks=io(async()=>Response.json({value:[]}));callbacks.reconcileMail=async(at,folder)=>{reconciled.push(folder!);return true;};callbacks.removeFolder=async id=>{removed.push(id);};
 await finish(state,callbacks);expect(reconciled).toEqual(['removed']);expect(removed).toEqual(['removed']);expect(state.microsoft!.folders).toEqual({});
});
