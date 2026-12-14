import { readFile, writeFile } from 'node:fs/promises';
import { isMain } from './is-main.mjs';

// Twenty's composer does not name its sends, so the server cannot tell a retry from a new message. The
// composer's one send hook now gives each message an operation ID and keeps it until the message is known to be
// sent, so a retry, also after a timeout or a reload, is the same send. There is one entry per content, named by
// its hash, so several drafts do not disturb each other. Of the email only the To address is stored, beside the ID,
// hash, times and flags, in this tab's sessionStorage; where that is blocked they last as long as the page.
//
// An entry without a final answer is the only thing that stops a second copy once ten minutes have passed, because
// to the server a sent email and a later identical one look like two emails. So such an entry is never dropped to
// save space: with 50 of them the composer asks the person whether to send the new email and give up the oldest
// entry, named by its address and time. Entries whose every attempt is known to have sent nothing are harmless and go first, or after a day.
//
// `open` counts an entry's attempts that may have sent something. The bundled GraphQL client throws on every HTTP
// status from 300 up, so a refusal is read from the thrown error. An attempt is taken back only on the server's own
// word (outcome "rejected", in the answer or in an error's extensions) or a 403; a bare 429 or 503, a timeout or an
// unreadable answer stays open. A refusal before the provider says nothing about an earlier attempt of the entry.
// The client's own silent retry is switched off, as it would hide a lost first answer behind the second one.
//
// When the outcome is unknown the first answer says so and nothing is offered, since the person should ask the
// recipient first. Pressing Send again asks the server again and, if it still does not know, asks the person
// whether to send another copy; only a yes sends one, as a new operation.
// Deterministic and idempotent, like the other patch-twenty-* scripts.
const HELPER = `nativeEmailOps={all:null},nativeEmailSend=async(e,t)=>{
const key="crm-email-operations",most=50,day=864e5;
const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([e.fromHandle,e.to,e.cc,e.bcc,e.subject,e.body,e.inReplyTo])));
const hash=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
if(!nativeEmailOps.all){let a;try{a=JSON.parse(sessionStorage.getItem(key))}catch{}nativeEmailOps.all=a&&typeof a==="object"?a:{}}
const all=nativeEmailOps.all;
const save=()=>{try{sessionStorage.setItem(key,JSON.stringify(all))}catch{}};
const start=confirmed=>{const o=all[hash]={id:crypto.randomUUID(),at:Date.now(),open:0,to:String(e.to??""),...confirmed?{confirmed}:{}};save();return o};
const refusal=reason=>({data:{sendEmail:{success:!1,messageThreadId:null,outcome:"rejected",error:"Not sent: "+reason}}});
let o=all[hash];
if(!o){
const refused=Object.keys(all).filter(h=>!all[h].open).sort((a,b)=>all[a].at-all[b].at);
for(const h of refused)if(Object.keys(all).length>=most||Date.now()-all[h].at>day)delete all[h];
if(Object.keys(all).length>=most){
const first=Object.keys(all).sort((a,b)=>all[a].at-all[b].at)[0],{to,at}=all[first],stuck=most+" emails from this tab never got a clear answer";
if(!window.confirm(stuck+", so they may or may not have been sent.\\n\\nSend this email now? The CRM then forgets the oldest of them"+(to?", to "+to:"")+", first tried "+new Date(at).toLocaleString()+": check with its recipient before you send that one again."))return refusal(stuck+". Press Send again and confirm to send this one anyway.");
delete all[first]
}
o=start()
}
const send=async()=>{
const op=o,leave=open=>{op.open=open;save()};leave(op.open+1);
try{
const s=await t({variables:{input:{...e,operationId:op.id,...op.confirmed?{confirmPossibleDuplicate:!0}:{}}},context:{skipRetry:!0}}),r=s.data?.sendEmail;
if(r?.outcome==="accepted"||r?.outcome==="repeated"){if(all[hash]===op)delete all[hash];save()}
else leave(r?.outcome==="rejected"?0:Math.max(1,op.open));
return s
}catch(x){
let b;try{b=JSON.parse(x.bodyText)}catch{}
if(b?.data?.sendEmail?.outcome==="rejected"){leave(0);return{data:b.data}}
const no=b?.errors?.find(y=>y.extensions?.outcome==="rejected");
leave(no||x?.statusCode===403?Math.max(0,op.open-1):Math.max(1,op.open));
if(no)return refusal(no.message);
if(x?.statusCode===403)throw x;
return{data:{sendEmail:{success:!1,messageThreadId:null,outcome:"unanswered",error:"No clear answer came back, so this email may already have been sent. Press Send again here to check: the same email is not sent twice."}}}
}
};
let s=await send(),r=s.data?.sendEmail;
if(r?.outcome==="unknown"&&o.told&&window.confirm(r.error+"\\n\\nSend another copy anyway?")){o=start(!0);s=await send();r=s.data?.sendEmail}
if(r?.outcome!=="unknown")return s;
o.told=!0;save();
return{data:{sendEmail:{...r,error:r.error+" To send another copy anyway, press Send again."}}}
}`;
const DOCUMENT = 'mutation SendEmail($input: SendEmailInput!) {\n    sendEmail(input: $input) {\n      success\n      error\n      messageThreadId\n';
const HOOK = ',ign=()=>{const e=dn(),[t,{loading:n}]=Mt(rgn),';
const INPUT = '{connectedAccountId:a.connectedAccountId,fromHandle:a.fromHandle,to:a.to,cc:a.cc,bcc:a.bcc,subject:a.subject,body:a.body,inReplyTo:a.inReplyTo,draftMessageId:a.draftMessageId,files:a.files}';
const EDITS = [
  [`${DOCUMENT}    }`, `${DOCUMENT}      outcome\n    }`],
  [HOOK, `,${HELPER}${HOOK}`],
  [`const s=await t({variables:{input:${INPUT}}});`, `const s=await nativeEmailSend(${INPUT},t);`],
];

export function nameComposerSends(source) {
  const count = (text) => source.split(text).length - 1;
  if (EDITS.every(([, after]) => count(after) === 1)) return source;
  if (count('nativeEmailSend')) throw new Error('The email composer holds another version of this patch; start from the unpatched bundle');
  for (const [before] of EDITS) if (count(before) !== 1) throw new Error(`Expected one email composer anchor, found ${count(before)}: ${before.slice(0, 60)}`);
  return EDITS.reduce((text, [before, after]) => text.replace(before, () => after), source);
}

// Messages sat on top of the composer's Send button, and their countdown stops while the mouse rests there.
const TOASTS = 'style:{zIndex:ame.Toaster';
export function liftMessages(source) {
  const count = (text) => source.split(text).length - 1;
  if (count(`${TOASTS},insetBlockEnd:72}`) === 1) return source;
  if (count(`${TOASTS}}`) !== 1) throw new Error(`Expected one message area, found ${count(`${TOASTS}}`)}`);
  return source.replace(`${TOASTS}}`, `${TOASTS},insetBlockEnd:72}`);
}

if (isMain(import.meta.url)) {
  const path = new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url);
  const source = await readFile(path, 'utf8');
  const patched = liftMessages(nameComposerSends(source));
  if (patched !== source) await writeFile(path, patched);
}
