import { withDocumentPolicy } from './security-headers';

/** Admin-only page; its caller authenticates first. All data is loaded by the script and written as text, never as markup. */
export function recordRulesPage(): Promise<Response> {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Record rules</title><style>
  body{font:16px/1.5 system-ui,sans-serif;color:#17212e;background:#f6f7f9;margin:0}main{max-width:960px;margin:40px auto;padding:24px}h1{font-size:30px}section{padding:24px;background:#fff;border:1px solid #dce1e7;border-radius:12px;margin:16px 0}
  .pick,.rule{display:flex;flex-wrap:wrap;gap:12px;align-items:end}.rule{padding:12px 0;border-bottom:1px solid #edf0f3}label{display:flex;flex-direction:column;font-size:14px;color:#526070;flex:1 1 200px}
  select,input,button{font:inherit;padding:9px 12px;border:1px solid #aab4c2;border-radius:8px;background:#fff;color:inherit;box-sizing:border-box}select,input{width:100%}select[multiple]{min-height:110px}button{cursor:pointer}button.main{background:#1d5fc4;border-color:#1d5fc4;color:#fff}button:disabled{opacity:.6;cursor:not-allowed}
  :focus-visible{outline:3px solid #2066d5;outline-offset:2px}.actions{display:flex;gap:12px;margin-top:20px}#notice{min-height:24px;font-weight:600}#notice.bad{color:#a3231b}.muted{color:#526070}[hidden]{display:none!important}</style></head><body><main>
  <a href="/settings/members#roles">← Back to roles</a><h1>Record rules</h1>
  <p>Choose which records a role may see. People with that role do not find the others in lists, search or live updates.</p>
  <details><summary>What rules do not cover</summary><ul><li>Owners, admins, the built-in Member role and API keys are never limited.</li><li>Notes, tasks and calendar events have no record rules. One that mentions a hidden record can still be read.</li><li>The role can create a person, company or opportunity that its own rules then hide.</li><li>A role with any rule gets no totals or record lists on the Corporate OS dashboard.</li><li>With a rule on a record type you added yourself, the role cannot create new records of that type.</li><li>Days start at midnight UTC. A record with an empty field only matches “is empty”.</li><li>“is” and “is not” tell capital letters apart. “contains” does not.</li></ul></details>
  <section><div class="pick"><label>Role<select id="role"></select></label><label>Record type<select id="object"></select></label></div><p id="members" class="muted"></p></section>
  <section id="editor" hidden><p id="summary"></p><label id="matchLabel">When there are several rules, show records that match<select id="match"><option value="all">all of the rules</option><option value="any">at least one of the rules</option></select></label><div id="rules"></div>
  <div class="actions"><button id="add">Add rule</button><button id="save" class="main">Save rules</button><button id="clear" hidden>Remove all rules</button></div></section>
  <p id="notice" role="status" aria-live="polite"></p>
  <script>
  const $=id=>document.getElementById(id),WORDS={IS:'is',IS_NOT:'is not',CONTAINS:'contains',DOES_NOT_CONTAIN:'does not contain',IS_EMPTY:'is empty',IS_NOT_EMPTY:'is not empty',LESS_THAN_OR_EQUAL:'is at most',GREATER_THAN_OR_EQUAL:'is at least',IS_BEFORE:'is before',IS_AFTER:'is on or after',IS_IN_PAST:'is in the past',IS_IN_FUTURE:'is in the future',IS_TODAY:'is today'},NO_VALUE=['IS_EMPTY','IS_NOT_EMPTY','IS_TODAY','IS_IN_PAST','IS_IN_FUTURE'];
  let data,revision,count=0,dirty=false,turn=0;
  const say=(text,bad)=>{$('notice').textContent=text;$('notice').className=bad?'bad':'';};
  async function api(path,options){const response=await fetch(path,{credentials:'same-origin',headers:{accept:'application/json','content-type':'application/json'},...options});const body=await response.json().catch(()=>({}));if(!response.ok)throw new Error(typeof body.error==='string'?body.error:'Request failed. Please try again.');return body.data;}
  const option=(value,text)=>{const element=document.createElement('option');element.value=value;element.textContent=text;return element;};
  const labelled=(text,control)=>{const label=document.createElement('label');control.setAttribute('aria-label',text);label.append(text,control);return label;};
  const target=()=>data.objects.find(item=>item.id===$('object').value);
  function valueControl(field,operand,value){
    if(NO_VALUE.includes(operand)||field.input==='none')return null;
    let control;
    if(field.input==='options'){control=document.createElement('select');control.multiple=true;for(const item of field.options){const entry=option(item.value,item.label);entry.selected=Array.isArray(value)&&value.includes(item.value);control.append(entry);}}
    else if(field.input==='me'){control=document.createElement('select');control.append(option('me','the person who is signed in'));}
    else if(field.input==='boolean'){control=document.createElement('select');control.append(option('true','yes'),option('false','no'));if(value==='false')control.value='false';}
    else{control=document.createElement('input');control.type=field.input==='date'?'date':'text';if(field.input==='number')control.inputMode='decimal';if(typeof value==='string')control.value=field.input==='date'?value.slice(0,10):value;}
    control.className='value';return control;
  }
  function addRule(rule){
    const row=document.createElement('div'),fields=document.createElement('select'),operands=document.createElement('select'),slot=document.createElement('div'),remove=document.createElement('button');
    row.className='rule';fields.className='field';operands.className='operand';slot.style.flex='1 1 200px';remove.textContent='Remove';
    for(const field of target().fields)fields.append(option(field.id,field.label));if(rule)fields.value=rule.fieldId;
    const field=()=>target().fields.find(item=>item.id===fields.value);
    const showValue=value=>{const control=valueControl(field(),operands.value,value);slot.replaceChildren(...(control?[labelled('Value',control)]:[]));};
    const showOperands=()=>operands.replaceChildren(...field().operands.map(item=>option(item,WORDS[item]||item)));
    showOperands();if(rule)operands.value=rule.operand;showValue(rule&&rule.value);
    fields.addEventListener('change',()=>{showOperands();showValue();});operands.addEventListener('change',()=>showValue());
    remove.addEventListener('click',()=>{row.remove();dirty=true;layout();});
    row.append(labelled('Field',fields),labelled('Condition',operands),slot,remove);$('rules').append(row);layout();
  }
  const layout=()=>{$('matchLabel').hidden=$('rules').children.length<2;};
  function show(policy){
    count=policy.count;revision=policy.revision;dirty=false;$('rules').replaceChildren();$('match').value=policy.match;$('editor').hidden=false;
    $('add').hidden=$('save').hidden=!policy.editable;$('clear').hidden=!count;
    $('summary').textContent=policy.editable?count?'This role only sees '+target().label+' that match:':'No rules yet: this role sees all '+target().label+' its permissions allow.':'This role has rules that this page cannot show exactly ('+count+'). They are in force, and can only be removed here.';
    if(policy.blocked)$('summary').textContent+=' Warning: a rule uses a field this role may not read, so the role sees no '+target().label+' at all.';
    for(const rule of policy.rules)addRule(rule);layout();
  }
  async function open(){
    const role=data.roles.find(item=>item.id===$('role').value),mine=++turn;$('editor').hidden=true;if(!role)return;
    $('members').textContent=role.members+(role.members===1?' person has':' people have')+' this role.';
    try{const policy=await api('/api/record-rules?roleId='+encodeURIComponent(role.id)+'&objectId='+encodeURIComponent($('object').value));if(mine===turn)show(policy);}catch(error){if(mine===turn)say(error.message,true);}
  }
  async function store(rules,done){
    const buttons=['add','save','clear','role','object'].map($);for(const button of buttons)button.disabled=true;say('Saving…');
    try{show(await api('/api/record-rules',{method:'PUT',body:JSON.stringify({roleId:$('role').value,objectId:$('object').value,match:$('match').value,revision,rules})}));say(done);}catch(error){say(error.message,true);}
    for(const button of buttons)button.disabled=false;
  }
  $('add').addEventListener('click',()=>{dirty=true;addRule();});
  $('save').addEventListener('click',()=>{
    const rules=[...$('rules').children].map(row=>{const control=row.querySelector('.value');return{fieldId:row.querySelector('.field').value,operand:row.querySelector('.operand').value,value:control?control.multiple?[...control.selectedOptions].map(item=>item.value):control.value:null};});
    if(!rules.length&&count&&!confirm('Remove all rules? This role will then see all '+target().label+' its permissions allow.'))return;
    store(rules,rules.length?'Saved. The rules are in force now.':'Saved. This role has no rules here.');
  });
  $('clear').addEventListener('click',()=>{if(confirm('Remove all rules? This role will then see all '+target().label+' its permissions allow.'))store([],'All rules removed.');});
  $('editor').addEventListener('input',()=>{dirty=true;});
  let chosen={};for(const id of ['role','object'])$(id).addEventListener('change',()=>{if(dirty&&!confirm('Leave without saving your changes?')){$(id).value=chosen[id];return;}chosen[id]=$(id).value;say('');open();});
  window.addEventListener('beforeunload',event=>{if(dirty)event.preventDefault();});
  (async()=>{try{
    data=await api('/api/record-rules');$('role').append(...data.roles.map(item=>option(item.id,item.label)));$('object').append(...data.objects.map(item=>option(item.id,item.label)));
    if(!data.roles.length){say('There are no custom roles yet. Create one under Settings, Members, Roles, then come back.');return;}
    const asked=new URLSearchParams(location.search).get('role');if(data.roles.some(item=>item.id===asked))$('role').value=asked;
    chosen={role:$('role').value,object:$('object').value};await open();
  }catch(error){say(error.message,true);}})();
  </script></main></body></html>`;
  return withDocumentPolicy(new Response(null, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' } }), html);
}
