#!/usr/bin/env node

const args=new Set(process.argv.slice(2));
const value=(name)=>{const item=process.argv.slice(2).find(argument=>argument.startsWith(`${name}=`));return item?.slice(name.length+1);};
const endpoint=(value('--url')??process.env.TWENTY_URL??'').replace(/\/$/,'');
const workspaceId=value('--workspace')??process.env.TWENTY_WORKSPACE_ID??'';
const profile=value('--profile')??'automation_lab';
const token=process.env.TWENTY_API_TOKEN??'';
const apply=args.has('--apply');
if(!/^https:\/\//.test(endpoint)||!workspaceId||!/^twenty_[A-Za-z0-9]{32,128}$/.test(token)){
  console.error('Usage: TWENTY_URL=https://crm.example.com TWENTY_WORKSPACE_ID=<id> TWENTY_API_TOKEN=<secret> node scripts/provision-corporate-os.mjs --profile=automation_lab [--apply]');
  console.error('The default is a dry run. Store TWENTY_API_TOKEN outside the repository and shell history.');process.exit(2);
}
if(!['corporate_hq','automation_lab','restricted_corporate','client_workspace'].includes(profile)){console.error('Unsupported profile');process.exit(2);}
const response=await fetch(`${endpoint}/api/corporate-os/provision`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','x-workspace-id':workspaceId},body:JSON.stringify({profile,dryRun:!apply}),signal:AbortSignal.timeout(120_000)});
const result=await response.json().catch(()=>({error:`HTTP ${response.status}`}));
console.log(JSON.stringify({httpStatus:response.status,mode:apply?'apply':'dry-run',profile,workspaceId,result},null,2));
if(!response.ok)process.exit(1);
